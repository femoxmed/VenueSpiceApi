import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums/role.enum';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { EventRemindersService } from './event-reminders.service';

@Controller('event-reminders')
@UseGuards(JwtAuthGuard, RolesGuard)
export class EventRemindersController {
  constructor(private readonly reminders: EventRemindersService) {}
  @Roles(Role.ADMIN, Role.SUPER_ADMIN, Role.PLATFORM_ADMIN)
  @Get()
  list(@Query('eventId') eventId?: string) { return this.reminders.list(eventId); }
  @Roles(Role.ADMIN, Role.SUPER_ADMIN, Role.PLATFORM_ADMIN)
  @Post('event/:eventId/send-now') sendForEvent(@Param('eventId') eventId: string) { return this.reminders.sendForEvent(eventId); }
  @Roles(Role.ADMIN, Role.SUPER_ADMIN, Role.PLATFORM_ADMIN)
  @Post(':id/send-now') sendNow(@Param('id') id: string) { return this.reminders.sendNow(id); }
}
