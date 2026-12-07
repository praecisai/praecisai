'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { PhoneCall, MessageSquare, Loader2, FileSpreadsheet } from 'lucide-react';
import { useMe, useUpdateBusiness } from '../../lib/api/hooks';

/**
 * When the unattended runs fire, per business: which hours (preset slots) and
 * which weekdays. The on/off master switches live as header toggles; this only
 * sets the timing. The backend schedulers run hourly and act on a business only
 * when the current IST hour + weekday match what is saved here.
 */

// Selectable slots, matching the scheduler window (08:00–20:00 IST).
const HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
const hourLabel = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
// At most this many run slots per day, for calls and for WhatsApp each.
const MAX_SLOTS = 3;

// Mon-first for readability; values are JS weekdays (0=Sun … 6=Sat).
const WEEKDAYS = [
  { v: 1, label: 'Mon' }, { v: 2, label: 'Tue' }, { v: 3, label: 'Wed' },
  { v: 4, label: 'Thu' }, { v: 5, label: 'Fri' }, { v: 6, label: 'Sat' }, { v: 0, label: 'Sun' },
];

// Calendar months, 1=Jan … 12=Dec. All twelve are on by default: this exists so
// a business can pause a season (audit month, shutdown, festival weeks) without
// switching the whole automation off and forgetting to switch it back on.
const MONTHS = [
  { v: 1, label: 'Jan' }, { v: 2, label: 'Feb' }, { v: 3, label: 'Mar' },
  { v: 4, label: 'Apr' }, { v: 5, label: 'May' }, { v: 6, label: 'Jun' },
  { v: 7, label: 'Jul' }, { v: 8, label: 'Aug' }, { v: 9, label: 'Sep' },
  { v: 10, label: 'Oct' }, { v: 11, label: 'Nov' }, { v: 12, label: 'Dec' },
];
const ALL_MONTHS = MONTHS.map((m) => m.v);

const arr = (v: unknown, fallback: number[]) =>
  Array.isArray(v) && v.every((x) => typeof x === 'number') ? (v as number[]) : fallback;

function Chips({
  options, selected, onToggle, label, action, max,
}: {
  options: { v: number; label: string }[];
  selected: number[];
  onToggle: (v: number) => void;
  label: string;
  // Optional right-aligned shortcut, e.g. "Select all months"
  action?: { label: string; onClick: () => void };
  // Optional cap: once reached, the unselected chips are disabled
  max?: number;
}) {
  const full = max !== undefined && selected.length >= max;
  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-2">
        <p className="text-[11px] uppercase tracking-wider font-semibold text-[var(--walnut)]">
          {label}
          {max !== undefined && (
            <span className="ml-2 normal-case tracking-normal font-medium" style={{ color: selected.length > max ? '#C62828' : undefined }}>
              {selected.length}/{max} selected
            </span>
          )}
        </p>
        {action && (
          <button
            type="button"
            onClick={action.onClick}
            className="text-[11px] font-medium text-[var(--mahogany)] hover:underline underline-offset-2"
          >
            {action.label}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => {
          const on = selected.includes(o.v);
          const locked = full && !on;
          return (
            <button
              key={o.v}
              type="button"
              onClick={() => onToggle(o.v)}
              disabled={locked}
              title={locked ? `You can pick up to ${max}. Unselect one to choose another.` : undefined}
              className="rounded-full px-3 py-1.5 text-xs font-medium border transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              style={
                on
                  ? { background: 'var(--mahogany)', color: 'var(--cream)', borderColor: 'var(--mahogany)' }
                  : { background: 'transparent', color: 'var(--walnut)', borderColor: 'rgba(176,137,104,0.4)' }
              }
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ScheduleSettings() {
  const { data: user, isLoading } = useMe();
  const update = useUpdateBusiness();
  const b = user?.business as any;

  const [callHours, setCallHours] = useState<number[]>([12, 16]);
  const [callDays, setCallDays] = useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [waHours, setWaHours] = useState<number[]>([10]);
  const [waDays, setWaDays] = useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [callMonths, setCallMonths] = useState<number[]>(ALL_MONTHS);
  const [waMonths, setWaMonths] = useState<number[]>(ALL_MONTHS);
  const [pdcReminder, setPdcReminder] = useState(true);

  useEffect(() => {
    if (!b) return;
    setCallHours(arr(b.auto_call_hours, [12, 16]));
    setCallDays(arr(b.auto_call_weekdays, [0, 1, 2, 3, 4, 5, 6]));
    setWaHours(arr(b.auto_whatsapp_hours, [10]));
    setWaDays(arr(b.auto_whatsapp_weekdays, [0, 1, 2, 3, 4, 5, 6]));
    setCallMonths(arr(b.auto_call_months, ALL_MONTHS));
    setWaMonths(arr(b.auto_whatsapp_months, ALL_MONTHS));
    setPdcReminder(b.pdc_reminder_enabled !== false);
  }, [b?.auto_call_hours, b?.auto_call_weekdays, b?.auto_whatsapp_hours, b?.auto_whatsapp_weekdays, b?.auto_call_months, b?.auto_whatsapp_months, b?.pdc_reminder_enabled]); // eslint-disable-line

  const toggle = (list: number[], set: (v: number[]) => void, v: number) =>
    set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v].sort((a, z) => a - z));

  const tooManySlots = callHours.length > MAX_SLOTS || waHours.length > MAX_SLOTS;
  const valid =
    callHours.length > 0 && callDays.length > 0 && callMonths.length > 0 &&
    waHours.length > 0 && waDays.length > 0 && waMonths.length > 0 &&
    !tooManySlots;

  const save = async () => {
    if (!valid) return;
    try {
      await update.mutateAsync({
        auto_call_hours: callHours,
        auto_call_weekdays: callDays,
        auto_call_months: callMonths,
        auto_whatsapp_hours: waHours,
        auto_whatsapp_weekdays: waDays,
        auto_whatsapp_months: waMonths,
        pdc_reminder_enabled: pdcReminder,
      });
      toast.success('Schedule saved', { description: 'Automatic runs will follow the new times and days.' });
    } catch (e: any) {
      toast.error('Could not save the schedule', { description: e.message });
    }
  };

  if (isLoading) {
    return <div className="glass-card p-6 text-sm text-[var(--walnut)]">Loading…</div>;
  }

  return (
    <div className="glass-card p-4 sm:p-6 space-y-6">
      <div>
        <h3 className="font-semibold text-[var(--dark-brown)]">Automatic Run Schedule</h3>
        <p className="text-xs text-[var(--walnut)] mt-1">
          When the automatic calls and WhatsApp go out, once you turn the toggles on (top-right).
          Times are IST. Pick up to {MAX_SLOTS} time slots, the weekdays and the months each should run in.
        </p>
      </div>

      {/* Calls */}
      <div className="rounded-xl border p-4 space-y-4" style={{ borderColor: 'var(--caramel)', background: 'var(--surface-warm)' }}>
        <div className="flex items-center gap-2">
          <PhoneCall size={15} className="text-[var(--mahogany)]" />
          <h4 className="text-sm font-semibold text-[var(--dark-brown)]">Automatic AI calls</h4>
        </div>
        <Chips label="Run at" options={HOURS.map((h) => ({ v: h, label: hourLabel(h) }))} selected={callHours} max={MAX_SLOTS} onToggle={(v) => toggle(callHours, setCallHours, v)} />
        <Chips label="On days" options={WEEKDAYS} selected={callDays} onToggle={(v) => toggle(callDays, setCallDays, v)} />
        <Chips
          label="In months"
          options={MONTHS}
          selected={callMonths}
          onToggle={(v) => toggle(callMonths, setCallMonths, v)}
          action={{ label: 'Select all', onClick: () => setCallMonths(ALL_MONTHS) }}
        />
      </div>

      {/* WhatsApp */}
      <div className="rounded-xl border p-4 space-y-4" style={{ borderColor: 'var(--caramel)', background: 'var(--surface-warm)' }}>
        <div className="flex items-center gap-2">
          <MessageSquare size={15} className="text-[var(--mahogany)]" />
          <h4 className="text-sm font-semibold text-[var(--dark-brown)]">Automatic WhatsApp statements</h4>
        </div>
        <Chips label="Run at" options={HOURS.map((h) => ({ v: h, label: hourLabel(h) }))} selected={waHours} max={MAX_SLOTS} onToggle={(v) => toggle(waHours, setWaHours, v)} />
        <Chips label="On days" options={WEEKDAYS} selected={waDays} onToggle={(v) => toggle(waDays, setWaDays, v)} />
        <Chips
          label="In months"
          options={MONTHS}
          selected={waMonths}
          onToggle={(v) => toggle(waMonths, setWaMonths, v)}
          action={{ label: 'Select all', onClick: () => setWaMonths(ALL_MONTHS) }}
        />
        <p className="text-[11px] text-[var(--walnut)]">
          The per-segment cadence still applies (Soft Reminder every 15 days, others every 7), so a party
          is never messaged more often than that even if it runs daily.
        </p>
      </div>

      {/* PDC cheque reminder: rides on the WhatsApp slot above, but keeps its
          own switch because it is a courtesy notice, not a recovery chase. */}
      <div className="rounded-xl border p-4 space-y-3" style={{ borderColor: 'var(--caramel)', background: 'var(--surface-warm)' }}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <FileSpreadsheet size={15} className="text-[var(--mahogany)]" />
            <h4 className="text-sm font-semibold text-[var(--dark-brown)]">Cheque due reminder</h4>
          </div>
          <label className="flex items-center gap-1.5 text-xs cursor-pointer select-none" style={{ color: 'var(--dark-brown)' }}>
            <input type="checkbox" checked={pdcReminder} onChange={(e) => setPdcReminder(e.target.checked)} />
            Enabled
          </label>
        </div>
        <p className="text-[11px] text-[var(--walnut)]">
          Two days before a pending PDC cheque&apos;s date, the party gets a WhatsApp asking them to keep the
          account funded, at the first WhatsApp slot chosen above
          {waHours.length > 0 ? ` (${hourLabel(Math.min(...waHours))})` : ''}. It goes out on the cheque date
          regardless of the days and months above, since a bank date cannot wait. Parties with several cheques
          on the same date get one message listing all of them; VIPs are never messaged automatically.
        </p>
      </div>

      {/* Nightly owner reports: configured by PraecisAI in admin; read-only here.
          These messages are sent from our side and never charged. */}
      {(b?.owner_report_enabled || (b?.owner_report_messages_sent ?? 0) > 0) && (
        <div className="rounded-xl border p-4 space-y-2" style={{ borderColor: 'var(--caramel)', background: 'var(--surface-warm)' }}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <MessageSquare size={15} className="text-[var(--mahogany)]" />
              <h4 className="text-sm font-semibold text-[var(--dark-brown)]">Messages sent to owner</h4>
            </div>
            <span
              className="text-[11px] font-semibold px-2 py-0.5 rounded-full"
              style={{
                background: b?.owner_report_enabled ? '#2E7D3218' : 'var(--sand)',
                color: b?.owner_report_enabled ? '#2E7D32' : 'var(--walnut)',
              }}
            >
              {b?.owner_report_enabled ? 'On' : 'Off'}
            </span>
          </div>
          <p className="text-2xl font-bold text-[var(--dark-brown)]">
            {(b?.owner_report_messages_sent ?? 0).toLocaleString('en-IN')}
            <span className="text-xs font-normal text-[var(--walnut)]"> report messages sent</span>
          </p>
          <p className="text-[11px] text-[var(--walnut)]">
            Your daily Positive, Negative, Escalation and Segment Overview reports on WhatsApp
            {b?.owner_report_time ? `, sent at ${hourLabel(Number(String(b.owner_report_time).split(':')[0]))}` : ''}
            {b?.owner_report_last_sent_on ? ` · last sent ${b.owner_report_last_sent_on}` : ''}.
            These are sent by PraecisAI and are not charged to your credits.
          </p>
        </div>
      )}

      {!valid && (
        <p className="text-xs" style={{ color: '#C62828' }}>
          {tooManySlots
            ? `Pick at most ${MAX_SLOTS} time slots for each. Unselect the extra ones to save.`
            : 'Pick at least one time slot, one weekday and one month for each.'}
        </p>
      )}

      <button
        onClick={save}
        disabled={update.isPending || !valid}
        className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium text-[var(--cream)] disabled:opacity-50"
        style={{ background: 'linear-gradient(135deg, var(--walnut), var(--mahogany))' }}
      >
        {update.isPending && <Loader2 size={14} className="animate-spin" />}
        {update.isPending ? 'Saving…' : 'Save Schedule'}
      </button>
    </div>
  );
}
