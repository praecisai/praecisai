import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ReportsService } from './reports.service';
import { RecoveryReportPdfService } from './recovery-report-pdf.service';
import { AisensyService } from '../whatsapp/aisensy.service';
import { StorageService } from '../storage/storage.service';
import { TenantKeysService } from '../billing/tenant-keys.service';

/**
 * Nightly owner reports on WhatsApp.
 *
 * The same four reports the owner sees on the Reports page (Positive,
 * Negative, Escalation, Segment Overview) are sent as AiSensy template
 * messages with the report PDF attached (Document header) to the owner's own
 * number(s). Entirely separate from every customer-facing send: it never
 * touches customers, WhatsAppLog, cadences or the PDC flow, and it does not
 * use the tenant's prepaid WhatsApp credits: these are our own messages to the
 * owner and are never billed. They are only counted
 * (businesses.owner_report_messages_sent), shown in the tenant's Settings.
 */

export const OWNER_REPORT_TYPES = ['POSITIVE', 'NEGATIVE', 'ESCALATION', 'OVERVIEW'] as const;
export type OwnerReportType = (typeof OWNER_REPORT_TYPES)[number];

// AiSensy API campaign per report (env-overridable, like the statement ones).
// Body variables, in the order they appear in the approved template text:
//   POSITIVE   {{1}} business  {{2}} date  {{3}} customers  {{4}} amount
//   NEGATIVE   {{1}} business  {{2}} date  {{3}} customers  {{4}} amount  {{5}} reasons
//   ESCALATION {{1}} business  {{2}} date  {{3}} parties    {{4}} amount
//   OVERVIEW   {{1}} business  {{2}} date  {{3}} parties    {{4}} amount  {{5}} per-segment line
const CAMPAIGNS: Record<OwnerReportType, { env: string; fallback: string; label: string; file: string }> = {
  POSITIVE: { env: 'AISENSY_CAMPAIGN_OWNER_POSITIVE', fallback: 'owner_positive_report_v1', label: 'Positive Report', file: 'Positive_Report' },
  NEGATIVE: { env: 'AISENSY_CAMPAIGN_OWNER_NEGATIVE', fallback: 'owner_negative_report_v1', label: 'Negative Report', file: 'Negative_Report' },
  ESCALATION: { env: 'AISENSY_CAMPAIGN_OWNER_ESCALATION', fallback: 'owner_escalation_report_v1', label: 'Escalation Report', file: 'Escalation_Report' },
  OVERVIEW: { env: 'AISENSY_CAMPAIGN_OWNER_OVERVIEW', fallback: 'owner_segment_overview_v1', label: 'Segment Overview', file: 'Segment_Overview' },
};

// Signed PDF link lifetime: long enough for Meta to fetch it and for the owner
// to open it a few days later.
const PDF_LINK_SECONDS = 7 * 24 * 60 * 60;

// Meta rejects template parameters containing newlines/tabs or 4+ spaces, and
// the whole body is capped at 1024 chars, so free-text params are flattened
// and trimmed.
function cleanParam(text: string, max = 300): string {
  const flat = text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  const safe = flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
  return safe || '-';
}

function inr(n: number): string {
  return Math.round(n).toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

/** IST calendar date as YYYY-MM-DD and dd-mm-yyyy, plus minutes since IST midnight. */
export function istNow(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return {
    isoDate: `${y}-${m}-${d}`,
    displayDate: `${d}-${m}-${y}`,
    minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
  };
}

/** "HH:MM" (24h) → minutes since midnight, or null when malformed. */
export function parseReportTime(value: string | null | undefined): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Keep digits; a bare 10-digit Indian mobile gets the 91 prefix. */
export function normalizeOwnerPhone(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return null;
}

interface BuiltReport {
  type: OwnerReportType;
  campaignName: string;
  params: string[];
  pdf: Buffer;
  filename: string;
}

export interface OwnerReportResult {
  type: OwnerReportType;
  phone: string;
  ok: boolean;
  error?: string;
}

@Injectable()
export class OwnerReportService {
  private readonly logger = new Logger(OwnerReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly pdf: RecoveryReportPdfService,
    private readonly aisensy: AisensyService,
    private readonly storage: StorageService,
    private readonly tenantKeys: TenantKeysService,
  ) {}

  campaignFor(type: OwnerReportType): string {
    const c = CAMPAIGNS[type];
    return process.env[c.env] || c.fallback;
  }

  // ─── Admin settings ────────────────────────────────────────────────────────

  async getSettings(businessId: string) {
    const b = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        owner_report_enabled: true,
        owner_report_phones: true,
        owner_report_time: true,
        owner_report_types: true,
        owner_report_last_sent_on: true,
        owner_report_last_status: true,
      },
    });
    if (!b) throw new NotFoundException('Business not found');
    return {
      enabled: b.owner_report_enabled,
      phones: b.owner_report_phones,
      time: b.owner_report_time,
      types: b.owner_report_types,
      last_sent_on: b.owner_report_last_sent_on,
      last_status: b.owner_report_last_status,
      campaigns: Object.fromEntries(OWNER_REPORT_TYPES.map((t) => [t, this.campaignFor(t)])),
    };
  }

  async updateSettings(
    businessId: string,
    input: { enabled?: boolean; phones?: string[]; time?: string; types?: string[] },
  ) {
    const data: Record<string, unknown> = {};

    if (input.phones !== undefined) {
      const phones: string[] = [];
      for (const raw of input.phones) {
        if (!String(raw ?? '').trim()) continue;
        const p = normalizeOwnerPhone(raw);
        if (!p) throw new BadRequestException(`"${raw}" is not a valid WhatsApp number`);
        if (!phones.includes(p)) phones.push(p);
      }
      if (phones.length > 5) throw new BadRequestException('At most 5 owner numbers');
      data.owner_report_phones = phones;
    }
    if (input.time !== undefined) {
      if (parseReportTime(input.time) === null) {
        throw new BadRequestException('Time must be HH:MM in 24-hour IST, e.g. 22:00');
      }
      data.owner_report_time = input.time.trim();
    }
    if (input.types !== undefined) {
      const types = OWNER_REPORT_TYPES.filter((t) => input.types!.includes(t));
      if (types.length === 0) throw new BadRequestException('Pick at least one report');
      data.owner_report_types = types;
    }
    if (input.enabled !== undefined) data.owner_report_enabled = input.enabled;

    const current = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { owner_report_phones: true },
    });
    if (!current) throw new NotFoundException('Business not found');
    const phonesAfter = (data.owner_report_phones as string[] | undefined) ?? current.owner_report_phones;
    if (input.enabled === true && phonesAfter.length === 0) {
      throw new BadRequestException('Add at least one owner number before switching reports on');
    }

    await this.prisma.business.update({ where: { id: businessId }, data });
    return this.getSettings(businessId);
  }

  // ─── Building + sending ────────────────────────────────────────────────────

  private async build(businessId: string, businessName: string, type: OwnerReportType, date: string): Promise<BuiltReport> {
    const campaignName = this.campaignFor(type);
    const filename = `${CAMPAIGNS[type].file}_${date}.pdf`;

    if (type === 'POSITIVE' || type === 'NEGATIVE') {
      const report = await this.reports.getRecoveryReport(businessId);
      const positive = type === 'POSITIVE';
      const entries = positive ? report.positive : report.negative;
      const pdf = await this.pdf.generate({
        type: positive ? 'positive' : 'negative',
        businessName,
        entries,
        breakdown: positive ? undefined : report.summary.negative_breakdown,
      });
      const count = positive ? report.summary.positive_count : report.summary.negative_count;
      const amount = positive ? report.summary.positive_amount : report.summary.negative_amount;
      const params = [cleanParam(businessName, 120), date, String(count), inr(amount)];
      if (!positive) {
        const reasons = report.summary.negative_breakdown
          .map((b) => `${b.category}: ${b.count}`)
          .join(' · ');
        params.push(cleanParam(reasons || 'None'));
      }
      return { type, campaignName, params, pdf, filename };
    }

    if (type === 'ESCALATION') {
      const entries = await this.reports.getEscalationReport(businessId);
      const pdf = await this.pdf.generateEscalation({ businessName, entries });
      const amount = entries.reduce((s, e) => s + e.total_due, 0);
      return {
        type,
        campaignName,
        params: [cleanParam(businessName, 120), date, String(entries.length), inr(amount)],
        pdf,
        filename,
      };
    }

    const data = await this.reports.getSegmentOverview(businessId);
    const pdf = await this.pdf.generateOverview({ businessName, data });
    const perSegment = data.segments
      .filter((s) => s.count > 0)
      .map((s) => `${s.segment}: ${s.count} (₹${inr(s.amount)})`)
      .join(' · ');
    return {
      type,
      campaignName,
      params: [
        cleanParam(businessName, 120),
        date,
        String(data.total_customers),
        inr(data.total_outstanding),
        cleanParam(perSegment || 'No active outstanding'),
      ],
      pdf,
      filename,
    };
  }

  /**
   * Build every selected report once and send it to every owner number.
   * One failed report or number never stops the rest. `types`/`phones`
   * default to the business settings (the "send test now" button may pass
   * its own).
   */
  async sendForBusiness(
    businessId: string,
    opts: { types?: OwnerReportType[]; phones?: string[] } = {},
  ): Promise<OwnerReportResult[]> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { name: true, owner_report_phones: true, owner_report_types: true },
    });
    if (!business) throw new NotFoundException('Business not found');

    const phones = opts.phones ?? business.owner_report_phones;
    const types = opts.types ?? OWNER_REPORT_TYPES.filter((t) => business.owner_report_types.includes(t));
    if (phones.length === 0) throw new BadRequestException('No owner number saved for this business');
    if (types.length === 0) throw new BadRequestException('No reports selected for this business');

    const apiKey = await this.tenantKeys.requireAisensyKey(businessId);
    const { displayDate } = istNow();
    const results: OwnerReportResult[] = [];

    for (const type of types) {
      let built: BuiltReport;
      let pdfUrl: string;
      try {
        built = await this.build(businessId, business.name, type, displayDate);
        pdfUrl = await this.storage.uploadStatementPdf(businessId, built.pdf, PDF_LINK_SECONDS);
      } catch (err: any) {
        const error = `Could not prepare ${CAMPAIGNS[type].label}: ${err?.message || err}`;
        this.logger.error(`${business.name}: ${error}`);
        for (const phone of phones) results.push({ type, phone, ok: false, error });
        continue;
      }

      for (const phone of phones) {
        try {
          await this.aisensy.sendWithDocument({
            campaignName: built.campaignName,
            destinationPhone: phone,
            userName: `${business.name} Owner`,
            templateParams: built.params,
            pdfUrl,
            pdfFilename: built.filename,
            apiKeyOverride: apiKey,
          });
          results.push({ type, phone, ok: true });
        } catch (err: any) {
          results.push({ type, phone, ok: false, error: err?.message || String(err) });
        }
      }
    }

    const sent = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    const status =
      `${new Date().toISOString()} · sent ${sent}/${results.length}` +
      (failed.length ? ` · failed: ${failed.map((f) => `${f.type}→${f.phone}: ${f.error}`).join(' | ').slice(0, 600)}` : '');
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        owner_report_last_status: status,
        ...(sent > 0 ? { owner_report_messages_sent: { increment: sent } } : {}),
      },
    });
    this.logger.log(`Owner reports ${business.name}: ${status}`);
    return results;
  }

  /**
   * Scheduler entry point. A business is due when its time has passed today
   * (IST) within a 2-hour catch-up window and today has not been claimed yet.
   * The claim is an atomic conditional update, so two instances or a retry
   * can never send the same night twice.
   */
  async runDue(now = new Date()) {
    const { isoDate, minutes } = istNow(now);
    const businesses = await this.prisma.business.findMany({
      where: { status: 'ACTIVE', owner_report_enabled: true },
      select: { id: true, name: true, owner_report_time: true, owner_report_last_sent_on: true },
    });

    let ran = 0;
    for (const b of businesses) {
      const at = parseReportTime(b.owner_report_time);
      if (at === null || minutes < at || minutes >= at + 120) continue;
      if (b.owner_report_last_sent_on === isoDate) continue;

      const claim = await this.prisma.business.updateMany({
        where: {
          id: b.id,
          OR: [{ owner_report_last_sent_on: null }, { owner_report_last_sent_on: { not: isoDate } }],
        },
        data: { owner_report_last_sent_on: isoDate },
      });
      if (claim.count === 0) continue;

      try {
        await this.sendForBusiness(b.id);
        ran++;
      } catch (err: any) {
        this.logger.error(`Owner reports ${b.name} failed: ${err?.message || err}`);
        await this.prisma.business
          .update({
            where: { id: b.id },
            data: { owner_report_last_status: `${new Date().toISOString()} · failed: ${String(err?.message || err).slice(0, 400)}` },
          })
          .catch(() => {});
      }
    }
    return { date: isoDate, businesses: ran };
  }
}
