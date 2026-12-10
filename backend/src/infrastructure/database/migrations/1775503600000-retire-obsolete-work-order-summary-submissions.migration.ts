// src/infrastructure/database/migrations/1775503600000-retire-obsolete-work-order-summary-submissions.migration.ts

import { MigrationInterface, QueryRunner } from 'typeorm';

export class RetireObsoleteWorkOrderSummarySubmissions1775503600000 implements MigrationInterface {
  name = 'RetireObsoleteWorkOrderSummarySubmissions1775503600000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "ALTER TABLE repair_request ADD COLUMN retired_summary_submission_keys json NULL COMMENT '工单总结首提已失效的作用域键，不参与业务快照'",
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE repair_request DROP COLUMN retired_summary_submission_keys',
    );
  }
}
