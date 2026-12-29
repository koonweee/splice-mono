import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import type { BankLinkHealth } from '../types/BankLinkHealth';
import { OwnedEntity } from '../common/owned.entity';
import type {
  BankLinkStatus,
  CreateBankLinkDto,
  SanitizedBankLink,
} from '../types/BankLink';

@Entity()
@Index('IDX_bank_link_user_active', ['userId', 'archivedAt'])
@Index('IDX_bank_link_disconnect_pending', ['disconnectNextAttemptAt', 'id'], {
  where: '"disconnectRequestedAt" IS NOT NULL AND "disconnectedAt" IS NULL',
})
export class BankLinkEntity extends OwnedEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  providerName: string;

  @Column({ type: 'jsonb' })
  authentication: Record<string, any>;

  @Column({ type: 'simple-array' })
  accountIds: string[];

  @Column({ type: 'varchar', nullable: true })
  institutionId: string | null;

  @Column({ type: 'varchar', nullable: true })
  institutionName: string | null;

  @Column({ type: 'varchar', default: 'OK' })
  status: BankLinkStatus;

  @Column({ type: 'timestamp with time zone', default: () => 'NOW()' })
  statusDate: Date;

  @Column({ type: 'jsonb', nullable: true })
  statusBody: Record<string, any> | null;

  @Column({ type: 'jsonb', nullable: true })
  health: BankLinkHealth | null;

  @Column({ type: 'timestamptz', nullable: true })
  healthCheckedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  healthCheckStartedAt: Date | null;

  /** Successful banking transaction cursor import, including empty batches. */
  @Column({ type: 'timestamptz', nullable: true })
  lastTransactionsSyncAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  archivedAt: Date | null;

  /** Durable disconnect intent; authentication is retained until completion. */
  @Column({ type: 'timestamptz', nullable: true })
  disconnectRequestedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  disconnectedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  disconnectNextAttemptAt: Date | null;

  @Column({ default: 0 })
  disconnectAttempts: number;

  /**
   * Create entity from DTO
   */
  static fromDto(dto: CreateBankLinkDto, userId: string): BankLinkEntity {
    const entity = new BankLinkEntity();
    entity.userId = userId;
    entity.providerName = dto.providerName;
    entity.authentication = dto.authentication;
    entity.accountIds = dto.accountIds;
    entity.institutionId = dto.institutionId ?? null;
    entity.institutionName = dto.institutionName ?? null;
    entity.status = 'OK';
    entity.statusDate = new Date();
    entity.statusBody = null;
    entity.archivedAt = null;
    return entity;
  }

  /**
   * Convert entity to domain object (sanitized - excludes authentication)
   * Internal code that needs authentication should access entity.authentication directly
   */
  toObject(): SanitizedBankLink {
    return {
      id: this.id,
      userId: this.userId,
      providerName: this.providerName,
      accountIds: this.accountIds,
      institutionId: this.institutionId,
      institutionName: this.institutionName,
      status: this.status,
      health: this.health ?? null,
      statusDate: this.statusDate,
      statusBody: this.statusBody,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}
