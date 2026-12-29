import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Record successful local cursor consumption even when no transactions changed. */
export class AddBankingTransactionSyncTimestamp1794565000000
  implements MigrationInterface
{
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE bank_link_entity ADD COLUMN "lastTransactionsSyncAt" timestamptz',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE bank_link_entity DROP COLUMN "lastTransactionsSyncAt"',
    );
  }
}
