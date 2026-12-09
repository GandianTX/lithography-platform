// src/infrastructure/database/migrations/1775503500000-add-ai-export-state-history.migration.ts

import { MigrationInterface, QueryRunner } from 'typeorm';

/** R039-01：只追加可选字段；升级前没有可靠历史，保留 NULL，不伪造回填。 */
export class AddAiExportStateHistory1775503500000 implements MigrationInterface {
  name = 'AddAiExportStateHistory1775503500000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "ALTER TABLE ai_message_analysis ADD COLUMN export_state_history longtext NULL COMMENT '按会话版本追加的导出状态事实'",
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE ai_message_analysis DROP COLUMN export_state_history');
  }
}
