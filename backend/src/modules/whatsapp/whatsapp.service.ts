import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { StatementPdfService, StatementInvoice } from './statement-pdf.service';
import {
  AisensyService,
  isProviderFailure,
  describeProviderFailure,
  PDC_REMINDER_CAMPAIGN_ENV,
  PDC_REMINDER_CAMPAIGN_FALLBACK,
} from './aisensy.service';
import { StorageService } from '../storage/storage.service';
import { TenantKeysService } from '../billing/tenant-keys.service';
import { BillingNotificationService } from '../billing/billing-notification.service';
import { CreditsService } from '../billing/credits.service';
import {
  getSegment,
  parseSegmentRules,
  parseVipRule,
  applyVipRule,
  NO_FOLLOWUP_SEGMENT,
} from '../../common/utils/segment.util';
import {
  EXTRA_NUMBER_GAP_MS,
  contactNumbers,
  dedupeByPhone,
  phoneKey,
} from '../../common/utils/contact-cadence.util';
import { isPdcCooldownActive, pdcCooldownMessage } from '../../common/utils/pdc-cooldown.util';

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(
    private prisma: PrismaService,
    private statementPdf: StatementPdfService,
    private aisensy: AisensyService,
    private storage: StorageService,
    private tenantKeys: TenantKeysService,
    private billingNotifications: BillingNotificationService,
    private credits: CreditsService,
    @InjectQueue('whatsapp-statements') private statementQueue: Queue,
  ) {}

  async getLogs(businessId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.whatsAppLog.findMany({
        where: { business_id: businessId }, skip, take: limit,
        orderBy: { created_at: 'desc' },
        include: { customer: { select: { id: true, customer_name: true } } },
      }),
      this.prisma.whatsAppLog.count({ where: { business_id: businessId } }),
    ]);
    return { data, total, page, limit };
  }

  async createLog(businessId: string, dto: any) {
    return this.prisma.whatsAppLog.create({
      data: { business_id: businessId, ...dto },
    });
  }

  /**
   * Send the outstanding-statement PDF to a real customer over WhatsApp.
   * Segment is always recalculated from the invoices via segment.util —
   * never trusted from the caller. Logged to WhatsAppLog either way.
   */
  async sendStatementToCustomer(
    businessId: string,
    customerId: string,
    overridePhone?: string,
    // Which rung of the scheduled-send retry ladder this is (1 = first try);
    // toPhone = one of the party's own numbers (a fan-out send), which unlike
    // overridePhone still respects the PDC cooldown.
    opts?: { attempt?: number; toPhone?: string },
  ) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, business_id: businessId },
      include: {
        business: {
          select: {
            name: true,
            segment_rules: true,
            whatsapp_segment_rules: true,
            vip_rule: true,
            statement_address: true,
            statement_email: true,
            billing_email: true,
          },
        },
        invoices: {
          where: { due_amount: { gt: 0 }, status: { not: 'PAID' } },
          orderBy: { invoice_date: 'asc' },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');
    // overridePhone is used by the inbound flow when the customer replies with
    // a different WhatsApp number than the one on their party record.
    const destinationPhone = overridePhone ?? opts?.toPhone ?? customer.phone;
    if (!destinationPhone) throw new BadRequestException('Customer has no phone number');
    if (customer.invoices.length === 0)
      throw new BadRequestException('Customer has no outstanding invoices');

    // Prepaid credits: checked before the PDF is built (credit-billed only)
    await this.credits.assertCanSendWhatsapp(businessId);

    // PDC cooldown: a party whose cheque just cleared is not messaged again
    // while the payment settles. An inbound reply (overridePhone) is exempt —
    // the party asked us for the statement, so sending it is not chasing.
    if (!overridePhone) {
      const outstanding = await this.prisma.outstanding.findFirst({
        where: { business_id: businessId, customer_id: customerId },
        select: { pdc_cooldown_until: true },
      });
      if (isPdcCooldownActive(outstanding?.pdc_cooldown_until)) {
        throw new BadRequestException(
          pdcCooldownMessage(customer.customer_name, outstanding!.pdc_cooldown_until!),
        );
      }
    }

    // WhatsApp uses its own segmentation so the manual statement matches what
    // the automatic run would send: the customer's WhatsApp override, else the
    // customer's call override, else the business WhatsApp ranges, else calls.
    const rules = parseSegmentRules(
      (customer as any).whatsapp_custom_schedule
        ?? customer.custom_schedule
        ?? (customer.business as any).whatsapp_segment_rules
        ?? customer.business.segment_rules,
    );

    const invoices: StatementInvoice[] = customer.invoices.map((inv) => {
      const rowSegment = getSegment(inv.days_overdue, inv.due_amount, rules);
      return {
        billNo: inv.invoice_number,
        billDate: formatIndianDate(inv.invoice_date),
        billAmount: inv.amount || inv.due_amount,
        dueAmount: inv.due_amount,
        daysOverdue: inv.days_overdue,
        // "No Follow-up" is an internal contact policy, not a bill state:
        // a fresh bill on the statement simply reads "New"
        status: rowSegment === NO_FOLLOWUP_SEGMENT ? 'New' : rowSegment,
      };
    });

    const totalDue = invoices.reduce((s, i) => s + i.dueAmount, 0);
    const maxDays = Math.max(...invoices.map((i) => i.daysOverdue));
    // VIPs inside the business's VIP range use its chosen template/colour.
    // An explicit per-customer custom schedule outranks the VIP rule.
    const segment = applyVipRule(
      getSegment(maxDays, totalDue, rules),
      customer.is_vip,
      maxDays,
      ((customer as any).whatsapp_custom_schedule || customer.custom_schedule)
        ? null
        : parseVipRule(customer.business.vip_rule),
    );

    // The No Follow-up range receives NOTHING: not even manual messages
    if (segment === NO_FOLLOWUP_SEGMENT) {
      throw new BadRequestException(
        `${customer.customer_name} is in the "${NO_FOLLOWUP_SEGMENT}" range (${maxDays} days overdue): no calls or messages are sent to this segment.`,
      );
    }
    const agentName = customer.invoices.find((i) => i.sales_agent)?.sales_agent ?? undefined;

    const pdfBuffer = await this.statementPdf.generate({
      partyName: customer.customer_name,
      city: customer.city ?? undefined,
      agentName,
      segment,
      invoices,
      business: {
        name: customer.business.name,
        addressLine1: customer.business.statement_address?.split('\n')[0],
        addressLine2: customer.business.statement_address?.split('\n').slice(1).join(' '),
        email: customer.business.statement_email || customer.business.billing_email || undefined,
      },
    });

    const pdfUrl = await this.storage.uploadStatementPdf(
      `${businessId}/${customerId}`,
      pdfBuffer,
    );

    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const pdfFilename = `${customer.customer_name}_Statement_${dd}-${mm}-${now.getFullYear()}.pdf`;

    const logMessage = `Statement PDF (${segment}): Rs.${totalDue.toLocaleString('en-IN')} across ${invoices.length} invoice(s)`;

    const tenantAisensyKey = await this.tenantKeys.requireAisensyKey(businessId);

    try {
      await this.aisensy.sendStatement({
        segment,
        destinationPhone,
        partyName: customer.customer_name,
        totalDue,
        invoiceCount: invoices.length,
        pdfUrl,
        pdfFilename,
        apiKeyOverride: tenantAisensyKey,
      });
    } catch (err: any) {
      // Record WHY it failed so the dashboard can show it, and hand the log id
      // back to the caller (the queue worker) so a retry can update this row.
      const failureReason = isProviderFailure(err)
        ? describeProviderFailure(err)
        : (err?.message ?? 'Unknown error');
      const failedLog = await this.prisma.whatsAppLog.create({
        data: {
          business_id: businessId,
          customer_id: customerId,
          message: logMessage,
          delivery_status: 'FAILED',
          failure_reason: failureReason,
          attempt: opts?.attempt ?? 1,
        },
      });
      (err as any).whatsappLogId = failedLog.id;
      // Balance/plan failures raise an AISENSY_LOW billing alert (deep link
      // to the AiSensy dashboard); ordinary delivery failures are ignored.
      await this.billingNotifications
        .flagAisensyFailureIfBalance(businessId, err?.message || String(err))
        .catch(() => {});
      throw err;
    }

    const sentLog = await this.prisma.whatsAppLog.create({
      data: {
        business_id: businessId,
        customer_id: customerId,
        message: logMessage,
        delivery_status: 'SENT',
      },
    });
    await this.credits
      .chargeWhatsapp(businessId, sentLog.id, `WhatsApp statement to ${customer.customer_name}`)
      .catch((err) => this.logger.error(`WhatsApp credit charge failed (${sentLog.id}): ${err?.message}`));

    return {
      success: true,
      segment,
      totalDue,
      invoiceCount: invoices.length,
      message: `WhatsApp statement sent to ${customer.customer_name}`,
    };
  }

  /**
   * Manual "send statement" for one party: the primary number now, and each of
   * the party's other distinct numbers queued EXTRA_NUMBER_GAP_MS apart.
   */
  async sendStatementToAllNumbers(businessId: string, customerId: string) {
    const result = await this.sendStatementToCustomer(businessId, customerId);
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, business_id: businessId },
      select: { customer_name: true, phone: true, alt_phones: true },
    });
    const extra = contactNumbers(customer?.phone, customer?.alt_phones).slice(1);
    if (customer && extra.length) {
      await this.statementQueue.addBulk(
        extra.map((phone, i) => ({
          name: 'send-statement',
          data: { businessId, customerId, customerName: customer.customer_name, phone },
          opts: { delay: (i + 1) * EXTRA_NUMBER_GAP_MS },
        })),
      );
    }
    return {
      ...result,
      extra_numbers_queued: extra.length,
      message: extra.length
        ? `${result.message}; ${extra.length} more number(s) queued, ${EXTRA_NUMBER_GAP_MS / 60000} min apart`
        : result.message,
    };
  }

  /**
   * Send the human-agent handoff briefing on WhatsApp when a call is being
   * transferred to a person. Uses the tenant AiSensy key and the configurable
   * handoff campaign template (AISENSY_CAMPAIGN_AGENT_HANDOFF, one {{1}} body
   * variable). Best-effort: a missing template or key must never break the
   * live transfer, so callers should catch/ignore failures.
   */
  async sendAgentHandoff(businessId: string, toPhone: string, briefing: string): Promise<void> {
    const campaignName =
      process.env.AISENSY_CAMPAIGN_AGENT_HANDOFF || 'agent_handoff_v1';
    const tenantAisensyKey = await this.tenantKeys.requireAisensyKey(businessId);
    await this.aisensy.sendText({
      campaignName,
      destinationPhone: toPhone,
      userName: 'Recovery Agent',
      templateParams: [briefing],
      apiKeyOverride: tenantAisensyKey,
    });
  }

  /**
   * "Your cheque is due in two days" reminder.
   *
   * Deliberately NOT a chasing message: the party already gave the cheque, so
   * this only asks them to keep the account funded before it is banked. That is
   * why it ignores the segment, the WhatsApp cadence and the PDC cooldown — the
   * cheque date is a hard date, and a reminder that arrives late is useless.
   *
   * Template variables ({{1}}…{{6}}): party, business name, cheque no, cheque
   * date, amount, presentation date. The order follows the order the variables
   * appear in the approved body, which Meta requires to be ascending; {{4}} and
   * {{6}} are both the cheque date because the body names it twice ("dated …",
   * "presented on date …"). Logged to WhatsAppLog either way, for Activity.
   */
  async sendPdcChequeReminder(params: {
    businessId: string;
    businessName: string;
    customerId: string;
    toPhone: string;
    partyName: string;
    chequeNo: string;
    chequeDate: Date;
    amount: number;
  }): Promise<void> {
    // Prepaid credits: no WhatsApp credits, no message
    await this.credits.assertCanSendWhatsapp(params.businessId);

    const campaignName =
      process.env[PDC_REMINDER_CAMPAIGN_ENV] || PDC_REMINDER_CAMPAIGN_FALLBACK;
    const apiKeyOverride = await this.tenantKeys.requireAisensyKey(params.businessId);

    const amountText = params.amount.toLocaleString('en-IN', { maximumFractionDigits: 0 });
    const dateText = formatIndianDate(params.chequeDate);
    const logMessage =
      `PDC reminder: cheque ${params.chequeNo} dated ${dateText} for Rs.${amountText} is due in 2 days`;

    try {
      await this.aisensy.sendText({
        campaignName,
        destinationPhone: params.toPhone,
        userName: params.partyName,
        templateParams: [
          params.partyName,
          params.businessName,
          params.chequeNo,
          dateText,
          amountText,
          dateText,
        ],
        apiKeyOverride,
      });
    } catch (err: any) {
      await this.prisma.whatsAppLog.create({
        data: {
          business_id: params.businessId,
          customer_id: params.customerId,
          message: logMessage,
          delivery_status: 'FAILED',
          failure_reason: isProviderFailure(err)
            ? describeProviderFailure(err)
            : (err?.message ?? 'Unknown error'),
        },
      });
      await this.billingNotifications
        .flagAisensyFailureIfBalance(params.businessId, err?.message || String(err))
        .catch(() => {});
      throw err;
    }

    const sentLog = await this.prisma.whatsAppLog.create({
      data: {
        business_id: params.businessId,
        customer_id: params.customerId,
        message: logMessage,
        delivery_status: 'SENT',
      },
    });
    await this.credits
      .chargeWhatsapp(params.businessId, sentLog.id, `PDC reminder to ${params.partyName}`)
      .catch((err) => this.logger.error(`WhatsApp credit charge failed (${sentLog.id}): ${err?.message}`));
  }

  // ─── Bulk: statement PDFs to every eligible customer in a segment ──────────
  // Sends are queued, not sent inline: PDF + AiSensy takes seconds per customer,
  // so a big segment would hold the HTTP request open for many minutes. The
  // whatsapp-statements worker drains the queue in the background; per-customer
  // failures are logged there (and in WhatsAppLog) without stopping the run.
  async sendSegmentStatements(businessId: string, segment: string, vipOnly = false) {
    // The No Follow-up range receives no contact at all
    if (segment === NO_FOLLOWUP_SEGMENT) {
      throw new BadRequestException(
        `"${NO_FOLLOWUP_SEGMENT}" customers are never called or messaged.`,
      );
    }
    // Prepaid credits: refuse the whole run up front when none are left (each
    // message is checked again as it is sent)
    await this.credits.assertCanSendWhatsapp(businessId);

    // VIP protection: VIPs NEVER receive bulk messages unless explicitly
    // targeted (vipOnly toggle, or the special "VIP" segment = all VIPs).
    const isVipSegment = segment === 'VIP';
    const outstandings = await this.prisma.outstanding.findMany({
      where: {
        business_id: businessId,
        status: 'ACTIVE',
        ...(isVipSegment ? {} : { segment }),
        customer: { is_vip: isVipSegment || vipOnly },
        // Parties still settling a cleared cheque are excluded up front.
        OR: [{ pdc_cooldown_until: null }, { pdc_cooldown_until: { lte: new Date() } }],
      },
      include: { customer: { select: { id: true, customer_name: true, phone: true, alt_phones: true } } },
    });

    const withPhone = outstandings.filter((o) => o.customer?.phone);
    const noPhone = outstandings.length - withPhone.length;

    // One message per physical handset: parties sharing a number would
    // otherwise each trigger a send, which reads as spam to the recipient and
    // costs the tenant's WhatsApp quality rating.
    const { unique: eligible, duplicates } = dedupeByPhone(withPhone, (o) => o.customer?.phone);

    // Every distinct number of each party gets the statement, the extra ones
    // EXTRA_NUMBER_GAP_MS apart; a number already used by another party in
    // this run is skipped (one message per handset).
    const used = new Set(eligible.map((o) => phoneKey(o.customer.phone!)));
    const jobs = eligible.flatMap((o) => {
      const extra = contactNumbers(o.customer.phone, o.customer.alt_phones)
        .slice(1)
        .filter((n) => !used.has(phoneKey(n)) && used.add(phoneKey(n)));
      const base = { businessId, customerId: o.customer.id, customerName: o.customer.customer_name };
      return [
        { name: 'send-statement', data: base },
        ...extra.map((phone, i) => ({
          name: 'send-statement',
          data: { ...base, phone },
          opts: { delay: (i + 1) * EXTRA_NUMBER_GAP_MS },
        })),
      ];
    });
    await this.statementQueue.addBulk(jobs);
    const extraCount = jobs.length - eligible.length;

    return {
      success: true,
      segment,
      queued: eligible.length,
      extra_numbers_queued: extraCount,
      no_phone: noPhone,
      shared_number: duplicates.length,
      skipped: duplicates.map((o) => ({
        customer: o.customer.customer_name,
        reason: 'Another party in this batch shares the same phone number',
      })),
      message: `${eligible.length} statement(s) queued for ${vipOnly ? 'VIP ' : ''}${segment}: sending in the background${extraCount ? `; ${extraCount} to parties' other numbers, ${EXTRA_NUMBER_GAP_MS / 60000} min apart` : ''}${noPhone ? `; ${noPhone} customer(s) have no phone number` : ''}${duplicates.length ? `; ${duplicates.length} skipped as duplicate number(s)` : ''}`,
    };
  }

  /**
   * Handle an inbound WhatsApp message forwarded by AiSensy.
   *
   * Two cases we care about:
   *  1. A customer whose party-record phone IS on WhatsApp messages us
   *     ("bhej do") → send them their statement to the same number.
   *  2. Stage-3 of the on-call flow: the customer's business number is NOT on
   *     WhatsApp, so on the call they were told to reply from their real
   *     WhatsApp number with (optionally) the number to use. Their reply comes
   *     from an unknown WA number; we match it to the most recent call where
   *     `whatsapp_requested` is still unfulfilled and send there.
   *
   * Single AiSensy account = single business, so we resolve the business from
   * the matched customer / pending call rather than from the payload.
   */
  async handleInbound(payload: any, businessId?: string) {
    const senderRaw =
      payload?.senderMobile ?? payload?.sender ?? payload?.mobile ??
      payload?.from ?? payload?.waId ?? payload?.wa_id ?? '';
    const text: string =
      payload?.message ?? payload?.text ?? payload?.messageBody ??
      payload?.body ?? payload?.button?.text ?? '';

    const sender = normalizeDigits(senderRaw);
    if (!sender) {
      this.logger.warn(`Inbound WhatsApp with no sender: ${JSON.stringify(payload).slice(0, 300)}`);
      return { handled: false, reason: 'no sender' };
    }

    // A reply from a business owner's report number (nightly owner reports) is
    // not a customer reply: never match it to a pending call or a customer.
    const last10 = sender.slice(-10);
    const ownerNumber = await this.prisma.business.findFirst({
      where: { owner_report_phones: { hasSome: [`91${last10}`, last10, sender] } },
      select: { id: true },
    });
    if (ownerNumber) {
      return { handled: false, reason: 'owner report number' };
    }

    // A 10-digit number inside the message = "send it to this number instead"
    const providedNumber = extractIndianMobile(text);

    // Case 2 first: a pending on-call request (matched by recency, not sender,
    // because the sender's WA number won't be on file).
    const pendingCall = await this.prisma.callLog.findFirst({
      where: {
        ...(businessId ? { business_id: businessId } : {}),
        whatsapp_requested: true,
        whatsapp_fulfilled: false,
        created_at: { gte: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) },
      },
      orderBy: { created_at: 'desc' },
      select: { id: true, business_id: true, customer_id: true },
    });

    // Case 1: the sender IS a known customer (their WA number is on file)
    const senderCustomer = await this.prisma.customer.findFirst({
      where: {
        ...(businessId ? { business_id: businessId } : {}),
        phone: { endsWith: sender.slice(-10) },
      },
      select: { id: true, business_id: true },
    });

    const target = pendingCall ?? (senderCustomer
      ? { id: null as string | null, business_id: senderCustomer.business_id, customer_id: senderCustomer.id }
      : null);

    if (!target) {
      this.logger.log(`Inbound WhatsApp from ${sender}: no matching customer or pending request; ignored`);
      return { handled: false, reason: 'no match' };
    }

    const destination = providedNumber ?? sender;

    try {
      await this.sendStatementToCustomer(target.business_id, target.customer_id, destination);
      // Persist the working WhatsApp number so future sends reach them directly
      await this.prisma.customer.update({
        where: { id: target.customer_id },
        data: { phone: destination.length === 10 ? `+91${destination}` : `+${destination}` },
      });
      if (pendingCall) {
        await this.prisma.callLog.update({
          where: { id: pendingCall.id },
          data: { whatsapp_fulfilled: true },
        });
      }
      this.logger.log(`Inbound WhatsApp → statement sent to ${destination} for customer ${target.customer_id}`);
      return { handled: true, destination };
    } catch (err: any) {
      this.logger.error(`Inbound WhatsApp send failed: ${err?.message || err}`);
      return { handled: false, reason: err?.message };
    }
  }
}

// Keep only digits; strip +, spaces, country prefixes handled by caller
function normalizeDigits(raw: string | number): string {
  return String(raw ?? '').replace(/\D/g, '');
}

// Find a 10-digit Indian mobile inside free text (ignores the 91 prefix)
function extractIndianMobile(text: string): string | null {
  if (!text) return null;
  const m = text.replace(/\D/g, ' ').match(/(?:91)?([6-9]\d{9})/);
  return m ? m[1] : null;
}

function formatIndianDate(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getFullYear()}`;
}
