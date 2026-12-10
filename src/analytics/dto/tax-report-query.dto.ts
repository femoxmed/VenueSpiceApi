import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

export class TaxReportQueryDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/) start: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/) end: string;
  @IsOptional() @IsUUID() organizationId?: string;
  @IsOptional() @IsUUID() eventId?: string;
  @IsOptional() @IsIn(['all', 'venue_spice', 'organizer']) scope?: 'all' | 'venue_spice' | 'organizer';
  @IsOptional() state?: string;
  @IsOptional() @IsIn(['csv', 'xlsx']) format?: 'csv' | 'xlsx';
}
