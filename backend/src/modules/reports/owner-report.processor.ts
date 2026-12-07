import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { Logger } from '@nestjs/common';
import { OwnerReportService } from './owner-report.service';

@Processor('owner-reports', { concurrency: 1 })
export class OwnerReportProcessor extends WorkerHost {
  private readonly logger = new Logger(OwnerReportProcessor.name);

  constructor(private readonly ownerReports: OwnerReportService) {
    super();
  }

  async process(_job: Job) {
    return this.ownerReports.runDue();
  }

  @OnWorkerEvent('failed')
  onFailed(_job: Job, err: Error) {
    this.logger.error(`Owner report run failed: ${err?.message}`);
  }
}
