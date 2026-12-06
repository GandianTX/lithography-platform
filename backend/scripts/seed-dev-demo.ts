// scripts/seed-dev-demo.ts
/**
 * 开发联调演示样例（显式启用，默认关闭）。
 *
 * 用途：让本地开发者在正常启动的前后端上登录后，能看到有数据的列表、详情与
 * 管理页，而不是空表或失败态。本脚本只补齐**既有种子未覆盖的样例缺口**，
 * 不替代 V13 部署流程（`database:deploy --mode=init --environment=development`），
 * 也不改动任何已接受的基线迁移。
 *
 * 覆盖缺口：
 * 1. 客户账号的公司归属（`base_user_info.customer_organization_id`）：
 *    缺失时客户侧报修查询会被后端按权限规则拒绝（FORBIDDEN）。
 * 2. 维修服务公司（`organization.is_service_provider = 1`）：客户报修的可选服务方。
 * 3. 工程师注册审批样例（`engineer_registration_application`）。
 * 4. 关键操作记录样例（`management_audit_event`）。
 * 5. 归属待核实资料样例（`reference_document.ownership_status = 'PENDING'`）。
 *
 * 幂等：以稳定键（登录名 / 固定主键 / event_id）判定，已存在则跳过；
 * 不覆盖用户已修改的真实记录，不清库，不删除既有数据。
 *
 * 使用方式（显式 opt-in，不写入仓库任何密码）：
 *   SEED_DOTENV=<仓库外环境文件> npm run seed:dev-demo
 * 生产环境拒绝执行；库名不含 test/dev/local/drill 时需额外显式确认。
 */
import 'reflect-metadata';
import 'tsconfig-paths/register';

import { hashPasswordWithTimestamp } from '@core/account/policy/password-hashing.policy';
import * as CryptoJS from 'crypto-js';
import * as dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DataSource, type DataSourceOptions, type EntityManager } from 'typeorm';

import { ensureBusinessSamples } from './seed-dev-demo.business';

type MysqlDataSourceOptions = Extract<DataSourceOptions, { type: 'mysql' | 'mariadb' }>;

interface MysqlConnectionConfig {
  type: 'mysql';
  host: string;
  port: number;
  username?: string;
  password?: string;
  database?: string;
  timezone?: string;
  charset?: string;
  extra?: Record<string, unknown>;
}

/** 演示样例使用的固定主键区间（与既有 Mock Seed 的 900000-999999 不冲突的独立段）。 */
const DEMO_SERVICE_ORGANIZATION_ID = 910004;
const DEMO_SERVICE_ORGANIZATION_CODE = 'DEMO_SERVICE_PROVIDER';
const DEMO_CUSTOMER_ORGANIZATION_CODE = 'CLIENT_DEFAULT';
const DEMO_REGISTRATION_IDS = [930001, 930002, 930003];
const DEMO_AUDIT_EVENT_IDS = [
  '9d0e0001-0000-4000-8000-000000000001',
  '9d0e0001-0000-4000-8000-000000000002',
  '9d0e0001-0000-4000-8000-000000000003',
  '9d0e0001-0000-4000-8000-000000000004',
];
const DEMO_REFERENCE_DOCUMENT_IDS = [970900, 970901, 970902];
const FIXED_CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

function getScriptEnv(key: string): string | undefined {
  // eslint-disable-next-line local-architecture/no-runtime-config-outside-wiring
  return process.env[key];
}

function loadScriptEnv(): void {
  const configuredEnvFile = getScriptEnv('SEED_DOTENV');
  const candidates = [
    configuredEnvFile ? path.resolve(process.cwd(), configuredEnvFile) : null,
    path.resolve(process.cwd(), 'env/.env.e2e'),
    path.resolve(process.cwd(), 'env/.env.development'),
  ].filter((item): item is string => item !== null);
  const envFile = candidates.find((candidate) => fs.existsSync(candidate));

  if (!envFile) {
    process.stdout.write('未找到环境文件，使用当前进程环境变量\n');
    return;
  }

  dotenv.config({ path: envFile, quiet: true });
  process.stdout.write(`已加载环境文件: ${envFile}\n`);
}

function ensureSafeTarget(databaseName: string): void {
  if (getScriptEnv('NODE_ENV') === 'production') {
    throw new Error('开发演示样例禁止在 production 环境执行');
  }

  const lower = databaseName.toLowerCase();
  const looksSafe = ['test', 'drill', 'dev', 'local'].some((keyword) => lower.includes(keyword));
  if (!looksSafe && getScriptEnv('SEED_ALLOW_NON_TEST_DB') !== 'true') {
    throw new Error(
      `数据库名 ${databaseName} 未包含 test/drill/dev/local，已拒绝执行；确认安全后设置 SEED_ALLOW_NON_TEST_DB=true`,
    );
  }
}

function readConfig(): MysqlConnectionConfig {
  return {
    type: 'mysql',
    host: getScriptEnv('DB_HOST') ?? 'localhost',
    port: Number(getScriptEnv('DB_PORT') ?? '3306'),
    username: getScriptEnv('DB_USER'),
    password: getScriptEnv('DB_PASS'),
    database: getScriptEnv('DB_NAME'),
    timezone: getScriptEnv('DB_TIMEZONE') ?? '+08:00',
    charset: 'utf8mb4',
    extra: { connectionLimit: 5 },
  };
}

function buildDataSourceOptions(config: MysqlConnectionConfig): MysqlDataSourceOptions {
  if (!config.username || !config.database) {
    throw new Error('数据库配置不完整，至少需要 DB_USER 和 DB_NAME');
  }

  return {
    type: 'mysql',
    host: config.host,
    port: config.port,
    username: config.username,
    password: config.password,
    database: config.database,
    timezone: config.timezone,
    charset: config.charset,
    extra: config.extra,
    entities: [],
    logging: false,
    synchronize: false,
    migrationsRun: false,
  };
}

async function findAccountIdByLoginName(
  manager: EntityManager,
  loginName: string,
): Promise<number | null> {
  const rows: unknown = await manager.query(
    `SELECT id FROM base_user_account WHERE login_name = ? LIMIT 1`,
    [loginName],
  );
  const list = rows as Array<Record<string, unknown>>;
  if (list.length === 0) return null;
  return Number(list[0].id);
}

/** 客户账号的公司归属：缺失时补齐，已存在且一致则跳过，绝不覆盖为其他组织。 */
async function ensureCustomerOrganization(
  manager: EntityManager,
  customerOrganizationId: number,
): Promise<number> {
  const rows: unknown = await manager.query(
    `SELECT id, account_id FROM base_user_info
     WHERE customer_organization_id IS NULL
       AND JSON_CONTAINS(access_group, '"CUSTOMER"')
     LIMIT 200`,
  );
  const list = rows as Array<Record<string, unknown>>;
  let updated = 0;

  for (const row of list) {
    const userInfoId = Number(row.id);
    const accountId = Number(row.account_id);
    const accountRows: unknown = await manager.query(
      `SELECT id FROM base_user_account WHERE id = ? LIMIT 1`,
      [accountId],
    );
    const accounts = accountRows as Array<Record<string, unknown>>;
    if (accounts.length === 0) continue;

    await manager.query(
      `UPDATE base_user_info SET customer_organization_id = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND customer_organization_id IS NULL`,
      [customerOrganizationId, userInfoId],
    );
    updated += 1;
  }

  return updated;
}

/** 维修服务公司：显式开发样例公司（可被客户报修流程检索）。 */
async function ensureServiceOrganization(manager: EntityManager): Promise<number> {
  const byCode: unknown = await manager.query(
    `SELECT id, kind, status, is_service_provider FROM organization WHERE organization_code = ? LIMIT 1`,
    [DEMO_SERVICE_ORGANIZATION_CODE],
  );
  const codeRows = byCode as Array<Record<string, unknown>>;
  if (codeRows.length > 0) {
    const existingId = Number(codeRows[0].id);
    await manager.query(
      `UPDATE organization SET is_service_provider = 1, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
      [existingId],
    );
    return existingId;
  }

  const byId: unknown = await manager.query(`SELECT id FROM organization WHERE id = ? LIMIT 1`, [
    DEMO_SERVICE_ORGANIZATION_ID,
  ]);
  const idRows = byId as Array<Record<string, unknown>>;
  if (idRows.length > 0) {
    throw new Error(`固定主键 ${DEMO_SERVICE_ORGANIZATION_ID} 已被其他组织占用，拒绝覆盖`);
  }

  await manager.query(
    `INSERT INTO organization
       (id, organization_code, name, kind, status, created_at, updated_at, is_service_provider, is_managed_company)
     VALUES (?, ?, ?, 'CLIENT', 'ACTIVE', ?, ?, 1, 0)`,
    [
      DEMO_SERVICE_ORGANIZATION_ID,
      DEMO_SERVICE_ORGANIZATION_CODE,
      '演示维修服务公司',
      FIXED_CREATED_AT,
      FIXED_CREATED_AT,
    ],
  );
  return DEMO_SERVICE_ORGANIZATION_ID;
}

/** 工程师注册审批样例：两条待审核、一条已通过。 */
async function ensureRegistrationSamples(
  manager: EntityManager,
  serviceOrganizationId: number,
): Promise<number> {
  const samples = [
    {
      id: DEMO_REGISTRATION_IDS[0],
      loginName: 'demo_engineer_pending',
      note: '申请加入演示维修服务公司，负责光刻机日常维护与故障处理。',
      status: 'PENDING',
      reviewedBy: null,
      reviewedAt: null,
      reviewComment: null,
    },
    {
      id: DEMO_REGISTRATION_IDS[1],
      loginName: 'demo_engineer_pending2',
      note: '申请加入演示维修服务公司，具备 3 年 EUV 设备维护经验。',
      status: 'PENDING',
      reviewedBy: null,
      reviewedAt: null,
      reviewComment: null,
    },
    {
      id: DEMO_REGISTRATION_IDS[2],
      loginName: 'demo_engineer_approved',
      note: '申请加入演示维修服务公司，资质材料已通过审核。',
      status: 'APPROVED',
      reviewedBy: 'mock_super_admin',
      reviewedAt: FIXED_CREATED_AT,
      reviewComment: '资质审核通过，已开通工程师权限。',
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const accountId = await findAccountIdByLoginName(manager, sample.loginName);
    if (accountId === null) continue;

    const existing: unknown = await manager.query(
      `SELECT id, status FROM engineer_registration_application WHERE account_id = ? LIMIT 1`,
      [accountId],
    );
    const rows = existing as Array<Record<string, unknown>>;
    if (rows.length > 0) continue;

    await manager.query(
      `INSERT INTO engineer_registration_application
         (id, account_id, organization_id, status, application_note, submitted_at,
          reviewed_by_account_id, reviewed_at, review_comment, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sample.id,
        accountId,
        serviceOrganizationId,
        sample.status,
        sample.note,
        FIXED_CREATED_AT,
        sample.reviewedBy === null
          ? null
          : await findAccountIdByLoginName(manager, sample.reviewedBy),
        sample.reviewedAt,
        sample.reviewComment,
        FIXED_CREATED_AT,
        FIXED_CREATED_AT,
      ],
    );
    created += 1;
  }
  return created;
}

/** 关键操作记录样例：固定 event_id 保证幂等。 */
async function ensureAuditEventSamples(manager: EntityManager): Promise<number> {
  const adminAccountId = await findAccountIdByLoginName(manager, 'mock_super_admin');
  if (adminAccountId === null) return 0;

  const samples = [
    {
      eventId: DEMO_AUDIT_EVENT_IDS[0],
      operation: 'CORRECT_DOCUMENT_OWNERSHIP',
      targetType: 'REFERENCE_DOCUMENT',
      targetId: String(DEMO_REFERENCE_DOCUMENT_IDS[0]),
      result: 'SUCCEEDED',
      detail: '更正《ASML PAS 5500 光刻机日常点检要点》的上传者与公司归属。',
      createdAt: new Date('2026-01-05T02:10:00.000Z'),
    },
    {
      eventId: DEMO_AUDIT_EVENT_IDS[1],
      operation: 'ADMIN_DELETE_DOCUMENT',
      targetType: 'REFERENCE_DOCUMENT',
      targetId: String(DEMO_REFERENCE_DOCUMENT_IDS[1]),
      result: 'SUCCEEDED',
      detail: '删除版本过期的《光刻机真空系统异常处置参考》正式资料。',
      createdAt: new Date('2026-01-06T03:20:00.000Z'),
    },
    {
      eventId: DEMO_AUDIT_EVENT_IDS[2],
      operation: 'RESTORE_LOCAL_BUSINESS',
      targetType: 'LOCAL_BACKUP',
      targetId: 'demo-backup-2026-01-07',
      result: 'FAILED',
      detail: '恢复本机业务失败：备份包校验未通过，已保留失败记录。',
      createdAt: new Date('2026-01-07T06:40:00.000Z'),
    },
    {
      eventId: DEMO_AUDIT_EVENT_IDS[3],
      operation: 'CORRECT_DOCUMENT_OWNERSHIP',
      targetType: 'REFERENCE_DOCUMENT',
      targetId: String(DEMO_REFERENCE_DOCUMENT_IDS[2]),
      result: 'DENIED',
      detail: '更正归属被拒绝：操作者不具备该资料的管理权限。',
      createdAt: new Date('2026-01-08T07:05:00.000Z'),
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const existing: unknown = await manager.query(
      `SELECT event_id FROM management_audit_event WHERE event_id = ? LIMIT 1`,
      [sample.eventId],
    );
    if ((existing as unknown[]).length > 0) continue;

    await manager.query(
      `INSERT INTO management_audit_event
         (event_id, actor_account_id, actor_admin_level, organization_id, operation,
          target_type, target_id, result, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sample.eventId,
        adminAccountId,
        1,
        null,
        sample.operation,
        sample.targetType,
        sample.targetId,
        sample.result,
        sample.detail,
        sample.createdAt,
      ],
    );
    created += 1;
  }
  return created;
}

/** 归属待核实资料样例：ownership_status = PENDING。 */
async function ensureOwnershipPendingDocuments(
  manager: EntityManager,
  customerOrganizationId: number,
): Promise<number> {
  const authorAccountId = await findAccountIdByLoginName(manager, 'mock_engineer_chen');
  if (authorAccountId === null) return 0;

  const samples = [
    {
      id: DEMO_REFERENCE_DOCUMENT_IDS[0],
      title: 'ASML PAS 5500 光刻机日常点检要点（归属待核实）',
      description:
        '演示样例：设备日常点检流程与判定标准，来源为工程师提交但公司归属尚未确认，管理员需在「归属待核实」页确认归属。',
      fileName: 'pas5500-daily-check-ownership-pending.txt',
    },
    {
      id: DEMO_REFERENCE_DOCUMENT_IDS[1],
      title: '光刻机真空系统异常处置参考（归属待核实）',
      description:
        '演示样例：真空系统异常的分级处置建议，来源为历史维修记录归档，归属需要人工核实。',
      fileName: 'vacuum-system-troubleshooting-ownership-pending.txt',
    },
    {
      id: DEMO_REFERENCE_DOCUMENT_IDS[2],
      title: '光刻机曝光剂量调试记录模板（归属待核实）',
      description: '演示样例：曝光剂量调试记录的归档模板，归属待核实。',
      fileName: 'exposure-dose-tuning-template-ownership-pending.txt',
    },
  ];

  let created = 0;
  for (const sample of samples) {
    const existing: unknown = await manager.query(
      `SELECT id, owner_organization_id FROM reference_document WHERE id = ? LIMIT 1`,
      [sample.id],
    );
    const existingRows = existing as Array<Record<string, unknown>>;
    if (existingRows.length > 0) {
      // 归属组织缺失时补齐，使管理端能按本公司范围打开该资料（不改动标题与正文）。
      if (Number(existingRows[0].owner_organization_id) !== customerOrganizationId) {
        await manager.query(
          `UPDATE reference_document SET owner_organization_id = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
          [customerOrganizationId, sample.id],
        );
      }
      continue;
    }

    await manager.query(
      `INSERT INTO reference_document
         (id, title, document_type, description, original_filename, mime_type, content_text,
          storage_backend, storage_reference, created_by_account_id, owner_organization_id,
          ingest_method, updated_by_account_id, extension_json, schema_version, deprecated,
          publication_status, ownership_status, current_revision_no, source_kind, record_uuid,
          created_at, updated_at)
       VALUES (?, ?, 'MAINTENANCE_RECORD', ?, ?, 'text/plain', ?, 'LOCAL_OBJECT', ?, ?, ?,
               'ADMIN_DIRECT', ?, JSON_OBJECT('demoSample', TRUE), 1, 0,
               'ONLINE', 'PENDING', 0, 'MATERIAL', ?,
               ?, ?)`,
      [
        sample.id,
        sample.title,
        sample.description,
        sample.fileName,
        `${sample.description}\n`,
        `demo/reference-documents/${sample.fileName}`,
        authorAccountId,
        customerOrganizationId,
        authorAccountId,
        `demo-${sample.id}`,
        FIXED_CREATED_AT,
        FIXED_CREATED_AT,
      ],
    );
    created += 1;
  }
  return created;
}

/**
 * 字段加密编解码器：与 API 运行期同一组 FIELD_ENCRYPTION_KEY / FIELD_ENCRYPTION_IV。
 * 账号角色摘要（`base_user_info.meta_digest`）必须用同一加密口径写入，
 * 否则管理侧读取账号列表会因「三源角色不收敛」整体失败关闭。
 */
function buildFieldEncryptionCodec(): { encrypt: (plain: string) => string } {
  const keyText = getScriptEnv('FIELD_ENCRYPTION_KEY');
  const ivText = getScriptEnv('FIELD_ENCRYPTION_IV');
  if (!keyText || keyText.length < 16 || !ivText || ivText.length < 16) {
    throw new Error(
      'FIELD_ENCRYPTION_KEY 和 FIELD_ENCRYPTION_IV 均需至少 16 个字符，且必须与 API 使用的配置一致',
    );
  }
  const key = CryptoJS.lib.WordArray.create(CryptoJS.enc.Utf8.parse(keyText).words, 16);
  const iv = CryptoJS.lib.WordArray.create(CryptoJS.enc.Utf8.parse(ivText).words, 16);
  const options = { iv, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 };
  return {
    encrypt: (plain) => CryptoJS.AES.encrypt(plain, key, options).toString(),
  };
}

/**
 * 演示工程师账号：供「注册审批」页与受限会话页使用。
 * 密码只来自环境变量或运行时随机生成并打印，不写入仓库、不落库明文。
 */
async function ensureDemoEngineerAccounts(
  manager: EntityManager,
  password: string,
  encrypt: (plain: string) => string,
  resetPassword: boolean,
): Promise<number> {
  const samples = [
    { loginName: 'demo_engineer_pending', nickname: '演示待审工程师', status: 'PENDING' as const },
    {
      loginName: 'demo_engineer_pending2',
      nickname: '演示待审工程师二',
      status: 'PENDING' as const,
    },
    { loginName: 'demo_engineer_approved', nickname: '演示已审工程师', status: 'ACTIVE' as const },
  ];

  let created = 0;
  for (const sample of samples) {
    const existingId = await findAccountIdByLoginName(manager, sample.loginName);
    if (existingId !== null) {
      // 补齐缺失的角色三源（身份提示 / 资料访问组 / 加密摘要），不改写已有角色事实。
      await manager.query(
        `UPDATE base_user_account SET identity_hint = 'ENGINEER' WHERE id = ? AND (identity_hint IS NULL OR identity_hint = '')`,
        [existingId],
      );
      await manager.query(
        `UPDATE base_user_info
         SET access_group = JSON_ARRAY('ENGINEER'), meta_digest = ?
         WHERE account_id = ? AND (meta_digest IS NULL OR meta_digest = '')`,
        [encrypt(JSON.stringify(['ENGINEER'])), existingId],
      );
      // 显式提供了密码时，重置演示账号密码（盐取库中 created_at，与登录校验同源）。
      if (resetPassword) {
        const rows: unknown = await manager.query(
          `SELECT created_at FROM base_user_account WHERE id = ? LIMIT 1`,
          [existingId],
        );
        const list = rows as Array<Record<string, unknown>>;
        const createdAt = list.length > 0 ? new Date(String(list[0].created_at)) : FIXED_CREATED_AT;
        await manager.query(
          `UPDATE base_user_account SET login_password = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
          [hashPasswordWithTimestamp(password, createdAt), existingId],
        );
      }
      continue;
    }

    const accountId = await nextAccountId(manager);
    const passwordHash = hashPasswordWithTimestamp(password, FIXED_CREATED_AT);
    const accountUuid = randomUUID();

    await manager.query(
      `INSERT INTO base_user_account
         (id, login_name, login_email, login_password, status, created_at, updated_at,
          admin_level, must_change_password, credential_version, account_uuid, identity_hint)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, 'ENGINEER')`,
      [
        accountId,
        sample.loginName,
        `${sample.loginName}@demo.local`,
        passwordHash,
        sample.status,
        FIXED_CREATED_AT,
        FIXED_CREATED_AT,
        accountUuid,
      ],
    );

    await manager.query(
      `INSERT INTO base_user_info
         (id, account_id, nickname, access_group, meta_digest, user_state, created_at, updated_at, email)
       VALUES (?, ?, ?, JSON_ARRAY('ENGINEER'), ?, ?, ?, ?, ?)`,
      [
        accountId,
        accountId,
        sample.nickname,
        encrypt(JSON.stringify(['ENGINEER'])),
        sample.status === 'ACTIVE' ? 'ACTIVE' : 'PENDING',
        FIXED_CREATED_AT,
        FIXED_CREATED_AT,
        `${sample.loginName}@demo.local`,
      ],
    );

    created += 1;
  }
  return created;
}

/** 演示账号主键：使用独立高位区间，避免与既有 Mock 区间（900000-999999）冲突。 */
async function nextAccountId(manager: EntityManager): Promise<number> {
  const rows: unknown = await manager.query(
    `SELECT id FROM base_user_account WHERE id >= 960000 ORDER BY id DESC LIMIT 1`,
  );
  const list = rows as Array<Record<string, unknown>>;
  const current = list.length > 0 ? Number(list[0].id) : 959999;
  return current + 1;
}

/**
 * 演示工程师的组织成员关系：
 * 只有「已通过审批」的演示账号才具备工程师成员身份（可正常接单与处理维修记录）；
 * 待审账号不写成员关系，保持「审批中」受限会话语义。
 */
async function ensureDemoEngineerMemberships(manager: EntityManager): Promise<number> {
  const accountId = await findAccountIdByLoginName(manager, 'demo_engineer_approved');
  if (accountId === null) return 0;

  // 成员组织必须与申请目标组织一致（资格生效口径：账号恰有一个有效 ENGINEER 成员组织，
  // 且该组织就是申请目标组织），否则会落到「已批准但资格未生效」。
  const applicationRows: unknown = await manager.query(
    `SELECT organization_id FROM engineer_registration_application
     WHERE account_id = ? AND status = 'APPROVED'
     ORDER BY id DESC LIMIT 1`,
    [accountId],
  );
  const applications = applicationRows as Array<Record<string, unknown>>;
  if (applications.length === 0) return 0;
  const targetOrganizationId = Number(applications[0].organization_id);

  const existing: unknown = await manager.query(
    `SELECT id, organization_id FROM organization_membership WHERE account_id = ? LIMIT 1`,
    [accountId],
  );
  const memberships = existing as Array<Record<string, unknown>>;
  if (memberships.length > 0) {
    if (Number(memberships[0].organization_id) === targetOrganizationId) return 0;
    await manager.query(
      `UPDATE organization_membership
       SET organization_id = ?, member_role = 'ENGINEER', status = 'ACTIVE', left_at = NULL,
           updated_at = CURRENT_TIMESTAMP(3)
       WHERE id = ?`,
      [targetOrganizationId, Number(memberships[0].id)],
    );
    return 1;
  }

  await manager.query(
    `INSERT INTO organization_membership
       (organization_id, account_id, member_role, status, joined_at, created_at, updated_at)
     VALUES (?, ?, 'ENGINEER', 'ACTIVE', ?, ?, ?)`,
    [targetOrganizationId, accountId, FIXED_CREATED_AT, FIXED_CREATED_AT, FIXED_CREATED_AT],
  );
  return 1;
}

async function run(): Promise<void> {
  loadScriptEnv();
  const config = readConfig();
  if (!config.database) {
    throw new Error('缺少 DB_NAME，拒绝执行');
  }
  ensureSafeTarget(config.database);

  const demoAccountPassword = getScriptEnv('DEV_DEMO_ACCOUNT_PASSWORD') ?? `Dev-${randomUUID()}`;
  const passwordProvided = Boolean(getScriptEnv('DEV_DEMO_ACCOUNT_PASSWORD'));

  const dataSource = new DataSource(buildDataSourceOptions(config));
  await dataSource.initialize();

  try {
    const summary = await dataSource.transaction(async (manager) => {
      const organizationRows: unknown = await manager.query(
        `SELECT id FROM organization WHERE organization_code = ? LIMIT 1`,
        [DEMO_CUSTOMER_ORGANIZATION_CODE],
      );
      const organizations = organizationRows as Array<Record<string, unknown>>;
      if (organizations.length === 0) {
        throw new Error(`未找到基础组织 ${DEMO_CUSTOMER_ORGANIZATION_CODE}，请先执行数据库迁移`);
      }
      const customerOrganizationId = Number(organizations[0].id);

      const serviceOrganizationId = await ensureServiceOrganization(manager);
      const customersUpdated = await ensureCustomerOrganization(manager, customerOrganizationId);
      const demoAccounts = await ensureDemoEngineerAccounts(
        manager,
        demoAccountPassword,
        buildFieldEncryptionCodec().encrypt,
        passwordProvided,
      );
      process.stdout.write('  · 业务样例批次开始\n');
      const business = await ensureBusinessSamples(manager);
      const memberships = await ensureDemoEngineerMemberships(manager);
      const registrations = await ensureRegistrationSamples(manager, serviceOrganizationId);
      const auditEvents = await ensureAuditEventSamples(manager);
      const ownershipDocuments = await ensureOwnershipPendingDocuments(
        manager,
        customerOrganizationId,
      );

      return {
        customerOrganizationId,
        serviceOrganizationId,
        customersUpdated,
        demoAccounts,
        memberships,
        business,
        registrations,
        auditEvents,
        ownershipDocuments,
      };
    });

    process.stdout.write(`开发演示样例导入完成：${JSON.stringify(summary)}\n`);
    if (!passwordProvided && summary.demoAccounts > 0) {
      process.stdout.write(
        `演示工程师账号密码（本次随机生成，仅本次输出）：${demoAccountPassword}\n`,
      );
    }
  } finally {
    await dataSource.destroy();
  }
}

run().catch((error: unknown) => {
  process.stderr.write(
    `开发演示样例导入失败：${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
