import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RazorpayService } from './razorpay.service';
import { BillingNotificationService, BOLNA_TOPUP_URL, AISENSY_DASHBOARD_URL } from './billing-notification.service';
import { BillingInvoiceService } from './billing-invoice.service';
import { TenantKeysService } from './tenant-keys.service';
import { BolnaUsageService } from './bolna-usage.service';
import { SalesSheetService } from './sales-sheet.service';
import { CreditsService } from './credits.service';
import {
  computeOnboardingQuote,
  computeTrialQuote,
  firstDebitDate,
  firstYearlyDebitDate,
  BillingPlan,
  planAmountPaise,
  planFromAmount,
  isAllowedCouponPercent,
  monthlySubscriptionGstPaise,
  TRIAL_DAYS,
  TrialTier,
  DEFAULT_TRIAL_TIER,
  trialDaysForAmount,
} from './billing-math.util';
import { Coupon, BillingPayment, OnboardingStatus } from '@prisma/client';
import { isPlatformOwner } from '../../common/constants/platform-owner';
import { planStatus, planBanner, nextPeriodEnd } from './plan-status.util';

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private razorpay: RazorpayService,
    private notifications: BillingNotificationService,
    private invoices: BillingInvoiceService,
    private tenantKeys: TenantKeysService,
    private bolnaUsage: BolnaUsageService,
    private salesSheet: SalesSheetService,
    private credits: CreditsService,
  ) {}

  // ─── Coupons ────────────────────────────────────────────────────────────────

  /** Throws with a user-readable message when the coupon can't be used. */
  async validateCoupon(code: string, businessId: string): Promise<Coupon> {
    // Only reached when the customer actually typed a code: coupons are
    // optional, checkout without one charges the full price.
    if (!code?.trim()) throw new BadRequestException('Enter a coupon code to validate');
    const coupon = await this.prisma.coupon.findUnique({
      where: { code: code.trim().toUpperCase() },
    });
    if (!coupon) throw new BadRequestException('Invalid coupon code');
    if (!coupon.active) throw new BadRequestException('This coupon has been deactivated');
    if (coupon.expires_at && coupon.expires_at < new Date())
      throw new BadRequestException('This coupon has expired');
    if (coupon.used_count >= coupon.max_uses)
      throw new BadRequestException('This coupon has already been used');
    // Single-use coupons are tied to whoever used them first; multi-use
    // marketing codes (max_uses > 1) are shareable across tenants.
    if (coupon.max_uses === 1 && coupon.used_by_tenant_id && coupon.used_by_tenant_id !== businessId)
      throw new BadRequestException('This coupon belongs to another account');
    if (!isAllowedCouponPercent(coupon.percent))
      throw new BadRequestException('Coupon has an invalid percent');
    return coupon;
  }

  /**
   * How much has this tenant already paid for a trial (paise, 0 if none)?
   * Whatever they paid — ₹5,000 or ₹10,000 — is credited against onboarding
   * (non-refundable otherwise). Returns the largest paid trial so a tenant is
   * never credited less than they actually spent.
   */
  private async paidTrialAmount(businessId: string): Promise<number> {
    const paidTrial = await this.prisma.billingPayment.findFirst({
      where: { business_id: businessId, type: 'TRIAL', status: 'PAID' },
      orderBy: { total_amount: 'desc' },
      select: { total_amount: true },
    });
    return paidTrial?.total_amount ?? 0;
  }

  /** Preview: coupon + full server-side quote (never trust client math). */
  async quoteOnboarding(code: string, businessId: string, plan: BillingPlan = 'YEARLY') {
    const coupon = await this.validateCoupon(code, businessId);
    const quote = computeOnboardingQuote(coupon.percent, await this.paidTrialAmount(businessId), plan);
    return { coupon: { code: coupon.code, percent: coupon.percent }, quote };
  }

  /** Quote with no coupon: used by the plan page before a code is typed. */
  async quoteOnboardingPlain(businessId: string, plan: BillingPlan = 'YEARLY') {
    return computeOnboardingQuote(0, await this.paidTrialAmount(businessId), plan);
  }

  // ─── Onboarding checkout ────────────────────────────────────────────────────

  /**
   * First payment for the chosen plan. MONTHLY charges Rs.5,000 now and starts
   * the Rs.5,000 monthly mandate on the 1st after a full month; YEARLY charges
   * Rs.40,000 now and starts the Rs.40,000 yearly mandate one year from today.
   */
  async createOnboardingCheckout(businessId: string, couponCode?: string, plan: BillingPlan = 'YEARLY') {
    const business = await this.prisma.business.findUnique({ where: { id: businessId } });
    if (!business) throw new NotFoundException('Business not found');
    if (business.onboarding_status === OnboardingStatus.PAID || business.onboarding_status === OnboardingStatus.ACTIVE) {
      throw new BadRequestException('Onboarding payment has already been completed');
    }

    // Coupon is optional: no code → full price (0% discount). A paid trial
    // credits whatever that trial cost, after the discount.
    const trialPaid = await this.paidTrialAmount(businessId);
    let coupon: Coupon | null = null;
    let quote: ReturnType<typeof computeOnboardingQuote>;
    if (couponCode?.trim()) {
      coupon = await this.validateCoupon(couponCode.trim(), businessId);
      quote = computeOnboardingQuote(coupon.percent, trialPaid, plan);
    } else {
      quote = computeOnboardingQuote(0, trialPaid, plan); // full price, no discount
    }

    // Monthly: the first payment covers at least a full month, so the first
    // auto-debit is the 1st after that month ends (never a second Rs.5,000 a
    // few days after paying). Yearly: same day next year.
    const now = new Date();
    const startAt =
      plan === 'YEARLY' ? firstYearlyDebitDate(now) : firstDebitDate(now, 'FIRST_AFTER_FULL_MONTH');

    const planLabel =
      plan === 'YEARLY' ? 'PraecisAI yearly plan (first year)' : 'PraecisAI monthly plan (first month)';
    const planId = await this.razorpay.ensurePlanId(plan);
    const subscription = await this.razorpay.createSubscription({
      planId,
      startAt,
      upfrontPaise: quote.totalAmount,
      upfrontLabel: quote.trialCreditAmount ? `${planLabel}, trial amount adjusted` : planLabel,
      totalCount: plan === 'YEARLY' ? 10 : 120, // 10 years either way
      notes: {
        praecis_business_id: businessId,
        praecis_type: 'onboarding',
        praecis_plan: plan,
        coupon: coupon?.code ?? 'none',
      },
    });

    // Local records: subscription (PENDING until mandate authorized) + payment (CREATED)
    await this.prisma.billingSubscription.upsert({
      where: { business_id: businessId },
      create: {
        business_id: businessId,
        razorpay_subscription_id: subscription.id,
        plan_amount: planAmountPaise(plan),
        status: 'PENDING',
        next_debit_date: startAt,
      },
      update: {
        razorpay_subscription_id: subscription.id,
        // plan_amount also records which plan this is (see planFromAmount)
        plan_amount: planAmountPaise(plan),
        status: 'PENDING',
        next_debit_date: startAt,
      },
    });

    const payment = await this.prisma.billingPayment.create({
      data: {
        business_id: businessId,
        type: 'ONBOARDING',
        razorpay_subscription_id: subscription.id,
        base_amount: quote.baseAmount,
        discount_amount: quote.discountAmount,
        trial_credit_amount: quote.trialCreditAmount,
        setup_component: quote.setupComponent,
        subscription_component: quote.subscriptionComponent,
        gst_amount: quote.gstAmount,
        total_amount: quote.totalAmount,
        status: 'CREATED',
        coupon_id: coupon?.id ?? null,
      },
    });

    return {
      mock: this.razorpay.isMock,
      razorpay_key_id: this.razorpay.keyId ?? null,
      subscription_id: subscription.id,
      payment_record_id: payment.id,
      first_debit_date: startAt,
      quote,
      coupon: coupon ? { code: coupon.code, percent: coupon.percent } : null,
    };
  }

  // ─── Trial checkout (₹5,000 · 15 days, or ₹10,000 · 10 days) ────────────────

  async createTrialCheckout(businessId: string, tier: TrialTier = DEFAULT_TRIAL_TIER) {
    const business = await this.prisma.business.findUnique({ where: { id: businessId } });
    if (!business) throw new NotFoundException('Business not found');
    if (
      business.onboarding_status === OnboardingStatus.PAID ||
      business.onboarding_status === OnboardingStatus.ACTIVE
    ) {
      throw new BadRequestException('You are already a paid customer: no trial needed');
    }
    if (business.trial_ends_at && business.trial_ends_at > new Date()) {
      throw new BadRequestException('Your trial is already active');
    }

    const quote = computeTrialQuote(tier);
    const order = await this.razorpay.createOrder({
      amountPaise: quote.totalAmount,
      receipt: `trial_${businessId.slice(0, 8)}_${Date.now()}`,
      notes: { praecis_business_id: businessId, praecis_type: 'trial', praecis_trial_tier: tier },
    });

    const payment = await this.prisma.billingPayment.create({
      data: {
        business_id: businessId,
        type: 'TRIAL',
        razorpay_order_id: order.id,
        base_amount: quote.baseAmount,
        gst_amount: quote.gstAmount,
        total_amount: quote.totalAmount,
        status: 'CREATED',
      },
    });

    return {
      mock: this.razorpay.isMock,
      razorpay_key_id: this.razorpay.keyId ?? null,
      order_id: order.id,
      payment_record_id: payment.id,
      amount_paise: quote.totalAmount,
      quote,
    };
  }

  /** payment.captured for a trial order. Idempotent. */
  async handleTrialCaptured(opts: { razorpayOrderId: string; razorpayPaymentId: string }) {
    const payment = await this.prisma.billingPayment.findFirst({
      where: { razorpay_order_id: opts.razorpayOrderId, type: 'TRIAL', status: 'CREATED' },
      orderBy: { created_at: 'desc' },
    });
    if (!payment) {
      const already = await this.prisma.billingPayment.findFirst({
        where: { razorpay_payment_id: opts.razorpayPaymentId },
      });
      return already ?? null;
    }

    const paid = await this.prisma.billingPayment.update({
      where: { id: payment.id },
      data: { status: 'PAID', paid_at: new Date(), razorpay_payment_id: opts.razorpayPaymentId },
    });

    // Length follows the tier actually paid for, recovered from the amount so
    // no extra column is needed (legacy ₹10,000 rows still resolve to 10 days).
    const days = trialDaysForAmount(paid.total_amount);
    const trialEndsAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    await this.prisma.business.update({
      where: { id: payment.business_id },
      data: { trial_ends_at: trialEndsAt },
    });

    await this.invoices.createForPayment(paid);
    this.logger.log(
      `Trial activated for business ${payment.business_id} until ${trialEndsAt.toISOString()}`,
    );
    // Fire-and-forget: a slow or broken Google Sheet must never fail a payment
    this.salesSheet.logPayment(paid.id);
    return paid;
  }

  // ─── Checkout-callback verification ────────────────────────────────────────
  // Razorpay Checkout hands the browser a payment id + signature on success.
  // Verifying that signature server-side lets activation happen IMMEDIATELY,
  // without waiting for a webhook: essential on localhost where webhooks
  // can't be delivered. The webhook remains the source of truth in
  // production; both paths are idempotent so double-processing is harmless.

  async verifyTrialCheckout(
    businessId: string,
    dto: { order_id: string; payment_id: string; signature: string },
  ) {
    const pending = await this.prisma.billingPayment.findFirst({
      where: { business_id: businessId, razorpay_order_id: dto.order_id, type: 'TRIAL' },
    });
    if (!pending) throw new BadRequestException('No trial checkout found for this order');
    const ok = this.razorpay.verifyOrderPaymentSignature({
      orderId: dto.order_id,
      paymentId: dto.payment_id,
      signature: dto.signature,
    });
    if (!ok) throw new BadRequestException('Payment verification failed');
    return this.handleTrialCaptured({
      razorpayOrderId: dto.order_id,
      razorpayPaymentId: dto.payment_id,
    });
  }

  async verifyOnboardingCheckout(
    businessId: string,
    dto: { subscription_id: string; payment_id: string; signature: string },
  ) {
    const pending = await this.prisma.billingPayment.findFirst({
      where: {
        business_id: businessId,
        razorpay_subscription_id: dto.subscription_id,
        type: 'ONBOARDING',
      },
    });
    if (!pending) throw new BadRequestException('No onboarding checkout found for this subscription');
    const ok = this.razorpay.verifySubscriptionPaymentSignature({
      paymentId: dto.payment_id,
      subscriptionId: dto.subscription_id,
      signature: dto.signature,
    });
    if (!ok) throw new BadRequestException('Payment verification failed');
    return this.handleOnboardingCaptured({
      razorpaySubscriptionId: dto.subscription_id,
      razorpayPaymentId: dto.payment_id,
    });
  }

  // ─── Entitlement: who gets past the paywall ────────────────────────────────
  // A logged-in user reaches the dashboard when ANY of these hold:
  //  · their email is in allowed_emails (manually onboarded clients like Aeromen)
  //  · their business has paid onboarding (PAID / ACTIVE)
  //  · their business has an unexpired 10-day trial
  async access(businessId: string, userEmail?: string | null) {
    const [business, allowed, subscription] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          onboarding_status: true,
          trial_ends_at: true,
          // Presence of the tenant's own Bolna keys is our "the team has
          // finished provisioning this account" signal (see `provisioned`).
          bolna_api_key: true,
          bolna_agent_id: true,
        },
      }),
      userEmail
        ? this.prisma.allowedEmail.findUnique({ where: { email: userEmail.toLowerCase() } })
        : Promise.resolve(null),
      this.prisma.billingSubscription.findUnique({
        where: { business_id: businessId },
        select: { business_id: true, plan_amount: true, next_debit_date: true, status: true, mandate_type: true },
      }),
    ]);

    const now = new Date();
    const plan_status = planStatus(subscription, business?.onboarding_status, now);
    const trialActive = !!business?.trial_ends_at && business.trial_ends_at > now;
    const paid =
      business?.onboarding_status === OnboardingStatus.PAID ||
      business?.onboarding_status === OnboardingStatus.ACTIVE;

    // A paid / on-trial account is not usable until the team has set up its
    // AI calling agent. We treat that as done once the tenant's Bolna API key
    // and agent id have been added (in /admin). Until then the customer sees a
    // "setup in progress" screen instead of the dashboard.
    const provisioned = !!business?.bolna_api_key && !!business?.bolna_agent_id;

    // Platform-owner and allowlisted (manually onboarded) logins never wait on
    // this gate: the team only adds them once their account is already ready.
    let reason: 'ALLOWLISTED' | 'PAID' | 'TRIAL' | 'OWNER' | null = null;
    let setupPending = false;
    if (isPlatformOwner(userEmail)) reason = 'OWNER';
    else if (allowed) reason = 'ALLOWLISTED';
    else if (paid || trialActive) {
      if (provisioned) reason = paid ? 'PAID' : 'TRIAL';
      else setupPending = true; // has paid but the team is still setting up
    }

    const trialExpired = !!business?.trial_ends_at && business.trial_ends_at <= now;

    return {
      entitled: reason !== null,
      reason,
      // Paid/on-trial but the team has not finished provisioning the account.
      setup_pending: setupPending,
      provisioned,
      onboarding_status: business?.onboarding_status ?? 'PENDING',
      // MONTHLY or YEARLY once a plan is paid (null before that)
      plan: paid && subscription ? planFromAmount(subscription.plan_amount) : null,
      trial_ends_at: business?.trial_ends_at ?? null,
      trial_active: trialActive,
      trial_expired: trialExpired,
      trial_days_left: trialActive
        ? Math.max(1, Math.ceil((business!.trial_ends_at!.getTime() - now.getTime()) / 86400000))
        : 0,
      // Monthly / yearly renewal: reminder, grace popup, blocked after grace
      plan_status,
    };
  }

  // ─── Payment success paths (shared by webhook + dev simulator) ─────────────

  /** payment.captured for the onboarding/auth payment. Idempotent. */
  async handleOnboardingCaptured(opts: {
    razorpaySubscriptionId: string;
    razorpayPaymentId: string;
    razorpayOrderId?: string;
    mandateType?: string;
  }) {
    const payment = await this.prisma.billingPayment.findFirst({
      where: {
        razorpay_subscription_id: opts.razorpaySubscriptionId,
        type: 'ONBOARDING',
        status: 'CREATED',
      },
      orderBy: { created_at: 'desc' },
    });
    if (!payment) {
      // Either already processed (idempotent replay) or unknown subscription
      const already = await this.prisma.billingPayment.findFirst({
        where: { razorpay_payment_id: opts.razorpayPaymentId },
      });
      if (already) return already;
      this.logger.warn(
        `payment.captured for unknown onboarding subscription ${opts.razorpaySubscriptionId}`,
      );
      return null;
    }

    const paid = await this.prisma.billingPayment.update({
      where: { id: payment.id },
      data: {
        status: 'PAID',
        paid_at: new Date(),
        razorpay_payment_id: opts.razorpayPaymentId,
        razorpay_order_id: opts.razorpayOrderId,
      },
    });

    // Burn the coupon on actual payment (not on abandoned checkouts)
    if (payment.coupon_id) {
      await this.prisma.coupon.update({
        where: { id: payment.coupon_id },
        data: { used_count: { increment: 1 }, used_by_tenant_id: payment.business_id },
      });
    }

    await this.prisma.business.update({
      where: { id: payment.business_id },
      data: { onboarding_status: OnboardingStatus.PAID },
    });

    await this.prisma.billingSubscription.updateMany({
      where: { business_id: payment.business_id },
      data: { status: 'ACTIVE', ...(opts.mandateType ? { mandate_type: opts.mandateType } : {}) },
    });

    await this.invoices.createForPayment(paid);
    this.logger.log(`Onboarding payment captured for business ${payment.business_id}`);
    // Fire-and-forget: a slow or broken Google Sheet must never fail a payment
    this.salesSheet.logPayment(paid.id);
    return paid;
  }

  /** subscription.charged: monthly or yearly debit. Idempotent via razorpay_payment_id. */
  async handleSubscriptionCharged(opts: {
    razorpaySubscriptionId: string;
    razorpayPaymentId: string;
    chargeAt?: Date | null;
    amountPaise?: number;
  }) {
    const existing = await this.prisma.billingPayment.findFirst({
      where: { razorpay_payment_id: opts.razorpayPaymentId },
    });
    if (existing) return existing;

    const sub = await this.prisma.billingSubscription.findFirst({
      where: { razorpay_subscription_id: opts.razorpaySubscriptionId },
    });
    if (!sub) {
      this.logger.warn(`subscription.charged for unknown subscription ${opts.razorpaySubscriptionId}`);
      return null;
    }

    const plan = planFromAmount(sub.plan_amount);
    const planPaise = planAmountPaise(plan);
    const gst = monthlySubscriptionGstPaise();
    const total = opts.amountPaise ?? planPaise;
    const payment = await this.prisma.billingPayment.create({
      data: {
        business_id: sub.business_id,
        type: 'SUBSCRIPTION',
        razorpay_subscription_id: opts.razorpaySubscriptionId,
        razorpay_payment_id: opts.razorpayPaymentId,
        base_amount: planPaise,
        subscription_component: planPaise,
        gst_amount: gst,
        total_amount: total,
        status: 'PAID',
        paid_at: opts.chargeAt ?? new Date(),
      },
    });

    // Extend validity: monthly -> the following 1st, yearly -> same day next year
    const chargedAt = payment.paid_at ?? new Date();
    const nextDebit =
      plan === 'YEARLY'
        ? firstYearlyDebitDate(chargedAt)
        : firstDebitDate(chargedAt, 'IMMEDIATE_NEXT_FIRST');
    await this.prisma.billingSubscription.update({
      where: { id: sub.id },
      data: { status: 'ACTIVE', next_debit_date: nextDebit },
    });
    await this.prisma.business.update({
      where: { id: sub.business_id },
      data: { onboarding_status: OnboardingStatus.ACTIVE },
    });

    // A successful charge heals any mandate failure
    await this.notifications.resolveOpen(sub.business_id, 'MANDATE_FAILED');
    await this.notifications.create(
      sub.business_id,
      'DEBIT_SUCCESS',
      `${plan === 'YEARLY' ? 'Yearly subscription of Rs.40,000' : 'Monthly subscription of Rs.5,000'} debited successfully. Next debit: ${nextDebit.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}.`,
    );

    await this.invoices.createForPayment(payment);
    this.logger.log(`Subscription charged for business ${sub.business_id}`);
    // Fire-and-forget: a slow or broken Google Sheet must never fail a payment
    this.salesSheet.logPayment(payment.id);
    return payment;
  }

  /** subscription.halted / subscription.pending: mandate trouble. */
  async handleSubscriptionTrouble(razorpaySubscriptionId: string, kind: 'halted' | 'pending') {
    const sub = await this.prisma.billingSubscription.findFirst({
      where: { razorpay_subscription_id: razorpaySubscriptionId },
    });
    if (!sub) return;
    await this.prisma.billingSubscription.update({
      where: { id: sub.id },
      data: { status: 'HALTED' },
    });
    await this.notifications.createOnce(
      sub.business_id,
      'MANDATE_FAILED',
      kind === 'halted'
        ? 'Your auto-debit mandate has been halted after repeated failures. Campaigns are paused until the payment issue is resolved: please update your payment method.'
        : 'This period\'s auto-debit could not be completed and will be retried. Campaigns are paused until the payment goes through.',
    );
    const business = await this.prisma.business.findUnique({
      where: { id: sub.business_id },
      select: { billing_email: true, name: true },
    });
    await this.notifications.emailNudge(
      business?.billing_email,
      'PraecisAI: action needed on your subscription payment',
      `Hello ${business?.name ?? ''},\n\nYour PraecisAI subscription auto-debit failed and your recovery campaigns are paused until it is resolved. Please update your payment method or retry the mandate.\n\nPraecisAI Billing`,
    );
    this.logger.warn(`Subscription ${kind} for business ${sub.business_id}: campaigns paused`);
  }

  // ─── Plan renewal (one-time payment for the next month or year) ─────────────

  /**
   * Pay for the next plan period from Billing & Usage: renew the current plan,
   * or switch monthly → yearly. A one-time Razorpay order (no mandate). Paying
   * late keeps the cycle: the new period starts at the old end date.
   */
  async createRenewalCheckout(businessId: string, plan: BillingPlan) {
    if (plan !== 'MONTHLY' && plan !== 'YEARLY') throw new BadRequestException('Plan must be monthly or yearly');
    const [business, sub] = await Promise.all([
      this.prisma.business.findUnique({ where: { id: businessId }, select: { onboarding_status: true } }),
      this.prisma.billingSubscription.findUnique({ where: { business_id: businessId } }),
    ]);
    if (!business) throw new NotFoundException('Business not found');
    const status = planStatus(sub, business.onboarding_status);
    if (!sub || status.phase === 'NONE')
      throw new BadRequestException('There is no plan to renew yet: choose a plan first');
    if (status.auto_debit && plan === status.plan)
      throw new BadRequestException('Your plan renews automatically by auto-debit');

    const amount = planAmountPaise(plan);
    const order = await this.razorpay.createOrder({
      amountPaise: amount,
      receipt: `plan_${businessId.slice(0, 8)}_${Date.now()}`,
      notes: { praecis_business_id: businessId, praecis_type: 'plan_renewal', praecis_plan: plan },
    });
    const payment = await this.prisma.billingPayment.create({
      data: {
        business_id: businessId,
        type: 'SUBSCRIPTION',
        razorpay_order_id: order.id,
        base_amount: amount,
        subscription_component: amount,
        gst_amount: 0,
        total_amount: amount,
        status: 'CREATED',
      },
    });
    const ends = nextPeriodEnd(sub.next_debit_date, plan);
    return {
      mock: this.razorpay.isMock,
      razorpay_key_id: this.razorpay.keyId ?? null,
      order_id: order.id,
      payment_record_id: payment.id,
      amount_paise: amount,
      plan,
      new_end_date: ends,
      description: plan === 'YEARLY' ? 'PraecisAI yearly plan' : 'PraecisAI monthly plan',
    };
  }

  async verifyRenewalCheckout(
    businessId: string,
    dto: { order_id: string; payment_id: string; signature: string },
  ) {
    const pending = await this.prisma.billingPayment.findFirst({
      where: { business_id: businessId, razorpay_order_id: dto.order_id, type: 'SUBSCRIPTION' },
    });
    if (!pending) throw new BadRequestException('No plan payment found for this order');
    const ok = this.razorpay.verifyOrderPaymentSignature({
      orderId: dto.order_id,
      paymentId: dto.payment_id,
      signature: dto.signature,
    });
    if (!ok) throw new BadRequestException('Payment verification failed');
    return this.handleRenewalCaptured({ razorpayOrderId: dto.order_id, razorpayPaymentId: dto.payment_id });
  }

  /**
   * payment.captured for a plan renewal order. Idempotent. Returns null when
   * the order is not a plan renewal (so the webhook can try the next kind).
   */
  async handleRenewalCaptured(opts: { razorpayOrderId: string; razorpayPaymentId: string }) {
    const payment = await this.prisma.billingPayment.findFirst({
      where: { razorpay_order_id: opts.razorpayOrderId, type: 'SUBSCRIPTION' },
      orderBy: { created_at: 'desc' },
    });
    if (!payment) return null;
    if (payment.status === 'PAID') return payment;

    const plan = planFromAmount(payment.subscription_component);
    const paid = await this.prisma.$transaction(async (tx) => {
      const p = await tx.billingPayment.update({
        where: { id: payment.id },
        data: { status: 'PAID', paid_at: new Date(), razorpay_payment_id: opts.razorpayPaymentId },
      });
      await this.extendPlan(tx, payment.business_id, plan);
      return p;
    });

    await this.notifications.resolveOpen(payment.business_id, 'MANDATE_FAILED');
    await this.invoices.createForPayment(paid);
    this.logger.log(`Plan renewal (${plan}) paid for business ${payment.business_id}`);
    this.salesSheet.logPayment(paid.id);
    return paid;
  }

  /** Move the plan end date one period on and lift any block. */
  async extendPlan(tx: any, businessId: string, plan: BillingPlan) {
    const sub = await tx.billingSubscription.findUnique({ where: { business_id: businessId } });
    const nextEnd = nextPeriodEnd(sub?.next_debit_date ?? null, plan);
    await tx.billingSubscription.upsert({
      where: { business_id: businessId },
      create: {
        business_id: businessId,
        plan_amount: planAmountPaise(plan),
        status: 'ACTIVE',
        mandate_type: 'offline',
        next_debit_date: nextEnd,
      },
      update: {
        plan_amount: planAmountPaise(plan),
        status: 'ACTIVE',
        // A manual payment is not an auto-debit; keep an existing mandate's type
        ...(sub?.mandate_type ? {} : { mandate_type: 'offline' }),
        next_debit_date: nextEnd,
      },
    });
    return nextEnd;
  }

  // ─── Client-facing reads ────────────────────────────────────────────────────

  async summary(businessId: string) {
    const [business, subscription, payments, invoiceList, banners] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          onboarding_status: true,
          billing_email: true,
          gstin: true,
          low_balance_threshold_usd: true,
        },
      }),
      this.prisma.billingSubscription.findUnique({ where: { business_id: businessId } }),
      this.prisma.billingPayment.findMany({
        where: { business_id: businessId },
        orderBy: { created_at: 'desc' },
        include: { coupon: { select: { code: true, percent: true } } },
      }),
      this.invoices.listForTenant(businessId),
      this.notifications.openBanners(businessId),
    ]);
    const creditBanners = await this.credits.lowCreditBanners(businessId);
    const renewal = planBanner(planStatus(subscription, business?.onboarding_status));

    const onboardingPayment = payments.find((p) => p.type === 'ONBOARDING' && p.status === 'PAID') ?? null;

    return {
      onboarding_status: business?.onboarding_status ?? 'PENDING',
      billing_email: business?.billing_email ?? null,
      gstin: business?.gstin ?? null,
      subscription: subscription
        ? {
            status: subscription.status,
            next_debit_date: subscription.next_debit_date,
            plan: planFromAmount(subscription.plan_amount),
            plan_amount: subscription.plan_amount,
            plan_amount_incl_gst: subscription.plan_amount, // no GST is charged
            mandate_type: subscription.mandate_type,
          }
        : null,
      onboarding_payment: onboardingPayment,
      payments,
      invoices: invoiceList,
      banners: [...(renewal ? [renewal] : []), ...creditBanners, ...banners],
    };
  }

  /** Calendar-month usage: Praecis fees and platform spend kept separate. */
  async monthlyUsage(businessId: string, monthStr?: string) {
    const now = new Date();
    let year: number;
    let monthIdx: number; // 0-based
    if (monthStr && /^\d{4}-\d{2}$/.test(monthStr)) {
      year = parseInt(monthStr.slice(0, 4), 10);
      monthIdx = parseInt(monthStr.slice(5, 7), 10) - 1;
    } else {
      // Current month in IST
      const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
      year = ist.getUTCFullYear();
      monthIdx = ist.getUTCMonth();
    }
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const from = new Date(Date.UTC(year, monthIdx, 1) - IST_OFFSET_MS);
    const to = new Date(Date.UTC(year, monthIdx + 1, 1) - IST_OFFSET_MS);

    // Customers see usage in credits only (1 call credit = 1 minute, 1
    // WhatsApp credit = 1 message): never the platform cost behind it.
    const [calls, whatsappSent, usage] = await Promise.all([
      this.prisma.callLog.findMany({
        where: { business_id: businessId, created_at: { gte: from, lt: to } },
        select: {
          id: true,
          created_at: true,
          call_status: true,
          duration_seconds: true,
          recording_url: true,
          customer: { select: { customer_name: true } },
        },
        orderBy: { created_at: 'desc' },
        take: 500,
      }),
      this.prisma.whatsAppLog.count({
        where: { business_id: businessId, delivery_status: 'SENT', created_at: { gte: from, lt: to } },
      }),
      this.prisma.creditTransaction.findMany({
        where: { business_id: businessId, reason: 'USAGE', created_at: { gte: from, lt: to } },
        select: { kind: true, delta: true, ref_id: true },
      }),
    ]);

    const callCredits = new Map<string, number>();
    let callCreditsUsed = 0;
    let whatsappCreditsUsed = 0;
    for (const u of usage) {
      if (u.kind === 'CALL') {
        callCreditsUsed += -u.delta;
        if (u.ref_id) callCredits.set(u.ref_id, -u.delta);
      } else {
        whatsappCreditsUsed += -u.delta;
      }
    }
    const totalSeconds = calls.reduce((sum, c) => sum + (c.duration_seconds ?? 0), 0);
    const round2 = (n: number) => Math.round(n * 100) / 100;

    return {
      month: `${year}-${String(monthIdx + 1).padStart(2, '0')}`,
      range: { from, to },
      calls: {
        made: calls.length,
        total_minutes: Math.round((totalSeconds / 60) * 10) / 10,
        credits_used: round2(callCreditsUsed),
        per_call: calls.map((c) => ({
          id: c.id,
          at: c.created_at,
          customer: c.customer?.customer_name ?? '-',
          status: c.call_status,
          duration_seconds: c.duration_seconds,
          // null = not charged (no talk time, or the business is not on credits)
          credits_used: callCredits.has(c.id) ? round2(callCredits.get(c.id)!) : null,
          recording_url: c.recording_url,
        })),
      },
      whatsapp: {
        sent: whatsappSent,
        credits_used: round2(whatsappCreditsUsed),
      },
    };
  }

  /** Connected-platforms card: balances, thresholds, deep links. */
  async platforms(businessId: string) {
    const [business, latestSnapshot, openLow] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          low_balance_threshold_usd: true,
          bolna_api_key: true,
          aisensy_api_key: true,
        },
      }),
      this.prisma.usageSnapshot.findFirst({
        where: { business_id: businessId, source: 'BOLNA' },
        orderBy: { captured_at: 'desc' },
      }),
      this.prisma.billingNotification.findFirst({
        where: { business_id: businessId, kind: 'BOLNA_LOW', resolved_at: null },
      }),
    ]);

    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const monthFrom = new Date(
      Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 60 * 60 * 1000,
    );
    const aisensyMessagesThisMonth = await this.prisma.whatsAppLog.count({
      where: { business_id: businessId, created_at: { gte: monthFrom } },
    });

    return {
      bolna: {
        connected: !!business?.bolna_api_key,
        balance_usd: latestSnapshot?.balance ?? null,
        captured_at: latestSnapshot?.captured_at ?? null,
        threshold_usd: business?.low_balance_threshold_usd ?? 5,
        low: !!openLow,
        topup_url: BOLNA_TOPUP_URL,
      },
      aisensy: {
        connected: !!business?.aisensy_api_key,
        messages_this_month: aisensyMessagesThisMonth,
        dashboard_url: AISENSY_DASHBOARD_URL,
      },
    };
  }

  // ─── Self-serve platform keys (tenant connects their OWN accounts) ─────────
  // A paid tenant adds their own Bolna + AiSensy credentials from the dashboard
  // (no Praecis staff needed). Keys are stored encrypted; the Bolna key is
  // verified against Bolna before saving, and a balance snapshot is captured
  // immediately so credits appear right away.

  private get bolnaBaseUrl(): string {
    return this.config.get<string>('BOLNA_API_BASE') || 'https://api.bolna.dev';
  }

  /** Connection status + masked previews for the tenant's own settings page. */
  async getTenantKeys(businessId: string) {
    const [previews, business] = await Promise.all([
      this.tenantKeys.keyPreviews(businessId),
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { bolna_api_key: true, aisensy_api_key: true },
      }),
    ]);
    return {
      bolna_connected: !!business?.bolna_api_key,
      aisensy_connected: !!business?.aisensy_api_key,
      bolna_key_last4: previews.bolna_key_last4,
      bolna_agent_id: previews.bolna_agent_id,
      aisensy_key_last4: previews.aisensy_key_last4,
    };
  }

  private async verifyBolnaKey(apiKey: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.bolnaBaseUrl}/me`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Store the tenant's own Bolna/AiSensy keys. The Bolna key (when provided
   * and non-empty) is validated against Bolna first so a wrong key is rejected
   * up front. On success we poll the balance once so the dashboard shows
   * credits without waiting for the 30-minute background poll.
   */
  async setTenantKeys(
    businessId: string,
    dto: { bolnaApiKey?: string; bolnaAgentId?: string; aisensyApiKey?: string },
  ) {
    if (dto.bolnaApiKey) {
      const ok = await this.verifyBolnaKey(dto.bolnaApiKey);
      if (!ok) {
        throw new BadRequestException(
          'Bolna rejected that API key. Copy it again from platform.bolna.ai (Developers: API Keys) and retry.',
        );
      }
    }

    await this.tenantKeys.setKeys(businessId, {
      bolnaApiKey: dto.bolnaApiKey,
      bolnaAgentId: dto.bolnaAgentId,
      aisensyApiKey: dto.aisensyApiKey,
    });

    // Best-effort immediate balance snapshot: never fail the save on a poll hiccup
    try {
      await this.bolnaUsage.pollTenant(businessId);
    } catch (err: any) {
      this.logger.warn(`Immediate Bolna poll after key save failed: ${err?.message}`);
    }

    return this.getTenantKeys(businessId);
  }

  // ─── Dev simulator (mock mode only) ────────────────────────────────────────

  private assertMock() {
    if (!this.razorpay.isMock) {
      throw new ForbiddenException('Simulator endpoints are only available in Razorpay mock mode');
    }
  }

  /** Simulates the payment.captured webhook for the pending onboarding checkout. */
  async simulateOnboardingPaid(businessId: string) {
    this.assertMock();
    const payment = await this.prisma.billingPayment.findFirst({
      where: { business_id: businessId, type: 'ONBOARDING', status: 'CREATED' },
      orderBy: { created_at: 'desc' },
    });
    if (!payment?.razorpay_subscription_id) {
      throw new BadRequestException('No pending onboarding checkout to simulate: create one first');
    }
    return this.handleOnboardingCaptured({
      razorpaySubscriptionId: payment.razorpay_subscription_id,
      razorpayPaymentId: `pay_mock_${Date.now()}`,
      mandateType: 'upi',
    });
  }

  /** Simulates a recurring (monthly or yearly) subscription.charged webhook. */
  async simulateMonthlyCharge(businessId: string) {
    this.assertMock();
    const sub = await this.prisma.billingSubscription.findUnique({
      where: { business_id: businessId },
    });
    if (!sub?.razorpay_subscription_id) {
      throw new BadRequestException('No subscription on record: complete onboarding first');
    }
    return this.handleSubscriptionCharged({
      razorpaySubscriptionId: sub.razorpay_subscription_id,
      razorpayPaymentId: `pay_mock_${Date.now()}`,
      chargeAt: new Date(),
    });
  }

  /** Simulates the payment.captured webhook for a pending trial order. */
  async simulateTrialPaid(businessId: string) {
    this.assertMock();
    const payment = await this.prisma.billingPayment.findFirst({
      where: { business_id: businessId, type: 'TRIAL', status: 'CREATED' },
      orderBy: { created_at: 'desc' },
    });
    if (!payment?.razorpay_order_id) {
      throw new BadRequestException('No pending trial checkout to simulate: create one first');
    }
    return this.handleTrialCaptured({
      razorpayOrderId: payment.razorpay_order_id,
      razorpayPaymentId: `pay_mock_${Date.now()}`,
    });
  }

  /** Simulates subscription.halted (to see paused-campaign banners). */
  async simulateMandateFailure(businessId: string) {
    this.assertMock();
    const sub = await this.prisma.billingSubscription.findUnique({
      where: { business_id: businessId },
    });
    if (!sub?.razorpay_subscription_id) {
      throw new BadRequestException('No subscription on record: complete onboarding first');
    }
    await this.handleSubscriptionTrouble(sub.razorpay_subscription_id, 'halted');
    return { success: true };
  }
}
