import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantKeysService } from './tenant-keys.service';
import { isAllowedCouponPercent, planAmountPaise, planFromAmount } from './billing-math.util';
import { nextPeriodEnd } from './plan-status.util';
import { BillingInvoiceService } from './billing-invoice.service';
import { isPlatformOwner } from '../../common/constants/platform-owner';
import { SEGMENT_STYLES, VALID_STYLE_SLUGS, DEFAULT_STYLE } from '../demo/segment-styles';
import { CreditsService } from './credits.service';
import { isCreditKind, isModelTier } from './credit-packs.util';

export interface UpsertTenantDto {
  name?: string;
  allowedEmails?: string[];
  bolnaApiKey?: string;
  bolnaAgentId?: string;
  bolnaFromNumber?: string;
  aisensyApiKey?: string;
  // Backup caller IDs, in order; the primary stays bolnaFromNumber
  backupFromNumbers?: string[];
  vobizAuthId?: string;
  vobizAuthToken?: string;
  lowBalanceThresholdUsd?: number;
  billingEmail?: string;
  gstin?: string;
  handoffNumber?: string;
  city?: string;
  // Statement PDF identity: address (one line per printed line) and email
  statementAddress?: string;
  statementEmail?: string;
  // AI model this tenant dials with ("A" | "B" | "C") and the agent ids of
  // models B and C on the tenant's Bolna account (empty string clears)
  callModelTier?: string;
  // Prepaid credits on/off for this tenant
  creditBilling?: boolean;
}

export interface UpdateModelTierDto {
  label?: string;
  description?: string;
  demoAgentId?: string;
  active?: boolean;
}

export interface UpsertDemoAgentDto {
  name?: string;
  description?: string;
  bolnaAgentId?: string;
  scriptStyle?: string;
  voiceLabel?: string;
  active?: boolean;
  isDefault?: boolean;
  sortOrder?: number;
}

const TENANT_NOTE_PREFIX = 'tenant:';

/**
 * Admin operations across all tenants. API keys are write-only here: reads
 * only ever expose last-4 previews via TenantKeysService.keyPreviews().
 *
 * Allowed emails live in the flat allowed_emails table; the association to a
 * tenant is kept in its note column as "tenant:<businessId>". "Link users"
 * re-points already-signed-up User rows (auto-onboarding gives each fresh
 * signup its own empty business) to this tenant.
 */
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private prisma: PrismaService,
    private tenantKeys: TenantKeysService,
    private credits: CreditsService,
    private invoices: BillingInvoiceService,
  ) {}

  // ─── Tenants ────────────────────────────────────────────────────────────────

  async listTenants() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const monthFrom = new Date(
      Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 60 * 60 * 1000,
    );

    const businesses = await this.prisma.business.findMany({
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        name: true,
        status: true,
        onboarding_status: true,
        test_call_passed: true,
        low_balance_threshold_usd: true,
        bolna_api_key: true,
        aisensy_api_key: true,
        trial_ends_at: true,
        created_at: true,
        billing_subscriptions: {
          select: { status: true, next_debit_date: true, mandate_type: true },
        },
        // Owner email identifies a self-registered account; the mobile is what
        // the team actually calls a new lead on.
        users: {
          where: { role: 'BUSINESS_OWNER' },
          orderBy: { created_at: 'asc' },
          take: 1,
          select: { email: true, phone: true },
        },
        // Any captured online payment = they paid through the site themselves
        billing_payments: {
          where: { status: 'PAID', type: { in: ['ONBOARDING', 'TRIAL'] } },
          orderBy: { paid_at: 'asc' },
          take: 1,
          select: { paid_at: true, type: true },
        },
        _count: { select: { customers: true } },
      },
    });

    // "New" = created or first paid within the last 14 days: surfaces
    // freshly self-registered tenants at a glance for the operator.
    const NEW_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
    const now = Date.now();

    const results = [] as any[];
    for (const b of businesses) {
      const [snapshot, callsThisMonth, campaigns, openBanners] = await Promise.all([
        this.prisma.usageSnapshot.findFirst({
          where: { business_id: b.id, source: 'BOLNA' },
          orderBy: { captured_at: 'desc' },
          select: { balance: true, captured_at: true },
        }),
        this.prisma.callLog.count({
          where: { business_id: b.id, created_at: { gte: monthFrom } },
        }),
        this.prisma.campaign.groupBy({
          by: ['status'],
          where: { business_id: b.id },
          _count: true,
        }),
        this.prisma.billingNotification.count({
          where: { business_id: b.id, resolved_at: null },
        }),
      ]);

      const sub = b.billing_subscriptions[0] ?? null;
      const paidOnline = b.billing_payments[0] ?? null;
      const paidAtMs = paidOnline?.paid_at ? new Date(paidOnline.paid_at).getTime() : null;
      const isNew =
        now - new Date(b.created_at).getTime() < NEW_WINDOW_MS ||
        (paidAtMs !== null && now - paidAtMs < NEW_WINDOW_MS);
      results.push({
        id: b.id,
        name: b.name,
        owner_email: b.users[0]?.email ?? null,
        owner_phone: b.users[0]?.phone ?? null,
        paid_online: !!paidOnline,
        paid_online_type: paidOnline?.type ?? null,
        is_new: isNew,
        status: b.status,
        onboarding_status: b.onboarding_status,
        trial_active: !!b.trial_ends_at && b.trial_ends_at > new Date(),
        trial_ends_at: b.trial_ends_at,
        test_call_passed: b.test_call_passed,
        bolna_connected: !!b.bolna_api_key,
        aisensy_connected: !!b.aisensy_api_key,
        bolna_balance_usd: snapshot?.balance ?? null,
        bolna_balance_at: snapshot?.captured_at ?? null,
        low_balance_threshold_usd: b.low_balance_threshold_usd,
        mandate_status: sub?.status ?? null,
        next_debit_date: sub?.next_debit_date ?? null,
        calls_this_month: callsThisMonth,
        customers: b._count.customers,
        campaigns_active: campaigns
          .filter((c) => ['RUNNING', 'SCHEDULED'].includes(c.status as string))
          .reduce((s, c) => s + (c._count as number), 0),
        campaigns_paused: sub?.status === 'HALTED',
        open_alerts: openBanners,
        created_at: b.created_at,
      });
    }
    return results;
  }

  async getTenant(id: string) {
    const business = await this.prisma.business.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        onboarding_status: true,
        test_call_passed: true,
        low_balance_threshold_usd: true,
        billing_email: true,
        gstin: true,
        handoff_number: true,
        city: true,
        statement_address: true,
        statement_email: true,
        bolna_api_key: true,
        bolna_agent_id: true,
        bolna_from_number: true,
        aisensy_api_key: true,
        trial_ends_at: true,
        created_at: true,
        call_model_tier: true,
        credit_billing: true,
        billing_subscriptions: true,
        users: { select: { email: true, phone: true, role: true, status: true } },
      },
    });
    if (!business) throw new NotFoundException('Tenant not found');

    const [previews, allowedEmails, onboardingPayment, trialPayment] = await Promise.all([
      this.tenantKeys.keyPreviews(id),
      this.prisma.allowedEmail.findMany({
        where: { note: { startsWith: `${TENANT_NOTE_PREFIX}${id}` } },
        select: { email: true, created_at: true },
      }),
      this.prisma.billingPayment.findFirst({
        where: { business_id: id, type: 'ONBOARDING', status: 'PAID' },
      }),
      this.prisma.billingPayment.findFirst({
        where: { business_id: id, type: 'TRIAL', status: 'PAID' },
        orderBy: { paid_at: 'desc' },
      }),
    ]);

    const { bolna_api_key, aisensy_api_key, bolna_agent_id, ...safe } = business;
    const trialActive = !!business.trial_ends_at && business.trial_ends_at > new Date();
    const credits = await this.credits.getAccount(id);

    // Internal/demo tenant: a platform-owner login is on it. Billing & payment
    // never apply to these, so the admin UI hides those sections.
    const isInternal = business.users.some((u) => isPlatformOwner(u.email));

    return {
      ...safe,
      is_internal: isInternal,
      credits: {
        call: Math.round(credits.call_credits * 100) / 100,
        whatsapp: Math.round(credits.whatsapp_credits * 100) / 100,
        autopay_enabled: credits.autopay_enabled,
        autopay_status: credits.autopay_status,
      },
      keys: previews,
      allowed_emails: allowedEmails,
      checklist: {
        bolna_connected: !!bolna_api_key,
        aisensy_connected: !!aisensy_api_key,
        onboarding_paid: !!onboardingPayment,
        // Which plan the money actually came in on, so the admin sees "Full
        // onboarding" vs "10-day trial" instead of a bare unticked row.
        trial_paid: !!trialPayment,
        trial_active: trialActive,
        trial_ends_at: business.trial_ends_at,
        plan_paid: onboardingPayment
          ? 'ONBOARDING'
          : trialPayment || trialActive
            ? 'TRIAL'
            : null,
        // MONTHLY / YEARLY for new first payments; LEGACY for the old
        // onboarding-with-setup-fee payments
        paid_plan: onboardingPayment
          ? onboardingPayment.setup_component > 0
            ? 'LEGACY'
            : planFromAmount(onboardingPayment.base_amount)
          : null,
        test_call_passed: business.test_call_passed,
      },
    };
  }

  /** Model B / C can be switched on only once its Bolna agent id is saved. */
  private async assertModelReady(id: string, tier: 'B' | 'C') {
    const row = await this.prisma.businessModelKeys.findUnique({
      where: { business_id_tier: { business_id: id, tier } },
      select: { bolna_agent_id: true },
    });
    if (!row?.bolna_agent_id) {
      throw new BadRequestException(`Save the Model ${tier} Bolna agent id before switching to it`);
    }
  }

  /** Model B / C connection settings: same fields and rules as model A's. */
  async updateModelKeys(id: string, tier: string, dto: UpsertTenantDto) {
    if (tier !== 'B' && tier !== 'C') throw new BadRequestException('Model must be B or C');
    const existing = await this.prisma.business.findUnique({ where: { id }, select: { id: true } });
    if (!existing) throw new NotFoundException('Tenant not found');
    await this.tenantKeys.setKeys(
      id,
      {
        bolnaApiKey: dto.bolnaApiKey,
        bolnaAgentId: dto.bolnaAgentId,
        bolnaFromNumber: dto.bolnaFromNumber,
        aisensyApiKey: dto.aisensyApiKey,
        backupFromNumbers: dto.backupFromNumbers,
        vobizAuthId: dto.vobizAuthId,
        vobizAuthToken: dto.vobizAuthToken,
      },
      tier,
    );
    return this.getTenant(id);
  }

  async createTenant(dto: UpsertTenantDto) {
    if (!dto.name?.trim()) throw new BadRequestException('Business name is required');
    const business = await this.prisma.business.create({
      data: {
        name: dto.name.trim(),
        // New tenants are on prepaid credits; untick in the tenant page for a
        // legacy direct-billing customer
        credit_billing: true,
        billing_email: dto.billingEmail?.trim() || null,
        gstin: dto.gstin?.trim() || null,
        handoff_number: dto.handoffNumber?.trim() || null,
        city: dto.city?.trim() || null,
        statement_address: dto.statementAddress?.trim() || null,
        statement_email: dto.statementEmail?.trim() || null,
        ...(dto.lowBalanceThresholdUsd !== undefined
          ? { low_balance_threshold_usd: dto.lowBalanceThresholdUsd }
          : {}),
      },
    });

    if (
      dto.bolnaApiKey ||
      dto.bolnaAgentId ||
      dto.bolnaFromNumber ||
      dto.aisensyApiKey ||
      dto.backupFromNumbers?.length ||
      dto.vobizAuthId ||
      dto.vobizAuthToken
    ) {
      await this.tenantKeys.setKeys(business.id, {
        bolnaApiKey: dto.bolnaApiKey,
        bolnaAgentId: dto.bolnaAgentId,
        bolnaFromNumber: dto.bolnaFromNumber,
        aisensyApiKey: dto.aisensyApiKey,
        backupFromNumbers: dto.backupFromNumbers,
        vobizAuthId: dto.vobizAuthId,
        vobizAuthToken: dto.vobizAuthToken,
      });
    }

    if (dto.allowedEmails?.length) {
      await this.setAllowedEmails(business.id, dto.allowedEmails);
    }

    this.logger.log(`Tenant created: ${business.name} (${business.id})`);
    return this.getTenant(business.id);
  }

  async updateTenant(id: string, dto: UpsertTenantDto) {
    const existing = await this.prisma.business.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Tenant not found');
    if (dto.callModelTier === 'B' || dto.callModelTier === 'C') {
      await this.assertModelReady(id, dto.callModelTier);
    }

    await this.prisma.business.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.billingEmail !== undefined ? { billing_email: dto.billingEmail?.trim() || null } : {}),
        ...(dto.gstin !== undefined ? { gstin: dto.gstin?.trim() || null } : {}),
        ...(dto.handoffNumber !== undefined
          ? { handoff_number: dto.handoffNumber?.trim() || null }
          : {}),
        ...(dto.city !== undefined ? { city: dto.city?.trim() || null } : {}),
        ...(dto.statementAddress !== undefined
          ? { statement_address: dto.statementAddress?.trim() || null }
          : {}),
        ...(dto.statementEmail !== undefined
          ? { statement_email: dto.statementEmail?.trim() || null }
          : {}),
        ...(dto.callModelTier !== undefined
          ? (() => {
              if (!isModelTier(dto.callModelTier)) throw new BadRequestException('AI model must be A, B or C');
              return { call_model_tier: dto.callModelTier };
            })()
          : {}),
        ...(dto.creditBilling !== undefined ? { credit_billing: !!dto.creditBilling } : {}),
        ...(dto.lowBalanceThresholdUsd !== undefined
          ? { low_balance_threshold_usd: dto.lowBalanceThresholdUsd }
          : {}),
      },
    });

    if (
      dto.bolnaApiKey !== undefined ||
      dto.bolnaAgentId !== undefined ||
      dto.bolnaFromNumber !== undefined ||
      dto.aisensyApiKey !== undefined ||
      dto.backupFromNumbers !== undefined ||
      dto.vobizAuthId !== undefined ||
      dto.vobizAuthToken !== undefined
    ) {
      await this.tenantKeys.setKeys(id, {
        bolnaApiKey: dto.bolnaApiKey,
        bolnaAgentId: dto.bolnaAgentId,
        bolnaFromNumber: dto.bolnaFromNumber,
        aisensyApiKey: dto.aisensyApiKey,
        backupFromNumbers: dto.backupFromNumbers,
        vobizAuthId: dto.vobizAuthId,
        vobizAuthToken: dto.vobizAuthToken,
      });
    }

    if (dto.allowedEmails) {
      await this.setAllowedEmails(id, dto.allowedEmails);
    }

    return this.getTenant(id);
  }

  /**
   * Permanently delete a tenant and everything under it (customers, invoices,
   * call logs, billing records: all cascade). The UI double-confirms by
   * requiring the exact business name to be typed.
   */
  async deleteTenant(id: string, confirmName: string) {
    const business = await this.prisma.business.findUnique({
      where: { id },
      select: { name: true },
    });
    if (!business) throw new NotFoundException('Tenant not found');
    if (confirmName?.trim() !== business.name) {
      throw new BadRequestException('Confirmation name does not match the business name');
    }
    // Remove this tenant's allowlist rows first (no FK: matched by note)
    await this.prisma.allowedEmail.deleteMany({
      where: { note: { startsWith: `${TENANT_NOTE_PREFIX}${id}` } },
    });
    await this.prisma.business.delete({ where: { id } });
    this.logger.warn(`Tenant DELETED: ${business.name} (${id})`);
    return { success: true };
  }

  /**
   * Record a plan payment taken outside Razorpay (bank transfer, UPI to the
   * company account, cash). Marks the first payment PAID, issues the invoice
   * and stores the plan with mandate_type "offline": nothing auto-debits, and
   * next_debit_date is when the next payment is due.
   */
  async recordOfflinePayment(
    id: string,
    dto: { plan: string; amountRupees: number; paidOn?: string },
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id },
      select: { onboarding_status: true },
    });
    if (!business) throw new NotFoundException('Tenant not found');
    if (dto.plan !== 'MONTHLY' && dto.plan !== 'YEARLY')
      throw new BadRequestException('Plan must be monthly or yearly');
    // Already past onboarding: this is a renewal for the next month / year
    const sub = await this.prisma.billingSubscription.findUnique({ where: { business_id: id } });
    const isRenewal =
      business.onboarding_status !== 'PENDING' && !!sub?.next_debit_date;
    const base = planAmountPaise(dto.plan);
    const total = Math.round(Number(dto.amountRupees) * 100);
    if (!Number.isFinite(total) || total <= 0 || total > base)
      throw new BadRequestException(`Amount must be between ₹1 and ₹${(base / 100).toLocaleString('en-IN')}`);
    const paidAt = dto.paidOn ? new Date(dto.paidOn) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + 24 * 60 * 60 * 1000)
      throw new BadRequestException('Payment date must be today or earlier');

    let nextDue = new Date(paidAt);
    if (isRenewal) {
      // Paying late keeps the cycle: the next period starts at the old end date
      nextDue = nextPeriodEnd(sub!.next_debit_date, dto.plan, paidAt);
    } else if (dto.plan === 'YEARLY') nextDue.setFullYear(nextDue.getFullYear() + 1);
    else nextDue.setMonth(nextDue.getMonth() + 1);

    const payment = await this.prisma.$transaction(async (tx) => {
      const paid = await tx.billingPayment.create({
        data: {
          business_id: id,
          type: isRenewal ? 'SUBSCRIPTION' : 'ONBOARDING',
          base_amount: base,
          // Anything below list price shows as a discount on the invoice
          discount_amount: base - total,
          subscription_component: base,
          gst_amount: 0,
          total_amount: total,
          status: 'PAID',
          paid_at: paidAt,
        },
      });
      await tx.billingSubscription.upsert({
        where: { business_id: id },
        create: {
          business_id: id,
          plan_amount: base,
          status: 'ACTIVE',
          mandate_type: 'offline',
          next_debit_date: nextDue,
        },
        update: {
          plan_amount: base,
          status: 'ACTIVE',
          mandate_type: 'offline',
          next_debit_date: nextDue,
        },
      });
      if (!isRenewal) {
        await tx.business.update({
          where: { id },
          data: { onboarding_status: 'PAID' },
        });
      }
      return paid;
    });

    await this.invoices.createForPayment(payment);
    this.logger.log(`Offline ${dto.plan} ${isRenewal ? 'renewal' : 'payment'} of ₹${total / 100} recorded for tenant ${id}`);
    return this.getTenant(id);
  }

  async toggleTestCall(id: string, passed: boolean) {
    await this.prisma.business.update({
      where: { id },
      data: { test_call_passed: passed },
    });
    return this.getTenant(id);
  }

  /** Replace this tenant's allowlist entries (note = tenant:<id> · <name>). */
  private async setAllowedEmails(businessId: string, emails: string[]) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { name: true },
    });
    const clean = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];

    await this.prisma.allowedEmail.deleteMany({
      where: { note: { startsWith: `${TENANT_NOTE_PREFIX}${businessId}` } },
    });
    for (const email of clean) {
      await this.prisma.allowedEmail.upsert({
        where: { email },
        create: { email, note: `${TENANT_NOTE_PREFIX}${businessId} · ${business?.name ?? ''}` },
        update: { note: `${TENANT_NOTE_PREFIX}${businessId} · ${business?.name ?? ''}` },
      });
    }
  }

  /**
   * Attach already-signed-up users (matched by allowlisted email) to this
   * tenant. Auto-onboarding gives each new signup its own empty business;
   * this re-points them at the real one.
   */
  async linkUsers(businessId: string) {
    const allowed = await this.prisma.allowedEmail.findMany({
      where: { note: { startsWith: `${TENANT_NOTE_PREFIX}${businessId}` } },
      select: { email: true },
    });
    const emails = allowed.map((a) => a.email);
    if (!emails.length) return { linked: 0 };

    const users = await this.prisma.user.findMany({
      where: { email: { in: emails, mode: 'insensitive' }, business_id: { not: businessId } },
    });
    for (const user of users) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { business_id: businessId },
      });
      this.logger.log(`Linked user ${user.email} to tenant ${businessId}`);
    }
    return { linked: users.length };
  }

  // ─── Coupons ────────────────────────────────────────────────────────────────

  async listCoupons() {
    return this.prisma.coupon.findMany({
      orderBy: { created_at: 'desc' },
      include: { used_by: { select: { id: true, name: true } } },
    });
  }

  async createCoupon(dto: { code: string; percent: number; maxUses?: number; expiresAt?: string }) {
    const code = dto.code?.trim().toUpperCase();
    if (!code) throw new BadRequestException('Coupon code is required');
    if (!isAllowedCouponPercent(Number(dto.percent))) {
      throw new BadRequestException('Percent must be 5, 10, 15, 20, 25 or 30');
    }
    try {
      return await this.prisma.coupon.create({
        data: {
          code,
          percent: Number(dto.percent),
          max_uses: dto.maxUses && dto.maxUses > 0 ? dto.maxUses : 1,
          expires_at: dto.expiresAt ? new Date(dto.expiresAt) : null,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') throw new BadRequestException('A coupon with this code exists');
      throw err;
    }
  }

  async setCouponActive(id: string, active: boolean) {
    const coupon = await this.prisma.coupon.findUnique({ where: { id } });
    if (!coupon) throw new NotFoundException('Coupon not found');
    return this.prisma.coupon.update({ where: { id }, data: { active } });
  }

  // ─── AI models (A best, B 2nd best, C 3rd best) ─────────────────────────────
  // Global names + the platform agent each model uses on the demo dashboard.
  // Per-tenant agent ids for B/C are set on the tenant (updateTenant).

  listModelTiers() {
    return this.prisma.callModelTier.findMany({ orderBy: { tier: 'asc' } });
  }

  async updateModelTier(tier: string, dto: UpdateModelTierDto) {
    if (!isModelTier(tier)) throw new BadRequestException('Unknown model');
    if (dto.label !== undefined && !dto.label.trim()) throw new BadRequestException('Name cannot be empty');
    return this.prisma.callModelTier.upsert({
      where: { tier },
      create: {
        tier,
        label: dto.label?.trim() || `Model ${tier}`,
        description: dto.description?.trim() ?? '',
        demo_agent_id: dto.demoAgentId?.trim() || null,
        active: dto.active ?? true,
      },
      update: {
        ...(dto.label !== undefined ? { label: dto.label.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() } : {}),
        ...(dto.demoAgentId !== undefined ? { demo_agent_id: dto.demoAgentId.trim() || null } : {}),
        ...(dto.active !== undefined ? { active: !!dto.active } : {}),
      },
    });
  }

  // ─── Credits (manual adjustments / opening balances) ─────────────────────────

  async adjustCredits(id: string, body: { kind: string; delta: number; note?: string }) {
    const exists = await this.prisma.business.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Tenant not found');
    if (!isCreditKind(body.kind)) throw new BadRequestException('kind must be CALL or WHATSAPP');
    const delta = Number(body.delta);
    if (!Number.isFinite(delta) || Math.abs(delta) > 100000)
      throw new BadRequestException('Add or remove at most 1,00,000 credits at a time');
    if (delta < 0) {
      const account = await this.credits.getAccount(id);
      const balance = body.kind === 'CALL' ? account.call_credits : account.whatsapp_credits;
      if (balance + delta < 0)
        throw new BadRequestException(`Only ${Math.round(balance * 100) / 100} credits left to remove`);
    }
    await this.credits.adminAdjust(id, body.kind, delta, body.note?.trim() || 'Adjusted by PraecisAI');
    return this.getTenant(id);
  }

  creditHistory(id: string) {
    return this.prisma.creditTransaction.findMany({
      where: { business_id: id },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
  }

  // ─── Demo voice agents ───────────────────────────────────────────────────────
  // Manage the platform Bolna agents (tone/voice) the demo dashboard offers.
  // Scripts themselves live in code (script_style); admin only maps agent_id →
  // style + label + default/active.

  /** Valid script-style slugs + labels for the admin form dropdown. */
  demoAgentStyles() {
    return SEGMENT_STYLES.map((s) => ({ slug: s.slug, label: s.label }));
  }

  listDemoAgents() {
    return this.prisma.demoAgent.findMany({
      orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
    });
  }

  async createDemoAgent(dto: UpsertDemoAgentDto) {
    if (!dto.name?.trim()) throw new BadRequestException('Agent name is required');
    if (!dto.bolnaAgentId?.trim()) throw new BadRequestException('Bolna agent ID is required');
    const style =
      dto.scriptStyle && VALID_STYLE_SLUGS.includes(dto.scriptStyle) ? dto.scriptStyle : DEFAULT_STYLE;
    const agent = await this.prisma.demoAgent.create({
      data: {
        name: dto.name.trim(),
        description: dto.description?.trim() || '',
        bolna_agent_id: dto.bolnaAgentId.trim(),
        script_style: style,
        voice_label: dto.voiceLabel?.trim() || '',
        active: dto.active ?? true,
        is_default: dto.isDefault ?? false,
        sort_order: dto.sortOrder ?? 0,
      },
    });
    if (agent.is_default) await this.clearOtherDefaults(agent.id);
    this.logger.log(`Demo agent created: ${agent.name} (${agent.id})`);
    return agent;
  }

  async updateDemoAgent(id: string, dto: UpsertDemoAgentDto) {
    const existing = await this.prisma.demoAgent.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Demo agent not found');
    const style =
      dto.scriptStyle !== undefined
        ? VALID_STYLE_SLUGS.includes(dto.scriptStyle)
          ? dto.scriptStyle
          : DEFAULT_STYLE
        : undefined;
    const agent = await this.prisma.demoAgent.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || '' } : {}),
        ...(dto.bolnaAgentId !== undefined ? { bolna_agent_id: dto.bolnaAgentId.trim() } : {}),
        ...(style !== undefined ? { script_style: style } : {}),
        ...(dto.voiceLabel !== undefined ? { voice_label: dto.voiceLabel?.trim() || '' } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        ...(dto.isDefault !== undefined ? { is_default: dto.isDefault } : {}),
        ...(dto.sortOrder !== undefined ? { sort_order: dto.sortOrder } : {}),
      },
    });
    if (agent.is_default) await this.clearOtherDefaults(agent.id);
    return agent;
  }

  async deleteDemoAgent(id: string) {
    const existing = await this.prisma.demoAgent.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Demo agent not found');
    await this.prisma.demoAgent.delete({ where: { id } });
    this.logger.warn(`Demo agent DELETED: ${existing.name} (${id})`);
    return { success: true };
  }

  /** Only one agent may be the dashboard default; unset every other one. */
  private async clearOtherDefaults(keepId: string) {
    await this.prisma.demoAgent.updateMany({
      where: { id: { not: keepId }, is_default: true },
      data: { is_default: false },
    });
  }

  // ─── Billing overview ───────────────────────────────────────────────────────

  async billingOverview() {
    const tenants = await this.prisma.business.findMany({
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        name: true,
        onboarding_status: true,
        billing_subscriptions: true,
        billing_payments: {
          orderBy: { created_at: 'desc' },
          take: 24,
          include: { coupon: { select: { code: true, percent: true } } },
        },
        billing_invoices: {
          orderBy: { created_at: 'desc' },
          take: 24,
          select: {
            id: true,
            invoice_number: true,
            total: true,
            created_at: true,
            pdf_url: true,
          },
        },
      },
    });
    return tenants.map((t) => ({
      id: t.id,
      name: t.name,
      onboarding_status: t.onboarding_status,
      subscription: t.billing_subscriptions[0] ?? null,
      payments: t.billing_payments,
      invoices: t.billing_invoices,
    }));
  }
}
