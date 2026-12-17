// src/infrastructure/database/migrations/1775503700000-add-repair-step-verified-check.migration.ts

import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRepairStepVerifiedCheck1775503700000 implements MigrationInterface {
  name = 'AddRepairStepVerifiedCheck1775503700000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "ALTER TABLE repair_request_diagnostic_step ADD COLUMN verified_check json NULL COMMENT '工程师明确录入的部件实测结果'",
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE repair_request_diagnostic_step DROP COLUMN verified_check',
    );
  }
}
