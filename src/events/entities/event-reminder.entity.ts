import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('event_reminders')
@Index('event_reminders_due_idx', ['status', 'scheduledAt'])
@Index('event_reminders_unique_idx', ['eventId', 'slot'], { unique: true })
export class EventReminderEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'event_id', type: 'uuid' }) eventId: string;
  @Column({ name: 'organization_id', type: 'uuid' }) organizationId: string;
  @Column({ type: 'int' }) slot: 1 | 2;
  @Column({ name: 'scheduled_at', type: 'timestamptz' }) scheduledAt: Date;
  @Column({ type: 'varchar', default: 'scheduled' }) status: 'scheduled' | 'queued' | 'sent' | 'failed' | 'expired' | 'cancelled';
  @Column({ name: 'attempt_count', type: 'int', default: 0 }) attemptCount: number;
  @Column({ name: 'provider_job_id', type: 'varchar', nullable: true }) providerJobId?: string | null;
  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true }) sentAt?: Date | null;
  @Column({ name: 'failure_reason', type: 'text', nullable: true }) failureReason?: string | null;
  @CreateDateColumn({ name: 'created_at' }) createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at' }) updatedAt: Date;
}
