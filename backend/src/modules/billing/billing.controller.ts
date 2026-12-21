import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Min } from 'class-validator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { BusinessId, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BillingService } from './billing.service';
import { BillingInvoiceService } from './billing-invoice.service';
import { BillingNotificationService } from './billing-notification.service';
import { CreditsService } from './credits.service';
import { isTrialTier, DEFAULT_TRIAL_TIER, TRIAL_PLANS, BillingPlan, isBillingPlan } from './billing-math.util';

/** MONTHLY or YEARLY; anything else falls back to YEARLY. */
function planOf(v: unknown): BillingPlan {
  return isBillingPlan(v) ? v : 'YEARLY';
}

class CouponDto {
  @IsString()
  @IsNotEmpty()
  code: string;

  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY'])
  plan?: BillingPlan;
}

/** Coupon is optional at onboarding checkout: omit or send empty for full price. */
class OnboardingCheckoutDto {
  @IsOptional()
  @IsString()
  code?: string;

  /** MONTHLY (Rs.5,000/month) or YEARLY (Rs.40,000/year). Defaults to YEARLY. */
  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY'])
  plan?: BillingPlan;
}

class RenewalCheckoutDto {
  @IsIn(['MONTHLY', 'YEARLY'])
  plan: BillingPlan;
}

class CreditCheckoutDto {
  @IsString()
  @IsNotEmpty()
  pack_id: string;
}

class CreditThresholdsDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  call?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  whatsapp?: number;
}

/** null clears that kind's autopay pack; omitted leaves it unchanged. */
class AutopayPacksDto {
  @IsOptional()
  @IsString()
  call_pack?: string | null;

  @IsOptional()
  @IsString()
  whatsapp_pack?: string | null;
}

class AutopaySetupDto extends AutopayPacksDto {
  @IsIn(['upi', 'card'])
  method: 'upi' | 'card';
}

class SimulateCreditsDto {
  @IsString()
  @IsNotEmpty()
  order_id: string;
}

class UsageQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}$/)
  month?: string;
}

class VerifyOrderDto {
  @IsString()
  @IsNotEmpty()
  order_id: string;

  @IsString()
  @IsNotEmpty()
  payment_id: string;

  @IsString()
  @IsNotEmpty()
  signature: string;
}

class VerifySubscriptionDto {
  @IsString()
  @IsNotEmpty()
  subscription_id: string;

  @IsString()
  @IsNotEmpty()
  payment_id: string;

  @IsString()
  @IsNotEmpty()
  signature: string;
}

/**
 * Self-serve platform keys. All optional: an empty string clears a key, an
 * omitted field leaves it untouched. Values are write-only (reads elsewhere
 * only ever return last-4 previews).
 */
class SetKeysDto {
  @IsOptional()
  @IsString()
  bolnaApiKey?: string;

  @IsOptional()
  @IsString()
  bolnaAgentId?: string;

  @IsOptional()
  @IsString()
  aisensyApiKey?: string;
}

/**
 * Client-facing billing endpoints (tenant-scoped via JwtAuthGuard).
 * No secret: Razorpay key secret, tenant API keys, encryption key: is ever
 * present in any response here.
 */
@Controller('billing')
@UseGuards(JwtAuthGuard)
export class BillingController {
  constructor(
    private billing: BillingService,
    private invoices: BillingInvoiceService,
    private notifications: BillingNotificationService,
    private credits: CreditsService,
  ) {}

  // ─── Prepaid credits ────────────────────────────────────────────────────────

  /** Balances, packs for the business's AI model, autopay state, ledger. */
  @Get('credits')
  creditSummary(@BusinessId() businessId: string) {
    return this.credits.summary(businessId);
  }

  @Patch('credits/thresholds')
  setCreditThresholds(@BusinessId() businessId: string, @Body() dto: CreditThresholdsDto) {
    return this.credits.setThresholds(businessId, dto);
  }

  /** One-time purchase of a pack through Razorpay Checkout. */
  @Post('credits/checkout')
  creditCheckout(@BusinessId() businessId: string, @Body() dto: CreditCheckoutDto) {
    return this.credits.createCheckout(businessId, dto.pack_id);
  }

  /** Checkout success (manual purchase or autopay setup): verify, add credits. */
  @Post('credits/verify')
  verifyCreditCheckout(@BusinessId() businessId: string, @Body() dto: VerifyOrderDto) {
    return this.credits.verifyCheckout(businessId, dto);
  }

  /** Start autopay: pay for the first pack and approve future top-ups. */
  @Post('credits/autopay')
  setupAutopay(@BusinessId() businessId: string, @Body() dto: AutopaySetupDto) {
    return this.credits.setupAutopay(businessId, dto);
  }

  @Patch('credits/autopay')
  updateAutopay(@BusinessId() businessId: string, @Body() dto: AutopayPacksDto) {
    return this.credits.updateAutopayPacks(businessId, dto);
  }

  @Delete('credits/autopay')
  disableAutopay(@BusinessId() businessId: string) {
    return this.credits.disableAutopay(businessId);
  }

  /** Mock mode only: settle a pending credits order without Razorpay. */
  @Post('dev/simulate-credits-paid')
  simulateCreditsPaid(@BusinessId() businessId: string, @Body() dto: SimulateCreditsDto) {
    return this.credits.simulatePaid(businessId, dto.order_id);
  }

  /**
   * Paywall probe: is this account entitled to the dashboard?
   * Entitled = allowlisted email, paid onboarding, or active 10-day trial.
   */
  @Get('access')
  access(@BusinessId() businessId: string, @CurrentUser() user: any) {
    return this.billing.access(businessId, user?.email);
  }

  @Post('coupon/validate')
  validateCoupon(@BusinessId() businessId: string, @Body() dto: CouponDto) {
    return this.billing.quoteOnboarding(dto.code, businessId, planOf(dto.plan));
  }

  /** Full-price quote (no coupon) for ?plan=MONTHLY|YEARLY: already reflects any paid trial credit. */
  @Get('onboarding/quote')
  onboardingQuote(@BusinessId() businessId: string, @Query('plan') plan?: string) {
    return this.billing.quoteOnboardingPlain(businessId, planOf(plan));
  }

  /** `tier` picks the plan: STARTER (₹5,000 · 15d) or STANDARD (₹10,000 · 10d). */
  @Post('checkout/trial')
  createTrialCheckout(@BusinessId() businessId: string, @Body() dto: { tier?: string }) {
    const tier = isTrialTier(dto?.tier) ? dto.tier : DEFAULT_TRIAL_TIER;
    return this.billing.createTrialCheckout(businessId, tier);
  }

  /** Browser-side checkout success: verify signature, activate immediately. */
  @Post('checkout/trial/verify')
  verifyTrialCheckout(@BusinessId() businessId: string, @Body() dto: VerifyOrderDto) {
    return this.billing.verifyTrialCheckout(businessId, dto);
  }

  @Post('checkout/onboarding/verify')
  verifyOnboardingCheckout(@BusinessId() businessId: string, @Body() dto: VerifySubscriptionDto) {
    return this.billing.verifyOnboardingCheckout(businessId, dto);
  }

  @Post('checkout/onboarding')
  createOnboardingCheckout(@BusinessId() businessId: string, @Body() dto: OnboardingCheckoutDto) {
    return this.billing.createOnboardingCheckout(businessId, dto.code, planOf(dto.plan));
  }

  /** Pay for the next month / year of the plan (renew, or switch to yearly). */
  @Post('checkout/renewal')
  createRenewalCheckout(@BusinessId() businessId: string, @Body() dto: RenewalCheckoutDto) {
    return this.billing.createRenewalCheckout(businessId, dto.plan);
  }

  @Post('checkout/renewal/verify')
  verifyRenewalCheckout(@BusinessId() businessId: string, @Body() dto: VerifyOrderDto) {
    return this.billing.verifyRenewalCheckout(businessId, dto);
  }

  @Get('summary')
  summary(@BusinessId() businessId: string) {
    return this.billing.summary(businessId);
  }

  @Get('usage')
  usage(@BusinessId() businessId: string, @Query() query: UsageQueryDto) {
    return this.billing.monthlyUsage(businessId, query.month);
  }

  /** Connection status + masked previews for the tenant's own keys. */
  @Get('keys')
  getKeys(@BusinessId() businessId: string) {
    return this.billing.getTenantKeys(businessId);
  }

  /** Tenant saves their OWN Bolna/AiSensy keys; Bolna key is verified first. */
  @Patch('keys')
  setKeys(@BusinessId() businessId: string, @Body() dto: SetKeysDto) {
    return this.billing.setTenantKeys(businessId, dto);
  }

  @Get('notifications')
  notifications_(@BusinessId() businessId: string) {
    return this.notifications.listForTenant(businessId);
  }

  @Patch('notifications/:id/read')
  markRead(@BusinessId() businessId: string, @Param('id') id: string) {
    return this.notifications.markRead(id, businessId);
  }

  @Get('invoices')
  listInvoices(@BusinessId() businessId: string) {
    return this.invoices.listForTenant(businessId);
  }

  @Get('invoices/:id/pdf')
  async invoicePdf(
    @BusinessId() businessId: string,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const url = await this.invoices.signedPdfUrl(businessId, id);
    res.json({ success: true, data: { url } });
  }

  // ─── Dev simulator: only usable while Razorpay is in mock mode ────────────

  @Post('dev/simulate-onboarding-paid')
  simulateOnboardingPaid(@BusinessId() businessId: string) {
    return this.billing.simulateOnboardingPaid(businessId);
  }

  @Post('dev/simulate-monthly-charge')
  simulateMonthlyCharge(@BusinessId() businessId: string) {
    return this.billing.simulateMonthlyCharge(businessId);
  }

  @Post('dev/simulate-trial-paid')
  simulateTrialPaid(@BusinessId() businessId: string) {
    return this.billing.simulateTrialPaid(businessId);
  }

  @Post('dev/simulate-mandate-failure')
  simulateMandateFailure(@BusinessId() businessId: string) {
    return this.billing.simulateMandateFailure(businessId);
  }
}
