// scripts/mock-data/mock-data-plan.spec.ts
// 离线单测（SQL 替身）：归属判定与受控写入——
// 空库全量创建、原样重跑零写入、同键异主/归属漂移/校验和漂移写前拒绝、
// 业务链半成品拒绝、条件绑定回填命中恰 1 行。

import { createFieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

import { MOCK_XC_DATASET, computeMockOriginalFileBytesForDataset } from './mock-data-dataset';
import { applyMockDataPlan, decideMockDataPlan, readMockDataState } from './mock-data-plan';
import { StubMockExecutor, type StubRowSource } from './mock-data-stub-executor';

const TEST_CIPHER = createFieldCipher('0123456789abcdef', '0123456789abcdef');
const WRONG_KEY_CIPHER = createFieldCipher('fedcba9876543210', 'fedcba9876543210');

const ORG_ID = 401;
const CUST_ID = 402;
const ENG_ID = 403;
const MODEL_ID = 404;
const INTAKE_ID = 405;
const REPAIR_ID = 406;

const DATASET = MOCK_XC_DATASET;
const FILE_BYTES = computeMockOriginalFileBytesForDataset(DATASET);

interface MockDb {
  org: Record<string, unknown>[];
  accounts: Map<string, Record<string, unknown>[]>;
  memberships: Map<string, Record<string, unknown>[]>;
  model: Record<string, unknown>[];
  storedFile: Record<string, unknown>[];
  intake: Record<string, unknown>[];
  repair: Record<string, unknown>[];
}

function emptyDb(): MockDb {
  return {
    org: [],
    accounts: new Map(),
    memberships: new Map(),
    model: [],
    storedFile: [],
    intake: [],
    repair: [],
  };
}

function buildSources(db: MockDb): StubRowSource[] {
  return [
    (sql) => (sql.includes('FROM organization WHERE') ? [...db.org] : null),
    (sql, params) =>
      sql.includes('FROM base_user_account a')
        ? [...(db.accounts.get(String(params[0])) ?? [])]
        : null,
    (sql, params) =>
      sql.includes('FROM organization_membership')
        ? [...(db.memberships.get(`${String(params[0])}:${String(params[1])}`) ?? [])]
        : null,
    (sql) => (sql.includes('FROM equipment_model WHERE') ? [...db.model] : null),
    (sql) => (sql.includes('FROM stored_file WHERE') ? [...db.storedFile] : null),
    (sql) => (sql.includes('FROM repair_request_intake WHERE') ? [...db.intake] : null),
    (sql) => (sql.includes('FROM repair_request WHERE') ? [...db.repair] : null),
  ];
}

function encryptedMeta(cipher: { encrypt(plain: string): string }, role: string): string {
  return cipher.encrypt(JSON.stringify([role]));
}

function orgRow(): Record<string, unknown> {
  return {
    id: ORG_ID,
    organization_code: DATASET.organization.code,
    name: DATASET.organization.name,
    short_name: DATASET.organization.shortName,
    kind: DATASET.organization.kind,
    status: 'ACTIVE',
    is_service_provider: 1,
    is_managed_company: 0,
  };
}

function accountRow(
  accountId: number,
  loginName: 'mock_xc_cust01' | 'mock_xc_eng01',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const spec = DATASET.accounts.find((account) => account.loginName === loginName);
  if (!spec) {
    throw new Error('数据集缺少目标账号定义');
  }
  return {
    id: accountId,
    login_name: spec.loginName,
    identity_hint: spec.role,
    account_uuid: spec.accountUuid,
    status: 'ACTIVE',
    info_id: accountId + 1000,
    customer_organization_id: spec.role === 'CUSTOMER' ? ORG_ID : null,
    access_group: JSON.stringify([spec.role]),
    meta_digest: encryptedMeta(TEST_CIPHER, spec.role),
    ...overrides,
  };
}

function modelRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: MODEL_ID,
    model_code: DATASET.equipmentModel.code,
    model_name: DATASET.equipmentModel.name,
    enabled: 1,
    ...overrides,
  };
}

function storedFileRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uploaded_by_account_id: CUST_ID,
    owner_organization_id: ORG_ID,
    storage_reference: DATASET.originalFile.storageReference,
    original_filename: DATASET.originalFile.originalFilename,
    mime_type: DATASET.originalFile.mimeType,
    byte_size: String(FILE_BYTES.byteSize),
    checksum_sha256: FILE_BYTES.sha256,
    status: 'VALID',
    business_type: 'REPAIR_REQUEST',
    business_id: String(INTAKE_ID),
    upload_context_id: DATASET.originalFile.uploadContextId,
    binding_status: 'BOUND',
    ...overrides,
  };
}

function intakeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: INTAKE_ID,
    customer_account_id: CUST_ID,
    customer_organization_id: ORG_ID,
    service_organization_id: ORG_ID,
    equipment_model_id: MODEL_ID,
    file_id: DATASET.originalFile.fileId,
    analysis_status: 'WAITING',
    analysis_generation: 0,
    converted_request_id: REPAIR_ID,
    deleted_at: null,
    ...overrides,
  };
}

function repairRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: REPAIR_ID,
    record_uuid: DATASET.repairRequest.repairRecordUuid,
    intake_id: INTAKE_ID,
    customer_account_id: CUST_ID,
    customer_organization_id: ORG_ID,
    service_organization_id: ORG_ID,
    owner_organization_id: ORG_ID,
    equipment_model_id: MODEL_ID,
    is_accepted: 0,
    accepted_by_engineer_account_id: null,
    is_historical: 0,
    deprecated: 0,
    deleted_at: null,
    closure_status: 'OPEN',
    ...overrides,
  };
}

function membershipRow(role: string): Record<string, unknown> {
  return { member_role: role, status: 'ACTIVE' };
}

function fullDb(): MockDb {
  const db = emptyDb();
  db.org = [orgRow()];
  db.accounts.set('mock_xc_cust01', [accountRow(CUST_ID, 'mock_xc_cust01')]);
  db.accounts.set('mock_xc_eng01', [accountRow(ENG_ID, 'mock_xc_eng01')]);
  db.memberships.set(`${ORG_ID}:${CUST_ID}`, [membershipRow('CUSTOMER')]);
  db.memberships.set(`${ORG_ID}:${ENG_ID}`, [membershipRow('ENGINEER')]);
  db.model = [modelRow()];
  db.storedFile = [storedFileRow()];
  db.intake = [intakeRow()];
  db.repair = [repairRow()];
  return db;
}

async function decideFor(db: MockDb) {
  const executor = new StubMockExecutor(buildSources(db));
  const state = await readMockDataState(executor, DATASET, TEST_CIPHER, { lock: false });
  return { executor, plan: decideMockDataPlan(state, DATASET, TEST_CIPHER) };
}

describe('归属判定：空库 → 全量创建计划', () => {
  it('空库判定为全 CREATE，且不产生任何变更语句', async () => {
    const { executor, plan } = await decideFor(emptyDb());
    expect(plan.createOrganization).toBe(true);
    expect(plan.accountPlans.map((item) => item.create)).toEqual([true, true]);
    expect(plan.createMembershipFor).toEqual(['mock_xc_cust01', 'mock_xc_eng01']);
    expect(plan.createEquipmentModel).toBe(true);
    expect(plan.businessChain).toBe('CREATE');
    expect(executor.mutations).toHaveLength(0);
  });
});

describe('归属判定：原样重跑 → 全部 UNCHANGED', () => {
  it('合法已有样例保持原样，不产生变更语句', async () => {
    const { executor, plan } = await decideFor(fullDb());
    expect(plan.createOrganization).toBe(false);
    expect(plan.accountPlans.every((item) => !item.create)).toBe(true);
    expect(plan.createMembershipFor).toEqual([]);
    expect(plan.createEquipmentModel).toBe(false);
    expect(plan.businessChain).toBe('UNCHANGED');
    expect(executor.mutations).toHaveLength(0);
  });
});

describe('归属判定：漂移与同键异主拒绝', () => {
  it('组织编码相同但名称漂移拒绝', async () => {
    const db = emptyDb();
    db.org = [orgRow()];
    const sourceDb: MockDb = { ...db, org: [{ ...orgRow(), name: '别的公司' }] };
    await expect(decideFor(sourceDb)).rejects.toThrow(/事实漂移（同键异主）/);
  });

  it('登录名相同但角色漂移拒绝', async () => {
    const db = fullDb();
    db.accounts.set('mock_xc_cust01', [
      accountRow(CUST_ID, 'mock_xc_cust01', { identity_hint: 'ENGINEER' }),
    ]);
    await expect(decideFor(db)).rejects.toThrow(/角色不符.*同键异主/);
  });

  it('客户可信公司归属漂移拒绝', async () => {
    const db = fullDb();
    db.accounts.set('mock_xc_cust01', [
      accountRow(CUST_ID, 'mock_xc_cust01', { customer_organization_id: 999 }),
    ]);
    await expect(decideFor(db)).rejects.toThrow(/可信公司归属漂移/);
  });

  it('账号跨端标识漂移拒绝', async () => {
    const db = fullDb();
    db.accounts.set('mock_xc_cust01', [
      accountRow(CUST_ID, 'mock_xc_cust01', {
        account_uuid: '22222222-2222-5222-8222-222222222222',
      }),
    ]);
    await expect(decideFor(db)).rejects.toThrow(/跨端标识漂移/);
  });

  it('成员关系缺失拒绝（归属漂移）', async () => {
    const db = fullDb();
    db.memberships.delete(`${ORG_ID}:${ENG_ID}`);
    await expect(decideFor(db)).rejects.toThrow(/无成员关系，归属漂移/);
  });

  it('成员关系角色漂移拒绝', async () => {
    const db = fullDb();
    db.memberships.set(`${ORG_ID}:${ENG_ID}`, [membershipRow('CUSTOMER')]);
    await expect(decideFor(db)).rejects.toThrow(/成员关系漂移/);
  });

  it('access_group 漂移拒绝', async () => {
    const db = fullDb();
    db.accounts.set('mock_xc_eng01', [
      accountRow(ENG_ID, 'mock_xc_eng01', { access_group: JSON.stringify(['CUSTOMER']) }),
    ]);
    await expect(decideFor(db)).rejects.toThrow(/access_group 与角色不符/);
  });

  it('meta_digest 与配置不同源（换 key 加密）拒绝', async () => {
    const db = fullDb();
    db.accounts.set('mock_xc_cust01', [
      accountRow(CUST_ID, 'mock_xc_cust01', {
        meta_digest: encryptedMeta(WRONG_KEY_CIPHER, 'CUSTOMER'),
      }),
    ]);
    await expect(decideFor(db)).rejects.toThrow(/meta_digest/);
  });

  it('型号启用状态漂移拒绝', async () => {
    const db = fullDb();
    db.model = [modelRow({ enabled: 0 })];
    await expect(decideFor(db)).rejects.toThrow(/事实漂移（名称或启用状态）/);
  });

  it('原件校验和漂移拒绝', async () => {
    const db = fullDb();
    db.storedFile = [storedFileRow({ checksum_sha256: '0'.repeat(64) })];
    await expect(decideFor(db)).rejects.toThrow(/报修原件登记事实漂移/);
  });

  it('原件字节数漂移拒绝', async () => {
    const db = fullDb();
    db.storedFile = [storedFileRow({ byte_size: '999' })];
    await expect(decideFor(db)).rejects.toThrow(/报修原件登记事实漂移/);
  });

  it('intake 绑定漂移（file_id 不同）拒绝', async () => {
    const db = fullDb();
    db.intake = [intakeRow({ file_id: '33333333-3333-5333-8333-333333333333' })];
    await expect(decideFor(db)).rejects.toThrow(/报修 intake 事实漂移/);
  });

  it('工单已被接单（状态漂移）拒绝', async () => {
    const db = fullDb();
    db.repair = [repairRow({ is_accepted: 1 })];
    await expect(decideFor(db)).rejects.toThrow(/工单事实漂移/);
  });

  it('业务链半成品（intake 存在但工单缺失）拒绝', async () => {
    const db = fullDb();
    db.repair = [];
    await expect(decideFor(db)).rejects.toThrow(/半成品或归属不明/);
  });

  it('业务链半成品（stored_file 存在但 intake 缺失）拒绝', async () => {
    const db = fullDb();
    db.intake = [];
    await expect(decideFor(db)).rejects.toThrow(/半成品或归属不明/);
  });

  it('业务链存在但归属主体缺失拒绝', async () => {
    const db = fullDb();
    db.org = [];
    db.accounts.clear();
    db.memberships.clear();
    db.model = [];
    await expect(decideFor(db)).rejects.toThrow(/归属主体（组织\/账号\/型号）缺失/);
  });
});

describe('受控写入：空库全量创建', () => {
  it('按依赖顺序写入且条件回填命中恰 1 行', async () => {
    const db = emptyDb();
    const executor = new StubMockExecutor(buildSources(db));
    const state = await readMockDataState(executor, DATASET, TEST_CIPHER, { lock: true });
    const plan = decideMockDataPlan(state, DATASET, TEST_CIPHER);
    const result = await applyMockDataPlan(executor, DATASET, plan, {
      cipher: TEST_CIPHER,
      passwordHash: 'stub-hash',
    });

    expect(result.created.organization).toBe(true);
    expect(result.created.accounts).toEqual(['mock_xc_cust01', 'mock_xc_eng01']);
    expect(result.created.businessChain).toBe(true);

    const sqls = executor.mutations.map((mutation) => mutation.sql);
    const indexOf = (fragment: string): number => sqls.findIndex((sql) => sql.includes(fragment));
    const indexWhere = (predicate: (sql: string) => boolean): number => sqls.findIndex(predicate);
    const order = [
      indexOf('INSERT INTO organization'),
      indexOf('INSERT INTO base_user_account'),
      indexOf('INSERT INTO base_user_info'),
      indexOf('INSERT INTO organization_membership'),
      indexOf('INSERT INTO equipment_model'),
      indexOf('INSERT INTO stored_file'),
      indexOf('INSERT INTO repair_request_intake'),
      indexWhere((sql) => /^INSERT INTO repair_request\b/.test(sql)),
      indexOf('SET converted_request_id'),
      indexOf("SET binding_status = 'BOUND'"),
    ];
    for (let i = 0; i < order.length; i += 1) {
      expect(order[i]).toBeGreaterThanOrEqual(0);
      if (i > 0) {
        expect(order[i]).toBeGreaterThan(order[i - 1]);
      }
    }

    // 条件回填：intake.converted_request_id ← 工单插入 ID；stored_file ← BOUND + intake ID。
    const intakeUpdate = executor.mutations.find((mutation) =>
      mutation.sql.includes('SET converted_request_id'),
    );
    expect(intakeUpdate?.params?.[0]).toBe(result.ids.repairRequestId);
    expect(intakeUpdate?.params?.[1]).toBe(result.ids.intakeId);
    const bindingUpdate = executor.mutations.find((mutation) =>
      mutation.sql.includes("SET binding_status = 'BOUND'"),
    );
    expect(bindingUpdate?.params?.[0]).toBe(String(result.ids.intakeId));
    expect(bindingUpdate?.params?.[1]).toBe(DATASET.originalFile.fileId);

    // 组织/账号 INSERT 不写 active_account_id 等生成列；账号 INSERT 含固定盐 created_at。
    const accountInsert = executor.mutations.find((mutation) =>
      mutation.sql.includes('INSERT INTO base_user_account'),
    );
    expect(accountInsert?.sql).not.toContain('active_account_id');
    expect(accountInsert?.sql).toContain('credential_version');

    // 客户 user_info 写可信公司归属，工程师写 NULL。
    const infoInserts = executor.mutations.filter((mutation) =>
      mutation.sql.includes('INSERT INTO base_user_info'),
    );
    expect(infoInserts).toHaveLength(2);
    const appliedOrgId = result.ids.organizationId;
    const customerInfo = infoInserts.find((insert) => insert.params?.[3] === appliedOrgId);
    expect(customerInfo).toBeDefined();
    const engineerInfo = infoInserts.find((insert) => insert.params?.[3] === null);
    expect(engineerInfo).toBeDefined();
  });

  it('业务链 UNCHANGED 重跑零变更语句且返回既有 ID', async () => {
    const { executor, plan } = await decideFor(fullDb());
    expect(plan.businessChain).toBe('UNCHANGED');
    const result = await applyMockDataPlan(executor, DATASET, plan, {
      cipher: TEST_CIPHER,
      passwordHash: null,
    });
    expect(result.ids.intakeId).toBe(INTAKE_ID);
    expect(result.ids.repairRequestId).toBe(REPAIR_ID);
    expect(result.ids.fileId).toBe(DATASET.originalFile.fileId);
    expect(executor.mutations).toHaveLength(0);
  });
});
