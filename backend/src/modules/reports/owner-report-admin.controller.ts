import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Matches } from 'class-validator';
import { AdminGuard } from '../billing/admin.guard';
import { StrictOptionalBoolean } from '../../common/decorators/strict-boolean.decorator';
import { OWNER_REPORT_TYPES, OwnerReportService, OwnerReportType } from './owner-report.service';

class UpdateOwnerReportDto {
  @StrictOptionalBoolean()
  enabled?: unknown;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @Type(() => String)
  phones?: string[];

  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, { message: 'time must be HH:MM (24-hour IST)' })
  time?: string;

  @IsOptional()
  @IsArray()
  @IsIn(OWNER_REPORT_TYPES as unknown as string[], { each: true })
  @Type(() => String)
  types?: string[];
}

class SendOwnerReportNowDto {
  @IsOptional()
  @IsArray()
  @IsIn(OWNER_REPORT_TYPES as unknown as string[], { each: true })
  @Type(() => String)
  types?: string[];
}

/** /admin tenant page: nightly owner WhatsApp reports for one business. */
@Controller('admin/tenants/:id/owner-reports')
@UseGuards(AdminGuard)
export class OwnerReportAdminController {
  constructor(private readonly ownerReports: OwnerReportService) {}

  @Get()
  get(@Param('id') id: string) {
    return this.ownerReports.getSettings(id);
  }

  @Patch()
  update(@Param('id') id: string, @Body() dto: UpdateOwnerReportDto) {
    return this.ownerReports.updateSettings(id, {
      enabled: dto.enabled as boolean | undefined,
      phones: dto.phones,
      time: dto.time,
      types: dto.types,
    });
  }

  /** Send right now to the saved numbers. Does not mark tonight as sent. */
  @Post('send-now')
  async sendNow(@Param('id') id: string, @Body() dto: SendOwnerReportNowDto) {
    const results = await this.ownerReports.sendForBusiness(id, {
      types: dto.types as OwnerReportType[] | undefined,
    });
    return { results };
  }
}
