// scripts/seed-dev-demo.business.ts
/**
 * 开发演示样例 · 业务数据批次（第二批）。
 *
 * 与 `seed-dev-demo.ts` 的账号/组织批次配套：补齐「有业务语义、既有 Mock Seed 未覆盖」
 * 的表，使管理员与工程师在本地演示时能看到真实列表与详情样式。
 *
 * 覆盖：工单处理流程、维修记录 AI 会话、同步冲突、本机安装与公司设置、
 * 备份运行与备份资产、资料修订历史、资料包导入记录。
 *
 * 全部为幂等写入（固定主键 / 固定业务键），不删除既有数据，也不伪造真实依赖的运行结果：
 * 备份运行的失败样本保持失败态，AI 会话是历史记录（不代表本次调用成功）。
 */
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';

export interface BusinessSeedSummary {
  revisableDocuments: number;
  repairRequests: number;
  engineerResponses: number;
  processEntries: number;
  aiConversations: number;
  syncConflicts: number;
  localRuntime: number;
  backupRuns: number;
  referenceRevisions: number;
  packageImports: number;
}

const ENGINEER_ACCOUNT_ID = 900101;
const ADMIN_ACCOUNT_ID = 900001;
const ORGANIZATION_ID = 1;
const INSTALLATION_ID = 'a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const DEMO_SHA256 = 'a'.repeat(64);
const DEMO_MANIFEST_CHECKSUM = 'b'.repeat(64);

async function countRows(manager: EntityManager, sql: string, params: unknown[]): Promise<number> {
  const rows: unknown = await manager.query(sql, params);
  const list = rows as Array<Record<string, unknown>>;
  if (list.length === 0) return 0;
  return Number(list[0].count ?? 0);
}

/** 工单处理流程：让工单详情页的「处理记录 / 维修流程」有内容可展示。 */
export async function ensureRepairProcessEntries(manager: EntityManager): Promise<number> {
  const samples = [
    {
      requestId: 920001,
      operationText: '工程师接单受理，确认现场状态并登记故障现象。',
      testResult: null,
      occurredAt: new Date('2026-01-08T01:30:00.000Z'),
    },
    {
      requestId: 920002,
      operationText: '完成真空系统压力异常诊断，定位为真空阀件密封面泄漏。',
      testResult: '真空压力测试 0.8 Pa，处于工艺允许区间。',
      occurredAt: new Date('2026-01-09T02:10:00.000Z'),
    },
    {
      requestId: 920002,
      operationText: '更换真空阀件并复核密封面装配扭矩。',
      testResult: '氦检漏率 1.2e-6 Pa·m³/s，达标。',
      occurredAt: new Date('2026-01-09T06:40:00.000Z'),
    },
    {
      requestId: 920002,
      operationText: '维修完成后交客户确认，客户确认设备恢复正常。',
      testResult: null,
      occurredAt: new Date('2026-01-10T07:20:00.000Z'),
    },
    {
      requestId: 920003,
      operationText: '完成 E-STAGE 曝光剂量偏移诊断，确认为灯源能量衰减。',
      testResult: '曝光剂量复测偏差 0.4%，在允许范围边缘。',
      occurredAt: new Date('2026-01-12T03:00:00.000Z'),
    },
    {
      requestId: 920003,
      operationText: '调整灯源能量并重新标定剂量曲线。',
      testResult: '标定后剂量偏差 0.2%，达标。',
      occurredAt: new Date('2026-01-12T08:45:00.000Z'),
    },
    {
      requestId: 920004,
      operationText: '工程师接单受理，登记曝光机故障码并确认停机状态。',
      testResult: null,
      occurredAt: new Date('2026-01-13T01:15:00.000Z'),
    },
    {
      requestId: 920004,
      operationText: '复核曝光剂量与光源能量曲线，完成初步原因判定。',
      testResult: '剂量偏差 0.8%，超出 0.5% 阈值。',
      occurredAt: new Date('2026-01-13T05:20:00.000Z'),
    },
    {
      requestId: 920005,
      operationText: '工程师接单受理，确认设备已停机并完成现场拍照留档。',
      testResult: null,
      occurredAt: new Date('2026-01-14T02:05:00.000Z'),
    },
    {
      requestId: 920005,
      operationText: '初步诊断为光学镜面污染，安排清洗与复测。',
      testResult: '清洗后曝光均匀性 0.6%，较清洗前改善明显。',
      occurredAt: new Date('2026-01-14T07:35:00.000Z'),
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const exists = await countRows(
      manager,
      `SELECT COUNT(*) AS count FROM repair_process_entry
       WHERE request_id = ? AND operation_text = ? AND occurred_at = ?`,
      [sample.requestId, sample.operationText, sample.occurredAt],
    );
    if (exists > 0) continue;

    await manager.query(
      `INSERT INTO repair_process_entry
         (entry_uuid, request_id, author_account_id, operation_text, test_result,
          occurred_at, time_source, version_no, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'MANUAL', 1, ?)`,
      [
        randomUUID(),
        sample.requestId,
        ENGINEER_ACCOUNT_ID,
        sample.operationText,
        sample.testResult,
        sample.occurredAt,
        sample.occurredAt,
      ],
    );
    created += 1;
  }
  return created;
}

/** 维修记录 AI 会话：让 AI 对话页 / AI 历史页 / 管理端 AI 会话列表有真实会话与消息。 */
export async function ensureAiConversations(manager: EntityManager): Promise<number> {
  const conversations = [
    {
      id: 970100,
      requestId: 920002,
      status: 'COMPLETED' as const,
      feedback: '诊断建议准确，已采纳真空阀件更换方案。',
      completedAt: new Date('2026-01-09T05:30:00.000Z'),
      createdAt: new Date('2026-01-09T02:00:00.000Z'),
      messages: [
        {
          seq: 1,
          turn: 1,
          role: 'USER' as const,
          content: '光刻机真空系统压力异常，应该怎么排查？',
        },
        {
          seq: 2,
          turn: 1,
          role: 'ASSISTANT' as const,
          content:
            '建议按「压力曲线复核 → 阀门与腔体密封检漏 → 泵组性能确认」顺序排查：先确认异常是突发还是渐变，再对真空阀件做氦检漏，最后核对干泵与前级泵排气状态。',
        },
        { seq: 3, turn: 2, role: 'USER' as const, content: '阀门处发现疑似泄漏，需要更换吗？' },
        {
          seq: 4,
          turn: 2,
          role: 'ASSISTANT' as const,
          content:
            '若氦检漏率超出 1e-5 Pa·m³/s，建议整体更换阀件密封件并复核装配扭矩；更换后做 30 分钟保压测试，压力上升率应低于工艺阈值的 20%。',
        },
      ],
    },
    {
      id: 970101,
      requestId: 920003,
      status: 'ACTIVE' as const,
      feedback: null,
      completedAt: null,
      createdAt: new Date('2026-01-12T02:40:00.000Z'),
      messages: [
        {
          seq: 1,
          turn: 1,
          role: 'USER' as const,
          content: 'E-STAGE-315 曝光剂量偏移 0.4%，如何修正？',
        },
        {
          seq: 2,
          turn: 1,
          role: 'ASSISTANT' as const,
          content:
            '曝光剂量偏移通常来自灯源能量衰减：先复核能量监测读数与历史基线，再检查灯源供电稳定性；偏差在 0.5% 以内可通过剂量标定曲线修正，超过 1% 需要更换灯源模块。',
        },
      ],
    },
  ];

  let created = 0;
  for (const conversation of conversations) {
    const exists = await countRows(
      manager,
      `SELECT COUNT(*) AS count FROM ai_conversation WHERE id = ?`,
      [conversation.id],
    );
    if (exists === 0) {
      await manager.query(
        `INSERT INTO ai_conversation
           (id, request_id, engineer_account_id, status, ai_feedback, created_at, completed_at,
            owner_organization_id, content_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          conversation.id,
          conversation.requestId,
          ENGINEER_ACCOUNT_ID,
          conversation.status,
          conversation.feedback,
          conversation.createdAt,
          conversation.completedAt,
          ORGANIZATION_ID,
        ],
      );
      created += 1;
    }

    for (const message of conversation.messages) {
      const messageExists = await countRows(
        manager,
        `SELECT COUNT(*) AS count FROM ai_message WHERE conversation_id = ? AND message_seq = ?`,
        [conversation.id, message.seq],
      );
      if (messageExists > 0) continue;

      await manager.query(
        `INSERT INTO ai_message
           (conversation_id, message_seq, turn_no, role, content_text, created_at, content_version)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [
          conversation.id,
          message.seq,
          message.turn,
          message.role,
          message.content,
          conversation.createdAt,
        ],
      );
      created += 1;
    }
  }
  return created;
}

/** 同步冲突：让「同步冲突」页有可处理的冲突记录（含一条已处理历史）。 */
export async function ensureSyncConflicts(manager: EntityManager): Promise<number> {
  const samples = [
    {
      conflictId: 'c1d2e3f4-0001-4a5b-8c9d-000000000001',
      recordUuid: '04b4f6df-cb22-4282-b1e2-96a3ddd51d82',
      status: 'PENDING' as const,
      decision: 'PENDING' as const,
      conflictReason: '本机维修记录版本与云端版本内容不一致：维护步骤第 3 步描述不同。',
      localSnapshot: {
        schema_version: 1,
        record_type: 'MAINTENANCE_RECORD',
        version_no: 3,
        maintenance_content: '第 3 步：复核真空阀件密封面并记录检漏值。',
      },
      cloudSnapshot: {
        schema_version: 1,
        record_type: 'MAINTENANCE_RECORD',
        version_no: 2,
        maintenance_content: '第 3 步：更换真空泵前级过滤器。',
      },
      localVersion: 3,
      cloudVersion: 2,
      confirmedBy: null,
      confirmedAt: null,
      createdAt: new Date('2026-01-16T02:00:00.000Z'),
    },
    {
      conflictId: 'c1d2e3f4-0002-4a5b-8c9d-000000000002',
      recordUuid: '14a8af7b-f0bd-4c35-a166-f63ccfda2592',
      status: 'RESOLVED' as const,
      decision: 'LOCAL' as const,
      conflictReason: '本机与云端的工单处理时间记录不一致，已按本机版本处理。',
      localSnapshot: {
        schema_version: 1,
        record_type: 'REPAIR_REQUEST',
        version_no: 2,
        operation_text: '工程师接单受理，确认现场状态并登记故障现象。',
      },
      cloudSnapshot: {
        schema_version: 1,
        record_type: 'REPAIR_REQUEST',
        version_no: 1,
        operation_text: '工程师接单受理。',
      },
      localVersion: 2,
      cloudVersion: 1,
      confirmedBy: ADMIN_ACCOUNT_ID,
      confirmedAt: new Date('2026-01-16T06:30:00.000Z'),
      createdAt: new Date('2026-01-16T05:00:00.000Z'),
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const exists = await countRows(
      manager,
      `SELECT COUNT(*) AS count FROM sync_conflict WHERE conflict_id = ?`,
      [sample.conflictId],
    );
    if (exists > 0) {
      await manager.query(
        `UPDATE sync_conflict
         SET record_uuid = ?, resource_type = 'MAINTENANCE_REPORT', local_snapshot = ?, cloud_snapshot = ?,
             conflict_reason = ?, version_no = ?
         WHERE conflict_id = ?`,
        [
          sample.recordUuid,
          JSON.stringify(sample.localSnapshot),
          JSON.stringify(sample.cloudSnapshot),
          sample.conflictReason,
          sample.localSnapshot.version_no,
          sample.conflictId,
        ],
      );
      continue;
    }

    await manager.query(
      `INSERT INTO sync_conflict
         (conflict_id, record_uuid, organization_id, resource_type, version_no,
          local_snapshot, cloud_snapshot, conflict_reason, status, confirmed_by_account_id,
          confirmed_at, created_at, local_version, cloud_version, displayed_cloud_version,
          decision, local_resolution_state)
       VALUES (?, ?, ?, 'MAINTENANCE_REPORT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        sample.conflictId,
        sample.recordUuid,
        ORGANIZATION_ID,
        sample.localSnapshot.version_no,
        JSON.stringify(sample.localSnapshot),
        JSON.stringify(sample.cloudSnapshot),
        sample.conflictReason,
        sample.status,
        sample.confirmedBy,
        sample.confirmedAt,
        sample.createdAt,
        sample.localVersion,
        sample.cloudVersion,
        sample.cloudVersion,
        sample.decision,
      ],
    );
    created += 1;
  }
  return created;
}

/**
 * 本机安装标识：`local_installation` 是单行表（id=1），由迁移创建占位行。
 * 样例必须沿用库中既有 `installation_id`（外键指向它），不得另造标识。
 */
async function resolveInstallationId(manager: EntityManager): Promise<string> {
  const rows: unknown = await manager.query(
    `SELECT installation_id, organization_id, local_site_name FROM local_installation WHERE id = 1 LIMIT 1`,
  );
  const list = rows as Array<Record<string, unknown>>;
  if (list.length > 0) {
    const existing = String(list[0].installation_id);
    // 占位行缺少展示字段时补齐，已有值一律保留。
    await manager.query(
      `UPDATE local_installation
       SET organization_id = COALESCE(organization_id, ?),
           organization_code_snapshot = COALESCE(organization_code_snapshot, 'CLIENT_DEFAULT'),
           local_site_name = COALESCE(local_site_name, '光刻机维护一车间本机'),
           updated_at = CURRENT_TIMESTAMP(3)
       WHERE id = 1`,
      [ORGANIZATION_ID],
    );
    return existing;
  }

  await manager.query(
    `INSERT INTO local_installation
       (id, installation_id, organization_id, organization_code_snapshot, local_site_name,
        auto_upload_enabled, backup_interval_days, last_backup_completed_at, created_at, updated_at)
     VALUES (1, ?, ?, 'CLIENT_DEFAULT', '光刻机维护一车间本机', 1, 7, ?, ?, ?)`,
    [
      INSTALLATION_ID,
      ORGANIZATION_ID,
      new Date('2026-01-15T09:00:00.000Z'),
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-15T09:00:00.000Z'),
    ],
  );
  return INSTALLATION_ID;
}

/** 本机安装与公司设置：让「本机设置」页有可展示的当前配置。 */
export async function ensureLocalRuntime(manager: EntityManager): Promise<number> {
  let created = 0;
  const installationId = await resolveInstallationId(manager);

  const settingExists = await countRows(
    manager,
    `SELECT COUNT(*) AS count FROM local_company_setting WHERE installation_id = ? AND is_current = 1`,
    [installationId],
  );
  if (settingExists === 0) {
    await manager.query(
      `INSERT INTO local_company_setting
         (installation_id, organization_id, setting_source, is_current, created_at, updated_at,
          initialized_at, backup_interval_hours, backup_enabled, next_backup_at,
          last_auto_success_at, auto_upload_enabled)
       VALUES (?, ?, 'LOCAL_MANUAL', 1, ?, ?, ?, 24, 1, ?, ?, 1)`,
      [
        installationId,
        ORGANIZATION_ID,
        new Date('2026-01-01T00:00:00.000Z'),
        new Date('2026-01-15T09:00:00.000Z'),
        new Date('2026-01-01T00:00:00.000Z'),
        new Date('2026-01-16T01:00:00.000Z'),
        new Date('2026-01-15T09:05:00.000Z'),
      ],
    );
    created += 1;
  }

  return created;
}

/** 备份运行与备份资产：让「备份与恢复」页有历史列表（含一条失败记录）。 */
export async function ensureBackupRuns(manager: EntityManager): Promise<number> {
  const installationId = await resolveInstallationId(manager);
  const samples = [
    {
      startedAt: new Date('2026-01-15T09:00:00.000Z'),
      finishedAt: new Date('2026-01-15T09:04:30.000Z'),
      status: 'SUCCEEDED' as const,
      triggerType: 'SCHEDULED' as const,
      manifestPath: 'demo/backup/manifest-2026-01-15.json',
      byteSize: 10485760,
      errorCode: null,
      errorMessage: null,
      manualUploadStatus: 'SUCCEEDED' as const,
      manualCleanupStatus: 'NOT_REQUIRED' as const,
    },
    {
      startedAt: new Date('2026-01-16T09:00:00.000Z'),
      finishedAt: new Date('2026-01-16T09:01:10.000Z'),
      status: 'FAILED' as const,
      triggerType: 'MANUAL' as const,
      manifestPath: null,
      byteSize: 0,
      errorCode: 'BACKUP_STORAGE_UNAVAILABLE',
      errorMessage: '本机备份目录不可写，备份任务未完成。',
      manualUploadStatus: 'NOT_REQUIRED' as const,
      manualCleanupStatus: 'NOT_REQUIRED' as const,
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const exists = await countRows(
      manager,
      `SELECT COUNT(*) AS count FROM local_backup_run
       WHERE installation_id = ? AND started_at = ?`,
      [installationId, sample.startedAt],
    );
    if (exists > 0) continue;

    await manager.query(
      `INSERT INTO local_backup_run
         (installation_id, trigger_type, status, started_at, finished_at,
          manifest_path, manifest_checksum, byte_size, attachment_count, schema_version,
          error_code, error_message, created_at, updated_at, organization_id,
          manual_upload_status, manual_cleanup_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 3, 1, ?, ?, ?, ?, ?, ?, ?)`,
      [
        installationId,
        sample.triggerType,
        sample.status,
        sample.startedAt,
        sample.finishedAt,
        sample.manifestPath,
        sample.manifestPath === null ? null : DEMO_MANIFEST_CHECKSUM,
        sample.byteSize,
        sample.errorCode,
        sample.errorMessage,
        sample.startedAt,
        sample.finishedAt,
        ORGANIZATION_ID,
        sample.manualUploadStatus,
        sample.manualCleanupStatus,
      ],
    );
    created += 1;

    const runRows: unknown = await manager.query(
      `SELECT id FROM local_backup_run WHERE installation_id = ? AND started_at = ? LIMIT 1`,
      [installationId, sample.startedAt],
    );
    const runList = runRows as Array<Record<string, unknown>>;
    if (runList.length === 0) continue;
    const runId = Number(runList[0].id);

    if (sample.status === 'SUCCEEDED') {
      const assetExists = await countRows(
        manager,
        `SELECT COUNT(*) AS count FROM backup_asset WHERE run_id = ?`,
        [runId],
      );
      if (assetExists === 0) {
        await manager.query(
          `INSERT INTO backup_asset
             (backup_id, run_id, organization_id, storage_reference, file_sha256, byte_size,
              cloud_status, local_status, cloud_receipt, attempt_count, last_attempt_at,
              created_at, updated_at, installation_id, format_version, data_version,
              manifest_checksum, local_reference, cloud_reference, retention_until)
           VALUES (?, ?, ?, 'demo/backup/lithography-backup-2026-01-15.zip', ?, ?, 'SUCCEEDED',
                   'PENDING', ?, 1, ?, ?, ?, ?, 1, '2026.01.15', ?, ?, ?, ?)`,
          [
            randomUUID(),
            runId,
            ORGANIZATION_ID,
            DEMO_SHA256,
            sample.byteSize,
            JSON.stringify({
              receipt_id: 'demo-receipt-2026-01-15',
              uploaded_at: sample.finishedAt,
            }),
            sample.finishedAt,
            sample.startedAt,
            sample.finishedAt,
            installationId,
            DEMO_MANIFEST_CHECKSUM,
            'demo/backup/lithography-backup-2026-01-15.zip',
            'demo/cloud/lithography-backup-2026-01-15.zip',
            new Date('2026-04-15T09:00:00.000Z'),
          ],
        );
        created += 1;
      }
    }
  }
  return created;
}

/** 资料修订历史：让资料详情页的修订记录可展示。 */
export async function ensureReferenceDocumentRevisions(manager: EntityManager): Promise<number> {
  const samples = [
    {
      documentId: 970903,
      revisionNo: 1,
      reason: '补充适用机型范围与点检判定阈值。',
      before: {
        schema_version: 1,
        title: 'ASML PAS 5500 光刻机日常点检要点',
        equipment_model_text: 'ASML PAS 5500/100D',
        description: '演示样例：设备日常点检流程与判定标准。',
      },
      after: {
        schema_version: 1,
        title: 'ASML PAS 5500 光刻机日常点检要点',
        equipment_model_text: 'ASML PAS 5500/100D',
        description: '演示样例：设备日常点检流程与判定标准（补充真空压力与剂量偏移判定阈值）。',
      },
    },
    {
      documentId: 970904,
      revisionNo: 1,
      reason: '更新真空系统异常分级处置建议。',
      before: {
        schema_version: 1,
        title: '光刻机真空系统异常处置参考',
        equipment_model_text: 'ASML TWINSCAN NX-3400C',
        description: '演示样例：真空系统异常的分级处置建议。',
      },
      after: {
        schema_version: 1,
        title: '光刻机真空系统异常处置参考',
        equipment_model_text: 'ASML TWINSCAN NX-3400C',
        description: '演示样例：真空系统异常的分级处置建议（新增氦检漏判据与停机条件）。',
      },
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const exists = await countRows(
      manager,
      `SELECT COUNT(*) AS count FROM reference_document_revision WHERE document_id = ? AND revision_no = ?`,
      [sample.documentId, sample.revisionNo],
    );
    if (exists > 0) continue;

    // 资料当前修订号与修订记录保持一致（当前修订号 = 已有最大修订号）。
    await manager.query(
      `UPDATE reference_document SET current_revision_no = ? WHERE id = ? AND current_revision_no < ?`,
      [sample.revisionNo, sample.documentId, sample.revisionNo],
    );

    await manager.query(
      `INSERT INTO reference_document_revision
         (document_id, revision_no, before_snapshot, after_snapshot, actor_account_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        sample.documentId,
        sample.revisionNo,
        JSON.stringify(sample.before),
        JSON.stringify(sample.after),
        ADMIN_ACCOUNT_ID,
        sample.reason,
        new Date('2026-01-10T03:00:00.000Z'),
      ],
    );
    created += 1;
  }
  return created;
}

/** 资料包导入记录：让「记录包」导入历史可展示。 */
export async function ensureRecordPackageImports(manager: EntityManager): Promise<number> {
  const packageId = 'd3e4f5a6-0001-4b7c-9d8e-000000000001';
  const exists = await countRows(
    manager,
    `SELECT COUNT(*) AS count FROM record_package_import WHERE package_id = ?`,
    [packageId],
  );
  if (exists > 0) return 0;

  const manifest = {
    schema_version: 1,
    package_type: 'MAINTENANCE_RECORDS',
    generated_at: '2026-01-16T07:00:00.000Z',
    items: 2,
  };

  await manager.query(
    `INSERT INTO record_package_import
       (package_id, organization_id, imported_by_account_id, manifest_json, manifest_checksum,
        status, check_status, item_total, item_succeeded, item_failed, created_at, completed_at)
     VALUES (?, ?, ?, ?, ?, 'SUCCEEDED', 'PASSED', 2, 2, 0, ?, ?)`,
    [
      packageId,
      ORGANIZATION_ID,
      ADMIN_ACCOUNT_ID,
      JSON.stringify(manifest),
      DEMO_MANIFEST_CHECKSUM,
      new Date('2026-01-16T07:05:00.000Z'),
      new Date('2026-01-16T07:06:00.000Z'),
    ],
  );

  const items = [
    { recordUuid: 'd3e4f5a6-0001-4b7c-9d8e-000000000011', versionNo: 3 },
    { recordUuid: 'd3e4f5a6-0001-4b7c-9d8e-000000000012', versionNo: 2 },
  ];
  for (const item of items) {
    await manager.query(
      `INSERT INTO record_package_item
         (package_id, record_uuid, resource_type, version_no, check_result, result, created_at)
       VALUES (?, ?, 'MAINTENANCE_RECORD', ?, 'PASSED', 'SUCCEEDED', ?)`,
      [packageId, item.recordUuid, item.versionNo, new Date('2026-01-16T07:05:30.000Z')],
    );
  }

  return 1 + items.length;
}

/**
 * 工单状态样例：让「工单管理」列表同时出现「待接单」与「已结单」两种样态，
 * 且点进详情能看到完整的处理结果区块（处理结果 / 结束时间 / 结束原因）。
 *
 * 只更新演示工单 920005 的受理与处理字段，并新增一张待接单样例 920006；
 * 不触碰其他工单的既有事实。
 */
export async function ensureRepairRequestSamples(manager: EntityManager): Promise<number> {
  let changed = 0;

  const handled = await countRows(
    manager,
    `SELECT COUNT(*) AS count FROM repair_request
     WHERE id = 920005 AND is_accepted = 1 AND handling_result = 'FIXED' AND closure_status = 'CLOSED'`,
    [],
  );
  if (handled === 0) {
    await manager.query(
      `UPDATE repair_request
       SET is_accepted = 1,
           accepted_by_engineer_account_id = ?,
           accepted_at = ?,
           customer_organization_id = ?,
           service_organization_id = ?,
           handling_result = 'FIXED',
           handling_status = 'COMPLETED',
           handling_recorded_at = ?,
           handling_recorded_by_account_id = ?,
           handling_ended_at = ?,
           closure_status = 'CLOSED',
           closed_at = ?,
           closure_reason = '更换真空泵前级过滤器并复测合格，设备恢复交付。'
       WHERE id = 920005`,
      [
        ENGINEER_ACCOUNT_ID,
        new Date('2026-01-14T03:10:00.000Z'),
        ORGANIZATION_ID,
        ORGANIZATION_ID,
        new Date('2026-01-14T08:05:00.000Z'),
        ENGINEER_ACCOUNT_ID,
        new Date('2026-01-14T08:05:00.000Z'),
        new Date('2026-01-14T08:20:00.000Z'),
      ],
    );
    changed += 1;
  }

  const pendingExists = await countRows(
    manager,
    `SELECT COUNT(*) AS count FROM repair_request WHERE id = 920006`,
    [],
  );
  if (pendingExists === 0) {
    await manager.query(
      `INSERT INTO repair_request
         (id, request_no, customer_account_id, equipment_model_id, error_code, fault_description,
          content_md, created_at, is_accepted, deprecated, is_historical,
          customer_organization_id, service_organization_id)
       VALUES (920006, 'MOCK-RR-2026-0006', 900201, 1, 'E-OPTICS-512',
               '照明均匀性异常，曝光剂量偏移 0.4%，疑似光学镜面污染。',
               '## 故障描述\n\n照明均匀性异常，曝光剂量偏移 0.4%。\n\n## 补充信息\n\n现场已停机并保留样片。',
               ?, 0, 0, 0, ?, ?)`,
      [new Date('2026-01-17T09:30:00.000Z'), ORGANIZATION_ID, ORGANIZATION_ID],
    );
    changed += 1;
  }

  return changed;
}

/**
 * 客户回复样例：让工单详情的「最后回应状态 / 客户回复」区块有内容。
 */
export async function ensureEngineerResponseSamples(manager: EntityManager): Promise<number> {
  const samples = [
    {
      id: 960010,
      requestId: 920005,
      engineerAccountId: ENGINEER_ACCOUNT_ID,
      customerAccountId: 900201,
      resolutionStatus: 'PENDING' as const,
      responseText: '已接单，初步建议暂停高精度批次并保留最近 24 小时剂量趋势数据。',
      createdAt: new Date('2026-01-14T03:30:00.000Z'),
    },
    {
      id: 960011,
      requestId: 920005,
      engineerAccountId: ENGINEER_ACCOUNT_ID,
      customerAccountId: 900201,
      resolutionStatus: 'RESOLVED' as const,
      responseText: '真空泵前级过滤器已更换并复测合格，本次报修可关闭，感谢配合。',
      createdAt: new Date('2026-01-14T08:15:00.000Z'),
    },
    {
      id: 960012,
      requestId: 920006,
      engineerAccountId: ENGINEER_ACCOUNT_ID,
      customerAccountId: 900201,
      resolutionStatus: 'PENDING' as const,
      responseText: '已收到报修，正在安排现场光学镜面检查，预计今日内给出初步判定。',
      createdAt: new Date('2026-01-17T10:05:00.000Z'),
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const exists = await countRows(
      manager,
      `SELECT COUNT(*) AS count FROM engineer_response WHERE id = ?`,
      [sample.id],
    );
    if (exists > 0) continue;

    await manager.query(
      `INSERT INTO engineer_response
         (id, request_id, engineer_account_id, customer_account_id, resolution_status, response_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        sample.id,
        sample.requestId,
        sample.engineerAccountId,
        sample.customerAccountId,
        sample.resolutionStatus,
        sample.responseText,
        sample.createdAt,
      ],
    );
    created += 1;
  }
  return created;
}

/**
 * 归属已确认的资料样例：管理端「管理修订」页按本公司范围 + 归属已确认读取，
 * 归属待核实（PENDING）的资料不可进入修订页，因此另建两张已确认资料承载修订历史。
 */
export async function ensureRevisableDocuments(manager: EntityManager): Promise<number> {
  const samples = [
    {
      id: 970903,
      title: 'ASML PAS 5500 光刻机日常点检要点',
      description: '演示样例：设备日常点检流程与判定标准（归属已确认，可进入修订流程）。',
      fileName: 'pas5500-daily-check-revisable.txt',
    },
    {
      id: 970904,
      title: '光刻机真空系统异常处置参考',
      description: '演示样例：真空系统异常的分级处置建议（归属已确认，可进入修订流程）。',
      fileName: 'vacuum-system-troubleshooting-revisable.txt',
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const existing: unknown = await manager.query(
      `SELECT id FROM reference_document WHERE id = ? LIMIT 1`,
      [sample.id],
    );
    if ((existing as unknown[]).length > 0) continue;

    await manager.query(
      `INSERT INTO reference_document
         (id, title, document_type, description, original_filename, mime_type, content_text,
          storage_backend, storage_reference, created_by_account_id, owner_organization_id,
          ingest_method, updated_by_account_id, extension_json, schema_version, deprecated,
          publication_status, ownership_status, current_revision_no, source_kind, record_uuid,
          created_at, updated_at)
       VALUES (?, ?, 'MAINTENANCE_RECORD', ?, ?, 'text/plain', ?, 'LOCAL_OBJECT', ?, ?, ?,
               'ADMIN_DIRECT', ?, JSON_OBJECT('demoSample', TRUE), 1, 0,
               'ONLINE', 'CONFIRMED', 0, 'MATERIAL', ?,
               ?, ?)`,
      [
        sample.id,
        sample.title,
        sample.description,
        sample.fileName,
        `${sample.description}\n`,
        `demo/reference-documents/${sample.fileName}`,
        ADMIN_ACCOUNT_ID,
        ORGANIZATION_ID,
        ADMIN_ACCOUNT_ID,
        `demo-revisable-${sample.id}`,
        new Date('2026-01-05T00:00:00.000Z'),
        new Date('2026-01-05T00:00:00.000Z'),
      ],
    );
    created += 1;
  }
  return created;
}

/** 业务批次统一入口。 */
export async function ensureBusinessSamples(manager: EntityManager): Promise<BusinessSeedSummary> {
  const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    process.stdout.write(`  · ${label}\n`);
    return run();
  };
  return {
    revisableDocuments: await step('可修订资料样例', () => ensureRevisableDocuments(manager)),
    repairRequests: await step('工单状态样例', () => ensureRepairRequestSamples(manager)),
    engineerResponses: await step('客户回复样例', () => ensureEngineerResponseSamples(manager)),
    processEntries: await step('工单处理流程', () => ensureRepairProcessEntries(manager)),
    aiConversations: await step('AI 会话', () => ensureAiConversations(manager)),
    syncConflicts: await step('同步冲突', () => ensureSyncConflicts(manager)),
    localRuntime: await step('本机安装与设置', () => ensureLocalRuntime(manager)),
    backupRuns: await step('备份运行与资产', () => ensureBackupRuns(manager)),
    referenceRevisions: await step('资料修订历史', () => ensureReferenceDocumentRevisions(manager)),
    packageImports: await step('资料包导入', () => ensureRecordPackageImports(manager)),
  };
}
