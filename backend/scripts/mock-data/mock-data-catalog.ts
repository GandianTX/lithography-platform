// S2-A catalog pack for the existing independent Mock Data CLI.
// Uses the production binding predicate without impersonating a platform admin or emitting audit events.
import {
  evaluateAdminBinding,
  type AdminBindingCandidate,
} from '@src/core/account/policy/admin-binding.policy';
import type { FieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

import { deriveMockDataUuid, MOCK_DATA_CREATED_AT, MOCK_XC_DATASET } from './mock-data-dataset';
import type { MockDataExecutor } from './mock-data-target';

type Role = 'SUPER_ADMIN' | 'ENGINEER' | 'CUSTOMER';
type Row = Record<string, unknown>;
type AccountSpec = ReturnType<typeof account>;
type CompanySpec = ReturnType<typeof company>;
type ModelSpec = (typeof MOCK_S2_CATALOG.models)[number];

function company(code: string, name: string) {
  return {
    code,
    name,
    shortName: name,
    kind: 'CLIENT',
    status: 'ACTIVE',
    service: 1,
    managed: 1,
  } as const;
}

function account(companyCode: string, loginName: string, realName: string, role: Role) {
  return {
    companyCode,
    loginName,
    realName,
    role,
    loginEmail: `${loginName}@${companyCode.toLowerCase()}.example`,
    accountUuid: deriveMockDataUuid('account', loginName),
    adminLevel: role === 'SUPER_ADMIN' ? 2 : null,
  };
}

const xc = company(MOCK_XC_DATASET.organization.code, MOCK_XC_DATASET.organization.name);
const yg = company('MOCK-YG', '远光科技');
const xcEngineer = MOCK_XC_DATASET.accounts.find(({ role }) => role === 'ENGINEER');
const xcCustomer = MOCK_XC_DATASET.accounts.find(({ role }) => role === 'CUSTOMER');
if (!xcEngineer || !xcCustomer) {
  throw new Error('S1 稳定账号缺失');
}

export const MOCK_S2_CATALOG = {
  version: 'mock-company-catalog-v2',
  companies: [xc, yg],
  accounts: [
    account(xc.code, 'mock_xc_admin', '周宁', 'SUPER_ADMIN'),
    { ...account(xc.code, xcEngineer.loginName, xcEngineer.realName, 'ENGINEER'), ...xcEngineer },
    account(xc.code, 'mock_xc_eng02', '陈砚', 'ENGINEER'),
    { ...account(xc.code, xcCustomer.loginName, xcCustomer.realName, 'CUSTOMER'), ...xcCustomer },
    account(xc.code, 'mock_xc_cust02', '唐越', 'CUSTOMER'),
    account(yg.code, 'mock_yg_admin', '沈岚', 'SUPER_ADMIN'),
    account(yg.code, 'mock_yg_eng01', '顾航', 'ENGINEER'),
    account(yg.code, 'mock_yg_eng02', '陆遥', 'ENGINEER'),
    account(yg.code, 'mock_yg_cust01', '方悦', 'CUSTOMER'),
    account(yg.code, 'mock_yg_cust02', '蒋禾', 'CUSTOMER'),
  ],
  models: [
    MOCK_XC_DATASET.equipmentModel,
    { code: 'MOCK-LX-320', name: '星轨 LX-320 扫描式光刻机', sortOrder: 320, enabled: true },
    {
      code: 'MOCK-LX-110',
      name: '星轨 LX-110 步进式光刻机（旧型）',
      sortOrder: 110,
      enabled: false,
    },
  ],
} as const;

export interface MockCatalogPlan {
  readonly createOrganizations: readonly string[];
  readonly createAccounts: readonly string[];
  readonly createModels: readonly string[];
  readonly existingOrganizationIds: Readonly<Record<string, number>>;
  readonly existingAccountIds: Readonly<Record<string, number>>;
  readonly existingModelIds: Readonly<Record<string, number>>;
}

function id(value: unknown): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new Error('S2-A 稳定键查询或写入未返回有效 ID');
  }
  return result;
}

function only(rows: readonly Row[], label: string): Row | undefined {
  if (rows.length > 1) {
    throw new Error(`${label} 有重复键或多个归属，拒绝装载`);
  }
  return rows[0];
}

function exactRole(value: unknown, role: Role): boolean {
  const items: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  return Array.isArray(items) && items.length === 1 && items[0] === role;
}

function hasConvergedRole(row: Row, spec: AccountSpec, cipher: FieldCipher): boolean {
  try {
    return (
      row.identity_hint === spec.role &&
      exactRole(row.access_group, spec.role) &&
      typeof row.meta_digest === 'string' &&
      exactRole(cipher.decrypt(row.meta_digest), spec.role)
    );
  } catch {
    throw new Error(`账号 ${spec.loginName} 角色密文无法核对，拒绝装载`);
  }
}

function verifyAccount(
  row: Row,
  spec: AccountSpec,
  companyId: number | undefined,
  member: Row | undefined,
  cipher: FieldCipher,
): AdminBindingCandidate | null {
  const assignedCompanyId =
    row.customer_organization_id == null ? null : id(row.customer_organization_id);
  const converged = hasConvergedRole(row, spec, cipher);
  const level = row.admin_level == null ? null : Number(row.admin_level);
  if (
    !companyId ||
    row.login_name !== spec.loginName ||
    row.account_uuid !== spec.accountUuid ||
    row.status !== 'ACTIVE' ||
    row.user_state !== 'ACTIVE' ||
    row.info_id == null ||
    !converged ||
    level !== spec.adminLevel ||
    assignedCompanyId !== (spec.role === 'ENGINEER' ? null : companyId) ||
    !member ||
    id(member.organization_id) !== companyId ||
    member.member_role !== spec.role ||
    member.status !== 'ACTIVE'
  ) {
    throw new Error(`账号 ${spec.loginName} 同键异主或等级、角色、可信公司事实漂移，拒绝装载`);
  }
  return spec.role === 'SUPER_ADMIN'
    ? {
        accountId: id(row.id),
        loginName: spec.loginName,
        adminLevel: level,
        accountStatus: 'ACTIVE',
        userState: 'ACTIVE',
        roleConverged: converged,
        role: spec.role,
        membershipRole: spec.role,
        membershipActive: true,
        customerOrganizationId: assignedCompanyId,
      }
    : null;
}

async function verifyCompanyBindings(
  executor: MockDataExecutor,
  existingOrganizationIds: Readonly<Record<string, number>>,
  admins: ReadonlyMap<string, AdminBindingCandidate>,
  suffix: string,
): Promise<void> {
  for (const spec of MOCK_S2_CATALOG.companies) {
    const companyId = existingOrganizationIds[spec.code];
    if (companyId === undefined) continue;
    // Same candidate definition as assembleAdminBindingFacts: ACTIVE and (level 2 OR SUPER_ADMIN membership).
    const candidate = only(
      await executor.query(
        `SELECT m.account_id, m.member_role, m.status, a.admin_level
         FROM organization_membership m JOIN base_user_account a ON a.id = m.account_id
        WHERE m.organization_id = ? AND m.status = 'ACTIVE'
          AND (a.admin_level = 2 OR m.member_role = 'SUPER_ADMIN')${suffix}`,
        [companyId],
      ),
      `${spec.code} 二级管理员绑定`,
    );
    const expected = admins.get(spec.code);
    if (
      (candidate === undefined) !== (expected === undefined) ||
      (candidate && expected && id(candidate.account_id) !== expected.accountId)
    ) {
      throw new Error(`公司 ${spec.code} 存在非本包管理员或重复绑定，拒绝装载`);
    }
    const binding = evaluateAdminBinding({
      organizationId: companyId,
      organizationCode: spec.code,
      companyStatus: spec.status,
      isManagedCompany: true,
      candidates: expected ? [expected] : [],
    });
    if (binding.status !== (expected ? 'BOUND' : 'UNCONFIGURED') || binding.accountDisabled) {
      throw new Error(`公司 ${spec.code} 的管理员绑定不符合正式规则，拒绝装载`);
    }
  }
}

/** Only SELECTs. Every stable-key, ownership and binding check precedes any INSERT. */
export async function readMockCatalogPlan(
  executor: MockDataExecutor,
  cipher: FieldCipher,
  lock: boolean,
): Promise<MockCatalogPlan> {
  const suffix = lock ? ' FOR UPDATE' : '';
  const existingOrganizationIds: Record<string, number> = {};
  const existingAccountIds: Record<string, number> = {};
  const existingModelIds: Record<string, number> = {};
  const admins = new Map<string, AdminBindingCandidate>();

  for (const spec of MOCK_S2_CATALOG.companies) {
    const row = only(
      await executor.query(
        `SELECT id, organization_code, name, kind, status, is_service_provider, is_managed_company
         FROM organization WHERE organization_code = ?${suffix}`,
        [spec.code],
      ),
      spec.code,
    );
    if (!row) continue;
    if (spec.code === xc.code && Number(row.is_managed_company) === 0) {
      throw new Error('旧版最小包，请使用新的隔离库；不转换、不覆盖原有 MOCK-XC');
    }
    if (
      row.organization_code !== spec.code ||
      row.name !== spec.name ||
      row.kind !== spec.kind ||
      row.status !== spec.status ||
      Number(row.is_managed_company) !== spec.managed ||
      Number(row.is_service_provider) !== spec.service
    ) {
      throw new Error(`公司 ${spec.code} 同键异主或受管、服务状态漂移，拒绝装载`);
    }
    existingOrganizationIds[spec.code] = id(row.id);
  }

  for (const spec of MOCK_S2_CATALOG.accounts) {
    const row = only(
      await executor.query(
        `SELECT a.id, a.login_name, a.account_uuid, a.identity_hint, a.admin_level, a.status,
              i.id AS info_id, i.user_state, i.customer_organization_id, i.access_group, i.meta_digest
         FROM base_user_account a LEFT JOIN base_user_info i ON i.account_id = a.id
        WHERE a.login_name = ? OR a.account_uuid = ? OR a.login_email = ?${suffix}`,
        [spec.loginName, spec.accountUuid, spec.loginEmail],
      ),
      spec.loginName,
    );
    if (!row) continue;
    const accountId = id(row.id);
    const member = only(
      await executor.query(
        `SELECT organization_id, member_role, status FROM organization_membership
        WHERE account_id = ? AND status = 'ACTIVE'${suffix}`,
        [accountId],
      ),
      spec.loginName,
    );
    const admin = verifyAccount(
      row,
      spec,
      existingOrganizationIds[spec.companyCode],
      member,
      cipher,
    );
    if (admin) admins.set(spec.companyCode, admin);
    existingAccountIds[spec.loginName] = accountId;
  }

  await verifyCompanyBindings(executor, existingOrganizationIds, admins, suffix);

  for (const spec of MOCK_S2_CATALOG.models) {
    const row = only(
      await executor.query(
        `SELECT id, model_code, model_name, enabled FROM equipment_model WHERE model_code = ?${suffix}`,
        [spec.code],
      ),
      spec.code,
    );
    if (!row) continue;
    if (
      row.model_code !== spec.code ||
      row.model_name !== spec.name ||
      Number(row.enabled) !== Number(spec.enabled)
    ) {
      throw new Error(`机型 ${spec.code} 同键异主或启用状态漂移，拒绝装载`);
    }
    existingModelIds[spec.code] = id(row.id);
  }

  return {
    createOrganizations: MOCK_S2_CATALOG.companies
      .filter((item) => !existingOrganizationIds[item.code])
      .map((item) => item.code),
    createAccounts: MOCK_S2_CATALOG.accounts
      .filter((item) => !existingAccountIds[item.loginName])
      .map((item) => item.loginName),
    createModels: MOCK_S2_CATALOG.models
      .filter((item) => !existingModelIds[item.code])
      .map((item) => item.code),
    existingOrganizationIds,
    existingAccountIds,
    existingModelIds,
  };
}

async function insertCompany(executor: MockDataExecutor, spec: CompanySpec): Promise<number> {
  const at = MOCK_DATA_CREATED_AT;
  return id(
    (
      await executor.execute(
        `INSERT INTO organization (organization_code, name, short_name, kind, status, is_service_provider, is_managed_company, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`,
        [spec.code, spec.name, spec.shortName, spec.kind, spec.service, spec.managed, at, at],
      )
    ).insertId,
  );
}

async function insertAccount(
  executor: MockDataExecutor,
  cipher: FieldCipher,
  spec: AccountSpec,
  companyId: number,
  companyName: string,
  hash: string,
): Promise<void> {
  const at = MOCK_DATA_CREATED_AT;
  const accountId = id(
    (
      await executor.execute(
        `INSERT INTO base_user_account (login_name, login_email, login_password, status, recent_login_history, identity_hint,
       admin_level, must_change_password, credential_version, account_uuid, created_at, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', '[]', ?, ?, 0, 0, ?, ?, ?)`,
        [
          spec.loginName,
          spec.loginEmail,
          hash,
          spec.role,
          spec.adminLevel,
          spec.accountUuid,
          at,
          at,
        ],
      )
    ).insertId,
  );
  const roles = JSON.stringify([spec.role]);
  const profileCompany = spec.role === 'ENGINEER' ? null : companyId;
  await executor.execute(
    `INSERT INTO base_user_info (account_id, nickname, real_name, customer_organization_id, company_name,
       access_group, meta_digest, user_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
    [
      accountId,
      spec.realName,
      spec.realName,
      profileCompany,
      profileCompany === null ? null : companyName,
      roles,
      cipher.encrypt(roles),
      at,
      at,
    ],
  );
  await executor.execute(
    `INSERT INTO organization_membership (organization_id, account_id, member_role, status, joined_at, created_at, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)`,
    [companyId, accountId, spec.role, at, at, at],
  );
}

async function insertModel(executor: MockDataExecutor, spec: ModelSpec): Promise<void> {
  const at = MOCK_DATA_CREATED_AT;
  await executor.execute(
    `INSERT INTO equipment_model (model_code, model_name, sort_order, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [spec.code, spec.name, spec.sortOrder, Number(spec.enabled), at, at],
  );
}

interface MockCatalogRunDeps {
  readonly mode: 'precheck' | 'write';
  readonly executor: MockDataExecutor;
  readonly cipher: FieldCipher;
  readonly assertTarget: () => Promise<unknown>;
  readonly inTransaction: (fn: (executor: MockDataExecutor) => Promise<void>) => Promise<void>;
  readonly hashForNewAccounts: () => string;
}

/** Catalog mode shares the CLI target guard and executor. It never calls file or audit ports. */
export async function runMockCatalog(deps: MockCatalogRunDeps): Promise<MockCatalogPlan> {
  await deps.assertTarget();
  const plan = await readMockCatalogPlan(deps.executor, deps.cipher, false);
  if (deps.mode === 'precheck') return plan;
  const hash = plan.createAccounts.length ? deps.hashForNewAccounts() : null;
  await deps.inTransaction(async (executor) => {
    const locked = await readMockCatalogPlan(executor, deps.cipher, true);
    if (JSON.stringify(plan) !== JSON.stringify(locked)) {
      throw new Error('加锁复核发现公司、账号或机型事实已变化，零写入，拒绝装载');
    }
    const orgIds = { ...locked.existingOrganizationIds };
    for (const spec of MOCK_S2_CATALOG.companies) {
      if (locked.createOrganizations.includes(spec.code)) {
        orgIds[spec.code] = await insertCompany(executor, spec);
      }
      for (const user of MOCK_S2_CATALOG.accounts) {
        if (user.companyCode === spec.code && locked.createAccounts.includes(user.loginName)) {
          if (hash === null) throw new Error('缺少账号装载密码');
          await insertAccount(executor, deps.cipher, user, id(orgIds[spec.code]), spec.name, hash);
        }
      }
    }
    for (const model of MOCK_S2_CATALOG.models) {
      if (locked.createModels.includes(model.code)) await insertModel(executor, model);
    }
  });
  return plan;
}
