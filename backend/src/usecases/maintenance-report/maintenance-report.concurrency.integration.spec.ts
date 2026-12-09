/// <reference types="jest" />
import type { UsecaseSession } from '@app-types/auth/session.types';
import { randomUUID } from 'node:crypto';
import { MAINTENANCE_REPORT_ERROR } from '@core/common/errors/domain-error';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { loadExplicitEnvConfig } from '@src/infrastructure/database/incremental-migration';
import { TypeOrmTransactionModule } from '@src/infrastructure/database/transaction/typeorm-transaction.module';
import { LoggerModule } from '@src/infrastructure/logger/logger.module';
import { LithographyModule } from '@src/modules/lithography/lithography.module';
import { join } from 'path';
import { DataSource, type QueryRunner } from 'typeorm';
import {
  assertFixtureIdsAvailable,
  assertRegisteredRowsAbsent,
  finalizeFixtureTeardown,
  OwnedFixtureLedger,
  type ReferenceGuard,
  runOwnedFixtureCleanup,
} from '../../../test/utils/e2e-owned-fixture';
import {
  resolveFixtureEnvFile,
  runEntryFixtureTargetGate,
  type EntryFixtureGateConnection,
  type EntryFixtureGatePorts,
  type EntryFixtureGateResult,
} from '../../../test/utils/e2e-fixture-target';
import {
  assertScopeLockAbsent,
  type ScopeLockCreationFact,
  type ScopeLockScope,
  readScopeLockInstallationId,
  recordScopeLockCreationFact,
} from '../../../test/utils/e2e-scope-lock-ownership';
import { assertLockObservationCapability } from '../../../test/utils/upload-race-runner';
import { ANALYSIS_OUTPUT_READER } from './ports/analysis-output-reader.contract';
import { AddMaintenanceReportAttachmentUsecase } from './add-maintenance-report-attachment.usecase';
import { CreateMaintenanceReportDraftUsecase } from './create-maintenance-report-draft.usecase';
import { MaintenanceReportUsecasesModule } from './maintenance-report-usecases.module';
import { ReturnMaintenanceReportUsecase } from './return-maintenance-report.usecase';
import { SubmitMaintenanceReportUsecase } from './submit-maintenance-report.usecase';
import { UpdateMaintenanceReportDraftUsecase } from './update-maintenance-report-draft.usecase';

/**
 * 维修报告真实 MySQL 并发与跨组织拒绝验收。
 *
 * 默认跳过；启用时必须显式声明隔离库与清理许可：
 *   MAINTENANCE_REPORT_CONCURRENCY_INTEGRATION=1 E2E_ALLOW_PHYSICAL_CLEANUP=1 \
 *     E2E_FIXTURE_ENV_FILE=<独立实例配置> \
 *     npx jest src/usecases/maintenance-report/maintenance-report.concurrency.integration.spec.ts --runInBand
 *
 * 环境文件默认仍为 env/.env.e2e；显式设置 E2E_FIXTURE_ENV_FILE 时改读该文件。
 * 实例绑定：环境文件必须声明 E2E_FIXTURE_EXPECTED_SERVER_UUID；业务连接与独立
 * 锁观察连接在任何夹具写入之前分别核验实际 DATABASE() 与 @@server_uuid，任一不符
 * 即失败关闭（PR #45 Request changes；离线回归见 test/utils/e2e-entry-fixture-target.spec.ts）。
 *
 * 竞争同步点全部来自数据库真实锁状态（performance_schema.data_lock_waits），
 * 不使用固定 sleep 或 Mock 调用顺序推断并发结果。
 */
const ENABLED = process.env.MAINTENANCE_REPORT_CONCURRENCY_INTEGRATION === '1';
const describeIntegration = ENABLED ? describe : describe.skip;

const ROUND_TAG = 'MAINTENANCE-REPORT-CONC';

// 模块级状态：入口门禁包装函数（导出给离线回归共用）需要在门禁全部通过时置位
let setupAllowed = false;

/**
 * 维修报告并发入口的启动门禁序列：beforeAll 与离线回归
 * （test/utils/e2e-entry-fixture-target.spec.ts）共用同一段代码，离线替身验证的
 * 就是本入口真实的门禁调用顺序。端口默认值即本入口的既有接线：
 * - 锁观察能力门禁作用于业务连接（prepareConnections 返回的第一条连接）；
 * - 门禁全部通过后置 setupAllowed=true，此后夹具初始化成为唯一写入阶段。
 */
export interface MaintenanceReportConcurrencyGatePorts extends Pick<
  EntryFixtureGatePorts,
  'prepareConnections' | 'initializeFixtures'
> {
  readonly env: NodeJS.ProcessEnv;
  readonly assertObservationCapability?: EntryFixtureGatePorts['assertObservationCapability'];
  readonly onGatePassed?: () => void;
}

export const runMaintenanceReportConcurrencyEntryGate = async (
  ports: MaintenanceReportConcurrencyGatePorts,
): Promise<EntryFixtureGateResult> =>
  runEntryFixtureTargetGate(
    {
      roundTag: ROUND_TAG,
      declaredDatabase: ports.env.MAINTENANCE_REPORT_INTEGRATION_DATABASE ?? 'lithography_e2e',
      resolveEnvFile: () => resolveFixtureEnvFile(ports.env),
      loadConfig: (envFile, declaredDatabase) => loadExplicitEnvConfig(envFile, declaredDatabase),
    },
    {
      env: ports.env,
      prepareConnections: ports.prepareConnections,
      assertObservationCapability:
        ports.assertObservationCapability ??
        ((businessSource) => assertLockObservationCapability((sql) => businessSource.query(sql))),
      onGatePassed:
        ports.onGatePassed ??
        (() => {
          setupAllowed = true;
        }),
      initializeFixtures: ports.initializeFixtures,
    },
  );

const FIXTURE = {
  orgA: { id: 9904501, code: 'S5C_ORG_A' },
  orgB: { id: 9904502, code: 'S5C_ORG_B' },
  engineerA: 9904503,
  engineerB: 9904504,
  adminA: 9904505,
  adminB: 9904506,
  customerA: 9904507,
  model: { id: 9904508, code: 'S5C-MODEL' },
  // 工单总结来源工单（已结单）；闭包场景与可编辑草稿场景不再绑定工单
  workOrderCreateRace: 9904510,
  workOrderCrossOrg: 9904513,
  reportEditRace: 9904520,
  reportAttachmentRace: 9904521,
  attachment: 9904530,
  stepEditRace: 9904531,
  stepAttachmentRace: 9904532,
  externalVersion: 9904540,
  externalAttachment: 9904541,
  externalReview: 9904542,
} as const;

const WORK_ORDER_IDS = [FIXTURE.workOrderCreateRace, FIXTURE.workOrderCrossOrg];

const engineerASession: UsecaseSession = {
  accountId: FIXTURE.engineerA,
  roles: ['ENGINEER'],
  activeRole: 'ENGINEER',
} as UsecaseSession;

const engineerBSession: UsecaseSession = {
  accountId: FIXTURE.engineerB,
  roles: ['ENGINEER'],
  activeRole: 'ENGINEER',
} as UsecaseSession;

const adminBSession: UsecaseSession = {
  accountId: FIXTURE.adminB,
  roles: ['SUPER_ADMIN'],
  activeRole: 'SUPER_ADMIN',
} as UsecaseSession;

const DRAFT = (title: string) => ({
  title,
  customerFactoryName: 'S5C 并发厂家',
  equipmentModelId: FIXTURE.model.id,
  maintenanceDate: '2026-10-02',
  alarms: [
    {
      alarmIndex: 1,
      alarmCode: 'ALM-S5C',
      alarmDescription: 'S5C 并发报警',
      phaseCode: 'PHASE_01',
      resetResult: 'RESET_OK',
    },
  ],
  steps: [
    {
      stepCode: 'STEP-S5C',
      phaseCode: 'PHASE_01',
      partName: 'S5C 部件',
      actionText: 'S5C 并发排查动作',
      resultText: 'S5C 并发结果',
      newAlarmCode: null,
      isValidNewBranch: false,
    },
  ],
});

jest.setTimeout(180_000);

describeIntegration('维修报告真实并发与跨组织拒绝验收', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let observerSource: DataSource;
  let createUsecase: CreateMaintenanceReportDraftUsecase;
  let submitUsecase: SubmitMaintenanceReportUsecase;
  let updateUsecase: UpdateMaintenanceReportDraftUsecase;
  let addAttachmentUsecase: AddMaintenanceReportAttachmentUsecase;
  let returnUsecase: ReturnMaintenanceReportUsecase;
  const analysisReader = { read: jest.fn() };
  let actualDatabase = '';
  const ledger = new OwnedFixtureLedger(ROUND_TAG);

  const query = async <T = Record<string, unknown>>(
    sql: string,
    parameters?: unknown[],
  ): Promise<T[]> => dataSource.query(sql, parameters);

  const parsePayload = (value: unknown): Record<string, unknown> =>
    typeof value === 'string'
      ? (JSON.parse(value) as Record<string, unknown>)
      : ((value ?? {}) as Record<string, unknown>);

  /**
   * 用创建输入声明的报警序号/步骤序号先登记待核验记录，再按这些自然键解析实际主键；
   * 解析失败时条目保留在待核验集合，清理与残留核对不会忽略已提交的子记录。
   */
  const registerCreatedReportContent = async (
    reportId: number,
    draft: ReturnType<typeof DRAFT>,
    target: OwnedFixtureLedger = ledger,
  ): Promise<void> => {
    for (const alarm of draft.alarms) {
      target.registerPending(
        'maintenance_report_alarm',
        { report_id: reportId, alarm_index: alarm.alarmIndex },
        {
          report_id: reportId,
          alarm_index: alarm.alarmIndex,
          alarm_code: alarm.alarmCode,
          alarm_description: alarm.alarmDescription,
          phase_code: alarm.phaseCode,
          reset_result: alarm.resetResult,
        },
      );
    }
    for (const [index, step] of draft.steps.entries()) {
      target.registerPending(
        'maintenance_report_step',
        { report_id: reportId, step_no: index + 1 },
        {
          report_id: reportId,
          step_no: index + 1,
          step_code: step.stepCode,
          phase_code: step.phaseCode,
          part_name: step.partName,
          action_text: step.actionText,
          result_text: step.resultText,
          new_alarm_code: step.newAlarmCode,
          // MySQL 布尔列回读为 0/1，预期值使用数值形态
          is_valid_new_branch: step.isValidNewBranch ? 1 : 0,
        },
      );
    }
    for (const alarm of draft.alarms) {
      await target.resolvePending(query, 'maintenance_report_alarm', {
        report_id: reportId,
        alarm_index: alarm.alarmIndex,
      });
    }
    for (const [index] of draft.steps.entries()) {
      await target.resolvePending(query, 'maintenance_report_step', {
        report_id: reportId,
        step_no: index + 1,
      });
    }
  };

  /**
   * 可编辑草稿报告（HISTORICAL_CASE）建稿成功后按创建结果与命令输入同步登记根记录，
   * 不做成功后的 SELECT。负责人姓名快照来自账号资料；夹具账号没有资料行时业务按
   * 固定回落“工程师”。
   */
  const registerCreatedDraftReport = (
    created: { reportId: number; status: string; currentVersionNo: number },
    draft: ReturnType<typeof DRAFT>,
    target: OwnedFixtureLedger = ledger,
  ): void => {
    target.registerCreated('maintenance_report', created.reportId, {
      owner_organization_id: FIXTURE.orgA.id,
      source_type: 'HISTORICAL_CASE',
      repair_request_id: null,
      title: draft.title,
      customer_factory_name: 'S5C 并发厂家',
      equipment_model_id: FIXTURE.model.id,
      maintenance_engineer_account_id: FIXTURE.engineerA,
      maintenance_engineer_name_snapshot: '工程师',
      phase_flow_version: 1,
      status: created.status,
      current_version_no: created.currentVersionNo,
      ai_usage: 'NOT_USED',
      created_by_account_id: FIXTURE.engineerA,
      updated_by_account_id: FIXTURE.engineerA,
      last_submitted_at: null,
      last_reviewed_at: null,
    });
  };

  /**
   * 工单总结（WORK_ORDER_SUMMARY）建稿成功后只登记归属事实：内容字段由服务端在
   * 事务内按核验后的工单事实派生（2026-11-20 只读核对口径），客户端不携带也不可预知，
   * 不用回读值倒填账本；状态与版本号来自用例返回的创建事实。
   */
  const registerCreatedWorkOrderSummaryReport = (
    created: { reportId: number; status: string; currentVersionNo: number },
    repairRequestId: number,
    target: OwnedFixtureLedger = ledger,
  ): void => {
    target.registerCreated('maintenance_report', created.reportId, {
      owner_organization_id: FIXTURE.orgA.id,
      source_type: 'WORK_ORDER_SUMMARY',
      repair_request_id: repairRequestId,
      maintenance_engineer_account_id: FIXTURE.engineerA,
      ai_usage: 'NOT_USED',
      status: created.status,
      current_version_no: created.currentVersionNo,
      created_by_account_id: FIXTURE.engineerA,
      updated_by_account_id: FIXTURE.engineerA,
      last_submitted_at: null,
      last_reviewed_at: null,
    });
  };

  /**
   * 提交结果返回的版本按实际 ID 登记；版本附件按该版本与本轮已知附件逐行登记复合主键，
   * 不再按 report_id 补登记账本外记录。
   */
  const registerSubmittedVersion = (
    reportId: number,
    submitted: { versionId: number; versionNo: number },
    expectedAttachments: readonly { id: number; sortOrder: number; description: string | null }[],
    target: OwnedFixtureLedger = ledger,
  ): void => {
    target.register({
      table: 'maintenance_report_version',
      key: { id: submitted.versionId },
      expected: {
        id: submitted.versionId,
        report_id: reportId,
        version_no: submitted.versionNo,
        change_kind: 'SUBMIT',
        submitted_by_account_id: engineerASession.accountId,
      },
    });
    for (const attachment of expectedAttachments) {
      const key = { version_id: submitted.versionId, attachment_id: attachment.id };
      target.register({
        table: 'maintenance_report_version_attachment',
        key,
        expected: {
          ...key,
          report_id: reportId,
          sort_order: attachment.sortOrder,
          description_snapshot: attachment.description,
          publish_flag: 0,
        },
      });
    }
  };

  /**
   * 用独立连接持有行锁作为竞争起点；等两个工作事务都进入 LOCK WAIT 后再放行，
   * 避免用 sleep 猜测谁先到达。
   */
  const runWithBarrier = async <T>(
    lockSql: string,
    expectedWaiters: number,
    run: (release: () => Promise<void>) => Promise<T>,
  ): Promise<T> => {
    const runner: QueryRunner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let released = false;
    try {
      await runner.query(lockSql);
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        await runner.commitTransaction();
      };
      const result = await run(release);
      if (!released) {
        throw new Error(`并发场景未在放行点释放行锁（期望 ${expectedWaiters} 个等待者）。`);
      }
      return result;
    } finally {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
      await runner.release();
    }
  };

  const readLockWaiterCount = async (): Promise<number> => {
    const rows = await observerSource.query<Array<{ total: number | string }>>(
      'SELECT COUNT(DISTINCT REQUESTING_THREAD_ID) AS total FROM performance_schema.data_lock_waits',
    );
    return Number(rows[0]?.total ?? 0);
  };

  const waitForLockWaiters = async (expected: number, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let observed = 0;
    while (Date.now() < deadline) {
      observed = await readLockWaiterCount();
      if (observed >= expected) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const locks = await observerSource.query<Array<Record<string, unknown>>>(
      `SELECT THREAD_ID, OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
         FROM performance_schema.data_locks ORDER BY THREAD_ID`,
    );
    const waits = await observerSource.query<Array<Record<string, unknown>>>(
      `SELECT REQUESTING_THREAD_ID, BLOCKING_THREAD_ID FROM performance_schema.data_lock_waits
         ORDER BY REQUESTING_THREAD_ID`,
    );
    throw new Error(
      `等待锁竞争超时：期望 ${expected} 个等待者，实际观察到 ${observed} 个；locks=${JSON.stringify(
        locks,
      )}；waits=${JSON.stringify(waits)}`,
    );
  };

  /** 引用闭包：只放行本轮登记的自有行，任何账本外关联都会让整批零删除 */
  const buildReferenceGuards = (): ReferenceGuard[] => {
    const reportIds = ledger.idsOf('maintenance_report');
    const versionIds = ledger.idsOf('maintenance_report_version');
    const requestIds = ledger.idsOf('repair_request');
    const modelIds = ledger.idsOf('equipment_model');
    const accountIds = ledger.idsOf('base_user_account');
    const orgIds = ledger.idsOf('organization');

    const referenceGuards: ReferenceGuard[] = [
      { table: 'engineer_response', column: 'request_id', ids: requestIds, label: '维修申请回复' },
      {
        table: 'maintenance_report',
        column: 'repair_request_id',
        ids: requestIds,
        label: '维修申请报告',
      },
      {
        table: 'maintenance_report_alarm',
        column: 'report_id',
        ids: reportIds,
        label: '报告报警',
      },
      {
        table: 'maintenance_report_step',
        column: 'report_id',
        ids: reportIds,
        label: '报告步骤',
      },
      {
        table: 'maintenance_report_version',
        column: 'report_id',
        ids: reportIds,
        label: '报告版本',
      },
      {
        table: 'maintenance_report_review',
        column: 'report_id',
        ids: reportIds,
        label: '报告审核',
      },
      {
        table: 'maintenance_report_attachment',
        column: 'report_id',
        ids: reportIds,
        label: '报告附件',
      },
      {
        table: 'maintenance_report_version_attachment',
        column: 'report_id',
        ids: reportIds,
        label: '版本附件报告',
      },
      {
        table: 'maintenance_report_version_attachment',
        column: 'version_id',
        ids: versionIds,
        label: '版本附件版本',
      },
      {
        table: 'maintenance_report_review',
        column: 'version_id',
        ids: versionIds,
        label: '审核关联版本',
      },
      {
        table: 'organization_membership',
        column: 'organization_id',
        ids: orgIds,
        label: '组织成员',
      },
      {
        table: 'repair_request',
        column: 'owner_organization_id',
        ids: orgIds,
        label: '组织维修申请',
      },
      {
        table: 'maintenance_report',
        column: 'owner_organization_id',
        ids: orgIds,
        label: '组织报告',
      },
      {
        table: 'organization_membership',
        column: 'account_id',
        ids: accountIds,
        label: '账号成员',
      },
      {
        table: 'repair_request',
        column: 'customer_account_id',
        ids: accountIds,
        label: '客户账号工单',
      },
      {
        table: 'repair_request',
        column: 'accepted_by_engineer_account_id',
        ids: accountIds,
        label: '接单工程师',
      },
      {
        table: 'maintenance_report',
        column: 'maintenance_engineer_account_id',
        ids: accountIds,
        label: '报告工程师',
      },
      {
        table: 'maintenance_report',
        column: 'created_by_account_id',
        ids: accountIds,
        label: '报告创建人',
      },
      {
        table: 'maintenance_report',
        column: 'updated_by_account_id',
        ids: accountIds,
        label: '报告更新人',
      },
      {
        table: 'maintenance_report_version',
        column: 'submitted_by_account_id',
        ids: accountIds,
        label: '版本提交人',
      },
      {
        table: 'maintenance_report_attachment',
        column: 'uploaded_by_account_id',
        ids: accountIds,
        label: '附件上传人',
      },
      {
        table: 'engineer_response',
        column: 'engineer_account_id',
        ids: accountIds,
        label: '回复工程师账号',
      },
      {
        table: 'engineer_response',
        column: 'customer_account_id',
        ids: accountIds,
        label: '回复客户账号',
      },
      {
        table: 'repair_request',
        column: 'equipment_model_id',
        ids: modelIds,
        label: '机型工单',
      },
      {
        table: 'maintenance_report',
        column: 'equipment_model_id',
        ids: modelIds,
        label: '机型报告',
      },
    ];

    return referenceGuards;
  };

  /**
   * 本轮明确创建的范围锁行收尾参数；null 表示没有本机安装身份或未成功插入，
   * 收尾不会申请删除任何范围锁行（既有 fail-closed 行为保持不变）。
   * 业务写入全部发生在 orgA 数据区（engineerA 会话），范围行只覆盖 orgA。
   */
  let scopeLockCleanup: {
    readonly scope: ScopeLockScope;
    readonly creation: ScopeLockCreationFact;
  } | null = null;

  /**
   * 生产写入路径会为「本机安装标识 × 公司数据区」建立 `local_write_scope_lock` 行，
   * 该行以 `ON DELETE RESTRICT` 指向公司。若造数前该范围行已经存在，它就不是本轮
   * 产生的事实，收尾不能删除（共享清理器只会报告入向引用）⇒ 必须在任何夹具写入前
   * 拒绝，避免先写出整批数据、再在 afterAll 留下无法回收的现场。本检查只读。
   */
  const assertScopeLockAbsentBeforeFixtures = async (): Promise<void> => {
    const installations = await query<{ installation_id: string }>(
      'SELECT installation_id FROM local_installation WHERE id = 1',
    );
    if (installations.length === 0) {
      // 没有本机安装身份时业务写入侧不建立范围行（写入守卫直接放行），无需预检
      return;
    }
    const installationId = installations[0].installation_id;
    const existing = await query<{ id: number | string }>(
      `SELECT id FROM local_write_scope_lock
        WHERE installation_id = ? AND organization_id = ?`,
      [installationId, FIXTURE.orgA.id],
    );
    if (existing.length > 0) {
      throw new Error(
        `范围锁行先于本轮存在：local_write_scope_lock(id=${existing
          .map((row) => String(row.id))
          .join(', ')})，installation_id=${installationId}，` +
          `organization_id=${FIXTURE.orgA.id}。该行不属于本轮夹具，清理不得删除` +
          '（外键 ON DELETE RESTRICT 会阻止删除公司）。请改用全新的一次性测试库，' +
          '或另行授权范围锁行的受控收尾。',
      );
    }
  };

  /**
   * 公司行建立后以**普通 INSERT** 建立 `local_write_scope_lock` 范围行。
   *
   * - 插入前再次确认该唯一键上无行：外部写入者恰好先行建立时，本轮 INSERT 会因
   *   重复键直接失败，绝不认领既有的行；
   * - 创建事实只来自本次 INSERT 的驱动结果（affectedRows=1 + insertId），
   *   造数前"不存在"与收尾回读都不作为归属证据；
   * - 没有本机安装身份（`local_installation` 无行）时生产写入侧不建立范围行，
   *   本轮跳过，收尾参数保持 null。
   */
  const insertOwnedScopeLockRow = async (): Promise<void> => {
    const installationId = await readScopeLockInstallationId(query);
    if (installationId === null) return;
    const scope: ScopeLockScope = { installationId, organizationId: FIXTURE.orgA.id };
    await assertScopeLockAbsent(query, scope);
    const result = (await query(
      'INSERT INTO local_write_scope_lock (installation_id, organization_id) VALUES (?, ?)',
      [installationId, FIXTURE.orgA.id],
    )) as unknown as { affectedRows?: number; insertId?: number | string };
    scopeLockCleanup = { scope, creation: recordScopeLockCreationFact(result) };
  };

  const insertFixtures = async (): Promise<void> => {
    // 生产写入副作用的既有行先于任何夹具写入拒绝：否则整批数据会因公司无法回收而残留
    await assertScopeLockAbsentBeforeFixtures();
    // 固定 ID 创建前先确认不存在：碰撞立即失败并保留原数据
    await assertFixtureIdsAvailable(
      dataSource,
      'organization',
      [FIXTURE.orgA.id, FIXTURE.orgB.id],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(
      dataSource,
      'base_user_account',
      [FIXTURE.engineerA, FIXTURE.engineerB, FIXTURE.adminA, FIXTURE.adminB, FIXTURE.customerA],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(dataSource, 'equipment_model', [FIXTURE.model.id], ROUND_TAG);
    await assertFixtureIdsAvailable(dataSource, 'repair_request', WORK_ORDER_IDS, ROUND_TAG);
    await assertFixtureIdsAvailable(
      dataSource,
      'maintenance_report',
      [FIXTURE.reportEditRace, FIXTURE.reportAttachmentRace],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(
      dataSource,
      'maintenance_report_step',
      [FIXTURE.stepEditRace, FIXTURE.stepAttachmentRace],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(
      dataSource,
      'maintenance_report_attachment',
      [FIXTURE.attachment, FIXTURE.externalAttachment],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(
      dataSource,
      'maintenance_report_version',
      [FIXTURE.externalVersion],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(
      dataSource,
      'maintenance_report_review',
      [FIXTURE.externalReview],
      ROUND_TAG,
    );

    await query(
      `INSERT INTO organization (id, organization_code, name, kind, status)
       VALUES (${FIXTURE.orgA.id}, '${FIXTURE.orgA.code}', 'S5C 组织A', 'CLIENT', 'ACTIVE'),
              (${FIXTURE.orgB.id}, '${FIXTURE.orgB.code}', 'S5C 组织B', 'CLIENT', 'ACTIVE')`,
    );
    ledger.registerCreated('organization', FIXTURE.orgA.id, {
      organization_code: FIXTURE.orgA.code,
      name: 'S5C 组织A',
      kind: 'CLIENT',
      status: 'ACTIVE',
    });
    ledger.registerCreated('organization', FIXTURE.orgB.id, {
      organization_code: FIXTURE.orgB.code,
      name: 'S5C 组织B',
      kind: 'CLIENT',
      status: 'ACTIVE',
    });

    // 生产写入副作用的范围锁行由本轮以普通 INSERT 显式建立（公司行存在之后）：
    // 创建事实是收尾阶段唯一可接受的归属证据，保留原失败现场中的锁行不认领
    await insertOwnedScopeLockRow();

    await query(
      `INSERT INTO base_user_account (id, login_name, login_password, status)
       VALUES (${FIXTURE.engineerA}, 's5c_engineer_a_9904503', 's5c-integration-fixture', 'ACTIVE'),
              (${FIXTURE.engineerB}, 's5c_engineer_b_9904504', 's5c-integration-fixture', 'ACTIVE'),
              (${FIXTURE.adminA}, 's5c_admin_a_9904505', 's5c-integration-fixture', 'ACTIVE'),
              (${FIXTURE.adminB}, 's5c_admin_b_9904506', 's5c-integration-fixture', 'ACTIVE'),
              (${FIXTURE.customerA}, 's5c_customer_a_9904507', 's5c-integration-fixture', 'ACTIVE')`,
    );
    for (const account of [
      { id: FIXTURE.engineerA, loginName: 's5c_engineer_a_9904503' },
      { id: FIXTURE.engineerB, loginName: 's5c_engineer_b_9904504' },
      { id: FIXTURE.adminA, loginName: 's5c_admin_a_9904505' },
      { id: FIXTURE.adminB, loginName: 's5c_admin_b_9904506' },
      { id: FIXTURE.customerA, loginName: 's5c_customer_a_9904507' },
    ]) {
      ledger.registerCreated('base_user_account', account.id, {
        login_name: account.loginName,
        status: 'ACTIVE',
      });
    }

    // 成员关系 ID 由数据库生成：逐行写入后立即用驱动返回的 insertId 登记，不依赖成功后的 SELECT
    for (const membership of [
      { orgId: FIXTURE.orgA.id, accountId: FIXTURE.engineerA, role: 'ENGINEER' },
      { orgId: FIXTURE.orgA.id, accountId: FIXTURE.adminA, role: 'SUPER_ADMIN' },
      { orgId: FIXTURE.orgA.id, accountId: FIXTURE.customerA, role: 'CUSTOMER' },
      { orgId: FIXTURE.orgB.id, accountId: FIXTURE.engineerB, role: 'ENGINEER' },
      { orgId: FIXTURE.orgB.id, accountId: FIXTURE.adminB, role: 'SUPER_ADMIN' },
    ]) {
      const inserted = (await query(
        `INSERT INTO organization_membership (organization_id, account_id, member_role, status)
         VALUES (?, ?, ?, 'ACTIVE')`,
        [membership.orgId, membership.accountId, membership.role],
      )) as unknown as { insertId: number };
      ledger.registerCreated('organization_membership', Number(inserted.insertId), {
        organization_id: membership.orgId,
        account_id: membership.accountId,
        member_role: membership.role,
        status: 'ACTIVE',
      });
    }

    await query(
      `INSERT INTO equipment_model (id, model_code, model_name, enabled)
       VALUES (${FIXTURE.model.id}, '${FIXTURE.model.code}', 'S5C 并发机型', 1)`,
    );
    ledger.registerCreated('equipment_model', FIXTURE.model.id, {
      model_code: FIXTURE.model.code,
      model_name: 'S5C 并发机型',
      enabled: 1,
    });

    // 工单总结前置事实要求“已接单且已结单”（assertWorkOrderSummaryPreconditions）：
    // 目标工单按真实结单口径写 closure_status='CLOSED' 与 closed_at（CHECK 约束要求成对）
    for (const request of [
      {
        id: FIXTURE.workOrderCreateRace,
        no: 'S5C_CREATE_RACE',
        errorCode: 'E-S5C1',
        description: 'S5C 建稿竞争',
        content: '# S5C 建稿竞争',
      },
      {
        id: FIXTURE.workOrderCrossOrg,
        no: 'S5C_CROSS_ORG',
        errorCode: 'E-S5C4',
        description: 'S5C 跨组织拒绝',
        content: '# S5C 跨组织拒绝',
      },
    ]) {
      await query(
        `INSERT INTO repair_request
           (id, request_no, customer_account_id, equipment_model_id, error_code,
            fault_description, content_md, owner_organization_id, is_accepted,
            accepted_by_engineer_account_id, accepted_at, closure_status, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?, NOW(3), 'CLOSED', NOW(3))`,
        [
          request.id,
          request.no,
          FIXTURE.customerA,
          FIXTURE.model.id,
          request.errorCode,
          request.description,
          request.content,
          FIXTURE.orgA.id,
          FIXTURE.engineerA,
        ],
      );
      ledger.registerCreated('repair_request', request.id, {
        request_no: request.no,
        customer_account_id: FIXTURE.customerA,
        equipment_model_id: FIXTURE.model.id,
        error_code: request.errorCode,
        fault_description: request.description,
        content_md: request.content,
        owner_organization_id: FIXTURE.orgA.id,
        intake_id: null,
        is_accepted: 1,
        accepted_by_engineer_account_id: FIXTURE.engineerA,
        closure_status: 'CLOSED',
      });
    }

    // 提交/编辑/附件竞争的可编辑草稿场景使用 HISTORICAL_CASE：2026-11-20 口径下
    // 工单总结为只读核对（编辑走服务端重新派生、不登记报告原件），
    // 编辑与附件修改的业务规则只适用于历史案例等可编辑草稿报告类型
    for (const report of [
      {
        id: FIXTURE.reportEditRace,
        step: FIXTURE.stepEditRace,
        title: 'S5C 提交编辑竞争报告',
      },
      {
        id: FIXTURE.reportAttachmentRace,
        step: FIXTURE.stepAttachmentRace,
        title: 'S5C 提交附件竞争报告',
      },
    ]) {
      await query(
        `INSERT INTO maintenance_report
           (id, owner_organization_id, source_type, repair_request_id, title,
            customer_factory_name, equipment_model_id, maintenance_date,
            maintenance_engineer_account_id, maintenance_engineer_name_snapshot,
            phase_flow_version, status, current_version_no, ai_usage,
            created_by_account_id, updated_by_account_id, last_submitted_at, last_reviewed_at)
         VALUES (?, ?, 'HISTORICAL_CASE', NULL, ?, ?, ?, '2026-10-02', ?, ?, 1, 'DRAFT', 0,
                 'NOT_USED', ?, ?, NULL, NULL)`,
        [
          report.id,
          FIXTURE.orgA.id,
          report.title,
          'S5C 并发厂家',
          FIXTURE.model.id,
          FIXTURE.engineerA,
          'S5C 并发工程师',
          FIXTURE.engineerA,
          FIXTURE.engineerA,
        ],
      );
      ledger.registerCreated('maintenance_report', report.id, {
        owner_organization_id: FIXTURE.orgA.id,
        source_type: 'HISTORICAL_CASE',
        repair_request_id: null,
        title: report.title,
        customer_factory_name: 'S5C 并发厂家',
        equipment_model_id: FIXTURE.model.id,
        maintenance_engineer_account_id: FIXTURE.engineerA,
        maintenance_engineer_name_snapshot: 'S5C 并发工程师',
        phase_flow_version: 1,
        status: 'DRAFT',
        current_version_no: 0,
        ai_usage: 'NOT_USED',
        created_by_account_id: FIXTURE.engineerA,
        updated_by_account_id: FIXTURE.engineerA,
        last_submitted_at: null,
        last_reviewed_at: null,
      });
      // 报警 ID 由数据库生成：写入成功后立即用驱动返回的 insertId 登记
      const insertedAlarm = (await query(
        `INSERT INTO maintenance_report_alarm
           (report_id, alarm_index, alarm_code, alarm_description, phase_code, reset_result)
         VALUES (?, 1, 'ALM-S5C', 'S5C 并发报警', 'PHASE_01', 'RESET_OK')`,
        [report.id],
      )) as unknown as { insertId: number };
      ledger.registerCreated('maintenance_report_alarm', Number(insertedAlarm.insertId), {
        report_id: report.id,
        alarm_index: 1,
        alarm_code: 'ALM-S5C',
        alarm_description: 'S5C 并发报警',
        phase_code: 'PHASE_01',
        reset_result: 'RESET_OK',
      });
      await query(
        `INSERT INTO maintenance_report_step
           (id, report_id, step_no, step_code, phase_code, part_name, action_text, result_text,
            new_alarm_code, is_valid_new_branch)
         VALUES (${report.step}, ${report.id}, 1, 'STEP-S5C', 'PHASE_01', 'S5C 部件',
                 'S5C 并发排查动作', 'S5C 并发结果', NULL, 0)`,
      );
      ledger.registerCreated('maintenance_report_step', report.step, {
        report_id: report.id,
        step_no: 1,
        step_code: 'STEP-S5C',
        phase_code: 'PHASE_01',
        part_name: 'S5C 部件',
        action_text: 'S5C 并发排查动作',
        result_text: 'S5C 并发结果',
        new_alarm_code: null,
        is_valid_new_branch: 0,
      });
    }
    await query(
      `INSERT INTO maintenance_report_attachment
         (id, report_id, original_filename, mime_type, byte_size, checksum_sha256,
          storage_backend, storage_reference, sort_order, description, status,
          uploaded_by_account_id)
       VALUES (${FIXTURE.attachment}, ${FIXTURE.reportAttachmentRace}, 's5c-existing.txt',
               'text/plain', 10, NULL, 'LOCAL', 's5c/existing.txt', 1, 'S5C 既有附件',
               'CURRENT', ${FIXTURE.engineerA})`,
    );
    ledger.registerCreated('maintenance_report_attachment', FIXTURE.attachment, {
      report_id: FIXTURE.reportAttachmentRace,
      original_filename: 's5c-existing.txt',
      mime_type: 'text/plain',
      byte_size: '10',
      checksum_sha256: null,
      storage_backend: 'LOCAL',
      storage_reference: 's5c/existing.txt',
      sort_order: 1,
      description: 'S5C 既有附件',
      status: 'CURRENT',
      uploaded_by_account_id: FIXTURE.engineerA,
    });
  };

  beforeAll(async () => {
    // 启动门禁（显式配置、预期实例 UUID、每条连接的 DATABASE()/@@server_uuid 核验、
    // 既有清理许可与库名白名单、锁观察能力）全部通过后才进入夹具初始化；
    // 校验失败时 setupAllowed 保持 false，afterAll 清理步骤按既有门禁跳过
    const gateResult = await runMaintenanceReportConcurrencyEntryGate({
      env: process.env,
      prepareConnections: async (config) => {
        moduleRef = await Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({
              isGlobal: true,
              ignoreEnvFile: true,
              load: [
                () => ({
                  FIELD_ENCRYPTION_KEY: 's5c-fixture-key-16',
                  FIELD_ENCRYPTION_IV: 's5c-fixture-iv-16x',
                }),
              ],
            }),
            LoggerModule,
            TypeOrmModule.forRoot({
              type: 'mysql',
              host: config.host,
              port: config.port,
              username: config.username,
              password: config.password,
              database: config.database,
              timezone: config.timezone,
              charset: config.charset,
              synchronize: false,
              logging: false,
              entities: [join(__dirname, '../../modules/**/*.entity.ts')],
            }),
            TypeOrmTransactionModule,
            LithographyModule,
            MaintenanceReportUsecasesModule,
          ],
        })
          .overrideProvider(ANALYSIS_OUTPUT_READER)
          .useValue(analysisReader)
          .compile();

        dataSource = moduleRef.get(DataSource);
        observerSource = new DataSource({
          type: 'mysql',
          host: config.host,
          port: config.port,
          username: config.username,
          password: config.password,
          database: config.database,
          timezone: config.timezone,
          charset: config.charset,
          synchronize: false,
          logging: false,
          entities: [],
        });
        await observerSource.initialize();
        return [
          { label: '业务连接（测试模块）', source: dataSource },
          { label: '锁观察连接', source: observerSource },
        ] satisfies EntryFixtureGateConnection[];
      },
      initializeFixtures: async () => {
        // 固定 ID 夹具不做启动前清除：发现碰撞立即失败并保留原数据
        await insertFixtures();

        createUsecase = moduleRef.get(CreateMaintenanceReportDraftUsecase);
        submitUsecase = moduleRef.get(SubmitMaintenanceReportUsecase);
        updateUsecase = moduleRef.get(UpdateMaintenanceReportDraftUsecase);
        addAttachmentUsecase = moduleRef.get(AddMaintenanceReportAttachmentUsecase);
        returnUsecase = moduleRef.get(ReturnMaintenanceReportUsecase);
      },
    });
    actualDatabase = gateResult.database;
  });

  afterAll(async () => {
    await finalizeFixtureTeardown({
      steps: [
        {
          label: `清理夹具（目标库 ${actualDatabase || '(未确认)'}）`,
          run: async () => {
            if (!setupAllowed || !dataSource) return;
            await runOwnedFixtureCleanup({
              dataSource,
              expectedDatabase: actualDatabase,
              rows: ledger.list(),
              referenceGuards: buildReferenceGuards(),
              // 仅当本轮以普通 INSERT 建立了范围锁行时才提供；否则入口行为与既有完全一致
              scopeLock: scopeLockCleanup ?? undefined,
            });
          },
        },
        {
          label: '核对夹具残留',
          run: async () => {
            if (!setupAllowed || !dataSource) return;
            const residue = await assertRegisteredRowsAbsent(
              dataSource,
              ledger.list(),
              ledger.pendingRows(),
            );
            if (residue.length > 0) {
              throw new Error(`本轮登记资源仍存在：${residue.join('；')}`);
            }
          },
        },
        {
          label: '核对范围锁行残留',
          run: async () => {
            if (!setupAllowed || !scopeLockCleanup || !dataSource) return;
            const remaining = await query<{ id: number | string }>(
              'SELECT id FROM local_write_scope_lock WHERE installation_id = ? AND organization_id = ?',
              [scopeLockCleanup.scope.installationId, scopeLockCleanup.scope.organizationId],
            );
            if (remaining.length > 0) {
              throw new Error(
                `本轮创建的范围锁行仍存在：${remaining
                  .map((row) => `id=${String(row.id)}`)
                  .join(', ')}`,
              );
            }
          },
        },
        {
          label: '关闭观测连接',
          run: async () => {
            if (observerSource) {
              await observerSource.destroy();
            }
          },
        },
        {
          label: '关闭测试模块',
          run: async () => {
            if (moduleRef) {
              await moduleRef.close();
            }
          },
        },
      ],
    });
  });

  it('同一工单并发建稿：仅一份总结，败方得到明确业务冲突，无部分写入', async () => {
    // 2026-11-20 只读核对口径：工单总结建稿不携带任何内容字段（含标题），
    // 服务端在工单行锁之后按核验事实派生内容；并发竞争点即工单行锁
    const command = {
      session: engineerASession,
      sourceType: 'WORK_ORDER_SUMMARY',
      repairRequestId: FIXTURE.workOrderCreateRace,
      draft: {},
    };

    const outcome = await runWithBarrier(
      `SELECT id FROM repair_request WHERE id = ${FIXTURE.workOrderCreateRace} FOR UPDATE`,
      2,
      async (release) => {
        // 任一分支确认创建成功后立即按创建结果登记归属事实，再返回结果；
        // 派生内容（本工单无维修过程记录/诊断步骤/故障面板）不进账本
        const first = createUsecase.execute(command).then((created) => {
          registerCreatedWorkOrderSummaryReport(created, FIXTURE.workOrderCreateRace);
          return created;
        });
        const second = createUsecase.execute(command).then((created) => {
          registerCreatedWorkOrderSummaryReport(created, FIXTURE.workOrderCreateRace);
          return created;
        });
        await waitForLockWaiters(2);
        await release();
        // 等全部分支结束并收集成功/失败信息后再断言
        return Promise.allSettled([first, second]);
      },
    );

    const fulfilled = outcome.filter((item) => item.status === 'fulfilled');
    const rejected = outcome.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const failure = rejected[0];
    expect(failure?.status === 'rejected' ? failure.reason : null).toMatchObject({
      code: MAINTENANCE_REPORT_ERROR.WORK_ORDER_ALREADY_SUMMARIZED,
    });

    const success = fulfilled[0];
    if (success?.status !== 'fulfilled') {
      throw new Error('并发建稿后未找到成功分支的报告 ID');
    }
    const reportId = success.value.reportId;
    const reports = await query<{ id: number }>(
      `SELECT id FROM maintenance_report WHERE repair_request_id = ${FIXTURE.workOrderCreateRace}`,
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]?.id).toBe(reportId);

    const children = await query<{ alarms: number | string; steps: number | string }>(
      `SELECT (SELECT COUNT(*) FROM maintenance_report_alarm WHERE report_id = ${reportId}) AS alarms,
              (SELECT COUNT(*) FROM maintenance_report_step WHERE report_id = ${reportId}) AS steps`,
    );
    // 派生内容与本工单事实一致：夹具工单没有维修过程记录/诊断步骤/故障面板，
    // 派生草稿为空表头与空内容；败方不得写入任何部分行
    expect(Number(children[0]?.alarms ?? 0)).toBe(0);
    expect(Number(children[0]?.steps ?? 0)).toBe(0);
  });

  it('提交与编辑竞争：编辑先持锁时提交冻结最新内容，冻结后编辑被拒绝', async () => {
    const editedTitle = 'S5C 编辑后标题';
    const outcome = await runWithBarrier(
      `SELECT id FROM maintenance_report WHERE id = ${FIXTURE.reportEditRace} FOR UPDATE`,
      2,
      async (release) => {
        const edit = updateUsecase.execute({
          session: engineerASession,
          reportId: FIXTURE.reportEditRace,
          draft: { title: editedTitle },
        });
        await waitForLockWaiters(1);
        // 提交创建版本成功后立即按返回的版本 ID 登记，再返回结果
        const submit = submitUsecase
          .execute({
            session: engineerASession,
            reportId: FIXTURE.reportEditRace,
          })
          .then((result) => {
            registerSubmittedVersion(FIXTURE.reportEditRace, result, []);
            return result;
          });
        await waitForLockWaiters(2);
        await release();
        return Promise.allSettled([edit, submit]);
      },
    );
    const editFulfilled = outcome.filter((item) => item.status === 'fulfilled');
    const editRejected = outcome.filter((item) => item.status === 'rejected');
    expect(editFulfilled).toHaveLength(2);
    expect(editRejected).toHaveLength(0);

    // 并发编辑改变了标题，提交改变了状态与版本号；其余所有权字段保持原预期
    await ledger.applyExpectedChange(
      query,
      'maintenance_report',
      FIXTURE.reportEditRace,
      { title: editedTitle, status: 'PENDING_REVIEW', current_version_no: 1 },
      ['last_submitted_at', 'updated_at', 'updated_by_account_id'],
    );

    const reportRows = await query<{ status: string; current_version_no: number; title: string }>(
      `SELECT status, current_version_no, title FROM maintenance_report WHERE id = ${FIXTURE.reportEditRace}`,
    );
    expect(reportRows[0]).toMatchObject({
      status: 'PENDING_REVIEW',
      current_version_no: 1,
      title: editedTitle,
    });

    const versions = await query<{ payload_snapshot: string; schema_version: number }>(
      `SELECT payload_snapshot, schema_version FROM maintenance_report_version WHERE report_id = ${FIXTURE.reportEditRace}`,
    );
    expect(versions).toHaveLength(1);
    expect(parsePayload(versions[0]?.payload_snapshot)).toMatchObject({
      title: editedTitle,
      customerFactoryName: 'S5C 并发厂家',
    });

    await expect(
      updateUsecase.execute({
        session: engineerASession,
        reportId: FIXTURE.reportEditRace,
        draft: { title: 'S5C 冻结后不应写入' },
      }),
    ).rejects.toMatchObject({ code: MAINTENANCE_REPORT_ERROR.STATE_NOT_EDITABLE });
  });

  it('提交与附件修改竞争：提交快照完整，冻结后附件新增被拒绝且无部分写入', async () => {
    // 竞争前先按任务 11 暂存语义落 stored_file 行（VALID+TEMPORARY、报告归属公司）。
    // stored_file 已纳入受控账本（字符串主键）：创建后立即登记，afterAll 主账本
    // 收尾在附件行之后按外键顺序精确回收，失败路径不再依赖全库清理兜底
    const raceStagedFileId = randomUUID();
    const raceStagedUploadContextId = randomUUID();
    await query(
      `INSERT INTO stored_file
         (file_id, uploaded_by_account_id, owner_organization_id, storage_reference,
          original_filename, mime_type, byte_size, checksum_sha256, status,
          business_type, business_id, upload_context_id, binding_status, verified_at)
       VALUES (?, ?, ?, 's5c/late.txt', 's5c-late.txt', 'text/plain', 8,
               REPEAT('b', 64), 'VALID', 'MAINTENANCE_REPORT', NULL, ?, 'TEMPORARY', NOW(3))`,
      [raceStagedFileId, FIXTURE.engineerA, FIXTURE.orgA.id, raceStagedUploadContextId],
    );
    // 先登记本轮创建事实：即使后续竞争断言失败，afterAll 仍能按外键顺序精确收尾
    ledger.registerCreated(
      'stored_file',
      { file_id: raceStagedFileId },
      {
        uploaded_by_account_id: FIXTURE.engineerA,
        owner_organization_id: FIXTURE.orgA.id,
        storage_reference: 's5c/late.txt',
      },
    );
    const outcome = await runWithBarrier(
      `SELECT id FROM maintenance_report WHERE id = ${FIXTURE.reportAttachmentRace} FOR UPDATE`,
      2,
      async (release) => {
        // 提交创建版本/版本附件成功后立即按返回值与已知附件逐行登记，再返回结果
        const submit = submitUsecase
          .execute({
            session: engineerASession,
            reportId: FIXTURE.reportAttachmentRace,
          })
          .then((result) => {
            registerSubmittedVersion(FIXTURE.reportAttachmentRace, result, [
              { id: FIXTURE.attachment, sortOrder: 1, description: 'S5C 既有附件' },
            ]);
            return result;
          });
        await waitForLockWaiters(1);
        const attachment = addAttachmentUsecase.execute({
          session: engineerASession,
          reportId: FIXTURE.reportAttachmentRace,
          fileId: raceStagedFileId,
          uploadContextId: raceStagedUploadContextId,
          description: 'S5C 冻结后新增',
          sortOrder: 2,
        });
        await waitForLockWaiters(2);
        await release();
        const settled = await Promise.allSettled([submit, attachment]);
        return settled;
      },
    );

    expect(outcome[0]?.status).toBe('fulfilled');
    const rejected = outcome[1] as PromiseRejectedResult;
    expect(rejected.status).toBe('rejected');
    expect(rejected.reason).toMatchObject({
      code: MAINTENANCE_REPORT_ERROR.STATE_NOT_EDITABLE,
    });

    // 提交只改变状态与版本号；版本行和复合主键版本附件已在分支内登记
    await ledger.applyExpectedChange(
      query,
      'maintenance_report',
      FIXTURE.reportAttachmentRace,
      { status: 'PENDING_REVIEW', current_version_no: 1 },
      ['last_submitted_at', 'updated_at', 'updated_by_account_id'],
    );

    const attachments = await query<{ id: number }>(
      `SELECT id FROM maintenance_report_attachment WHERE report_id = ${FIXTURE.reportAttachmentRace}`,
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.id).toBe(FIXTURE.attachment);

    const versionAttachments = await query<{ attachment_id: number; publish_flag: number }>(
      `SELECT attachment_id, publish_flag FROM maintenance_report_version_attachment WHERE report_id = ${FIXTURE.reportAttachmentRace}`,
    );
    expect(versionAttachments).toHaveLength(1);
    expect(versionAttachments[0]).toMatchObject({
      attachment_id: FIXTURE.attachment,
      publish_flag: 0,
    });
    // 竞争用例的暂存原件保持 TEMPORARY（事务回滚未占用）：已登记进主账本，
    // 由 afterAll 共享清理按外键顺序精确回收，这里不再直接删除
  });

  it('跨组织写入口拒绝：建稿、编辑、提交、附件与审核均不产生部分写入', async () => {
    // 工单总结建稿不携带内容字段：非本人接单工单在工单前置校验即被拒
    await expect(
      createUsecase.execute({
        session: engineerBSession,
        sourceType: 'WORK_ORDER_SUMMARY',
        repairRequestId: FIXTURE.workOrderCrossOrg,
        draft: {},
      }),
    ).rejects.toMatchObject({ code: MAINTENANCE_REPORT_ERROR.WORK_ORDER_OWNER_MISMATCH });

    const afterRejectedCreate = await query<{ total: number | string }>(
      `SELECT COUNT(*) AS total FROM maintenance_report WHERE repair_request_id = ${FIXTURE.workOrderCrossOrg}`,
    );
    expect(Number(afterRejectedCreate[0]?.total ?? 0)).toBe(0);

    // 送审完整性（assertMaintenanceReportSubmittable）要求标题/厂家/日期/步骤，
    // 工单总结派生标题恒为空 ⇒ 送审业务只适用可编辑草稿类型：
    // 成功路径用 HISTORICAL_CASE 建稿并送审，工单总结跨组织拒绝保持 WOS 入口
    const created = await createUsecase.execute({
      session: engineerASession,
      sourceType: 'HISTORICAL_CASE',
      repairRequestId: null,
      draft: DRAFT('S5C 跨组织报告'),
    });
    const reportId = created.reportId;
    // 可编辑草稿按创建结果与命令输入登记根记录与输入声明的子树
    registerCreatedDraftReport(created, DRAFT('S5C 跨组织报告'));
    await registerCreatedReportContent(reportId, DRAFT('S5C 跨组织报告'));
    const submitted = await submitUsecase.execute({ session: engineerASession, reportId });
    // 提交创建的版本行按返回值登记，再记录本操作的显式预期变更
    registerSubmittedVersion(reportId, submitted, []);
    await ledger.applyExpectedChange(
      query,
      'maintenance_report',
      reportId,
      { status: 'PENDING_REVIEW', current_version_no: 1 },
      ['last_submitted_at', 'updated_at', 'updated_by_account_id'],
    );

    await expect(
      updateUsecase.execute({
        session: engineerBSession,
        reportId,
        draft: { title: '跨组织不应写入' },
      }),
    ).rejects.toMatchObject({ code: MAINTENANCE_REPORT_ERROR.NOT_FOUND });

    await expect(
      submitUsecase.execute({ session: engineerBSession, reportId }),
    ).rejects.toMatchObject({ code: MAINTENANCE_REPORT_ERROR.NOT_FOUND });

    await expect(
      addAttachmentUsecase.execute({
        session: engineerBSession,
        reportId,
        fileId: randomUUID(),
        uploadContextId: randomUUID(),
        description: '跨组织不应写入',
        sortOrder: 1,
      }),
    ).rejects.toMatchObject({ code: MAINTENANCE_REPORT_ERROR.NOT_FOUND });

    await expect(
      returnUsecase.execute({
        session: adminBSession,
        reportId,
        comment: '跨组织不应审核',
      }),
    ).rejects.toMatchObject({ code: MAINTENANCE_REPORT_ERROR.NOT_FOUND });

    const reportRows = await query<{
      title: string | null;
      status: string;
      current_version_no: number;
    }>(`SELECT title, status, current_version_no FROM maintenance_report WHERE id = ${reportId}`);
    expect(reportRows[0]).toMatchObject({
      // 可编辑草稿保留客户端命名；工单总结的派生标题在并发建稿用例单独断言为 null
      title: 'S5C 跨组织报告',
      status: 'PENDING_REVIEW',
      current_version_no: 1,
    });
    const childRows = await query<{
      versions: number | string;
      attachments: number | string;
      reviews: number | string;
    }>(
      `SELECT (SELECT COUNT(*) FROM maintenance_report_version WHERE report_id = ${reportId}) AS versions,
              (SELECT COUNT(*) FROM maintenance_report_attachment WHERE report_id = ${reportId}) AS attachments,
              (SELECT COUNT(*) FROM maintenance_report_review WHERE report_id = ${reportId}) AS reviews`,
    );
    expect(Number(childRows[0]?.versions ?? -1)).toBe(1);
    expect(Number(childRows[0]?.attachments ?? -1)).toBe(0);
    expect(Number(childRows[0]?.reviews ?? -1)).toBe(0);
  });

  it('引用闭包：账本外附件/版本/审核/版本附件不被认领，清理零删除且外部记录保留', async () => {
    const closureLedger = new OwnedFixtureLedger(`${ROUND_TAG}-CLOSURE`);
    const externalLedger = new OwnedFixtureLedger(`${ROUND_TAG}-EXTERNAL`);
    // 报告附件/版本/审核的业务规则只适用于可编辑草稿类型（工单总结不登记报告原件），
    // 闭包场景用 HISTORICAL_CASE 建稿，内容随命令输入登记
    const closureDraft = DRAFT('S5C 引用闭包报告');
    let completed = false;
    // 任务 11 暂存语义：stored_file 已纳入受控账本（字符串主键），创建后立即登记进
    // closureLedger，由其收尾在附件行之后按外键顺序精确删除；失败路径由 finally 中的
    // 独立账本清理兜底，不再使用用例内显式 DELETE
    const closureStagedFileId = randomUUID();
    const closureStagedUploadContextId = randomUUID();
    const created = await createUsecase.execute({
      session: engineerASession,
      sourceType: 'HISTORICAL_CASE',
      repairRequestId: null,
      draft: closureDraft,
    });
    const reportId = created.reportId;

    try {
      // 建稿成功后立即按创建结果登记，后续回读只用于比对
      registerCreatedDraftReport(created, closureDraft, closureLedger);
      await registerCreatedReportContent(reportId, closureDraft, closureLedger);

      // 暂存原件落库（VALID+TEMPORARY、MAINTENANCE_REPORT 用途、报告归属公司）后挂接绑定
      await query(
        `INSERT INTO stored_file
           (file_id, uploaded_by_account_id, owner_organization_id, storage_reference,
            original_filename, mime_type, byte_size, checksum_sha256, status,
            business_type, business_id, upload_context_id, binding_status, verified_at)
         VALUES (?, ?, ?, 's5c/closure-own.txt', 's5c-closure-own.txt', 'text/plain', 7,
                 REPEAT('c', 64), 'VALID', 'MAINTENANCE_REPORT', NULL, ?, 'TEMPORARY', NOW(3))`,
        [closureStagedFileId, FIXTURE.engineerA, FIXTURE.orgA.id, closureStagedUploadContextId],
      );
      // 先登记本轮创建事实：即使后续绑定或断言失败，closureLedger 收尾仍能
      // 在附件行删除后按外键顺序精确回收该行
      closureLedger.registerCreated(
        'stored_file',
        { file_id: closureStagedFileId },
        {
          uploaded_by_account_id: FIXTURE.engineerA,
          owner_organization_id: FIXTURE.orgA.id,
          storage_reference: 's5c/closure-own.txt',
        },
      );
      // 本轮上传结果：按返回的新附件 ID 登记，并核对上传人、存储引用与本轮标识
      const uploaded = await addAttachmentUsecase.execute({
        session: engineerASession,
        reportId,
        fileId: closureStagedFileId,
        uploadContextId: closureStagedUploadContextId,
        description: 'S5C 本轮附件',
        sortOrder: 1,
      });
      const ownAttachmentId = uploaded.attachmentIds
        .filter((id) => !closureLedger.has('maintenance_report_attachment', id))
        .pop();
      if (ownAttachmentId === undefined) {
        throw new Error('上传结果未返回本轮新增的附件 ID');
      }
      // 上传成功后立即按返回 ID 与上传输入登记，随后回读仅用于比对
      closureLedger.registerCreated('maintenance_report_attachment', ownAttachmentId, {
        report_id: reportId,
        original_filename: 's5c-closure-own.txt',
        mime_type: 'text/plain',
        // 元数据来自 stored_file 事实：校验和为暂存行登记值，非空
        checksum_sha256: 'c'.repeat(64),
        storage_backend: 'LOCAL',
        storage_reference: 's5c/closure-own.txt',
        sort_order: 1,
        description: 'S5C 本轮附件',
        status: 'CURRENT',
        uploaded_by_account_id: FIXTURE.engineerA,
      });
      const uploadedRows = await query<{
        uploaded_by_account_id: number;
        storage_reference: string;
        original_filename: string;
      }>(
        `SELECT uploaded_by_account_id, storage_reference, original_filename
           FROM maintenance_report_attachment WHERE id = ?`,
        [ownAttachmentId],
      );
      expect(uploadedRows[0]).toMatchObject({
        uploaded_by_account_id: FIXTURE.engineerA,
        storage_reference: 's5c/closure-own.txt',
        original_filename: 's5c-closure-own.txt',
      });

      // 外部记录：其他上传人的附件、额外版本、审核与版本附件，均不在本轮结果内
      await query(
        `INSERT INTO maintenance_report_attachment
           (id, report_id, original_filename, mime_type, byte_size, checksum_sha256,
            storage_backend, storage_reference, sort_order, description, status,
            uploaded_by_account_id)
         VALUES (${FIXTURE.externalAttachment}, ${reportId}, 's5c-external.txt', 'text/plain',
                 9, NULL, 'LOCAL', 's5c/external.txt', 2, 'S5C 账本外附件', 'CURRENT',
                 ${FIXTURE.engineerB})`,
      );
      externalLedger.registerCreated('maintenance_report_attachment', FIXTURE.externalAttachment, {
        report_id: reportId,
        original_filename: 's5c-external.txt',
        mime_type: 'text/plain',
        byte_size: '9',
        checksum_sha256: null,
        storage_backend: 'LOCAL',
        storage_reference: 's5c/external.txt',
        sort_order: 2,
        description: 'S5C 账本外附件',
        status: 'CURRENT',
        uploaded_by_account_id: FIXTURE.engineerB,
      });
      await query(
        `INSERT INTO maintenance_report_version
           (id, report_id, version_no, change_kind, schema_version, payload_snapshot,
            submitted_by_account_id, submitted_at)
         VALUES (${FIXTURE.externalVersion}, ${reportId}, 2, 'SUBMIT', 2,
                 JSON_OBJECT('title', 'S5C 账本外版本'), ${FIXTURE.engineerB}, NOW(3))`,
      );
      externalLedger.registerCreated('maintenance_report_version', FIXTURE.externalVersion, {
        report_id: reportId,
        version_no: 2,
        change_kind: 'SUBMIT',
        schema_version: 2,
        submitted_by_account_id: FIXTURE.engineerB,
      });
      await query(
        `INSERT INTO maintenance_report_review
           (id, report_id, version_id, decision, comment, reviewed_by_account_id, reviewed_at)
         VALUES (${FIXTURE.externalReview}, ${reportId}, ${FIXTURE.externalVersion}, 'RETURN',
                 'S5C 账本外审核', ${FIXTURE.adminB}, NOW(3))`,
      );
      externalLedger.registerCreated('maintenance_report_review', FIXTURE.externalReview, {
        report_id: reportId,
        version_id: FIXTURE.externalVersion,
        decision: 'RETURN',
        comment: 'S5C 账本外审核',
        reviewed_by_account_id: FIXTURE.adminB,
      });
      await query(
        `INSERT INTO maintenance_report_version_attachment
           (version_id, attachment_id, report_id, sort_order, description_snapshot, publish_flag)
         VALUES (${FIXTURE.externalVersion}, ${FIXTURE.externalAttachment}, ${reportId}, 1,
                 'S5C 账本外版本附件', 0)`,
      );
      const externalVersionAttachmentKey = {
        version_id: FIXTURE.externalVersion,
        attachment_id: FIXTURE.externalAttachment,
      };
      externalLedger.register({
        table: 'maintenance_report_version_attachment',
        key: externalVersionAttachmentKey,
        expected: {
          ...externalVersionAttachmentKey,
          report_id: reportId,
          sort_order: 1,
          description_snapshot: 'S5C 账本外版本附件',
          publish_flag: 0,
        },
      });

      // 发现记录不等于登记本轮资源：账本不得包含任何外部记录
      expect(closureLedger.has('maintenance_report_attachment', FIXTURE.externalAttachment)).toBe(
        false,
      );
      expect(closureLedger.has('maintenance_report_version', FIXTURE.externalVersion)).toBe(false);
      expect(closureLedger.has('maintenance_report_review', FIXTURE.externalReview)).toBe(false);
      expect(
        closureLedger.has('maintenance_report_version_attachment', {
          version_id: FIXTURE.externalVersion,
          attachment_id: FIXTURE.externalAttachment,
        }),
      ).toBe(false);

      const guards: ReferenceGuard[] = [
        {
          table: 'maintenance_report_alarm',
          column: 'report_id',
          ids: [reportId],
          label: '本轮报警',
        },
        {
          table: 'maintenance_report_step',
          column: 'report_id',
          ids: [reportId],
          label: '本轮步骤',
        },
        {
          table: 'maintenance_report_version',
          column: 'report_id',
          ids: [reportId],
          label: '本轮版本',
        },
        {
          table: 'maintenance_report_review',
          column: 'report_id',
          ids: [reportId],
          label: '本轮审核',
        },
        {
          table: 'maintenance_report_attachment',
          column: 'report_id',
          ids: [reportId],
          label: '本轮附件',
        },
        {
          table: 'maintenance_report_version_attachment',
          column: 'report_id',
          ids: [reportId],
          label: '本轮版本附件',
        },
      ];

      await expect(
        runOwnedFixtureCleanup({
          dataSource,
          expectedDatabase: actualDatabase,
          rows: closureLedger.list(),
          referenceGuards: guards,
        }),
      ).rejects.toThrow(/账本外记录/);

      // 零删除：本轮子树与全部外部记录都仍在
      const afterRejected = await query<{
        ownAttachment: number | string;
        externalAttachment: number | string;
        externalVersion: number | string;
        externalReview: number | string;
        externalVersionAttachment: number | string;
      }>(
        `SELECT
           (SELECT COUNT(*) FROM maintenance_report_attachment WHERE id = ${ownAttachmentId}) AS ownAttachment,
           (SELECT COUNT(*) FROM maintenance_report_attachment WHERE id = ${FIXTURE.externalAttachment}) AS externalAttachment,
           (SELECT COUNT(*) FROM maintenance_report_version WHERE id = ${FIXTURE.externalVersion}) AS externalVersion,
           (SELECT COUNT(*) FROM maintenance_report_review WHERE id = ${FIXTURE.externalReview}) AS externalReview,
           (SELECT COUNT(*) FROM maintenance_report_version_attachment
             WHERE version_id = ${FIXTURE.externalVersion} AND attachment_id = ${FIXTURE.externalAttachment}) AS externalVersionAttachment`,
      );
      expect(Number(afterRejected[0]?.ownAttachment ?? 0)).toBe(1);
      expect(Number(afterRejected[0]?.externalAttachment ?? 0)).toBe(1);
      expect(Number(afterRejected[0]?.externalVersion ?? 0)).toBe(1);
      expect(Number(afterRejected[0]?.externalReview ?? 0)).toBe(1);
      expect(Number(afterRejected[0]?.externalVersionAttachment ?? 0)).toBe(1);

      // 解除外部关联后，本轮子树可正常清理
      const externalCleanup = await runOwnedFixtureCleanup({
        dataSource,
        expectedDatabase: actualDatabase,
        rows: externalLedger.list(),
      });
      expect(externalCleanup.deletedRows).toBeGreaterThan(0);

      const closureCleanup = await runOwnedFixtureCleanup({
        dataSource,
        expectedDatabase: actualDatabase,
        rows: closureLedger.list(),
        referenceGuards: guards,
      });
      expect(closureCleanup.deletedRows).toBeGreaterThan(0);
      expect(await assertRegisteredRowsAbsent(dataSource, closureLedger.list())).toHaveLength(0);
      expect(await assertRegisteredRowsAbsent(dataSource, externalLedger.list())).toHaveLength(0);
      // 暂存原件已登记进 closureLedger：由 closureCleanup 在附件行之后按外键顺序删除
      completed = true;
    } finally {
      if (!completed) {
        // 失败时按精确登记分步尽力清尾（含已登记的暂存原件），原始失败不被覆盖
        await runOwnedFixtureCleanup({
          dataSource,
          expectedDatabase: actualDatabase,
          rows: externalLedger.list(),
        }).catch(() => undefined);
        await runOwnedFixtureCleanup({
          dataSource,
          expectedDatabase: actualDatabase,
          rows: closureLedger.list(),
        }).catch(() => undefined);
      }
    }
  });
});
