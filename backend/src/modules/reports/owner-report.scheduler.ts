import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

// Every 30 minutes, all day: each business picks its own HH:MM (IST) in admin,
// and OwnerReportService.runDue decides which ones are due this tick.
export const OWNER_REPORT_CRON = '*/30 * * * *';
const TIMEZONE = 'Asia/Kolkata';
const SCHEDULER_KEY = 'owner-report-half-hourly';

/** Registers the repeatable job behind the nightly owner WhatsApp reports. */
@Injectable()
export class OwnerReportScheduler implements OnModuleInit {
  private readonly logger = new Logger(OwnerReportScheduler.name);

  constructor(@InjectQueue('owner-reports') private readonly queue: Queue) {}

  async onModuleInit() {
    try {
      const existing = await this.queue.getJobSchedulers();
      for (const s of existing) {
        if (s.key && s.key !== SCHEDULER_KEY) await this.queue.removeJobScheduler(s.key);
      }
      await this.queue.upsertJobScheduler(
        SCHEDULER_KEY,
        { pattern: OWNER_REPORT_CRON, tz: TIMEZONE },
        { name: 'owner-report-run', opts: { removeOnComplete: 30, removeOnFail: 30 } },
      );
      this.logger.log(`Owner report schedule registered: every 30 min (${TIMEZONE})`);
    } catch (err: any) {
      // Never block boot if Redis is briefly unreachable
      this.logger.error(`Could not register the owner report schedule: ${err?.message || err}`);
    }
  }
}
