// scripts/mock-data/mock-data-plan.ts
//
// 预检与写入共用的归属判定（decide）与受控写入（apply）。
// 规则：
// - 稳定键已存在且事实完全一致 → UNCHANGED（保持原样，不改密码、不改用户编辑）；
// - 稳定键已存在但任一事实漂移（角色/归属/校验和/绑定）→ 拒绝；
// - 业务链（stored_file + intake + repair_request）原子判定：要么全部存在且一致，
//   要么全部缺失，半成品/归属不明一律拒绝；
// - 写入顺序固定：组织 → 账号/资料/成员 → 型号 → 原件 → intake → 工单 → 双向绑定回填。

import type { FieldCipher } from '@src/infrastructure/field-encryption/field-encryption.cipher';

import {
  MOCK_DATA_CREATED_AT,
  computeMockOriginalFileBytesForDataset,
  getMockCustomerAccount,
  type MockDataDataset,
} from './mock-data-dataset';
import type { MockDataExecutor } from './mock-data-target';

const ACTIVE_MEMBERSHIP_STATUS = 'ACTIVE';

export interface MockAccountState {
  readonly id: number;
  readonly identityHint: string | null;
  readonly accountUuid: string | null;
  readonly status: string;
  readonly infoId: number | null;
  readonly customerOrganizationId: number | null;
  readonly accessGroup: readonly string[];
  readonly metaDigest: string | null;
  readonly membership: { readonly memberRole: string; readonly status: string } | null;
}

export interface MockDataState {
  readonly organization: {
    readonly id: number;
    readonly name: string;
    readonly shortName: string | null;
    readonly kind: string;
    readonly status: string;
    readonly isServiceProvider: number;
    readonly isManagedCompany: number;
  } | null;
  readonly accounts: ReadonlyMap<string, MockAccountState | null>;
  readonly equipmentModel: {
    readonly id: number;
    readonly name: string;
    readonly enabled: number;
  } | null;
  readonly storedFile: {
    readonly uploadedByAccountId: number;
    readonly ownerOrganizationId: number;
    readonly storageReference: string;
    readonly originalFilename: string;
    readonly mimeType: string;
    readonly byteSize: string;
    readonly checksumSha256: string;
    readonly status: string;
    readonly businessType: string;
    readonly businessId: string | null;
    readonly uploadContextId: string;
    readonly bindingStatus: string;
  } | null;
  readonly intake: {
    readonly id: number;
    readonly customerAccountId: number;
    readonly customerOrganizationId: number;
    readonly serviceOrganizationId: number;
    readonly equipmentModelId: number;
    readonly fileId: string | null;
    readonly analysisStatus: string;
    readonly analysisGeneration: number;
    readonly convertedRequestId: number | null;
    readonly deletedAt: string | null;
  } | null;
  readonly repair: {
    readonly id: number;
    readonly recordUuid: string | null;
    readonly intakeId: number | null;
    readonly customerAccountId: number;
    readonly customerOrganizationId: number | null;
    readonly serviceOrganizationId: number | null;
    readonly ownerOrganizationId: number | null;
    readonly equipmentModelId: number;
    readonly isAccepted: number;
    readonly acceptedByEngineerAccountId: number | null;
    readonly isHistorical: number;
    readonly deprecated: number;
    readonly deletedAt: string | null;
    readonly closureStatus: string | null;
  } | null;
}

export interface MockDataPlan {
  readonly createOrganization: boolean;
  readonly accountPlans: readonly { readonly loginName: string; readonly create: boolean }[];
  readonly createMembershipFor: readonly string[];
  readonly createEquipmentModel: boolean;
  readonly businessChain: 'CREATE' | 'UNCHANGED';
  readonly resolved: {
    readonly organizationId: number | null;
    readonly accountIds: Readonly<Record<string, number>>;
    readonly equipmentModelId: number | null;
  };
}

function withLock(lock: boolean): string {
  return lock ? ' FOR UPDATE' : '';
}

function requireSingleRow(
  rows: readonly Record<string, unknown>[],
  label: string,
): Record<string, unknown> | null {
  if (rows.length === 0) {
    return null;
  }
  if (rows.length !== 1) {
    throw new Error(`${label} 查询返回多行，数据状态异常`);
  }
  return rows[0];
}

function readNumber(row: Record<string, unknown>, key: string): number {
  return Number(row[key]);
}

function readString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') {
    throw new Error(`${key} 字段类型异常`);
  }
  return value;
}

function readNullableString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value !== 'string') {
    throw new Error(`${key} 字段类型异常`);
  }
  return value;
}

function parseAccessGroup(raw: unknown): readonly string[] {
  // mysql2 会把 JSON 列自动解析为 JS 数组；同时兼容驱动返回字符串的形态。
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (typeof raw !== 'string') {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.map((item) => String(item));
  } catch {
    return [];
  }
}

function decryptMetaDigestRoles(
  cipher: FieldCipher,
  metaDigest: string | null,
): readonly string[] | null {
  if (metaDigest === null) {
    return null;
  }
  let plain: string;
  try {
    plain = cipher.decrypt(metaDigest);
  } catch {
    throw new Error('meta_digest 解密失败：FIELD_ENCRYPTION_KEY/IV 与目标库数据不同源，拒绝装载');
  }
  return parseAccessGroup(plain);
}

/** 读取数据集稳定键对应的现行事实（只读 SELECT；写入阶段加 FOR UPDATE 锁）。 */
export async function readMockDataState(
  executor: MockDataExecutor,
  dataset: MockDataDataset,
  cipher: FieldCipher,
  options: { readonly lock: boolean },
): Promise<MockDataState> {
  const lock = withLock(options.lock);

  const orgRow = requireSingleRow(
    await executor.query(
      `SELECT id, organization_code, name, short_name, kind, status, is_service_provider, is_managed_company FROM organization WHERE organization_code = ? LIMIT 1${lock}`,
      [dataset.organization.code],
    ),
    'organization',
  );
  const organization = orgRow
    ? {
        id: readNumber(orgRow, 'id'),
        name: readString(orgRow, 'name'),
        shortName: readNullableString(orgRow, 'short_name'),
        kind: readString(orgRow, 'kind'),
        status: readString(orgRow, 'status'),
        isServiceProvider: readNumber(orgRow, 'is_service_provider'),
        isManagedCompany: readNumber(orgRow, 'is_managed_company'),
      }
    : null;

  const accounts = new Map<string, MockAccountState | null>();
  for (const spec of dataset.accounts) {
    const row = requireSingleRow(
      await executor.query(
        `SELECT a.id, a.login_name, a.identity_hint, a.account_uuid, a.status, i.id AS info_id, i.customer_organization_id, i.access_group, i.meta_digest FROM base_user_account a LEFT JOIN base_user_info i ON i.account_id = a.id WHERE a.login_name = ? LIMIT 1${lock}`,
        [spec.loginName],
      ),
      `base_user_account:${spec.loginName}`,
    );
    if (!row) {
      accounts.set(spec.loginName, null);
      continue;
    }
    const accountId = readNumber(row, 'id');
    const membershipRow = organization
      ? requireSingleRow(
          await executor.query(
            `SELECT member_role, status FROM organization_membership WHERE organization_id = ? AND account_id = ? ORDER BY id DESC LIMIT 1${lock}`,
            [organization.id, accountId],
          ),
          `organization_membership:${spec.loginName}`,
        )
      : null;
    accounts.set(spec.loginName, {
      id: accountId,
      identityHint: readNullableString(row, 'identity_hint'),
      accountUuid: readNullableString(row, 'account_uuid'),
      status: readString(row, 'status'),
      infoId:
        row['info_id'] === null || row['info_id'] === undefined ? null : readNumber(row, 'info_id'),
      customerOrganizationId:
        row['customer_organization_id'] === null || row['customer_organization_id'] === undefined
          ? null
          : readNumber(row, 'customer_organization_id'),
      accessGroup: parseAccessGroup(row['access_group']),
      metaDigest: readNullableString(row, 'meta_digest'),
      membership: membershipRow
        ? {
            memberRole: readString(membershipRow, 'member_role'),
            status: readString(membershipRow, 'status'),
          }
        : null,
    });
  }

  const modelRow = requireSingleRow(
    await executor.query(
      `SELECT id, model_code, model_name, enabled FROM equipment_model WHERE model_code = ? LIMIT 1${lock}`,
      [dataset.equipmentModel.code],
    ),
    'equipment_model',
  );
  const equipmentModel = modelRow
    ? {
        id: readNumber(modelRow, 'id'),
        name: readString(modelRow, 'model_name'),
        enabled: readNumber(modelRow, 'enabled'),
      }
    : null;

  const fileRow = requireSingleRow(
    await executor.query(
      `SELECT uploaded_by_account_id, owner_organization_id, storage_reference, original_filename, mime_type, byte_size, checksum_sha256, status, business_type, business_id, upload_context_id, binding_status FROM stored_file WHERE file_id = ? LIMIT 1${lock}`,
      [dataset.originalFile.fileId],
    ),
    'stored_file',
  );
  const storedFile = fileRow
    ? {
        uploadedByAccountId: readNumber(fileRow, 'uploaded_by_account_id'),
        ownerOrganizationId: readNumber(fileRow, 'owner_organization_id'),
        storageReference: readString(fileRow, 'storage_reference'),
        originalFilename: readString(fileRow, 'original_filename'),
        mimeType: readString(fileRow, 'mime_type'),
        byteSize: readString(fileRow, 'byte_size'),
        checksumSha256: readString(fileRow, 'checksum_sha256'),
        status: readString(fileRow, 'status'),
        businessType: readString(fileRow, 'business_type'),
        businessId: readNullableString(fileRow, 'business_id'),
        uploadContextId: readString(fileRow, 'upload_context_id'),
        bindingStatus: readString(fileRow, 'binding_status'),
      }
    : null;

  const intakeRow = requireSingleRow(
    await executor.query(
      `SELECT id, customer_account_id, customer_organization_id, service_organization_id, equipment_model_id, file_id, analysis_status, analysis_generation, converted_request_id, deleted_at FROM repair_request_intake WHERE record_uuid = ? LIMIT 1${lock}`,
      [dataset.repairRequest.intakeRecordUuid],
    ),
    'repair_request_intake',
  );
  const intake = intakeRow
    ? {
        id: readNumber(intakeRow, 'id'),
        customerAccountId: readNumber(intakeRow, 'customer_account_id'),
        customerOrganizationId: readNumber(intakeRow, 'customer_organization_id'),
        serviceOrganizationId: readNumber(intakeRow, 'service_organization_id'),
        equipmentModelId: readNumber(intakeRow, 'equipment_model_id'),
        fileId: readNullableString(intakeRow, 'file_id'),
        analysisStatus: readString(intakeRow, 'analysis_status'),
        analysisGeneration: readNumber(intakeRow, 'analysis_generation'),
        convertedRequestId:
          intakeRow['converted_request_id'] === null ||
          intakeRow['converted_request_id'] === undefined
            ? null
            : readNumber(intakeRow, 'converted_request_id'),
        deletedAt: readNullableString(intakeRow, 'deleted_at'),
      }
    : null;

  const repairRow = requireSingleRow(
    await executor.query(
      `SELECT id, record_uuid, intake_id, customer_account_id, customer_organization_id, service_organization_id, owner_organization_id, equipment_model_id, is_accepted, accepted_by_engineer_account_id, is_historical, deprecated, deleted_at, closure_status FROM repair_request WHERE request_no = ? LIMIT 1${lock}`,
      [dataset.repairRequest.requestNo],
    ),
    'repair_request',
  );
  const repair = repairRow
    ? {
        id: readNumber(repairRow, 'id'),
        recordUuid: readNullableString(repairRow, 'record_uuid'),
        intakeId:
          repairRow['intake_id'] === null || repairRow['intake_id'] === undefined
            ? null
            : readNumber(repairRow, 'intake_id'),
        customerAccountId: readNumber(repairRow, 'customer_account_id'),
        customerOrganizationId:
          repairRow['customer_organization_id'] === null ||
          repairRow['customer_organization_id'] === undefined
            ? null
            : readNumber(repairRow, 'customer_organization_id'),
        serviceOrganizationId:
          repairRow['service_organization_id'] === null ||
          repairRow['service_organization_id'] === undefined
            ? null
            : readNumber(repairRow, 'service_organization_id'),
        ownerOrganizationId:
          repairRow['owner_organization_id'] === null ||
          repairRow['owner_organization_id'] === undefined
            ? null
            : readNumber(repairRow, 'owner_organization_id'),
        equipmentModelId: readNumber(repairRow, 'equipment_model_id'),
        isAccepted: readNumber(repairRow, 'is_accepted'),
        acceptedByEngineerAccountId:
          repairRow['accepted_by_engineer_account_id'] === null ||
          repairRow['accepted_by_engineer_account_id'] === undefined
            ? null
            : readNumber(repairRow, 'accepted_by_engineer_account_id'),
        isHistorical: readNumber(repairRow, 'is_historical'),
        deprecated: readNumber(repairRow, 'deprecated'),
        deletedAt: readNullableString(repairRow, 'deleted_at'),
        closureStatus: readNullableString(repairRow, 'closure_status'),
      }
    : null;

  return { organization, accounts, equipmentModel, storedFile, intake, repair };
}

/** 预检与写入共用的归属判定：漂移即抛错，绝不静默接管。 */
export function decideMockDataPlan(
  state: MockDataState,
  dataset: MockDataDataset,
  cipher: FieldCipher,
): MockDataPlan {
  const customer = getMockCustomerAccount(dataset);
  const fileBytes = computeMockOriginalFileBytesForDataset(dataset);

  if (state.organization) {
    const org = state.organization;
    const drift =
      org.name !== dataset.organization.name ||
      org.shortName !== dataset.organization.shortName ||
      org.kind !== dataset.organization.kind ||
      org.status !== dataset.organization.status ||
      org.isServiceProvider !== 1 ||
      org.isManagedCompany !== 0;
    if (drift) {
      throw new Error(
        `组织编码 ${dataset.organization.code} 已存在但事实漂移（同键异主），拒绝接管`,
      );
    }
  }

  const accountIds: Record<string, number> = {};
  const organizationId = state.organization?.id ?? null;
  for (const spec of dataset.accounts) {
    const existing = state.accounts.get(spec.loginName) ?? null;
    if (!existing) {
      accountIds[spec.loginName] = -1;
      continue;
    }
    if (existing.identityHint !== spec.role) {
      throw new Error(
        `登录名 ${spec.loginName} 已存在但角色不符（${existing.identityHint ?? '<空>'} ≠ ${spec.role}），同键异主，拒绝`,
      );
    }
    if (existing.status !== 'ACTIVE') {
      throw new Error(`登录名 ${spec.loginName} 已存在但状态为 ${existing.status}，拒绝`);
    }
    if (existing.accountUuid !== spec.accountUuid) {
      throw new Error(
        `登录名 ${spec.loginName} 已存在但跨端标识漂移（account_uuid 不匹配派生值），拒绝`,
      );
    }
    if (existing.infoId === null) {
      throw new Error(`登录名 ${spec.loginName} 缺少 base_user_info 资料行，归属不完整，拒绝`);
    }
    if (!existing.accessGroup.includes(spec.role)) {
      throw new Error(`登录名 ${spec.loginName} 的 access_group 与角色不符，拒绝`);
    }
    const metaRoles = decryptMetaDigestRoles(cipher, existing.metaDigest);
    if (metaRoles === null || !metaRoles.includes(spec.role)) {
      throw new Error(
        `登录名 ${spec.loginName} 的 meta_digest 解密后与角色不符（配置或数据漂移），拒绝`,
      );
    }
    if (organizationId === null) {
      throw new Error(
        `登录名 ${spec.loginName} 存在但组织 ${dataset.organization.code} 缺失，归属不完整，拒绝`,
      );
    }
    if (spec.role === 'CUSTOMER') {
      if (existing.customerOrganizationId !== organizationId) {
        throw new Error(
          `客户 ${spec.loginName} 的可信公司归属漂移（customer_organization_id=${existing.customerOrganizationId ?? '<空>'} ≠ ${organizationId}），拒绝`,
        );
      }
    } else if (existing.customerOrganizationId !== null) {
      throw new Error(`工程师 ${spec.loginName} 不应具有 customer_organization_id，事实漂移，拒绝`);
    }
    if (!existing.membership) {
      throw new Error(
        `登录名 ${spec.loginName} 存在但在 ${dataset.organization.code} 无成员关系，归属漂移，拒绝`,
      );
    }
    if (
      existing.membership.status !== ACTIVE_MEMBERSHIP_STATUS ||
      existing.membership.memberRole !== spec.role
    ) {
      throw new Error(
        `登录名 ${spec.loginName} 的成员关系漂移（${existing.membership.memberRole}/${existing.membership.status}），拒绝`,
      );
    }
    accountIds[spec.loginName] = existing.id;
  }

  if (state.equipmentModel) {
    if (
      state.equipmentModel.name !== dataset.equipmentModel.name ||
      state.equipmentModel.enabled !== 1
    ) {
      throw new Error(
        `型号编码 ${dataset.equipmentModel.code} 已存在但事实漂移（名称或启用状态），拒绝接管`,
      );
    }
  }

  const chainPresent = [state.storedFile, state.intake, state.repair].map((item) => item !== null);
  const allPresent = chainPresent.every((present) => present);
  const allAbsent = chainPresent.every((present) => !present);
  if (!allPresent && !allAbsent) {
    throw new Error(
      '业务链（stored_file/intake/repair_request）处于半成品或归属不明状态，拒绝写入；请人工核对',
    );
  }
  if (allPresent) {
    const file = state.storedFile;
    const intake = state.intake;
    const repair = state.repair;
    if (!file || !intake || !repair) {
      throw new Error('业务链状态异常（判定与读取不一致），拒绝');
    }
    const customerState = state.accounts.get(customer.loginName) ?? null;
    const modelId = state.equipmentModel?.id ?? null;
    const orgId = organizationId;
    if (customerState === null || modelId === null || orgId === null) {
      throw new Error('业务链存在但其归属主体（组织/账号/型号）缺失，归属不明，拒绝');
    }
    if (
      file.uploadedByAccountId !== customerState.id ||
      file.ownerOrganizationId !== orgId ||
      file.storageReference !== dataset.originalFile.storageReference ||
      file.originalFilename !== dataset.originalFile.originalFilename ||
      file.mimeType !== dataset.originalFile.mimeType ||
      file.byteSize !== String(fileBytes.byteSize) ||
      file.checksumSha256 !== fileBytes.sha256 ||
      file.status !== 'VALID' ||
      file.businessType !== 'REPAIR_REQUEST' ||
      file.uploadContextId !== dataset.originalFile.uploadContextId ||
      file.bindingStatus !== 'BOUND' ||
      file.businessId !== String(intake.id)
    ) {
      throw new Error('报修原件登记事实漂移（字节数/校验和/绑定/归属不符），拒绝');
    }
    if (
      intake.customerAccountId !== customerState.id ||
      intake.customerOrganizationId !== orgId ||
      intake.serviceOrganizationId !== orgId ||
      intake.equipmentModelId !== modelId ||
      intake.fileId !== dataset.originalFile.fileId ||
      intake.analysisStatus !== 'WAITING' ||
      intake.analysisGeneration !== 0 ||
      intake.deletedAt !== null ||
      intake.convertedRequestId !== repair.id
    ) {
      throw new Error('报修 intake 事实漂移（关联/状态/绑定不符），拒绝');
    }
    if (
      repair.customerAccountId !== customerState.id ||
      repair.customerOrganizationId !== orgId ||
      repair.serviceOrganizationId !== orgId ||
      repair.ownerOrganizationId !== orgId ||
      repair.equipmentModelId !== modelId ||
      repair.intakeId !== intake.id ||
      repair.recordUuid !== dataset.repairRequest.repairRecordUuid ||
      repair.isAccepted !== 0 ||
      repair.acceptedByEngineerAccountId !== null ||
      repair.isHistorical !== 0 ||
      repair.deprecated !== 0 ||
      repair.deletedAt !== null ||
      repair.closureStatus !== 'OPEN'
    ) {
      throw new Error('工单事实漂移（状态/归属/关联不符），拒绝');
    }
  }

  return {
    createOrganization: state.organization === null,
    accountPlans: dataset.accounts.map((spec) => ({
      loginName: spec.loginName,
      create: (state.accounts.get(spec.loginName) ?? null) === null,
    })),
    createMembershipFor: dataset.accounts
      .filter((spec) => (state.accounts.get(spec.loginName) ?? null) === null)
      .map((spec) => spec.loginName),
    createEquipmentModel: state.equipmentModel === null,
    businessChain: allPresent ? 'UNCHANGED' : 'CREATE',
    resolved: {
      organizationId,
      accountIds,
      equipmentModelId: state.equipmentModel?.id ?? null,
    },
  };
}

export interface MockDataApplyResult {
  readonly created: {
    readonly organization: boolean;
    readonly accounts: readonly string[];
    readonly memberships: readonly string[];
    readonly equipmentModel: boolean;
    readonly businessChain: boolean;
  };
  readonly unchanged: {
    readonly organization: boolean;
    readonly accounts: readonly string[];
    readonly equipmentModel: boolean;
    readonly businessChain: boolean;
  };
  readonly ids: {
    readonly organizationId: number;
    readonly accountIds: Readonly<Record<string, number>>;
    readonly equipmentModelId: number;
    readonly fileId: string;
    readonly intakeId: number;
    readonly repairRequestId: number;
  };
}

function assertAffectedOne(result: { readonly affectedRows: number }, label: string): void {
  if (result.affectedRows !== 1) {
    throw new Error(
      `${label} 条件更新未命中恰 1 行（affected=${result.affectedRows}），已拒绝并回滚`,
    );
  }
}

/** 在调用方事务内执行受控写入；只创建缺失样例，绝不更新既有行。 */
export async function applyMockDataPlan(
  executor: MockDataExecutor,
  dataset: MockDataDataset,
  plan: MockDataPlan,
  deps: { readonly cipher: FieldCipher; readonly passwordHash: string | null },
): Promise<MockDataApplyResult> {
  const createdAt = MOCK_DATA_CREATED_AT;
  const fileBytes = computeMockOriginalFileBytesForDataset(dataset);
  const customer = getMockCustomerAccount(dataset);

  const createdAccounts: string[] = [];
  const createdMemberships: string[] = [];
  const accountIds: Record<string, number> = { ...plan.resolved.accountIds };

  let organizationId = plan.resolved.organizationId;
  if (plan.createOrganization) {
    const result = await executor.execute(
      `INSERT INTO organization
        (organization_code, name, short_name, contact_name, contact_phone, contact_email, address, remark,
         is_service_provider, is_managed_company, kind, status, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, 1, 0, ?, 'ACTIVE', ?, ?)`,
      [
        dataset.organization.code,
        dataset.organization.name,
        dataset.organization.shortName,
        dataset.organization.remark,
        dataset.organization.kind,
        createdAt,
        createdAt,
      ],
    );
    if (result.insertId === null) {
      throw new Error('组织写入未返回插入 ID，已回滚');
    }
    organizationId = result.insertId;
  }
  if (organizationId === null) {
    throw new Error('组织 ID 缺失，无法继续写入');
  }

  for (const spec of dataset.accounts) {
    const accountPlan = plan.accountPlans.find((item) => item.loginName === spec.loginName);
    if (!accountPlan) {
      throw new Error(`账号计划缺失：${spec.loginName}`);
    }
    if (!accountPlan.create) {
      continue;
    }
    if (deps.passwordHash === null) {
      throw new Error(`需要创建账号 ${spec.loginName}，但未提供装载密码`);
    }
    const insertAccount = await executor.execute(
      `INSERT INTO base_user_account
        (login_name, login_email, login_password, status, recent_login_history, identity_hint,
         admin_level, must_change_password, credential_version, account_uuid, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', '[]', ?, NULL, 0, 0, ?, ?, ?)`,
      [
        spec.loginName,
        spec.loginEmail,
        deps.passwordHash,
        spec.role,
        spec.accountUuid,
        createdAt,
        createdAt,
      ],
    );
    if (insertAccount.insertId === null) {
      throw new Error(`账号 ${spec.loginName} 写入未返回插入 ID，已回滚`);
    }
    accountIds[spec.loginName] = insertAccount.insertId;
    createdAccounts.push(spec.loginName);

    await executor.execute(
      `INSERT INTO base_user_info
        (account_id, nickname, real_name, customer_organization_id, company_name, access_group, meta_digest, user_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      [
        insertAccount.insertId,
        spec.nickname,
        spec.realName,
        spec.role === 'CUSTOMER' ? organizationId : null,
        spec.role === 'CUSTOMER' ? dataset.organization.name : null,
        JSON.stringify([spec.role]),
        deps.cipher.encrypt(JSON.stringify([spec.role])),
        createdAt,
        createdAt,
      ],
    );
  }

  for (const loginName of plan.createMembershipFor) {
    const accountId = accountIds[loginName];
    if (accountId === undefined || accountId < 0) {
      throw new Error(`成员关系写入缺少账号 ID：${loginName}`);
    }
    const spec = dataset.accounts.find((item) => item.loginName === loginName);
    if (!spec) {
      throw new Error(`成员关系写入缺少账号定义：${loginName}`);
    }
    await executor.execute(
      `INSERT INTO organization_membership
        (organization_id, account_id, member_role, status, joined_at, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      [organizationId, accountId, spec.role, createdAt, createdAt, createdAt],
    );
    createdMemberships.push(loginName);
  }

  let equipmentModelId = plan.resolved.equipmentModelId;
  if (plan.createEquipmentModel) {
    const result = await executor.execute(
      `INSERT INTO equipment_model
        (model_code, model_name, sort_order, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
      [
        dataset.equipmentModel.code,
        dataset.equipmentModel.name,
        dataset.equipmentModel.sortOrder,
        createdAt,
        createdAt,
      ],
    );
    if (result.insertId === null) {
      throw new Error('型号写入未返回插入 ID，已回滚');
    }
    equipmentModelId = result.insertId;
  }
  if (equipmentModelId === null) {
    throw new Error('型号 ID 缺失，无法继续写入');
  }

  if (plan.businessChain === 'UNCHANGED') {
    const existingIntake = await executor.query(
      'SELECT id FROM repair_request_intake WHERE record_uuid = ? LIMIT 1',
      [dataset.repairRequest.intakeRecordUuid],
    );
    const existingRepair = await executor.query(
      'SELECT id FROM repair_request WHERE request_no = ? LIMIT 1',
      [dataset.repairRequest.requestNo],
    );
    if (existingIntake.length !== 1 || existingRepair.length !== 1) {
      throw new Error('业务链计划为 UNCHANGED 但实际读取失败，状态异常');
    }
    const intakeRow0 = existingIntake[0];
    const repairRow0 = existingRepair[0];
    if (!intakeRow0 || !repairRow0) {
      throw new Error('业务链计划为 UNCHANGED 但实际读取失败，状态异常');
    }
    const intakeId = readNumber(intakeRow0, 'id');
    const repairId = readNumber(repairRow0, 'id');
    return {
      created: {
        organization: plan.createOrganization,
        accounts: createdAccounts,
        memberships: createdMemberships,
        equipmentModel: plan.createEquipmentModel,
        businessChain: false,
      },
      unchanged: {
        organization: !plan.createOrganization,
        accounts: dataset.accounts
          .filter(
            (spec) => !plan.accountPlans.find((item) => item.loginName === spec.loginName)?.create,
          )
          .map((spec) => spec.loginName),
        equipmentModel: !plan.createEquipmentModel,
        businessChain: true,
      },
      ids: {
        organizationId,
        accountIds,
        equipmentModelId,
        fileId: dataset.originalFile.fileId,
        intakeId,
        repairRequestId: repairId,
      },
    };
  }

  const customerAccountId = accountIds[customer.loginName];
  if (customerAccountId === undefined || customerAccountId < 0) {
    throw new Error('报修提交人账号 ID 缺失，无法写入业务链');
  }

  await executor.execute(
    `INSERT INTO stored_file
      (file_id, uploaded_by_account_id, owner_organization_id, storage_reference, original_filename,
       mime_type, byte_size, checksum_sha256, status, business_type, business_id, upload_context_id,
       binding_status, created_at, verified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VALID', 'REPAIR_REQUEST', NULL, ?, 'TEMPORARY', ?, ?)`,
    [
      dataset.originalFile.fileId,
      customerAccountId,
      organizationId,
      dataset.originalFile.storageReference,
      dataset.originalFile.originalFilename,
      dataset.originalFile.mimeType,
      String(fileBytes.byteSize),
      fileBytes.sha256,
      dataset.originalFile.uploadContextId,
      createdAt,
      createdAt,
    ],
  );

  const intakeInsert = await executor.execute(
    `INSERT INTO repair_request_intake
      (record_uuid, customer_account_id, customer_organization_id, service_organization_id,
       equipment_model_id, error_code, fault_description, file_id, analysis_status,
       analysis_generation, converted_request_id, deleted_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'WAITING', 0, NULL, NULL, ?)`,
    [
      dataset.repairRequest.intakeRecordUuid,
      customerAccountId,
      organizationId,
      organizationId,
      equipmentModelId,
      dataset.repairRequest.errorCode,
      dataset.repairRequest.faultDescription,
      dataset.originalFile.fileId,
      createdAt,
    ],
  );
  if (intakeInsert.insertId === null) {
    throw new Error('intake 写入未返回插入 ID，已回滚');
  }

  const repairInsert = await executor.execute(
    `INSERT INTO repair_request
      (request_no, record_uuid, intake_id, customer_organization_id, service_organization_id,
       owner_organization_id, closure_status, closed_at, closure_reason, is_historical,
       current_revision_no, customer_account_id, equipment_model_id, error_code, fault_description,
       content_md, created_at, is_accepted, accepted_by_engineer_account_id, accepted_at,
       handling_result, handling_status, handling_recorded_at, handling_recorded_by_account_id,
       handling_ended_at, maintenance_date, maintenance_engineer_name_snapshot, reset_result,
       supplementary_note, maintenance_attachment_file_id, maintenance_version_no, deprecated, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 'OPEN', NULL, NULL, 0, 0, ?, ?, ?, ?, ?, ?, 0, NULL, NULL,
             NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, NULL)`,
    [
      dataset.repairRequest.requestNo,
      dataset.repairRequest.repairRecordUuid,
      intakeInsert.insertId,
      organizationId,
      organizationId,
      organizationId,
      customerAccountId,
      equipmentModelId,
      dataset.repairRequest.errorCode,
      dataset.repairRequest.faultDescription,
      dataset.repairRequest.contentMd,
      createdAt,
    ],
  );
  if (repairInsert.insertId === null) {
    throw new Error('工单写入未返回插入 ID，已回滚');
  }

  assertAffectedOne(
    await executor.execute(
      'UPDATE repair_request_intake SET converted_request_id = ? WHERE id = ? AND converted_request_id IS NULL',
      [repairInsert.insertId, intakeInsert.insertId],
    ),
    'intake.converted_request_id 回填',
  );
  assertAffectedOne(
    await executor.execute(
      "UPDATE stored_file SET binding_status = 'BOUND', business_id = ? WHERE file_id = ? AND binding_status = 'TEMPORARY' AND business_id IS NULL",
      [String(intakeInsert.insertId), dataset.originalFile.fileId],
    ),
    'stored_file 绑定推进',
  );

  return {
    created: {
      organization: plan.createOrganization,
      accounts: createdAccounts,
      memberships: createdMemberships,
      equipmentModel: plan.createEquipmentModel,
      businessChain: true,
    },
    unchanged: {
      organization: !plan.createOrganization,
      accounts: dataset.accounts
        .filter(
          (spec) => !plan.accountPlans.find((item) => item.loginName === spec.loginName)?.create,
        )
        .map((spec) => spec.loginName),
      equipmentModel: !plan.createEquipmentModel,
      businessChain: false,
    },
    ids: {
      organizationId,
      accountIds,
      equipmentModelId,
      fileId: dataset.originalFile.fileId,
      intakeId: intakeInsert.insertId,
      repairRequestId: repairInsert.insertId,
    },
  };
}
