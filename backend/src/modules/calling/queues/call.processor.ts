import { Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job } from 'bullmq';
import { PrismaService } from '../../../prisma/prisma.service';
import { DemoRunStatus, CallStatus } from '@prisma/client';
import { TenantKeysService } from '../../billing/tenant-keys.service';
import { CallerNumberService } from '../../billing/caller-number.service';
import { CreditsHeldError, CreditsService, PlanExpiredError } from '../../billing/credits.service';

// Pacing: one dial every 5s (~12/min, ~720/hr). Indian operators flag a CLI
// that emits a dense burst of short, unanswered calls, and a flagged CLI is
// slow to clear. An even trickle across the 12:00/16:00 windows looks like a
// collections desk rather than a dialer. Worker-wide, so manual bulk and the
// automated runs share the same pipe.
@Processor('outbound-calls', {
  concurrency: 1,
  limiter: { max: 1, duration: 5000 },
  stalledInterval: 60000,
  maxStalledCount: 1,
})
export class CallProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantKeys: TenantKeysService,
    private readonly callerNumbers: CallerNumberService,
    private readonly credits: CreditsService,
  ) {
    super();
  }

  async process(job: Job<any, any, string>, token?: string): Promise<any> {
    const { demoLeadId, callLogId, businessId, phoneNumber, context, bolnaAgentId } = job.data;
    const formattedPhone = phoneNumber.startsWith('+') ? phoneNumber : `+91${phoneNumber}`;

    console.log(
      `Processing call for ${callLogId ? `callLog: ${callLogId}` : `demoLead: ${demoLeadId}`} to ${formattedPhone} [${context.segment}]`,
    );

    // Production calls dial on the TENANT's own Bolna account (env fallback
    // until the key migration runs). Demo calls stay on the platform account.
    let apiKey = process.env.BOLNA_API_KEY;
    let agentId = process.env.BOLNA_AGENT_ID;
    // Demo calls may pick one of several platform agents (tone/voice). Applies
    // only to demo jobs; production tenant keys below still take precedence.
    if (!callLogId && bolnaAgentId) agentId = bolnaAgentId;
    // Outbound caller ID. Omitted, Bolna dials from its own shared pool, so the
    // customer sees a number that rotates, cannot be called back, and carries
    // none of the tenant's Truecaller verification.
    let fromNumber = process.env.BOLNA_FROM_NUMBER || '';

    // Prepaid credits: a call queued while minutes remained may reach the
    // front of the queue after they ran out. Skip it (no retry) rather than dial.
    // Minutes held by calls still in progress only delay it by a minute.
    if (callLogId && businessId) {
      try {
        await this.credits.assertCanCall(businessId, { reserveInFlight: true });
      } catch (err: any) {
        if (err instanceof CreditsHeldError && token) {
          await job.moveToDelayed(Date.now() + 60_000, token);
          throw new DelayedError();
        }
        await this.prisma.callLog.update({
          where: { id: callLogId },
          data: {
            call_status: CallStatus.FAILED,
            status_reason: err instanceof PlanExpiredError ? 'Plan not renewed' : 'Out of call credits',
          },
        });
        console.warn(`Skipped callLog ${callLogId}: ${err?.message}`);
        return { skipped: true, reason: err instanceof PlanExpiredError ? 'PLAN_EXPIRED' : 'OUT_OF_CREDITS' };
      }
    }

    if (callLogId && businessId) {
      const keys = await this.tenantKeys.getBolnaKeys(businessId);
      if (keys.apiKey) apiKey = keys.apiKey;
      if (keys.agentId) agentId = keys.agentId;
      if (keys.fromNumber) fromNumber = keys.fromNumber;

      // Backup caller IDs: a number Vobiz reports unusable, or one this
      // customer keeps ignoring, is swapped for a backup. With no backups
      // configured, or on any error, the number above is used unchanged.
      try {
        const log = await this.prisma.callLog.findUnique({
          where: { id: callLogId },
          select: { customer_id: true },
        });
        if (log && fromNumber) {
          const pick = await this.callerNumbers.pickFromNumber(businessId, log.customer_id, fromNumber);
          if (pick.from !== fromNumber) {
            console.log(`Caller ID ${fromNumber} -> ${pick.from} for callLog ${callLogId}: ${pick.reason}`);
          }
          fromNumber = pick.from;
        }
      } catch (err) {
        console.warn(`Caller ID selection failed for callLog ${callLogId}, using ${fromNumber}:`, err);
      }
    }

    // Bolna's call API occasionally hangs. Without a timeout a single stuck
    // request wedges the concurrency:1 worker, and every later call just piles
    // up as "queued" until it clears. Abort after 30s so the slot frees and the
    // job fails cleanly (then retries per the queue's attempts policy).
    const abortController = new AbortController();
    const abortTimer = setTimeout(() => abortController.abort(), 30000);

    try {
      const response = await fetch('https://api.bolna.dev/call', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agent_id: agentId,
          recipient_phone_number: formattedPhone,
          // Only sent when set: an empty value makes Bolna reject the call
          // rather than silently fall back to the pool.
          ...(fromNumber ? { from_phone_number: fromNumber } : {}),
          user_data: {
            // Echoed back in the transfer pre-call webhook (%(call_log_id)s) so
            // the handoff briefing can reliably find this call. Harmless as a
            // prompt variable — the agent canvas never references it.
            call_log_id: callLogId || '',
            business_name: context.business_name,
            business_city: context.business_city || '',
            customer_name: context.customer_name,
            due_amount: context.due_amount,
            due_amount_hindi: context.due_amount_hindi,
            days_overdue: context.days_overdue,
            segment: context.segment,
            segment_instructions: context.segment_instructions,
            call_history_summary: context.call_history_summary || '',
            multi_invoice_note: context.multi_invoice_note || '',
            partial_payment_note: context.partial_payment_note || '',
            handoff_number: context.handoff_number,
            greeting_time: context.greeting_time || 'Namaskar',
            days_mention: context.days_mention || '',
            dispute_note: context.dispute_note || '',
            ptp_window_note: context.ptp_window_note || '',
            ptp_window_note_english: context.ptp_window_note_english || '',
            // English companions: the canvas uses these the moment the
            // customer switches to English, so amounts/scripts are never
            // translated on the fly.
            due_amount_english: context.due_amount_english || '',
            segment_instructions_english: context.segment_instructions_english || '',
            multi_invoice_note_english: context.multi_invoice_note_english || '',
            partial_payment_note_english: context.partial_payment_note_english || '',
            days_mention_english: context.days_mention_english || '',
            customer_name_english: context.customer_name_english || '',
            business_city_english: context.business_city_english || '',
            last_bill_note: context.last_bill_note || '',
            last_bill_note_english: context.last_bill_note_english || '',
            last_bill_number: context.last_bill_number || '',
            due_amount_words: context.due_amount_words || '',
            pending_bills_count: context.pending_bills_count || '',
            pending_bills_list: context.pending_bills_list || '',
            pending_bills_list_english: context.pending_bills_list_english || '',
            oldest_bill_number: context.oldest_bill_number || '',
            oldest_bill_date: context.oldest_bill_date || '',
            oldest_bill_date_english: context.oldest_bill_date_english || '',
            last_bill_amount_words: context.last_bill_amount_words || '',
            last_bill_date: context.last_bill_date || '',
            last_bill_date_english: context.last_bill_date_english || '',
          },
          metadata: callLogId ? { call_log_id: callLogId } : { demo_lead_id: demoLeadId },
        }),
        signal: abortController.signal,
      });
      clearTimeout(abortTimer);

      if (!response.ok) {
        throw new Error(`Bolna API error: ${response.status} ${await response.text()}`);
      }

      const call = await response.json();
      console.log('Bolna API response:', JSON.stringify(call));

      // Bolna returns execution_id as the call identifier
      const callId = call.execution_id || call.run_id || call.call_id || call.id;

      if (callLogId) {
        // Production customer call: link Bolna execution to the CallLog
        await this.prisma.callLog.update({
          where: { id: callLogId },
          data: { retell_call_id: callId, from_number: fromNumber || null },
        });
      } else {
        const run = await this.prisma.demoRun.findFirst({
          where: { demo_lead_id: demoLeadId, status: DemoRunStatus.PENDING },
          orderBy: { created_at: 'desc' },
        });

        if (run) {
          await this.prisma.demoRun.update({
            where: { id: run.id },
            data: { retell_call_id: callId, status: DemoRunStatus.SENDING },
          });
        }
      }

      console.log(`Call dispatched: ${callId}`);
      return call;
    } catch (error) {
      clearTimeout(abortTimer);
      const aborted = (error as Error)?.name === 'AbortError';
      console.error(`Failed to dispatch call${aborted ? ' (Bolna API timed out after 30s)' : ''}:`, error);

      if (callLogId) {
        await this.prisma.callLog.update({
          where: { id: callLogId },
          data: { call_status: CallStatus.FAILED },
        });
      } else {
        const run = await this.prisma.demoRun.findFirst({
          where: {
            demo_lead_id: demoLeadId,
            status: { in: [DemoRunStatus.PENDING, DemoRunStatus.SENDING] },
          },
          orderBy: { created_at: 'desc' },
        });

        if (run) {
          await this.prisma.demoRun.update({
            where: { id: run.id },
            data: { status: DemoRunStatus.FAILED },
          });
        }
      }

      throw error;
    }
  }
}
