'use client';

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { TopHeader } from '../../../components/layout/Sidebar';
import { BillingBanners } from '../../../components/shared/BillingBanners';
import { Select } from '../../../components/ui/Select';
import { CreditsPanel } from '../../../components/billing/CreditsPanel';
import { usePayPlan } from '../../../components/billing/usePayPlan';
import {
  useBillingSummary,
  useBillingAccess,
  useBillingUsage,
  useInvoicePdf,
  useSimulateMonthlyCharge,
  formatPaise,
} from '../../../lib/api/hooks';
import {
  CreditCard, PhoneCall, Download, CalendarClock, BadgeCheck, FlaskConical, PlayCircle, Search,
} from 'lucide-react';

function fmtDate(d: string | Date | null | undefined) {
  if (!d) return '-';
  const date = new Date(d);
  return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;
}

const SUB_STATUS_COLORS: Record<string, string> = {
  ACTIVE: '#2E7D32',
  PENDING: '#B8860B',
  HALTED: '#C62828',
  CANCELLED: '#6B7280',
};

function monthOptions(): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  const now = new Date();
  for (let i = 0; i < 12; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    out.push({ value, label });
  }
  return out;
}

export default function BillingPage() {
  const { data: summary, isLoading } = useBillingSummary();
  const [month, setMonth] = useState<string>(monthOptions()[0].value);
  const { data: usage, isLoading: usageLoading } = useBillingUsage(month);
  const pdf = useInvoicePdf();
  const simulateCharge = useSimulateMonthlyCharge();
  const { data: access } = useBillingAccess();
  const planStatus = access?.plan_status;
  const { pay, paying } = usePayPlan();
  // Per-call table filters (client-side, over the month's calls)
  const [callSearch, setCallSearch] = useState('');
  const [onlyRecorded, setOnlyRecorded] = useState(false);
  const perCall: any[] = usage?.calls?.per_call ?? [];
  const recordedCount = perCall.filter((c) => c.recording_url).length;
  const visibleCalls = perCall.filter(
    (c) =>
      (!onlyRecorded || c.recording_url) &&
      (!callSearch.trim() || String(c.customer).toLowerCase().includes(callSearch.trim().toLowerCase())),
  );

  const sub = summary?.subscription;
  const onboarding = summary?.onboarding_payment;
  const needsOnboarding =
    !isLoading && summary && !['PAID', 'ACTIVE'].includes(summary.onboarding_status);

  async function openInvoice(id: string) {
    try {
      const { url } = await pdf.mutateAsync(id);
      window.open(url, '_blank');
    } catch (err: any) {
      toast.error(err.message || 'Could not open invoice');
    }
  }

  return (
    <>
      <TopHeader title="Billing & Usage" subtitle="Credits · autopay · usage · invoices" />
      <div className="p-4 sm:p-6 space-y-5">
        <BillingBanners />

        {needsOnboarding && (
          <div
            className="glass-card p-5 flex flex-col sm:flex-row sm:items-center gap-4 justify-between"
            style={{ borderLeft: '4px solid var(--mahogany)' }}
          >
            <div>
              <p className="font-semibold text-[var(--dark-brown)]">Choose your plan</p>
              <p className="text-sm text-[var(--walnut)] mt-1">
                ₹5,000 per month, or ₹40,000 per year (save ₹20,000). No setup fee, no GST. Apply a discount coupon if you have one.
              </p>
            </div>
            <Link
              href="/dashboard/billing/onboarding"
              className="btn-primary px-5 py-2.5 rounded-lg text-sm font-semibold text-center"
              style={{ background: 'var(--mahogany)', color: 'var(--cream)' }}
            >
              Pick a plan
            </Link>
          </div>
        )}

        {/* ── a. Prepaid credits (balances, buy, autopay, history) ───────── */}
        <CreditsPanel />

        {/* ── b. Praecis subscription ─────────────────────────────────── */}
        <div className="glass-card p-5">
          <div className="flex items-center gap-2 mb-4">
            <CreditCard size={18} className="text-[var(--mahogany)]" />
            <h2 className="font-semibold text-[var(--dark-brown)]">Praecis Subscription</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="p-4 rounded-xl" style={{ background: 'var(--sand)' }}>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--walnut)]">
                {sub?.mandate_type === 'offline' ? 'Plan ends on' : 'Next auto-debit'}
              </p>
              <p className="text-lg font-bold text-[var(--dark-brown)] mt-1 flex items-center gap-2">
                <CalendarClock size={16} className="text-[var(--mahogany)]" />
                {sub?.next_debit_date ? fmtDate(sub.next_debit_date) : '-'}
              </p>
              <p className="text-xs text-[var(--walnut)] mt-1">
                {sub?.plan === 'YEARLY' ? '₹40,000 per year, no GST' : '₹5,000 per month, no GST'}
              </p>
            </div>
            <div className="p-4 rounded-xl" style={{ background: 'var(--sand)' }}>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--walnut)]">Mandate status</p>
              <p className="mt-1">
                <span
                  className="text-xs px-2.5 py-1 rounded-full font-semibold inline-block"
                  style={{
                    background: `${SUB_STATUS_COLORS[sub?.status] ?? '#6B7280'}18`,
                    color: SUB_STATUS_COLORS[sub?.status] ?? '#6B7280',
                    border: `1px solid ${SUB_STATUS_COLORS[sub?.status] ?? '#6B7280'}40`,
                  }}
                >
                  {sub?.status ?? 'NOT SET UP'}
                </span>
              </p>
              <p className="text-xs text-[var(--walnut)] mt-2">
                {sub?.mandate_type === 'offline'
                  ? 'Paid directly to PraecisAI: no auto-debit'
                  : sub?.mandate_type
                    ? `Auto-debit via ${String(sub.mandate_type).toUpperCase()}`
                    : 'UPI Autopay or card mandate'}
              </p>
            </div>
            <div className="p-4 rounded-xl" style={{ background: 'var(--sand)' }}>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--walnut)]">First payment</p>
              {onboarding ? (
                <>
                  <p className="text-lg font-bold text-[var(--dark-brown)] mt-1 flex items-center gap-2">
                    <BadgeCheck size={16} style={{ color: '#2E7D32' }} />
                    {formatPaise(onboarding.total_amount)}
                  </p>
                  <p className="text-xs text-[var(--walnut)] mt-1">
                    {onboarding.setup_component > 0
                      ? `Setup ${formatPaise(onboarding.setup_component)} · First month ${formatPaise(onboarding.subscription_component)}`
                      : sub?.plan === 'YEARLY'
                        ? 'Yearly plan · first 12 months · no setup fee'
                        : 'Monthly plan · first month · no setup fee'}
                    {onboarding.gst_amount > 0 ? ` · GST ${formatPaise(onboarding.gst_amount)}` : ''}
                    {onboarding.trial_credit_amount > 0 ? ` · Trial adjusted -${formatPaise(onboarding.trial_credit_amount)}` : ''}
                    {onboarding.coupon ? ` · Coupon ${onboarding.coupon.code} (${onboarding.coupon.percent}%)` : ''}
                  </p>
                </>
              ) : (
                <p className="text-sm text-[var(--walnut)] mt-2">Not paid yet</p>
              )}
            </div>
          </div>

          {/* Pay for the next period, or switch to yearly */}
          {planStatus && planStatus.phase !== 'NONE' && (
            <div
              className="mt-4 p-4 rounded-xl flex flex-col lg:flex-row lg:items-center gap-3 justify-between"
              style={{ border: '1px solid rgba(176,137,104,0.35)' }}
            >
              <div className="text-sm text-[var(--dark-brown)]">
                <p className="font-semibold">
                  {planStatus.phase === 'EXPIRED'
                    ? 'Plan not renewed: AI calls and WhatsApp are stopped'
                    : planStatus.phase === 'GRACE'
                      ? `Plan ended on ${fmtDate(planStatus.ends_at)}`
                      : `Plan active until ${fmtDate(planStatus.ends_at)}`}
                </p>
                <p className="text-xs text-[var(--walnut)] mt-1">
                  {planStatus.auto_debit
                    ? 'Renews automatically by auto-debit.'
                    : planStatus.phase === 'GRACE'
                      ? `Pay to renew. AI calls and WhatsApp stop on ${fmtDate(planStatus.blocks_at)} if unpaid.`
                      : planStatus.phase === 'EXPIRED'
                        ? 'Pay to restart them. Your credits are kept.'
                        : 'Paying now adds a full period after the current end date.'}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {!planStatus.auto_debit && planStatus.plan !== 'YEARLY' && (
                  <button
                    onClick={() => pay('MONTHLY')}
                    disabled={!!paying}
                    className="px-4 py-2 rounded-lg text-sm font-semibold disabled:opacity-60"
                    style={{ background: 'var(--mahogany)', color: 'var(--cream)' }}
                  >
                    {paying === 'MONTHLY' ? 'Opening…' : 'Pay ₹5,000 for 1 month'}
                  </button>
                )}
                {planStatus.plan === 'YEARLY' && !planStatus.auto_debit ? (
                  <button
                    onClick={() => pay('YEARLY')}
                    disabled={!!paying}
                    className="px-4 py-2 rounded-lg text-sm font-semibold disabled:opacity-60"
                    style={{ background: 'var(--mahogany)', color: 'var(--cream)' }}
                  >
                    {paying === 'YEARLY' ? 'Opening…' : 'Pay ₹40,000 for 1 year'}
                  </button>
                ) : planStatus.plan !== 'YEARLY' ? (
                  <button
                    onClick={() => pay('YEARLY')}
                    disabled={!!paying}
                    className="px-4 py-2 rounded-lg text-sm font-semibold border text-[var(--mahogany)] disabled:opacity-60"
                    style={{ borderColor: 'var(--caramel)' }}
                  >
                    {paying === 'YEARLY' ? 'Opening…' : 'Switch to yearly: ₹40,000 for 1 year'}
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {/* Invoices */}
          <div className="mt-5">
            <p className="text-sm font-semibold text-[var(--dark-brown)] mb-2">Invoices</p>
            {summary?.invoices?.length ? (
              <div className="overflow-x-auto">
                <table className="data-table w-full min-w-[560px]">
                  <thead>
                    <tr>
                      <th className="text-left">Invoice No</th>
                      <th className="text-left">Type</th>
                      <th className="text-left">Date</th>
                      <th className="text-right">Total</th>
                      <th className="text-right">PDF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.invoices.map((inv: any) => (
                      <tr key={inv.id}>
                        <td className="text-sm font-medium text-[var(--dark-brown)]">{inv.invoice_number}</td>
                        <td className="text-xs text-[var(--walnut)]">
                          {inv.payment?.type === 'ONBOARDING'
                            ? 'First payment'
                            : inv.payment?.type === 'TRIAL'
                              ? 'Trial'
                              : inv.payment?.type === 'CREDITS'
                                ? 'Credits'
                                : 'Subscription'}
                        </td>
                        <td className="text-xs text-[var(--walnut)]">{fmtDate(inv.created_at)}</td>
                        <td className="text-right text-sm font-semibold text-[var(--dark-brown)]">{formatPaise(inv.total)}</td>
                        <td className="text-right">
                          <button
                            onClick={() => openInvoice(inv.id)}
                            className="p-1.5 rounded-md text-[var(--walnut)] hover:text-[var(--mahogany)]"
                            title="Download invoice PDF"
                          >
                            <Download size={15} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-[var(--walnut)]">No invoices yet</p>
            )}
          </div>
        </div>

        {/* ── c. Usage this month (in credits) ────────────────────────── */}
        <div className="glass-card p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2">
              <PhoneCall size={18} className="text-[var(--mahogany)]" />
              <h2 className="font-semibold text-[var(--dark-brown)]">Usage: {monthOptions().find((m) => m.value === month)?.label}</h2>
            </div>
            <Select
              value={month}
              onChange={setMonth}
              className="w-48"
              searchable={false}
              options={monthOptions()}
            />
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { label: 'AI calls made', value: usage?.calls?.made ?? '-' },
              { label: 'Call credits used', value: usage?.calls?.credits_used ?? '-' },
              { label: 'WhatsApp messages sent', value: usage?.whatsapp?.sent ?? '-' },
              { label: 'WhatsApp credits used', value: usage?.whatsapp?.credits_used ?? '-' },
            ].map((card) => (
              <div key={card.label} className="p-4 rounded-xl" style={{ background: 'var(--sand)' }}>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--walnut)]">{card.label}</p>
                <p className="text-xl font-bold text-[var(--dark-brown)] mt-1">{usageLoading ? '…' : card.value}</p>
              </div>
            ))}
          </div>

          <p className="text-xs text-[var(--walnut)] mt-3">
            1 call credit = 1 minute. Each answered call is rounded up to the next full minute · 1 WhatsApp credit = 1
            message sent. Calls nobody answered and messages that failed use no credits.
          </p>

          {perCall.length > 0 && (
            <details className="mt-3" open>
              <summary className="text-sm font-medium text-[var(--mahogany)] cursor-pointer">
                Per-call detail ({perCall.length} calls · {recordedCount} with recording)
              </summary>
              <div className="flex flex-wrap items-center gap-3 mt-3">
                <div className="relative">
                  <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--walnut)]" />
                  <input
                    value={callSearch}
                    onChange={(e) => setCallSearch(e.target.value)}
                    placeholder="Search customer"
                    className="pl-8 pr-3 py-1.5 rounded-lg border text-xs bg-transparent text-[var(--dark-brown)]"
                    style={{ borderColor: 'var(--caramel)' }}
                  />
                </div>
                <label className="flex items-center gap-1.5 text-xs cursor-pointer select-none text-[var(--dark-brown)]">
                  <input type="checkbox" checked={onlyRecorded} onChange={(e) => setOnlyRecorded(e.target.checked)} />
                  Only calls with a recording
                </label>
                {visibleCalls.length !== perCall.length && (
                  <span className="text-xs text-[var(--walnut)]">Showing {visibleCalls.length} of {perCall.length}</span>
                )}
              </div>
              <div className="overflow-x-auto mt-2">
                <table className="data-table w-full min-w-[680px]">
                  <thead>
                    <tr>
                      <th className="text-left">Date</th>
                      <th className="text-left">Customer</th>
                      <th className="text-left">Status</th>
                      <th className="text-right">Duration</th>
                      <th className="text-right">Credits used</th>
                      <th className="text-right">Recording</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleCalls.map((c: any) => (
                      <tr key={c.id}>
                        <td className="text-xs text-[var(--walnut)]">{fmtDate(c.at)}</td>
                        <td className="text-sm text-[var(--dark-brown)]">{c.customer}</td>
                        <td className="text-xs text-[var(--walnut)]">{c.status}</td>
                        <td className="text-right text-xs text-[var(--walnut)]">
                          {c.duration_seconds != null ? `${Math.round(c.duration_seconds / 6) / 10} min` : '-'}
                        </td>
                        <td className="text-right text-xs text-[var(--walnut)]">
                          {c.credits_used != null ? c.credits_used.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '-'}
                        </td>
                        <td className="text-right text-xs">
                          {c.recording_url ? (
                            <a
                              href={c.recording_url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-medium text-[var(--mahogany)] hover:underline underline-offset-2"
                            >
                              <PlayCircle size={13} /> Listen
                            </a>
                          ) : (
                            <span className="text-[var(--walnut)]">-</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </div>

        {/* Test-mode helper: only meaningful while Razorpay runs in mock mode */}
        {sub && (
          <div className="glass-card p-4 flex flex-col sm:flex-row items-start sm:items-center gap-3 justify-between">
            <p className="text-xs text-[var(--walnut)] flex items-center gap-2">
              <FlaskConical size={14} /> Test mode helper: simulate the next subscription auto-debit (works only while Razorpay keys are not configured)
            </p>
            <button
              onClick={() =>
                simulateCharge.mutate(undefined, {
                  onSuccess: () => toast.success('Monthly charge simulated'),
                  onError: (e: any) => toast.error(e.message),
                })
              }
              className="px-3 py-1.5 rounded-lg text-xs font-semibold border text-[var(--mahogany)]"
              style={{ borderColor: 'var(--caramel)' }}
            >
              Simulate monthly debit
            </button>
          </div>
        )}
      </div>
    </>
  );
}
