import { BillingPlan, planAmountPaise, planFromAmount } from './billing-math.util';

/** Days before the plan end date that the renewal reminder starts showing. */
export const PLAN_REMINDER_DAYS = 5;
/** Days after the plan end date that calls and WhatsApp keep working. */
export const PLAN_GRACE_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One-off cutoffs that replace the 3-day grace for a single plan period.
 * Applies only while the plan end date is still `endsAt`; once the business
 * pays, the end date moves and the normal 5-day / 3-day rule takes over.
 */
const ONE_OFF_BLOCK_AT: Record<string, { endsAt: string; blocksAt: string }> = {
  // Aeromen Clothing LLP and Siddhivinayak Vanities LLP: plan end 23 Dec 2026,
  // calls and WhatsApp stop from 24 Dec 2026 00:00 IST if unpaid
  '30868203-6e76-4fb1-821c-dbdfbc93566c': { endsAt: '2026-12-22T18:30:00Z', blocksAt: '2026-12-23T18:30:00Z' },
  '84f57d34-8107-45e0-8475-bfb8bdeb88c4': { endsAt: '2026-12-22T18:30:00Z', blocksAt: '2026-12-23T18:30:00Z' },
};

/**
 * NONE     no plan to renew (internal / demo / never paid): nothing shown, nothing blocked
 * OK       plan running, end date more than 5 days away
 * ENDING   end date within 5 days: reminder banner
 * GRACE    end date passed, within 3 days: popup, calls and WhatsApp still work
 * EXPIRED  more than 3 days past the end date: calls and WhatsApp blocked
 */
export type PlanPhase = 'NONE' | 'OK' | 'ENDING' | 'GRACE' | 'EXPIRED';

export interface PlanStatus {
  phase: PlanPhase;
  plan: BillingPlan | null;
  /** Date the current plan period ends (renewal due) */
  ends_at: Date | null;
  /** When calls and WhatsApp stop if still unpaid */
  blocks_at: Date | null;
  /** Whole days until the end date (negative once passed) */
  days_left: number | null;
  /** Amount to renew the current plan, in paise */
  amount: number | null;
  /** Renewal is taken by the Razorpay auto-debit, not a manual payment */
  auto_debit: boolean;
}

export function planStatus(
  sub: {
    business_id?: string;
    next_debit_date: Date | null;
    plan_amount: number;
    status: string;
    mandate_type: string | null;
  } | null,
  onboardingStatus: string | null | undefined,
  now: Date = new Date(),
): PlanStatus {
  const none: PlanStatus = {
    phase: 'NONE', plan: null, ends_at: null, blocks_at: null, days_left: null, amount: null, auto_debit: false,
  };
  // Only businesses that are past onboarding have a plan to renew. Sign-ups
  // that never paid are already behind the paywall; internal tenants have no
  // subscription row at all.
  if (!sub?.next_debit_date || !onboardingStatus || onboardingStatus === 'PENDING') return none;
  if (sub.status === 'CANCELLED') return none;

  const plan = planFromAmount(sub.plan_amount);
  const endsAt = sub.next_debit_date;
  const oneOff = sub.business_id ? ONE_OFF_BLOCK_AT[sub.business_id] : undefined;
  const blocksAt =
    oneOff && new Date(oneOff.endsAt).getTime() === endsAt.getTime()
      ? new Date(oneOff.blocksAt)
      : new Date(endsAt.getTime() + PLAN_GRACE_DAYS * DAY_MS);
  const autoDebit =
    sub.status === 'ACTIVE' && !!sub.mandate_type && sub.mandate_type !== 'offline';
  const msLeft = endsAt.getTime() - now.getTime();
  const daysLeft = Math.ceil(msLeft / DAY_MS);

  let phase: PlanPhase;
  if (now >= blocksAt) phase = 'EXPIRED';
  else if (now >= endsAt) phase = 'GRACE';
  // An active auto-debit renews by itself: no reminder needed
  else if (msLeft <= PLAN_REMINDER_DAYS * DAY_MS && !autoDebit) phase = 'ENDING';
  else phase = 'OK';

  return {
    phase,
    plan,
    ends_at: endsAt,
    blocks_at: blocksAt,
    days_left: daysLeft,
    amount: planAmountPaise(plan),
    auto_debit: autoDebit,
  };
}

/**
 * End of the next plan period after a renewal payment. Paying late does not
 * shift the cycle (paid on 25 Dec for a 23 Dec end date → next end 23 Jan),
 * unless the plan lapsed more than a whole period ago: then it starts today.
 */
export function nextPeriodEnd(currentEnd: Date | null, plan: BillingPlan, now: Date = new Date()): Date {
  const periodDays = plan === 'YEARLY' ? 365 : 31;
  const base =
    currentEnd && now.getTime() - currentEnd.getTime() < periodDays * DAY_MS
      ? currentEnd
      : now;
  const out = new Date(base);
  if (plan === 'YEARLY') out.setFullYear(out.getFullYear() + 1);
  else out.setMonth(out.getMonth() + 1);
  return out;
}

const fmt = (d: Date) =>
  d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;

/** Banner for the dashboard and Billing & Usage, or null when nothing to say. */
export function planBanner(s: PlanStatus): { id: string; kind: string; message: string } | null {
  if (!s.ends_at || !s.blocks_at || !s.amount) return null;
  const what = s.plan === 'YEARLY' ? 'yearly plan' : 'monthly plan';
  if (s.phase === 'ENDING') {
    return {
      id: 'plan-ending',
      kind: 'PLAN_ENDING',
      message: `Your ${what} ends on ${fmt(s.ends_at)}. Pay ${rupees(s.amount)} to renew. Unpaid plans stop AI calls and WhatsApp from ${fmt(s.blocks_at)}.`,
    };
  }
  if (s.phase === 'GRACE') {
    return {
      id: 'plan-grace',
      kind: 'PLAN_GRACE',
      message: `Your ${what} ended on ${fmt(s.ends_at)}. Pay ${rupees(s.amount)} to renew. AI calls and WhatsApp stop on ${fmt(s.blocks_at)} if unpaid.`,
    };
  }
  if (s.phase === 'EXPIRED') {
    return {
      id: 'plan-expired',
      kind: 'PLAN_EXPIRED',
      message: `Your ${what} ended on ${fmt(s.ends_at)}. AI calls and WhatsApp are stopped until you pay ${rupees(s.amount)}. Your credits are kept.`,
    };
  }
  return null;
}

/** Error text when a call or message is refused because the plan lapsed. */
export function planBlockedMessage(s: PlanStatus): string {
  return `Plan not renewed: it ended on ${s.ends_at ? fmt(s.ends_at) : '-'}. Pay for your plan in Billing & Usage to restart AI calls and WhatsApp.`;
}
