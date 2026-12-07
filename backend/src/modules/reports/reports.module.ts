import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { RecoveryReportPdfService } from './recovery-report-pdf.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { OwnerReportService } from './owner-report.service';
import { OwnerReportScheduler } from './owner-report.scheduler';
import { OwnerReportProcessor } from './owner-report.processor';
import { OwnerReportAdminController } from './owner-report-admin.controller';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { StorageModule } from '../storage/storage.module';
import { TenantKeysModule } from '../billing/tenant-keys.module';
import { AdminGuard } from '../billing/admin.guard';
import { AdminAuthService } from '../billing/admin-auth.service';

@Module({
  imports: [
    PrismaModule,
    WhatsappModule,
    StorageModule,
    TenantKeysModule,
    BullModule.registerQueue({ name: 'owner-reports' }),
  ],
  controllers: [ReportsController, OwnerReportAdminController],
  providers: [
    ReportsService,
    RecoveryReportPdfService,
    OwnerReportService,
    OwnerReportScheduler,
    OwnerReportProcessor,
    // Stateless (ConfigService only): provided here so the admin owner-report
    // routes use the same /admin token check without importing BillingModule
    AdminGuard,
    AdminAuthService,
  ],
  exports: [ReportsService],
})
export class ReportsModule {}
