import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { OrganizationEntity } from '../organizations/entities/organization.entity';
import { OrganizationsModule } from '../organizations/organizations.module';
import { AuditModule } from '../audit/audit.module';
import { FinancialLedgerModule } from '../financial-ledger/financial-ledger.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module';
import { TicketOrderEntity } from '../ticket-orders/entities/ticket-order.entity';
import { EventReminderEntity } from './entities/event-reminder.entity';
import { EventRemindersService } from './event-reminders.service';
import { EventRemindersController } from './event-reminders.controller';
import { EventEntity } from './entities/event.entity';
import { EventPrivateAccessTokenEntity } from './entities/event-private-access-token.entity';
import { TicketTypeEntity } from './entities/ticket-type.entity';
import { EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [BullModule.registerQueue({ name: 'notifications' }), TypeOrmModule.forFeature([EventEntity, EventPrivateAccessTokenEntity, TicketTypeEntity, OrganizationEntity, TicketOrderEntity, EventReminderEntity]), OrganizationsModule, AuditModule, FinancialLedgerModule, NotificationsModule, PlatformSettingsModule],
  controllers: [EventsController, EventRemindersController],
  providers: [EventsService, EventRemindersService],
	exports: [EventsService],
})
export class EventsModule {}
