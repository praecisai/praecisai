'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { FileBarChart, Loader2, Send } from 'lucide-react';
import {
  useAdminOwnerReports,
  useAdminUpdateOwnerReports,
  useAdminSendOwnerReportsNow,
} from '../../lib/api/hooks';

const REPORTS: Array<{ key: string; label: string }> = [
  { key: 'POSITIVE', label: 'Positive Report' },
  { key: 'NEGATIVE', label: 'Negative Report' },
  { key: 'ESCALATION', label: 'Escalation Report' },
  { key: 'OVERVIEW', label: 'Segment Overview' },
];

// 30-minute steps: the backend checks every half hour
const TIMES = Array.from({ length: 48 }, (_, i) => {
  const h = String(Math.floor(i / 2)).padStart(2, '0');
  return `${h}:${i % 2 ? '30' : '00'}`;
});

function timeLabel(t: string) {
  const [h, m] = t.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

function errMsg(e: any): string {
  const m = e?.response?.data?.message ?? e?.message ?? 'Something went wrong';
  return Array.isArray(m) ? m.join(', ') : String(m);
}

/**
 * Admin tenant page: nightly WhatsApp reports to the business owner. The
 * selected Reports-page summaries (with the PDF attached) go to the numbers
 * below every day at the chosen IST time, from this tenant's own AiSensy number.
 */
export function OwnerReportsCard({ tenantId }: { tenantId: string }) {
  const { data, isLoading } = useAdminOwnerReports(tenantId);
  const update = useAdminUpdateOwnerReports(tenantId);
  const sendNow = useAdminSendOwnerReportsNow(tenantId);

  const [enabled, setEnabled] = useState(false);
  const [phones, setPhones] = useState('');
  const [time, setTime] = useState('22:00');
  const [types, setTypes] = useState<string[]>(REPORTS.map((r) => r.key));

  useEffect(() => {
    if (!data) return;
    setEnabled(!!data.enabled);
    setPhones((data.phones ?? []).join(', '));
    setTime(data.time ?? '22:00');
    setTypes(data.types?.length ? data.types : REPORTS.map((r) => r.key));
  }, [data]);

  const phoneList = phones
    .split(/[,;\n]/)
    .map((p) => p.trim())
    .filter(Boolean);

  function save() {
    update.mutate(
      { enabled, phones: phoneList, time, types },
      {
        onSuccess: () =>
          toast.success(enabled ? `Owner reports on: daily at ${timeLabel(time)}` : 'Owner reports saved (off)'),
        onError: (e: any) => toast.error(errMsg(e)),
      },
    );
  }

  function testNow() {
    sendNow.mutate(
      { types },
      {
        onSuccess: (res) => {
          const ok = res.results.filter((r) => r.ok).length;
          const bad = res.results.filter((r) => !r.ok);
          if (bad.length === 0) toast.success(`Sent ${ok} report message(s)`);
          else toast.error(`Sent ${ok}, failed ${bad.length}: ${bad[0].error}`);
        },
        onError: (e: any) => toast.error(errMsg(e)),
      },
    );
  }

  if (isLoading) {
    return (
      <div className="glass-card p-5">
        <p className="text-xs text-[var(--walnut)]">Loading owner reports…</p>
      </div>
    );
  }

  const savedPhones: string[] = data?.phones ?? [];
  const dirty =
    !!data &&
    (enabled !== !!data.enabled ||
      phoneList.join(',') !== savedPhones.join(',') ||
      time !== data.time ||
      [...types].sort().join(',') !== [...(data.types ?? [])].sort().join(','));

  return (
    <div className="glass-card p-5">
      <div className="flex items-center justify-between gap-2 mb-1">
        <h2 className="text-sm font-semibold text-[var(--dark-brown)] flex items-center gap-2">
          <FileBarChart size={15} className="text-[var(--mahogany)]" /> Owner WhatsApp reports
        </h2>
        <button
          type="button"
          onClick={() => setEnabled((v) => !v)}
          className="relative w-10 h-5 rounded-full transition-colors"
          style={{ background: enabled ? '#2E7D32' : 'var(--caramel)' }}
          aria-label="Toggle owner reports"
        >
          <span
            className="absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all"
            style={{ left: enabled ? '22px' : '2px' }}
          />
        </button>
      </div>
      <p className="text-[11px] text-[var(--walnut)] mb-3">
        Every day at the chosen time (IST) the owner gets each report on WhatsApp with its PDF, from this
        business&apos;s AiSensy number. Customers are never messaged by this.
      </p>

      <label className="block text-[11px] font-semibold text-[var(--walnut)] uppercase tracking-wider mb-1">
        Owner number(s)
      </label>
      <input
        value={phones}
        onChange={(e) => setPhones(e.target.value)}
        placeholder="9876543210, 9123456780"
        className="w-full px-3 py-2 rounded-lg text-sm border bg-[var(--surface-warm)] text-[var(--dark-brown)]"
        style={{ borderColor: 'var(--caramel)' }}
      />
      <p className="text-[10px] text-[var(--walnut)] mt-1">Up to 5, comma separated. 10 digits are treated as +91.</p>

      <label className="block text-[11px] font-semibold text-[var(--walnut)] uppercase tracking-wider mb-1 mt-3">
        Send time (IST)
      </label>
      <select
        value={time}
        onChange={(e) => setTime(e.target.value)}
        className="w-full px-3 py-2 rounded-lg text-sm border bg-[var(--surface-warm)] text-[var(--dark-brown)]"
        style={{ borderColor: 'var(--caramel)' }}
      >
        {TIMES.map((t) => (
          <option key={t} value={t}>
            {timeLabel(t)}
          </option>
        ))}
      </select>

      <p className="text-[11px] font-semibold text-[var(--walnut)] uppercase tracking-wider mb-1 mt-3">Reports</p>
      <div className="grid grid-cols-2 gap-1.5">
        {REPORTS.map((r) => (
          <label key={r.key} className="flex items-center gap-1.5 text-xs text-[var(--dark-brown)]">
            <input
              type="checkbox"
              checked={types.includes(r.key)}
              onChange={(e) =>
                setTypes((cur) => (e.target.checked ? [...cur, r.key] : cur.filter((k) => k !== r.key)))
              }
            />
            {r.label}
          </label>
        ))}
      </div>

      {data?.last_status && (
        <p className="text-[10px] text-[var(--walnut)] mt-3 break-words">Last run: {data.last_status}</p>
      )}

      <div className="flex gap-2 mt-3">
        <button
          onClick={save}
          disabled={!dirty || update.isPending || types.length === 0}
          className="flex-1 py-2 rounded-lg text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
          style={{ background: 'var(--mahogany)', color: 'var(--cream)' }}
        >
          {update.isPending && <Loader2 size={14} className="animate-spin" />}
          Save
        </button>
        <button
          onClick={testNow}
          disabled={dirty || sendNow.isPending || savedPhones.length === 0 || types.length === 0}
          title={dirty ? 'Save first' : 'Send the selected reports to the saved numbers now'}
          className="px-3 py-2 rounded-lg text-xs font-semibold border flex items-center gap-1.5 text-[var(--mahogany)] disabled:opacity-50"
          style={{ borderColor: 'var(--caramel)' }}
        >
          {sendNow.isPending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />} Send now
        </button>
      </div>
    </div>
  );
}
