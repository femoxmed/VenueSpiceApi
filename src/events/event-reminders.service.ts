import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { EventReminderEntity } from './entities/event-reminder.entity';
import { EventEntity } from './entities/event.entity';
import { OrganizationEntity } from '../organizations/entities/organization.entity';
import { NotificationsService } from '../notifications/notifications.service';

const HOUR = 60 * 60 * 1000;
@Injectable()
export class EventRemindersService {
  constructor(@InjectRepository(EventReminderEntity) private readonly reminders: Repository<EventReminderEntity>, @InjectRepository(EventEntity) private readonly events: Repository<EventEntity>, @InjectRepository(OrganizationEntity) private readonly organizations: Repository<OrganizationEntity>, @InjectQueue('notifications') private readonly queue: Queue, private readonly notifications: NotificationsService) {}

  @Cron('* * * * *')
  async dispatchDue() {
    const now = new Date();
    await this.backfillUpcomingEvents(now);
    await this.reconcileQueued();
    const due = await this.reminders.createQueryBuilder('r').where('r.status = :status AND r.scheduled_at <= :now', { status: 'scheduled', now }).take(500).getMany();
    for (const reminder of due) await this.dispatch(reminder.id, false);
  }

  private async backfillUpcomingEvents(now: Date) {
    const upcoming = await this.events.createQueryBuilder('e')
      .leftJoinAndSelect('e.organization', 'organization')
      .where('e.starts_at > :now AND e.starts_at - INTERVAL \'1 hour\' > :now', { now })
      .andWhere("e.status NOT IN ('cancelled', 'archived')")
      .take(1000)
      .getMany();
    for (const event of upcoming) await this.ensureDefaults(event);
  }

  private async reconcileQueued() {
    const queued = await this.reminders.find({ where: { status: 'queued' }, take: 500 });
    for (const reminder of queued) {
      if (!reminder.providerJobId) continue;
      const job = await this.queue.getJob(reminder.providerJobId);
      if (!job) continue;
      const state = await job.getState();
      if (state === 'completed') { reminder.status = 'sent'; reminder.sentAt = new Date(); await this.reminders.save(reminder); }
      else if (state === 'failed') { reminder.status = 'failed'; reminder.failureReason = job.failedReason || 'Email delivery failed'; await this.reminders.save(reminder); }
    }
  }

  async ensureDefaults(event: EventEntity) {
    const cutoff = new Date(event.startsAt.getTime() - HOUR);
    for (const [slot, days] of [[1, 7], [2, 1]] as const) {
      const scheduledAt = new Date(event.startsAt.getTime() - days * 86400000);
      if (scheduledAt >= cutoff && scheduledAt > new Date()) await this.reminders.upsert({ eventId: event.id, organizationId: (event.organization as OrganizationEntity).id, slot, scheduledAt, status: 'scheduled' }, ['eventId', 'slot']);
    }
  }

  async sendNow(id: string) { return this.dispatch(id, true); }

  async sendForEvent(eventId: string) {
    const event = await this.events.findOne({ where: { id: eventId }, relations: ['organization'] });
    if (!event) throw new NotFoundException('Event not found');
    await this.ensureDefaults(event);
    let reminder = await this.reminders.findOne({ where: { eventId, status: 'scheduled' }, order: { scheduledAt: 'ASC' } });
    if (!reminder) throw new BadRequestException('No unsent reminder is available for this event');
    return this.dispatch(reminder.id, true);
  }

  async list(eventId?: string) {
    const query = this.reminders.createQueryBuilder('r').leftJoin(EventEntity, 'e', 'e.id = r.event_id').select(['r.id AS id','r.event_id AS "eventId"','r.slot AS slot','r.scheduled_at AS "scheduledAt"','r.status AS status','r.attempt_count AS "attemptCount"','r.sent_at AS "sentAt"','r.failure_reason AS "failureReason"','e.title AS "eventTitle"']).orderBy('r.scheduled_at','ASC');
    if (eventId) query.where('r.event_id = :eventId', { eventId });
    return query.take(500).getRawMany();
  }

  private async dispatch(id: string, manual: boolean) {
    const reminder = await this.reminders.findOne({ where: { id } }); if (!reminder) throw new NotFoundException('Reminder not found');
    const event = await this.events.findOne({ where: { id: reminder.eventId }, relations: ['organization'] }); if (!event) throw new NotFoundException('Event not found');
    if (event.status === 'cancelled' || event.startsAt.getTime() - Date.now() <= HOUR) { reminder.status = 'expired'; await this.reminders.save(reminder); throw new BadRequestException('Reminders expire one hour before the event'); }
    if (reminder.status === 'sent' || reminder.status === 'queued') return reminder;
    const organization = event.organization as OrganizationEntity; const to = organization.contactEmail || organization.businessEmail;
    if (!to) { reminder.status = 'failed'; reminder.failureReason = 'Organizer has no email address'; await this.reminders.save(reminder); throw new BadRequestException('Organizer has no email address'); }
    const job = await this.notifications.queueEmail(to, `Reminder: ${event.title} is coming up`, this.notifications.buildBrandedEmail({ eyebrow: 'Event reminder', title: event.title, greeting: `Hello ${organization.name},`, intro: `This is a reminder that your event is coming up on ${event.startsAt.toISOString()}.`, note: manual ? 'This reminder was sent by an administrator.' : 'This reminder was sent automatically.' }), { jobId: `event-reminder-${reminder.id}` });
    reminder.status = 'queued'; reminder.providerJobId = String(job.id); reminder.attemptCount += 1; await this.reminders.save(reminder); return reminder;
  }
}
