import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditModule } from '../audit/audit.module';
import { UserEntity } from '../auth/entities/user.entity';
import { FinancialLedgerModule } from '../financial-ledger/financial-ledger.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module';
import { OrganizationMemberEntity } from '../organizations/entities/organization-member.entity';
import { OrganizationEntity } from '../organizations/entities/organization.entity';
import { EventEntity } from '../events/entities/event.entity';
import { RefundRequestEntity } from '../refunds/entities/refund-request.entity';
import { TicketOrderEntity } from '../ticket-orders/entities/ticket-order.entity';
import { TicketTypeEntity } from '../events/entities/ticket-type.entity';
import { OrganizerSalesController } from './organizer-sales.controller';
import { OrganizerSalesService } from './organizer-sales.service';
import { WithdrawalRequestEntity } from './entities/withdrawal-request.entity';

@Module({
	imports: [
		ConfigModule,
		AuditModule,
		FinancialLedgerModule,
		NotificationsModule,
		PlatformSettingsModule,
		TypeOrmModule.forFeature([
			UserEntity,
			OrganizationEntity,
			OrganizationMemberEntity,
			EventEntity,
			TicketOrderEntity,
			TicketTypeEntity,
			WithdrawalRequestEntity,
			RefundRequestEntity,
		]),
	],
	controllers: [OrganizerSalesController],
	providers: [OrganizerSalesService],
})
export class OrganizerSalesModule {}
