import type { FieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

import { readMockCatalogPlan, type MockCatalogPlan } from './mock-data-catalog';
import {
  mockRepairMissingForClose,
  MOCK_REPAIR_SCENARIOS,
  type MockRepairAsset,
  type MockRepairScenario,
} from './mock-data-repair-dataset';
import type { MockDataExecutor, MockDataTargetFacts } from './mock-data-target';
import type { MockFileVerificationStatus } from './mock-data-file-asset';

type Value = string | number | null;
type Row = Readonly<Record<string, Value>>;
type Table =
  | 'repair_request'
  | 'repair_request_intake'
  | 'stored_file'
  | 'repair_request_diagnostic_step'
  | 'repair_request_fault_panel';

const submittedAt = '2026-06-01 09:00:00.000';
const acceptedAt = '2026-06-01 10:00:00.000';
const savedAt = '2026-06-02 11:00:00.000';
const closedAt = '2026-06-02 12:00:00.000';
const errorCode = 'MOCK-ERR-ALIGN-01';

interface Owners {
  readonly customer: number;
  readonly engineer: number | null;
  readonly customerOrg: number;
  readonly serviceOrg: number;
  readonly model: number;
}

interface ExistingChain {
  readonly intakeId: number;
  readonly requestId: number;
}

interface PlannedChain {
  readonly spec: MockRepairScenario;
  readonly owners: Owners;
  readonly previous: ExistingChain | null;
}

interface RepairPlan {
  readonly tickets: readonly PlannedChain[];
}

function asId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('S2-C 缺少有效行 ID');
  return id;
}

function getOwners(spec: MockRepairScenario, catalog: MockCatalogPlan): Owners {
  return {
    customer: asId(catalog.existingAccountIds[spec.customer]),
    engineer: spec.engineer ? asId(catalog.existingAccountIds[spec.engineer]) : null,
    customerOrg: asId(catalog.existingOrganizationIds['MOCK-' + spec.customerCompany]),
    serviceOrg: asId(catalog.existingOrganizationIds['MOCK-' + spec.serviceCompany]),
    model: asId(catalog.existingModelIds[spec.model]),
  };
}

function intakeRow(spec: MockRepairScenario, o: Owners, requestId: number | null): Row {
  return {
    record_uuid: spec.intakeUuid,
    customer_account_id: o.customer,
    customer_organization_id: o.customerOrg,
    service_organization_id: o.serviceOrg,
    equipment_model_id: o.model,
    error_code: errorCode,
    fault_description: spec.fault,
    file_id: spec.assets.find((file) => file.kind === 'REPAIR_REQUEST')?.fileId ?? null,
    analysis_status: 'WAITING',
    analysis_generation: 0,
    converted_request_id: requestId,
    deleted_at: null,
    created_at: submittedAt,
  };
}

function requestRow(spec: MockRepairScenario, o: Owners, intakeId: number): Row {
  const closed = spec.stage === 'CLOSED';
  return {
    request_no: spec.key,
    record_uuid: spec.repairUuid,
    intake_id: intakeId,
    customer_account_id: o.customer,
    customer_organization_id: o.customerOrg,
    service_organization_id: o.serviceOrg,
    owner_organization_id: o.customerOrg,
    equipment_model_id: o.model,
    error_code: errorCode,
    fault_description: spec.fault,
    content_md: '# 独立 Mock 报修\n\n' + spec.key + '\n\n' + spec.fault + '\n',
    is_accepted: o.engineer === null ? 0 : 1,
    accepted_by_engineer_account_id: o.engineer,
    accepted_at: o.engineer === null ? null : acceptedAt,
    is_historical: 0,
    deprecated: 0,
    deleted_at: null,
    current_revision_no: 0,
    closure_status: closed ? 'CLOSED' : 'OPEN',
    closed_at: closed ? closedAt : null,
    closure_reason: null,
    handling_result: closed ? 'FIXED' : null,
    handling_status: closed ? 'COMPLETED' : null,
    handling_recorded_at: closed ? closedAt : null,
    handling_recorded_by_account_id: closed ? o.engineer : null,
    handling_ended_at: closed ? closedAt : null,
    maintenance_date: spec.maintenance?.maintenanceDate ?? null,
    maintenance_engineer_name_snapshot: null,
    reset_result: null,
    supplementary_note: null,
    maintenance_attachment_file_id:
      spec.assets.find((file) => file.kind === 'REPAIR_PROCESS')?.fileId ?? null,
    maintenance_version_no: spec.maintenance ? 1 : 0,
    created_at: submittedAt,
  };
}

function assetRow(asset: MockRepairAsset, o: Owners, businessId: number | null): Row {
  const report = asset.kind === 'REPAIR_REQUEST';
  return {
    file_id: asset.fileId,
    uploaded_by_account_id: report ? o.customer : asId(o.engineer),
    owner_organization_id: report ? o.customerOrg : o.serviceOrg,
    storage_reference: asset.reference,
    original_filename: asset.filename,
    mime_type: asset.mime,
    byte_size: asset.byteSize,
    checksum_sha256: asset.sha256,
    status: 'VALID',
    business_type: asset.kind,
    business_id: businessId === null ? null : String(businessId),
    upload_context_id: asset.contextId,
    binding_status: businessId === null ? 'TEMPORARY' : 'BOUND',
    created_at: report ? submittedAt : savedAt,
    verified_at: report ? submittedAt : savedAt,
  };
}

function stepRows(spec: MockRepairScenario, id: number): Row[] {
  return (
    spec.maintenance?.steps.map((step) => ({
      request_id: id,
      step_no: step.stepNo,
      action_text: step.actionText,
      result_code: step.resultCode,
      error_code: step.errorCode,
      part_name: step.partName,
      created_at: savedAt,
      updated_at: savedAt,
    })) ?? []
  );
}

function panelRows(spec: MockRepairScenario, id: number): Row[] {
  return (
    spec.maintenance?.panels.map((panel) => ({
      request_id: id,
      panel_type: panel.panelType,
      step_id: null,
      phase_code: panel.phaseCode,
      main_error: panel.mainError,
      unit_error: panel.unitError,
      source: panel.source,
      error_type: panel.errorType,
      gpib_status: panel.gpibStatus,
      fault_status: panel.faultStatus,
      description: panel.description,
      action: panel.action,
      created_at: savedAt,
      updated_at: savedAt,
    })) ?? []
  );
}

function where(row: Row): string {
  return Object.keys(row)
    .map((column) => column + ' <=> ?')
    .join(' AND ');
}

/** Only called with table names, selectors and column sets defined within this module. */
async function checkOne(
  executor: MockDataExecutor,
  table: Table,
  expected: Row,
  lock: string,
  label: string,
): Promise<void> {
  const rows = await executor.query(
    'SELECT 1 AS matched FROM ' + table + ' WHERE ' + where(expected) + lock,
    Object.values(expected),
  );
  if (rows.length !== 1) throw new Error(label + ' 同键异主、缺项或绑定漂移；拒绝覆盖');
}

async function checkChildren(
  executor: MockDataExecutor,
  table: 'repair_request_diagnostic_step' | 'repair_request_fault_panel',
  requestId: number,
  expected: readonly Row[],
  lock: string,
  label: string,
): Promise<void> {
  const rows = await executor.query('SELECT id FROM ' + table + ' WHERE request_id = ?' + lock, [
    requestId,
  ]);
  if (rows.length !== expected.length) throw new Error(label + ' 维修事实行数不同；拒绝覆盖');
  for (const row of expected) await checkOne(executor, table, row, lock, label);
}

function verifyStorageState(
  status: MockFileVerificationStatus,
  exists: boolean,
  file: MockRepairAsset,
) {
  if (status !== (exists ? 'PRESENT' : 'MISSING')) {
    throw new Error('原件归属或校验不符，拒绝替换：' + file.reference);
  }
}

async function readChain(
  executor: MockDataExecutor,
  spec: MockRepairScenario,
  owners: Owners,
  lock: string,
  verify: (file: MockRepairAsset) => MockFileVerificationStatus,
): Promise<PlannedChain> {
  const request = await executor.query(
    'SELECT id, request_no, record_uuid FROM repair_request WHERE request_no = ? OR record_uuid = ?' +
      lock,
    [spec.key, spec.repairUuid],
  );
  const intake = await executor.query(
    'SELECT id, record_uuid FROM repair_request_intake WHERE record_uuid = ?' + lock,
    [spec.intakeUuid],
  );
  if (request.length !== intake.length || request.length > 1) {
    throw new Error(spec.key + ' 工单链半成品或键冲突；拒绝接管');
  }
  const req = request[0];
  const raw = intake[0];
  let previous: ExistingChain | null = null;
  if (req && raw) {
    if (
      req.request_no !== spec.key ||
      req.record_uuid !== spec.repairUuid ||
      raw.record_uuid !== spec.intakeUuid
    ) {
      throw new Error(spec.key + ' 工单键或 UUID 同键异主');
    }
    previous = { intakeId: asId(raw.id), requestId: asId(req.id) };
    await checkOne(
      executor,
      'repair_request',
      { id: previous.requestId, ...requestRow(spec, owners, previous.intakeId) },
      lock,
      spec.key,
    );
    await checkOne(
      executor,
      'repair_request_intake',
      { id: previous.intakeId, ...intakeRow(spec, owners, previous.requestId) },
      lock,
      spec.key,
    );
    await checkChildren(
      executor,
      'repair_request_diagnostic_step',
      previous.requestId,
      stepRows(spec, previous.requestId),
      lock,
      spec.key,
    );
    await checkChildren(
      executor,
      'repair_request_fault_panel',
      previous.requestId,
      panelRows(spec, previous.requestId),
      lock,
      spec.key,
    );
  }
  for (const file of spec.assets) {
    const rows = await executor.query(
      'SELECT file_id, storage_reference FROM stored_file WHERE file_id = ? OR storage_reference = ?' +
        lock,
      [file.fileId, file.reference],
    );
    if (previous) {
      if (
        rows.length !== 1 ||
        rows[0]?.file_id !== file.fileId ||
        rows[0]?.storage_reference !== file.reference
      ) {
        throw new Error(spec.key + ' 原件登记缺失或同键异主');
      }
      const businessId = file.kind === 'REPAIR_REQUEST' ? previous.intakeId : previous.requestId;
      await checkOne(executor, 'stored_file', assetRow(file, owners, businessId), lock, spec.key);
    } else if (rows.length) {
      throw new Error(spec.key + ' 已存在未能证明归属的原件登记');
    }
    verifyStorageState(verify(file), previous !== null, file);
  }
  return { spec, owners, previous };
}

async function readPlan(
  executor: MockDataExecutor,
  cipher: FieldCipher,
  verify: (asset: MockRepairAsset) => MockFileVerificationStatus,
  locked: boolean,
): Promise<RepairPlan> {
  const catalog = await readMockCatalogPlan(executor, cipher, locked);
  if (
    catalog.createOrganizations.length ||
    catalog.createAccounts.length ||
    catalog.createModels.length
  ) {
    throw new Error('S2-C 缺少完整 s2-catalog 前置；先核验同一目标的全部目录和账号');
  }
  const tickets: PlannedChain[] = [];
  for (const spec of MOCK_REPAIR_SCENARIOS) {
    const owners = getOwners(spec, catalog);
    if (
      (spec.stage === 'READY' || spec.stage === 'CLOSED') &&
      mockRepairMissingForClose(spec, owners.model).length
    ) {
      throw new Error(spec.key + ' 不满足正式结单必填契约');
    }
    tickets.push(
      await readChain(
        executor,
        spec,
        getOwners(spec, catalog),
        locked ? ' FOR UPDATE' : '',
        verify,
      ),
    );
  }
  return { tickets };
}

async function insert(executor: MockDataExecutor, table: Table, row: Row) {
  const marks = Object.keys(row)
    .map(() => '?')
    .join(', ');
  const result = await executor.execute(
    'INSERT INTO ' + table + ' (' + Object.keys(row).join(', ') + ') VALUES (' + marks + ')',
    Object.values(row),
  );
  if (result.affectedRows !== 1) throw new Error(table + ' 写入未命中恰好一行');
  return result.insertId;
}

async function writeChain(executor: MockDataExecutor, chain: PlannedChain): Promise<void> {
  const { spec, owners } = chain;
  for (const asset of spec.assets)
    await insert(executor, 'stored_file', assetRow(asset, owners, null));
  const intakeId = asId(
    await insert(executor, 'repair_request_intake', intakeRow(spec, owners, null)),
  );
  const requestId = asId(
    await insert(executor, 'repair_request', requestRow(spec, owners, intakeId)),
  );
  for (const row of stepRows(spec, requestId))
    await insert(executor, 'repair_request_diagnostic_step', row);
  for (const row of panelRows(spec, requestId))
    await insert(executor, 'repair_request_fault_panel', row);
  const converted = await executor.execute(
    'UPDATE repair_request_intake SET converted_request_id = ? WHERE id = ? AND converted_request_id IS NULL',
    [requestId, intakeId],
  );
  if (converted.affectedRows !== 1) throw new Error(spec.key + ' intake 回填失败');
  for (const file of spec.assets) {
    const businessId = file.kind === 'REPAIR_REQUEST' ? intakeId : requestId;
    const result = await executor.execute(
      "UPDATE stored_file SET business_id = ?, binding_status = 'BOUND' WHERE file_id = ? AND binding_status = 'TEMPORARY' AND business_id IS NULL",
      [String(businessId), file.fileId],
    );
    if (result.affectedRows !== 1) throw new Error(spec.key + ' 原件绑定失败');
  }
}

export interface MockRepairPorts {
  readonly mode: 'precheck' | 'write';
  readonly executor: MockDataExecutor;
  readonly cipher: FieldCipher;
  readonly assertTarget: () => Promise<MockDataTargetFacts>;
  readonly inTransaction: (fn: (executor: MockDataExecutor) => Promise<void>) => Promise<void>;
  readonly verify: (asset: MockRepairAsset) => MockFileVerificationStatus;
  readonly claim: (target: MockDataTargetFacts) => void;
  readonly publish: (asset: MockRepairAsset) => 'PUBLISHED' | 'UNCHANGED';
}

function planShape(plan: RepairPlan): string {
  return JSON.stringify(plan.tickets.map(({ owners, previous }) => ({ owners, previous })));
}

export async function runMockRepair(ports: MockRepairPorts) {
  const target = await ports.assertTarget();
  const plan = await readPlan(ports.executor, ports.cipher, ports.verify, false);
  const create = plan.tickets.filter(({ previous }) => previous === null);
  if (ports.mode === 'write') {
    let claimed = false;
    let published = 0;
    try {
      await ports.inTransaction(async (executor) => {
        const locked = await readPlan(executor, ports.cipher, ports.verify, true);
        if (planShape(plan) !== planShape(locked)) throw new Error('归属或计划已变化，写前拒绝');
        const pending = locked.tickets.filter(({ previous }) => previous === null);
        const assets = pending.flatMap(({ spec }) => spec.assets);
        if (assets.length) {
          ports.claim(target);
          claimed = true;
          for (const asset of assets) {
            if (ports.publish(asset) !== 'PUBLISHED') throw new Error('并发原件先占用，拒绝接管');
            published += 1;
          }
        }
        for (const chain of pending) await writeChain(executor, chain);
        for (const asset of assets) verifyStorageState(ports.verify(asset), true, asset);
      });
    } catch (error) {
      if (!claimed) throw error;
      const text = error instanceof Error ? error.message : String(error);
      throw new Error(
        text +
          '；事务未确认，目录认领及已发布原件保留，不自动清理。已确认发布 ' +
          String(published) +
          ' 件',
        { cause: error },
      );
    }
  }
  return {
    target,
    createRequests: create.map(({ spec }) => spec.key),
    retainRequests: plan.tickets
      .filter(({ previous }) => previous !== null)
      .map(({ spec }) => spec.key),
    createAssets: create.flatMap(({ spec }) => spec.assets.map(({ fileId }) => fileId)),
  };
}
