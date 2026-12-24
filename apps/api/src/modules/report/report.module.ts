// S3-16e; US-INB-15; brainstorm §3.8; CLAUDE.md invariants 1, 2: /api/reports (report.view).
import { Module } from '@nestjs/common';
import { AppointmentReportService } from './appointment-report.service.js';
import { BillingReportController } from './billing-report.controller.js';
import { BillingReportService } from './billing-report.service.js';
import { ReportController } from './report.controller.js';
import { ResponseTimesService } from './response-times.service.js';

@Module({
  controllers: [ReportController, BillingReportController],
  providers: [ResponseTimesService, AppointmentReportService, BillingReportService],
})
export class ReportModule {}
