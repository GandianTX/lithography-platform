/// <reference types="jest" />
import { PERMISSION_ERROR } from '@core/common/errors/domain-error';
import { loadExplicitEnvConfig } from '@src/infrastructure/database/incremental-migration';
import { DataSource } from 'typeorm';
import { EngineerResponseEntity } from '../entities/engineer-response.entity';
import { EquipmentModelEntity } from '../entities/equipment-model.entity';
import { IntakeAnalysisAttemptEntity } from '../entities/intake-analysis-attempt.entity';
import { OrganizationEntity } from '../entities/organization.entity';
import { RepairProcessEntryEntity } from '../entities/repair-process-entry.entity';
import { RepairRequestDiagnosticStepEntity } from '../entities/repair-request-diagnostic-step.entity';
import { RepairRequestEntity } from '../entities/repair-request.entity';
import { RepairRequestFaultPanelEntity } from '../entities/repair-request-fault-panel.entity';
import { RepairRequestIntakeEntity } from '../entities/repair-request-intake.entity';
import { StoredFileEntity } from '../entities/stored-file.entity';
import { REPAIR_REQUEST_ORG_READ_FIXTURE_ENTITIES } from '../../../../test/utils/local-entity-sets';
import {
  assertFixtureIdsAvailable,
  assertRegisteredRowsAbsent,
  finalizeFixtureTeardown,
  type FixtureRingUnbindPlan,
  OwnedFixtureLedger,
  type ReferenceGuard,
  runOwnedFixtureCleanup,
} from '../../../../test/utils/e2e-owned-fixture';
import {
  resolveFixtureEnvFile,
  runEntryFixtureTargetGate,
  type EntryFixtureGateConnection,
  type EntryFixtureGatePorts,
  type EntryFixtureGateResult,
} from '../../../../test/utils/e2e-fixture-target';
import { RepairProcessEntryQueryService } from './repair-process-entry.query.service';
import { RepairRequestMaintenanceQueryService } from './repair-request-maintenance.query.service';
import { RepairRequestQueryService } from './repair-request.query.service';

/**
 * 组织范围实库集成验收（维修申请读侧）。
 *
 * 目的：用真实 MySQL + 真实 Repository 验证 S5 收紧后的可见口径——
 * 无归属存量工单不向全体工程师开放，仅在 MINE（接单本人）与客户本人视角可见。
 *
 * 默认跳过；启用时必须显式声明隔离库与清理许可：
 *   REPAIR_REQUEST_ORG_INTEGRATION=1 E2E_ALLOW_PHYSICAL_CLEANUP=1 \
 *     E2E_FIXTURE_ENV_FILE=<独立实例配置> \
 *     npx jest src/modules/lithography/queries/repair-request.organization.integration.spec.ts --runInBand
 *
 * 环境文件默认仍为 env/.env.e2e；显式设置 E2E_FIXTURE_ENV_FILE 时改读该文件。
 * 实例绑定：环境文件必须声明 E2E_FIXTURE_EXPECTED_SERVER_UUID；业务连接在任何
 * 夹具写入之前核验实际 DATABASE() 与 @@server_uuid，任一不符即失败关闭
 * （PR #45 Request changes；离线回归见 test/utils/e2e-entry-fixture-target.spec.ts）。
 * 夹具使用固定高位 ID 并在收尾时按精确 ID 删除、核对零残留。
 *
 * 现行契约口径（2026-12 复核）：工程师列表/详情的可信服务公司 = 工单服务公司 =
 * intake 服务公司；intake 缺失或两处冲突的工单不进入工程师任何视角，客户入口仍按
 * 本人申请可读。夹具已按该口径适配：新口径行携带 intake（converted_request_id 回填，
 * 与业务写入流程同事务终态一致）与 customer/service_organization_id；无归属存量行
 * 保持 intake_id NULL（旧行合法形态）。断言按现行口径修订（对无归属存量进一步收紧）。
 * 双向引用清理：`repair_request.intake_id` 与 `repair_request_intake.converted_request_id`
 * 互为 RESTRICT 外键（迁移 1775501200000 两步建立，静态依据；未在真实
 * information_schema 验证），共享清理器经受控解环（`ringUnbinds`，白名单列
 * `converted_request_id`）在同一事务内先置 NULL 再按受控顺序删除，任一失败整批回滚。
 * 默认跳过；在完成实库验证前不得启用或宣称通过。
 */
const ENABLED = process.env.REPAIR_REQUEST_ORG_INTEGRATION === '1';
const describeIntegration = ENABLED ? describe : describe.skip;

const ROUND_TAG = 'REPAIR-REQUEST-ORG-INT';

// 模块级状态：入口门禁包装函数（导出给离线回归共用）需要在门禁全部通过时置位
let setupAllowed = false;

/**
 * 工单组织范围入口的启动门禁序列：beforeAll 与离线回归
 * （test/utils/e2e-entry-fixture-target.spec.ts）共用同一段代码。本入口无锁观察
 * 连接，因此不提供 assertObservationCapability（与现状一致）。
 */
export interface RepairRequestOrgGatePorts extends Pick<
  EntryFixtureGatePorts,
  'prepareConnections' | 'initializeFixtures'
> {
  readonly env: NodeJS.ProcessEnv;
  readonly onGatePassed?: () => void;
}

export const runRepairRequestOrgEntryGate = async (
  ports: RepairRequestOrgGatePorts,
): Promise<EntryFixtureGateResult> =>
  runEntryFixtureTargetGate(
    {
      roundTag: ROUND_TAG,
      declaredDatabase: ports.env.REPAIR_REQUEST_ORG_INTEGRATION_DATABASE ?? 'lithography_e2e',
      resolveEnvFile: () => resolveFixtureEnvFile(ports.env),
      loadConfig: (envFile, declaredDatabase) => loadExplicitEnvConfig(envFile, declaredDatabase),
    },
    {
      env: ports.env,
      prepareConnections: ports.prepareConnections,
      onGatePassed:
        ports.onGatePassed ??
        (() => {
          setupAllowed = true;
        }),
      initializeFixtures: ports.initializeFixtures,
    },
  );

const FIXTURE = {
  // 现行契约：intake 的服务公司即工单服务公司（PEER）；客户公司（CLIENT）承载
  // intake.customer_organization_id。orgA 同时是查看者组织。
  orgA: { id: 9903301, code: 'S5IT_ORG_A' },
  orgB: { id: 9903302, code: 'S5IT_ORG_B' },
  orgCustomer: { id: 9903303, code: 'S5IT_ORG_C' },
  customer: { id: 9903101, loginName: 's5it_customer_9903101' },
  engineer: { id: 9903102, loginName: 's5it_engineer_9903102' },
  otherEngineer: { id: 9903103, loginName: 's5it_engineer_9903103' },
  model: { id: 9903104, code: 'S5IT-MODEL' },
  // 新口径工单的原始报修行：converted_request_id 回填指向对应工单（与业务写入
  // 流程 create-repair-request 同事务 insertIntake → insertRequest → markConverted
  // 的终态一致），清理时经受控解环（ringUnbinds）先置 NULL 再删除
  intakes: {
    orgAUnaccepted: 9903251,
    orgBAcceptedByOther: 9903252,
    orgAAcceptedByViewer: 9903253,
  },
  requests: {
    orgAUnaccepted: 9903201,
    orgBAcceptedByOther: 9903202,
    nullUnaccepted: 9903203,
    nullAcceptedByViewer: 9903204,
    orgAAcceptedByViewerOwnedByOtherCustomer: 9903205,
  },
} as const;

const REQUEST_IDS = Object.values(FIXTURE.requests);
const INTAKE_IDS = Object.values(FIXTURE.intakes);

/** intake 行的固定 record_uuid（char(36)，账本归属锚点之一） */
const intakeRecordUuid = (intakeId: number): string => `s5it-intake-${intakeId}-0000000000000000`;

/** 新口径工单 → 原始报修的固定映射（与 FIXTURE 声明一致） */
const INTAKE_REQUEST_PAIRS: readonly { readonly intakeId: number; readonly requestId: number }[] = [
  { intakeId: FIXTURE.intakes.orgAUnaccepted, requestId: FIXTURE.requests.orgAUnaccepted },
  {
    intakeId: FIXTURE.intakes.orgBAcceptedByOther,
    requestId: FIXTURE.requests.orgBAcceptedByOther,
  },
  {
    intakeId: FIXTURE.intakes.orgAAcceptedByViewer,
    requestId: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
  },
];

/** 受控解环计划：仅针对本轮登记、converted_request_id 已回填指向账本内工单的 intake 行 */
export const RING_UNBIND_PLANS: readonly FixtureRingUnbindPlan[] = INTAKE_REQUEST_PAIRS.map(
  (pair) => ({
    table: 'repair_request_intake',
    key: { id: pair.intakeId },
    column: 'converted_request_id',
    referencedRow: { table: 'repair_request', key: { id: pair.requestId } },
  }),
);

/** 新口径工单夹具对：原始报修行 + 对应工单（与 FIXTURE 的 intakes/requests 声明一致）。 */
export interface NewProfileOrgFixtureItem {
  readonly intakeId: number;
  readonly requestId: number;
  readonly customerAccountId: number;
  readonly customerOrganizationId: number;
  readonly serviceOrganizationId: number;
  readonly equipmentModelId: number;
}

/**
 * 新口径夹具的创建端口：真实入口传入 DataSource 查询与共享账本；
 * 离线回归传 SQL 替身（见 test/utils/e2e-entry-fixture-target.spec.ts）。
 */
export interface OrgFixturePairPorts {
  readonly query: (sql: string, parameters?: unknown[]) => Promise<unknown>;
  readonly ledger: OwnedFixtureLedger;
}

const readAffectedRows = (result: unknown): number => {
  if (typeof result === 'object' && result !== null && 'affectedRows' in result) {
    const value = result.affectedRows;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  throw new Error(
    `新口径工单回填结果缺少 affectedRows，拒绝把未知结果当作成功：${JSON.stringify(result)}`,
  );
};

/**
 * 创建新口径工单的原始报修行（第一步）：`converted_request_id` 以 NULL 插入。
 *
 * 真实双向外键 `fk_repair_request_intake_converted_request` 要求父行（工单）先存在，
 * 因此不能在单条 INSERT 里携带回填值（S6 实库证实旧顺序必然失败）。
 * 登记事实只含创建输入可证明的归属锚点；`converted_request_id` 是待解环引用列，
 * 由回填结果（affectedRows=1 + IS NULL 旧值条件）与解环计划单独核验，不在创建时认领。
 */
export const insertNewProfileOrgIntake = async (
  ports: OrgFixturePairPorts,
  item: NewProfileOrgFixtureItem,
): Promise<void> => {
  await ports.query(
    `INSERT INTO repair_request_intake
       (id, record_uuid, customer_account_id, customer_organization_id, service_organization_id,
        equipment_model_id, error_code, fault_description, file_id, analysis_status,
        analysis_generation, converted_request_id)
     VALUES (?, ?, ?, ?, ?, ?, 'E-S5IT', 'S5 集成夹具原始报修', NULL, 'SUCCEEDED', 0, NULL)`,
    [
      item.intakeId,
      intakeRecordUuid(item.intakeId),
      item.customerAccountId,
      item.customerOrganizationId,
      item.serviceOrganizationId,
      item.equipmentModelId,
    ],
  );
  ports.ledger.registerCreated('repair_request_intake', item.intakeId, {
    record_uuid: intakeRecordUuid(item.intakeId),
    customer_account_id: item.customerAccountId,
    customer_organization_id: item.customerOrganizationId,
    service_organization_id: item.serviceOrganizationId,
    equipment_model_id: item.equipmentModelId,
    analysis_status: 'SUCCEEDED',
  });
};

/**
 * 回填原始报修行指向的工单（第三步）：仅在 intake 与对应工单均已创建并登记后调用。
 *
 * 首条 UPDATE 之前的归属证明链（任一不成立即拒绝，零语句下发）：
 * 1. intake 必须已在本轮账本登记，且登记事实与本模块 `insertNewProfileOrgIntake`
 *    写入的创建事实逐字段一致——排除账本外 ID 与不完整/漂移的创建事实；
 * 2. 目标工单必须已在本轮账本登记——排除把账本外或历史工单行当作回填目标；
 * 3. 声明配对必须与受控解环计划完全一致（同 intake 键、同引用列、同一目标工单）——
 *    配对关系不由两个 ID 同时存在推断，而由清理计划显式声明；
 * 4. UPDATE 同时限定本轮 intake 主键、预期旧值 `converted_request_id IS NULL`
 *    （创建事实）与目标工单值，`affectedRows` 必须为 1。
 * 回填值只来自本轮创建输入，不从数据库回读未知行认领。
 */
export const backfillNewProfileOrgIntake = async (
  ports: OrgFixturePairPorts,
  item: NewProfileOrgFixtureItem,
): Promise<void> => {
  const intakeRow = ports.ledger
    .list()
    .find(
      (row) =>
        row.table === 'repair_request_intake' && String(row.key.id) === String(item.intakeId),
    );
  if (!intakeRow) {
    throw new Error(`回填拒绝：intake 行未在本轮账本登记（intakeId=${item.intakeId}）`);
  }
  const expectedIntakeFacts = {
    id: item.intakeId,
    record_uuid: intakeRecordUuid(item.intakeId),
    customer_account_id: item.customerAccountId,
    customer_organization_id: item.customerOrganizationId,
    service_organization_id: item.serviceOrganizationId,
    equipment_model_id: item.equipmentModelId,
    analysis_status: 'SUCCEEDED',
  };
  const actualFacts = intakeRow.expected;
  const factKeys = Object.keys(actualFacts).sort();
  const expectedKeys = Object.keys(expectedIntakeFacts).sort();
  const factsMatch =
    factKeys.length === expectedKeys.length &&
    factKeys.every((key, index) => key === expectedKeys[index]) &&
    expectedKeys.every(
      (key) => actualFacts[key] === expectedIntakeFacts[key as keyof typeof expectedIntakeFacts],
    );
  if (!factsMatch) {
    throw new Error(
      `回填拒绝：intake 登记事实与本轮创建事实不一致（intakeId=${item.intakeId}），` +
        `登记=${JSON.stringify(actualFacts)}`,
    );
  }
  if (!ports.ledger.has('repair_request', item.requestId)) {
    throw new Error(`回填拒绝：目标工单未在本轮账本登记（requestId=${item.requestId}）`);
  }
  const declaredPairing = RING_UNBIND_PLANS.find(
    (plan) => plan.key.id === item.intakeId || String(plan.key.id) === String(item.intakeId),
  );
  const pairingMatches =
    declaredPairing !== undefined &&
    declaredPairing.table === 'repair_request_intake' &&
    declaredPairing.column === 'converted_request_id' &&
    declaredPairing.referencedRow.table === 'repair_request' &&
    String(declaredPairing.referencedRow.key.id) === String(item.requestId);
  if (!pairingMatches) {
    throw new Error(
      `回填拒绝：声明配对与解环计划不符（intakeId=${item.intakeId} requestId=${item.requestId}），` +
        '不接受错误配对',
    );
  }
  const result = await ports.query(
    `UPDATE repair_request_intake
        SET converted_request_id = ?
      WHERE id = ?
        AND converted_request_id IS NULL`,
    [item.requestId, item.intakeId],
  );
  const affectedRows = readAffectedRows(result);
  if (affectedRows !== 1) {
    throw new Error(
      `新口径工单回填未命中本轮 intake 行：intakeId=${item.intakeId} ` +
        `requestId=${item.requestId} affectedRows=${affectedRows}`,
    );
  }
};

const customerSession = { accountId: FIXTURE.customer.id, roles: ['CUSTOMER'] };
const engineerSession = { accountId: FIXTURE.engineer.id, roles: ['ENGINEER'] };
const otherCustomerSession = { accountId: FIXTURE.otherEngineer.id, roles: ['CUSTOMER'] };

jest.setTimeout(120_000);

describeIntegration('维修申请组织范围实库验收', () => {
  let dataSource: DataSource;
  let service: RepairRequestQueryService;
  let actualDatabase = '';
  const ledger = new OwnedFixtureLedger(ROUND_TAG);

  const query = async <T = Record<string, unknown>>(
    sql: string,
    parameters?: unknown[],
  ): Promise<T[]> => dataSource.query(sql, parameters);

  /**
   * 夹具一律在写入成功并取得实际主键后，按**写入输入与已知业务结果**同步登记；
   * 不做成功后的 SELECT 登记，回读失败不会让已提交行从账本消失。
   */

  /** 引用闭包：只放行本轮登记的自有行，账本外任何引用都整批拒绝清理 */
  const buildReferenceGuards = (): ReferenceGuard[] => {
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
        table: 'repair_request',
        column: 'owner_organization_id',
        ids: orgIds,
        label: '组织维修申请',
      },
      {
        table: 'organization_membership',
        column: 'organization_id',
        ids: orgIds,
        label: '组织成员',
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
        table: 'organization_membership',
        column: 'account_id',
        ids: accountIds,
        label: '账号成员',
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
      // intake 行的引用闭包（真实外键之外的双保险）：账本外任何 intake 引用都拒绝
      {
        table: 'repair_request_intake',
        column: 'converted_request_id',
        ids: requestIds,
        label: '工单原始报修转换',
      },
      {
        table: 'repair_request_intake',
        column: 'customer_organization_id',
        ids: orgIds,
        label: 'intake 客户公司',
      },
      {
        table: 'repair_request_intake',
        column: 'service_organization_id',
        ids: orgIds,
        label: 'intake 服务公司',
      },
      {
        table: 'repair_request_intake',
        column: 'customer_account_id',
        ids: accountIds,
        label: 'intake 客户账号',
      },
      {
        table: 'repair_request_intake',
        column: 'equipment_model_id',
        ids: modelIds,
        label: 'intake 机型',
      },
    ];

    return referenceGuards.filter((guard) => guard.ids.length > 0);
  };

  const insertFixtures = async (): Promise<void> => {
    // 固定 ID 创建前先确认不存在：碰撞立即失败并保留原数据
    await assertFixtureIdsAvailable(
      dataSource,
      'organization',
      [FIXTURE.orgA.id, FIXTURE.orgB.id, FIXTURE.orgCustomer.id],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(
      dataSource,
      'base_user_account',
      [FIXTURE.customer.id, FIXTURE.engineer.id, FIXTURE.otherEngineer.id],
      ROUND_TAG,
    );
    await assertFixtureIdsAvailable(dataSource, 'equipment_model', [FIXTURE.model.id], ROUND_TAG);
    await assertFixtureIdsAvailable(dataSource, 'repair_request', REQUEST_IDS, ROUND_TAG);
    await assertFixtureIdsAvailable(dataSource, 'repair_request_intake', INTAKE_IDS, ROUND_TAG);

    await query(
      `INSERT INTO organization (id, organization_code, name, kind, status)
       VALUES (${FIXTURE.orgA.id}, '${FIXTURE.orgA.code}', 'S5 集成组织 A', 'PEER', 'ACTIVE'),
              (${FIXTURE.orgB.id}, '${FIXTURE.orgB.code}', 'S5 集成组织 B', 'PEER', 'ACTIVE'),
              (${FIXTURE.orgCustomer.id}, '${FIXTURE.orgCustomer.code}', 'S5 集成客户公司', 'CLIENT', 'ACTIVE')`,
    );
    ledger.registerCreated('organization', FIXTURE.orgA.id, {
      organization_code: FIXTURE.orgA.code,
      name: 'S5 集成组织 A',
      kind: 'PEER',
      status: 'ACTIVE',
    });
    ledger.registerCreated('organization', FIXTURE.orgB.id, {
      organization_code: FIXTURE.orgB.code,
      name: 'S5 集成组织 B',
      kind: 'PEER',
      status: 'ACTIVE',
    });
    ledger.registerCreated('organization', FIXTURE.orgCustomer.id, {
      organization_code: FIXTURE.orgCustomer.code,
      name: 'S5 集成客户公司',
      kind: 'CLIENT',
      status: 'ACTIVE',
    });

    await query(
      `INSERT INTO base_user_account (id, login_name, login_password, status)
       VALUES (${FIXTURE.customer.id}, '${FIXTURE.customer.loginName}', 's5-integration-fixture', 'ACTIVE'),
              (${FIXTURE.engineer.id}, '${FIXTURE.engineer.loginName}', 's5-integration-fixture', 'ACTIVE'),
              (${FIXTURE.otherEngineer.id}, '${FIXTURE.otherEngineer.loginName}', 's5-integration-fixture', 'ACTIVE')`,
    );
    for (const account of [FIXTURE.customer, FIXTURE.engineer, FIXTURE.otherEngineer]) {
      ledger.registerCreated('base_user_account', account.id, {
        login_name: account.loginName,
        status: 'ACTIVE',
      });
    }

    await query(
      `INSERT INTO equipment_model (id, model_code, model_name, enabled)
       VALUES (${FIXTURE.model.id}, '${FIXTURE.model.code}', 'S5 集成机型', 1)`,
    );
    ledger.registerCreated('equipment_model', FIXTURE.model.id, {
      model_code: FIXTURE.model.code,
      model_name: 'S5 集成机型',
      enabled: 1,
    });
    const values = [
      {
        id: FIXTURE.requests.orgAUnaccepted,
        no: 'S5IT_ORG_A',
        customer: FIXTURE.customer.id,
        org: FIXTURE.orgA.id,
        intakeId: FIXTURE.intakes.orgAUnaccepted,
        serviceOrg: FIXTURE.orgA.id,
        accepted: 0,
        engineer: null,
      },
      {
        id: FIXTURE.requests.orgBAcceptedByOther,
        no: 'S5IT_ORG_B_ACCEPTED',
        customer: FIXTURE.customer.id,
        org: FIXTURE.orgB.id,
        intakeId: FIXTURE.intakes.orgBAcceptedByOther,
        serviceOrg: FIXTURE.orgB.id,
        accepted: 1,
        engineer: FIXTURE.otherEngineer.id,
      },
      {
        id: FIXTURE.requests.nullUnaccepted,
        no: 'S5IT_NULL_UNACCEPTED',
        customer: FIXTURE.customer.id,
        org: null,
        // 旧口径无归属存量：intake 缺失是合法持久化形态（旧行可空）
        intakeId: null,
        serviceOrg: null,
        accepted: 0,
        engineer: null,
      },
      {
        id: FIXTURE.requests.nullAcceptedByViewer,
        no: 'S5IT_NULL_ACCEPTED_SELF',
        customer: FIXTURE.customer.id,
        org: null,
        intakeId: null,
        serviceOrg: null,
        accepted: 1,
        engineer: FIXTURE.engineer.id,
      },
      {
        id: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
        no: 'S5IT_ORG_A_ACCEPTED',
        customer: FIXTURE.otherEngineer.id,
        org: FIXTURE.orgA.id,
        intakeId: FIXTURE.intakes.orgAAcceptedByViewer,
        serviceOrg: FIXTURE.orgA.id,
        accepted: 1,
        engineer: FIXTURE.engineer.id,
      },
    ];
    // 新口径工单的原始报修行：与业务写入流程同序（intake 以 NULL 插入 → 插入工单 →
    // 精确回填 converted_request_id），与工单构成双向引用环，清理时经受控解环回收。
    // 单条 INSERT 直接携带回填值会被真实外键 fk_repair_request_intake_converted_request
    // 在父行存在前拒绝（S6 实库证实），因此拆为三步并按创建事实分别登记。
    const newProfileItems = values.filter((item) => item.intakeId !== null);
    const fixturePorts = { query, ledger };
    for (const item of newProfileItems) {
      await insertNewProfileOrgIntake(fixturePorts, {
        intakeId: item.intakeId,
        requestId: item.id,
        customerAccountId: item.customer,
        customerOrganizationId: FIXTURE.orgCustomer.id,
        serviceOrganizationId: item.serviceOrg,
        equipmentModelId: FIXTURE.model.id,
      });
    }
    for (const item of values) {
      await query(
        `INSERT INTO repair_request
           (id, request_no, customer_account_id, equipment_model_id, error_code,
            fault_description, content_md, owner_organization_id, intake_id,
            customer_organization_id, service_organization_id, is_accepted,
            accepted_by_engineer_account_id, accepted_at)
         VALUES (?, ?, ?, ?, 'E-S5IT', 'S5 集成夹具', '# S5 集成夹具', ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.id,
          item.no,
          item.customer,
          FIXTURE.model.id,
          item.org,
          item.intakeId,
          // 现行 CHECK（chk_repair_request_new_intake_companies）：intake_id 非空时
          // 两列组织必须非空；客户公司统一为本轮 CLIENT 组织
          item.intakeId === null ? null : FIXTURE.orgCustomer.id,
          item.serviceOrg,
          item.accepted,
          item.engineer,
          item.accepted === 1 ? new Date() : null,
        ],
      );
      ledger.registerCreated('repair_request', item.id, {
        request_no: item.no,
        customer_account_id: item.customer,
        equipment_model_id: FIXTURE.model.id,
        error_code: 'E-S5IT',
        fault_description: 'S5 集成夹具',
        content_md: '# S5 集成夹具',
        owner_organization_id: item.org,
        is_accepted: item.accepted,
        accepted_by_engineer_account_id: item.engineer,
      });
    }
    // 工单全部创建成功后，再按创建输入精确回填原始报修行的引用
    for (const item of newProfileItems) {
      await backfillNewProfileOrgIntake(fixturePorts, {
        intakeId: item.intakeId,
        requestId: item.id,
        customerAccountId: item.customer,
        customerOrganizationId: FIXTURE.orgCustomer.id,
        serviceOrganizationId: item.serviceOrg,
        equipmentModelId: FIXTURE.model.id,
      });
    }
  };

  beforeAll(async () => {
    // 启动门禁（显式专用配置、预期实例 UUID、业务连接的 DATABASE()/@@server_uuid 核验、
    // 既有清理许可与库名白名单）全部通过后才进入夹具写入；校验失败时 setupAllowed
    // 保持 false，afterAll 清理步骤按既有门禁跳过，连接由既有关闭步骤安全收尾
    const gateResult = await runRepairRequestOrgEntryGate({
      env: process.env,
      prepareConnections: async (config) => {
        dataSource = new DataSource({
          type: 'mysql',
          host: config.host,
          port: config.port,
          username: config.username,
          password: config.password,
          database: config.database,
          timezone: config.timezone,
          charset: config.charset,
          entities: [...REPAIR_REQUEST_ORG_READ_FIXTURE_ENTITIES],
          synchronize: false,
          logging: false,
        });
        await dataSource.initialize();
        return [{ label: '业务连接', source: dataSource }] satisfies EntryFixtureGateConnection[];
      },
      initializeFixtures: async () => {
        // 固定 ID 夹具不做启动前清除：发现碰撞立即失败并保留原数据
        await insertFixtures();

        service = new RepairRequestQueryService(
          dataSource.getRepository(RepairRequestEntity),
          dataSource.getRepository(EngineerResponseEntity),
          dataSource.getRepository(EquipmentModelEntity),
          dataSource.getRepository(RepairRequestIntakeEntity),
          dataSource.getRepository(IntakeAnalysisAttemptEntity),
          dataSource.getRepository(StoredFileEntity),
          dataSource.getRepository(OrganizationEntity),
          new RepairProcessEntryQueryService(dataSource.getRepository(RepairProcessEntryEntity)),
          new RepairRequestMaintenanceQueryService(
            dataSource.getRepository(RepairRequestEntity),
            dataSource.getRepository(RepairRequestDiagnosticStepEntity),
            dataSource.getRepository(RepairRequestFaultPanelEntity),
          ),
        );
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
            if (!setupAllowed) return;
            await runOwnedFixtureCleanup({
              dataSource,
              expectedDatabase: actualDatabase,
              rows: ledger.list(),
              referenceGuards: buildReferenceGuards(),
              // 新口径工单与 intake 的双向 RESTRICT 引用环：同一事务内先受控解环
              // （converted_request_id 置 NULL）再按受控顺序删除，任一失败整批回滚
              ringUnbinds: RING_UNBIND_PLANS,
            });
          },
        },
        {
          label: '核对夹具残留',
          run: async () => {
            if (!setupAllowed) return;
            const residue = await assertRegisteredRowsAbsent(dataSource, ledger.list());
            if (residue.length > 0) {
              throw new Error(`本轮登记资源仍存在：${residue.join('；')}`);
            }
          },
        },
        {
          label: '关闭数据库连接',
          run: async () => {
            if (dataSource?.isInitialized) {
              await dataSource.destroy();
            }
          },
        },
      ],
    });
  });

  it('ALL：仅本组织可见，无归属存量不因组织缺失进入全量视图', async () => {
    const result = await service.listByEngineer({
      engineerAccountId: FIXTURE.engineer.id,
      scope: 'ALL',
      filter: {},
      pagination: { page: 1, pageSize: 50, withTotal: true },
      viewerOrganizationId: FIXTURE.orgA.id,
    });

    const ids = result.items.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining([FIXTURE.requests.orgAUnaccepted]));
    expect(ids).not.toContain(FIXTURE.requests.orgBAcceptedByOther);
    expect(ids).not.toContain(FIXTURE.requests.nullUnaccepted);
    expect(ids).not.toContain(FIXTURE.requests.nullAcceptedByViewer);
  });

  it('ALL：无组织上下文返回空页，不放开到全库', async () => {
    const result = await service.listByEngineer({
      engineerAccountId: FIXTURE.engineer.id,
      scope: 'ALL',
      filter: {},
      pagination: { page: 1, pageSize: 50, withTotal: true },
      viewerOrganizationId: null,
    });

    expect(result).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
  });

  it('AVAILABLE：本组织待接单池不含无归属存量', async () => {
    const result = await service.listByEngineer({
      engineerAccountId: FIXTURE.engineer.id,
      scope: 'AVAILABLE',
      filter: {},
      pagination: { page: 1, pageSize: 50, withTotal: true },
      viewerOrganizationId: FIXTURE.orgA.id,
    });

    const ids = result.items.map((item) => item.id);
    expect(ids).toContain(FIXTURE.requests.orgAUnaccepted);
    expect(ids).not.toContain(FIXTURE.requests.nullUnaccepted);
  });

  it('MINE：本人已接单的本组织工单可见；无归属存量不进入任何工程师视角', async () => {
    const result = await service.listByEngineer({
      engineerAccountId: FIXTURE.engineer.id,
      scope: 'MINE',
      filter: {},
      pagination: { page: 1, pageSize: 50, withTotal: true },
      viewerOrganizationId: FIXTURE.orgA.id,
    });

    const ids = result.items.map((item) => item.id);
    // 现行口径：可信服务公司 = 工单服务公司 = intake 服务公司；仅本组织已接单工单可见
    expect(ids).toEqual(
      expect.arrayContaining([FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer]),
    );
    // intake 缺失或服务公司缺失的工单（含本人接单的无归属存量）一律不可见，
    // 不按旧 owner、客户公司或历史接单人兜底（S5 收紧）
    expect(ids).not.toContain(FIXTURE.requests.nullAcceptedByViewer);
    expect(ids).not.toContain(FIXTURE.requests.nullUnaccepted);
    expect(ids).not.toContain(FIXTURE.requests.orgBAcceptedByOther);
  });

  it('MINE：无组织上下文返回空页，不按历史接单人兜底', async () => {
    const result = await service.listByEngineer({
      engineerAccountId: FIXTURE.engineer.id,
      scope: 'MINE',
      filter: {},
      pagination: { page: 1, pageSize: 50, withTotal: true },
      viewerOrganizationId: null,
    });

    // 现行口径：无可信组织上下文即无任何可见工单（含本人已接单的无归属存量）
    expect(result).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
  });

  it('详情：无归属且未接单的存量对工程师拒绝（不因组织列缺失开放）', async () => {
    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.nullUnaccepted,
        session: engineerSession,
        scope: 'ENGINEER',
        viewerOrganizationId: null,
      }),
    ).rejects.toMatchObject({ code: PERMISSION_ERROR.ACCESS_DENIED });
  });

  it('详情：无归属但由本人接单的存量对工程师拒绝（intake 缺失不按历史接单人兜底）', async () => {
    // 现行口径收紧：可信服务公司要求 intake 与工单两处服务公司一致，
    // intake 缺失的工单即使本人接单也不可读
    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.nullAcceptedByViewer,
        session: engineerSession,
        scope: 'ENGINEER',
        viewerOrganizationId: null,
      }),
    ).rejects.toMatchObject({ code: PERMISSION_ERROR.ACCESS_DENIED });
  });

  it('详情：本组织工单可读，跨组织工单拒绝', async () => {
    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
        session: engineerSession,
        scope: 'ENGINEER',
        viewerOrganizationId: FIXTURE.orgA.id,
      }),
    ).resolves.toMatchObject({
      id: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
    });

    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.orgBAcceptedByOther,
        session: engineerSession,
        scope: 'ENGINEER',
        viewerOrganizationId: FIXTURE.orgA.id,
      }),
    ).rejects.toMatchObject({ code: PERMISSION_ERROR.ACCESS_DENIED });
  });

  it('客户入口：仅本人申请可读（含无归属存量），他人申请拒绝', async () => {
    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.nullUnaccepted,
        session: customerSession,
        scope: 'CUSTOMER',
      }),
    ).resolves.toMatchObject({ id: FIXTURE.requests.nullUnaccepted });

    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
        session: customerSession,
        scope: 'CUSTOMER',
      }),
    ).rejects.toMatchObject({ code: PERMISSION_ERROR.ACCESS_DENIED });

    await expect(
      service.findDetail({
        requestId: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
        session: otherCustomerSession,
        scope: 'CUSTOMER',
      }),
    ).resolves.toMatchObject({
      id: FIXTURE.requests.orgAAcceptedByViewerOwnedByOtherCustomer,
    });
  });
});
