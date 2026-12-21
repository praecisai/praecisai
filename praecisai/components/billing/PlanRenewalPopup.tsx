'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CalendarClock, PauseCircle } from 'lucide-react';
import { useBillingAccess } from '../../lib/api/hooks';
import { usePayPlan } from './usePayPlan';

function fmt(d: string) {
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Shown over the dashboard once the plan end date has passed:
 * GRACE (calls and WhatsApp still on for 3 days) and EXPIRED (both stopped).
 * The grace popup closes for the day; the stopped popup comes back on every
 * visit until the plan is paid. The dashboard itself stays usable.
 */
export function PlanRenewalPopup() {
  const { data: access } = useBillingAccess();
  const s = access?.plan_status;
  const { pay, paying } = usePayPlan();
  const [open, setOpen] = useState(false);
  const phase: string | undefined = s?.phase;
  const key = s?.ends_at ? `praecis_plan_popup_${phase}_${s.ends_at}_${new Date().toDateString()}` : '';

  useEffect(() => {
    if (phase !== 'GRACE' && phase !== 'EXPIRED') return setOpen(false);
    if (phase === 'EXPIRED') return setOpen(true);
    try {
      setOpen(!window.localStorage.getItem(key));
    } catch {
      setOpen(true);
    }
  }, [phase, key]);

  if (!open || !s) return null;

  function close() {
    if (phase === 'EXPIRED') return setOpen(false);
    try {
      window.localStorage.setItem(key, '1');
    } catch {
      // storage unavailable: closes for this page only
    }
    setOpen(false);
  }

  const expired = phase === 'EXPIRED';
  const plan: 'MONTHLY' | 'YEARLY' = s.plan === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
  const amount = `₹${(s.amount / 100).toLocaleString('en-IN')}`;
  const color = expired ? '#C62828' : '#E65100';
  const Icon = expired ? PauseCircle : CalendarClock;

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4"
      style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)' }}
      onClick={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-popup-title"
        className="glass-card w-full max-w-sm p-5 sm:p-6 flex flex-col gap-4 max-h-[90vh] overflow-y-auto"
        style={{ boxShadow: '0 24px 64px rgba(0,0,0,0.25)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div
            className="w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0"
            style={{ background: `${color}18` }}
          >
            <Icon size={17} style={{ color }} strokeWidth={1.75} />
          </div>
          <div className="min-w-0">
            <p id="plan-popup-title" className="font-semibold text-sm text-[var(--dark-brown)]">
              {expired ? 'AI calls and WhatsApp are stopped' : 'Your plan has ended'}
            </p>
            <p className="text-xs mt-1 leading-relaxed text-[var(--walnut)]">
              {expired
                ? `Your ${plan === 'YEARLY' ? 'yearly' : 'monthly'} plan ended on ${fmt(s.ends_at)}. Pay ${amount} to restart them. Your credits and data are kept.`
                : `Your ${plan === 'YEARLY' ? 'yearly' : 'monthly'} plan ended on ${fmt(s.ends_at)}. Pay ${amount} to renew. AI calls and WhatsApp stop on ${fmt(s.blocks_at)} if unpaid.`}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Link
            href="/dashboard/billing"
            onClick={close}
            className="px-4 py-2 rounded-lg text-sm font-medium border text-[var(--walnut)] hover:bg-[rgba(127,85,57,0.06)]"
            style={{ borderColor: 'rgba(176,137,104,0.35)' }}
          >
            See plans
          </Link>
          <button
            onClick={() => pay(plan, () => setOpen(false))}
            disabled={!!paying}
            className="px-4 py-2 rounded-lg text-sm font-medium hover:opacity-90 disabled:opacity-60"
            style={{ background: 'linear-gradient(135deg,#7F5539,#9C6644)', color: '#FFFDF9' }}
          >
            {paying ? 'Opening…' : `Pay ${amount}`}
          </button>
        </div>
      </div>
    </div>
  );
}
