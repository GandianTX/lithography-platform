// test/08-s5-integration/local-restore-audit-level.realdb.e2e-spec.ts

/**
 * 恢复审计的**操作者等级**：实库链路验证（任务 09 独立验收 P2）。
 *
 * 目的：把"恢复审计事件里的操作者等级"从**结构性推断**变成
 * **真实库、真实文件、真实执行入口**的实测结论。
 *
 * | 场景 | 期望行为 | 实测关注点 |
 * | --- | --- | --- |
 * | L2 二级管理员执行**成功** | 终态审计事件的 `actor_admin_level` = 2 | 任务 10 读侧看到的是 2，不是一级 |
 * | L1 一级管理员执行**成功** | 终态审计事件的 `actor_admin_level` = 1 | 一级不被误记成二级 |
 * | L3 二级管理员执行**失败**（受控写入失败） | 失败终态审计事件的 `actor_admin_level` = 2 | 失败路径同样记真实等级 |
 * | L4 授权可见 | 二级只看本公司；一级全局；外公司二级看不到 | 公司范围不回退 |
 *
 * 来源链是**真实的**：真实账号行（`admin_level`）→ 真实可信成员关系 →
 * 真实 scope 解析 → 真实恢复执行用例 → 真实执行服务 → 真实审计写入 →
 * **任务 10 的实际查询服务**读回。
 *
 * 纪律：
 * - 目标公司是**本轮新建的一次性公司**（隔离库内），范围表内没有任何既有行
 *   ⇒ 恢复的"整体替换"不触碰任何既有数据；
 * - 只写本轮创建的对象；收尾走**拥有权台账**（真实 ID ＋ 创建时确定的预期事实）：
 *   删除前对全量登记对象做预检（身份、关键字段、外部引用），预检不通过即一条都不删；
 *   全部删除在**同一事务**内完成，后续任一步失败即整体回滚；
 *   收尾受**库白名单 ＋ 显式物理清理许可**两道门禁约束（不降低全局守卫）；
 * - 受控文件根是**每轮唯一**的新建目录（带归属标记），收尾只删本轮登记的路径，
 *   **绝不**整目录删除既有固定目录。
 *
 * 默认跳过；启用时显式声明隔离库并给出物理清理许可：
 *   LOCAL_RESTORE_AUDIT_LEVEL_INTEGRATION=1 E2E_ALLOWED_DB_NAMES=<隔离库> \
 *     E2E_ALLOW_PHYSICAL_CLEANUP=1 \
 *     LOCAL_RESTORE_AUDIT_LEVEL_ENV_FILE=<专用 env> LOCAL_RESTORE_AUDIT_LEVEL_FILE_ROOT=<专用文件根父目录> \
 *     npx jest --testPathIgnorePatterns "/node_modules/" "/dist/" \
 *     --runTestsByPath test/08-s5-integration/local-restore-audit-level.realdb.e2e-spec.ts --runInBand
 * 后两项缺省仍为仓库 e2e 配置与 `.local/task09`，不降低库/文件归属守卫。
 *
 * 收尾失败注入（仅测试用，不关闭任何守卫；注入后需按真实 ID/根标记精确回收残留）：
 *   TASK09_P2_INJECT_DB_CLEANUP_FAILURE=1   → 传错目标库，白名单在首删前拒绝；文件必须保留
 *   TASK09_P2_INJECT_FILE_CLEANUP_FAILURE=1 → 已登记 packages 内放未登记文件，预检保留字节且 runner 非零
 *   TASK10_RQ_AUTH_CLOSE_FAILURE=close|body-and-close
 *     → 真实审计写入后注入关闭报错（可同时注入用例错误）；runner 非零但本轮夹具仍须清理。
 */

import { ConfigService } from '@nestjs/config';
import { AccountFieldEncryptionRegistrar } from '@src/modules/account/account-field-encryption.registrar';
import { FieldEncryptionService } from '@src/infrastructure/field-encryption/field-encryption.service';
import { FieldEncryptionSubscriber } from '@src/infrastructure/field-encryption/field-encryption.subscriber';
import { AuthResolver } from '@src/adapters/api/graphql/auth/auth.resolver';
import { LoginWithPasswordUsecase } from '@src/usecases/auth/login-with-password.usecase';
import { FetchUserInfoUsecase } from '@src/usecases/account/fetch-user-info.usecase';
import { PassportModule } from '@nestjs/passport';
import { sign } from 'jsonwebtoken';
import { JwtStrategy } from '@src/adapters/api/graphql/strategies/jwt.strategy';
import { EngineerRegistrationQueryService } from '@src/modules/lithography/queries/engineer-registration.query.service';
import { OrganizationMembershipQueryService } from '@src/modules/lithography/queries/organization-membership.query.service';
import { ResolveSessionRestrictionUsecase } from '@src/usecases/auth/resolve-session-restriction.usecase';
import { ValidateAccessTokenSessionUsecase } from '@src/usecases/auth/validate-access-token-session.usecase';
import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo';
import { type ExecutionContext, type INestApplication } from '@nestjs/common';
import { GqlExecutionContext, GraphQLModule } from '@nestjs/graphql';
import request from 'supertest';
import { AdminOperationRecordsResolver } from '@src/adapters/api/graphql/admin-operation-records/admin-operation-records.resolver';
import { JwtAuthGuard } from '@src/adapters/api/graphql/guards/jwt-auth.guard';
import { registerEnums } from '@src/adapters/api/graphql/schema/enum.registry';
import { OrganizationEntity } from '@src/modules/lithography/entities/organization.entity';
import { OrganizationQueryService } from '@src/modules/lithography/queries/organization.query.service';
import { ListManagementAuditEventsUsecase } from '@src/usecases/management-audit/list-management-audit-events.usecase';

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PinoLogger } from 'nestjs-pino';
import { DataSource } from 'typeorm';

import {
  BACKUP_PAYLOAD_PATH,
  buildProtectedBackupManifest,
  encryptBackupPayload,
  parseProtectionKey,
  type BackupScopeTable,
} from '@core/local-runtime/policy/protected-backup.policy';

import { LOCAL_RESTORE_AUDIT_STAGES } from '@core/local-runtime/policy/local-restore-audit.policy';

import { AppConfigModule } from '@src/infrastructure/config/config.module';
import { loadExplicitEnvConfig } from '@src/infrastructure/database/incremental-migration';
import { TypeOrmTransactionModule } from '@src/infrastructure/database/transaction/typeorm-transaction.module';
import { LoggerModule } from '@src/infrastructure/logger/logger.module';
import { AccountStatus, IdentityTypeEnum } from '@app-types/models/account.types';
import { AccountQueryService } from '@src/modules/account/queries/account.query.service';
import { AccountEntity } from '@src/modules/account/base/entities/account.entity';
import { UserInfoEntity } from '@src/modules/account/base/entities/user-info.entity';
import { BackupAssetEntity } from '@src/modules/lithography/entities/backup-asset.entity';
import { BackupRestoreRunEntity } from '@src/modules/lithography/entities/backup-restore-run.entity';
import { LocalInstallationEntity } from '@src/modules/lithography/entities/local-installation.entity';
import { LithographyModule } from '@src/modules/lithography/lithography.module';
import { BackupRestoreAcceptanceService } from '@src/modules/lithography/backup-restore-acceptance.service';
import { BackupRestorePrecheckService } from '@src/modules/lithography/backup-restore-precheck.service';
import { AcceptLocalRestoreUsecase } from '@usecases/local-runtime/accept-local-restore.usecase';
import { LocalRestoreExecutionService } from '@src/modules/lithography/local-restore-execution.service';
import { LocalWriteHoldService } from '@src/modules/lithography/local-write-hold.service';
import { ManagementAuditService } from '@src/modules/lithography/management-audit.service';
import { ManagementAuditEventQueryService } from '@src/modules/lithography/queries/management-audit-event.query.service';
import { TrustedOrganizationContextQueryService } from '@src/modules/lithography/queries/trusted-organization-context.query.service';
import { ExecuteLocalRestoreUsecase } from '@usecases/local-runtime/execute-local-restore.usecase';
import { LocalRuntimeScopeResolver } from '@usecases/local-runtime/local-runtime-scope.resolver';

import {
  LOCAL_RESTORE_RECORD_TABLES,
  LOCAL_RESTORE_RECORD_WRITER,
  type LocalRestoreRecordWriter,
} from '@usecases/common/ports/local-restore-record-writer.contract';

import { assertDataSourceOnAllowedE2eDatabase } from '../utils/e2e-db-guard';
import { createOwnedResourceLedger, recordOwnedResource } from '../utils/e2e-scoped-cleanup';
import { createTestAccount } from '../utils/test-accounts';
import { seedTestMemberships, seedTestOrganizations } from '../utils/test-organizations';
import {
  cleanupOwnedFileRoot,
  createOwnedFileRoot,
  createTask09OwnedRowRegistry,
  runTask09GuardedCleanup,
  type OwnedFileRoot,
} from '../utils/task09-real-db-cleanup';

jest.setTimeout(180_000);

const ENABLED = process.env.LOCAL_RESTORE_AUDIT_LEVEL_INTEGRATION === '1';
const describeIntegration = ENABLED ? describe : describe.skip;
const ENV_FILE = process.env.LOCAL_RESTORE_AUDIT_LEVEL_ENV_FILE ?? 'env/.env.e2e';

/** 本轮固定的受保护包测试密钥（与恢复自检脚本同款；仅用于一次性隔离库） */
const TEST_KEY_HEX = '9f2c7a1d4e6b8035c7d9e1f4a2b6c8d0e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3';
const TEST_KEY_ID = 'kid-task09-p2-audit-level';

/** 受控文件根的**基目录**（每轮在其中新建唯一子目录，绝不复用既有目录） */
const FILE_BASE_DIR =
  process.env.LOCAL_RESTORE_AUDIT_LEVEL_FILE_ROOT ?? join(__dirname, '../../.local/task09');

/** 全范围空载荷（根表齐备 ⇒ 载荷范围一致性检查通过） */
function emptyPayload(): Record<string, unknown[]> {
  const payload: Record<string, unknown[]> = {};
  for (const table of LOCAL_RESTORE_RECORD_TABLES) {
    payload[table] = [];
  }
  return payload;
}

/** 全范围行数口径（空载荷 ⇒ 全为 0） */
function scopeCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of LOCAL_RESTORE_RECORD_TABLES) {
    counts[table] = 0;
  }
  return counts;
}

/** 构造一个受保护的备份包目录（真实文件、真实加密、真实清单） */
function buildPackage(
  fileRoot: OwnedFileRoot,
  createdPaths: string[],
  packageDirectories: string[],
  input: {
    dirName: string;
    backupId: string;
    organizationId: number;
    installationId: string;
    payload: Record<string, unknown[]>;
    scopeRowCounts: Record<string, number>;
  },
): string {
  const packagesDir = join(fileRoot.root, 'packages');
  mkdirSync(packagesDir, { recursive: true });
  createdPaths.push(packagesDir);
  const dir = join(packagesDir, input.dirName);
  mkdirSync(dir, { recursive: true });
  const key = parseProtectionKey(TEST_KEY_HEX);
  const encrypted = encryptBackupPayload(key, Buffer.from(JSON.stringify(input.payload), 'utf8'));
  const payloadPath = join(dir, BACKUP_PAYLOAD_PATH);
  writeFileSync(payloadPath, encrypted.data);
  const manifest = buildProtectedBackupManifest({
    backupId: input.backupId,
    organizationId: input.organizationId,
    installationId: input.installationId,
    runId: null,
    generatedAt: new Date('2026-11-25T00:00:00.000Z'),
    encryption: { keyId: TEST_KEY_ID, iv: encrypted.iv, authTag: encrypted.authTag },
    scope: Object.entries(input.scopeRowCounts).map(([table, rowCount]) => ({
      table: table as BackupScopeTable,
      rowCount,
      lastUpdatedAt: null,
    })),
    files: [
      {
        relative_path: BACKUP_PAYLOAD_PATH,
        sha256: createHash('sha256').update(encrypted.data).digest('hex'),
        byte_size: encrypted.data.byteLength,
      },
    ],
    originals: [],
  });
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
  // 登记本轮真实创建的文件与包目录（收尾只删登记过的路径）
  createdPaths.push(payloadPath, manifestPath, dir);
  packageDirectories.push(dir);
  return dir;
}

/**
 * 本轮一次性公司（隔离库内新建；范围表内无既有行）。
 *
 * 登记口径：**真实 ID ＋ 创建时确定的关键字段**（不按公司范围/目标 ID 批量推断）。
 */
describeIntegration('恢复审计的操作者等级（实库链路，任务 09 独立验收 P2）', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let usecase: ExecuteLocalRestoreUsecase;
  let acceptUsecase: AcceptLocalRestoreUsecase;
  let auditQuery: ManagementAuditEventQueryService;
  let graphqlApp: INestApplication | undefined;
  let graphqlUser: Record<string, unknown> | null = null;

  /** 拥有权台账（真实 ID ＋ 预期事实）：全局清理器按它做预检与精确删除 */
  const owned = createOwnedResourceLedger();
  /** 任务 09 专属表（全局台账未覆盖）的登记清单 */
  const extraRows = createTask09OwnedRowRegistry();
  /** 本轮唯一受控文件根 ＋ 本轮真实创建的文件路径 */
  let fileRoot: OwnedFileRoot;
  const createdFilePaths: string[] = [];
  /** 本轮真实创建的包目录（引用核验覆盖目录引用及其子文件） */
  const createdPackageDirectories: string[] = [];

  /** 本轮一次性公司（隔离库内新建；范围表内无既有行） */
  let organizationId = 0;
  let organizationCode = '';
  let level1AccountId = 0;
  let level2AccountId = 0;
  let level2LoginName = '';
  let installationId = '';
  let backupRunId = 0;

  beforeAll(async () => {
    const declared = process.env.E2E_REAL_DB_NAME ?? 'lithography_task09_test_e2e';
    const config = loadExplicitEnvConfig(ENV_FILE, declared);

    moduleRef = await Test.createTestingModule({
      imports: [
        AppConfigModule,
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
          entities: [join(__dirname, '../../src/**/*.entity.ts')],
        }),
        TypeOrmTransactionModule,
        LithographyModule,
      ],
    }).compile();

    dataSource = moduleRef.get(DataSource);
    await assertDataSourceOnAllowedE2eDatabase(dataSource, declared);

    // 本轮唯一受控文件根（每轮新建；带归属标记）
    fileRoot = createOwnedFileRoot(FILE_BASE_DIR, 'task09-p2-audit-level-');

    // 真实 scope 解析（等级来自账号行、公司来自可信成员关系）
    const accountQueryService = new AccountQueryService(
      dataSource.getRepository(AccountEntity),
      dataSource.getRepository(UserInfoEntity),
    );
    const scopeResolver = new LocalRuntimeScopeResolver(
      accountQueryService,
      moduleRef.get(TrustedOrganizationContextQueryService),
    );
    // 真实执行服务（受保护包材料注入）
    const restoreExecutionService = new LocalRestoreExecutionService(
      dataSource.getRepository(BackupRestoreRunEntity),
      dataSource.getRepository(BackupAssetEntity),
      dataSource.getRepository(LocalInstallationEntity),
      moduleRef.get(LocalWriteHoldService),
      moduleRef.get(ManagementAuditService),
      moduleRef as never,
      new PinoLogger({}),
      {
        async create({ restoreId }: { restoreId: string }) {
          const run = await dataSource
            .getRepository(BackupRestoreRunEntity)
            .findOneByOrFail({ restoreId });
          return { backupId: run.protectionBackupId };
        },
      } as never,
      { keyHex: TEST_KEY_HEX, keyId: TEST_KEY_ID },
      undefined,
    );
    usecase = new ExecuteLocalRestoreUsecase(scopeResolver, restoreExecutionService);
    acceptUsecase = new AcceptLocalRestoreUsecase(
      scopeResolver,
      moduleRef.get(BackupRestoreAcceptanceService),
    );
    auditQuery = moduleRef.get(ManagementAuditEventQueryService);
    // 实际 GraphQL resolver、RolesGuard、用例及数据库查询；只替换 JWT 验签与请求期身份解析。
    registerEnums();
    const auditUsecase = new ListManagementAuditEventsUsecase(
      auditQuery,
      accountQueryService,
      new OrganizationQueryService(dataSource.getRepository(OrganizationEntity)),
    );
    const gqlModule = await Test.createTestingModule({
      imports: [
        GraphQLModule.forRoot<ApolloDriverConfig>({
          driver: ApolloDriver,
          autoSchemaFile: true,
          context: ({ req }: { req: unknown }) => ({ req }),
        }),
      ],
      providers: [
        AdminOperationRecordsResolver,
        { provide: ListManagementAuditEventsUsecase, useValue: auditUsecase },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          if (graphqlUser === null)
            return new JwtAuthGuard().handleRequest(null, false, undefined, context);
          GqlExecutionContext.create(context).getContext<{ req: { user: unknown } }>().req.user =
            graphqlUser;
          return true;
        },
      })
      .compile();
    graphqlApp = gqlModule.createNestApplication();
    await graphqlApp.init();

    const installation = await dataSource
      .getRepository(LocalInstallationEntity)
      .findOne({ where: { id: 1 } });
    if (installation === null) {
      throw new Error('隔离库缺少本机安装身份（local_installation.id=1）');
    }
    installationId = installation.installationId;

    // 本轮一次性公司（编码唯一 ⇒ 不可能撞既有公司；登记真实 ID 与预期事实）
    organizationCode = `TASK09-P2-${randomUUID().slice(0, 8)}`;
    const organizationIdsByCode = await seedTestOrganizations({
      dataSource,
      organizations: [
        {
          organizationCode,
          name: '任务09-P2 取证隔离公司',
          kind: 'PEER',
        },
      ],
      ownership: owned,
    });
    organizationId = organizationIdsByCode.get(organizationCode) ?? 0;
    if (organizationId <= 0) {
      throw new Error('造数失败：未取得本轮一次性公司 ID');
    }

    level1AccountId = (await seedAccount(1)).accountId;
    const level2Account = await seedAccount(2);
    level2AccountId = level2Account.accountId;
    level2LoginName = level2Account.loginName;
    // 二级管理员的可信公司（唯一有效成员关系）
    await seedTestMemberships({
      dataSource,
      memberships: [
        {
          accountLoginName: level2LoginName,
          organizationCode,
          memberRole: 'SUPER_ADMIN',
          status: 'ACTIVE',
        },
      ],
      organizationIdsByCode,
      ownership: owned,
    });

    // 备份资产的外键来源（本机运行事实；不在恢复写回范围表内）
    await dataSource.query(
      'INSERT INTO local_backup_run (installation_id, organization_id, trigger_type, status, ' +
        'started_at, finished_at, manifest_path, manifest_checksum, byte_size, attachment_count, ' +
        'schema_version, error_code, error_message, created_at, updated_at) ' +
        "VALUES (?, ?, 'MANUAL', 'SUCCEEDED', NOW(3), NOW(3), ?, ?, 1024, 1, 1, NULL, NULL, NOW(3), NOW(3))",
      [installationId, organizationId, 'task09/p2/manifest.json', 'b'.repeat(64)],
    );
    backupRunId = Number((await dataSource.query('SELECT LAST_INSERT_ID() AS id'))[0]?.id ?? 0);
    // 登记本轮真实创建的备份运行行（真实 ID ＋ 创建时确定的关键字段）。
    // 全局清理器按 `backup_asset` → `local_backup_run` → `organization` 的顺序删除。
    recordOwnedResource(owned, 'localBackupRun', backupRunId, {
      installationId,
      organizationId,
      triggerType: 'MANUAL',
      status: 'SUCCEEDED',
      manifestPath: 'task09/p2/manifest.json',
      manifestChecksum: 'b'.repeat(64),
    });
  });

  afterAll(async () => {
    const errors: Array<{ stage: string; error: unknown }> = [];
    const describeError = (error: unknown): string => {
      if (error instanceof Error) {
        return `${error.name}: ${error.message}`;
      }
      // jest 跨 realm 抛出的 Node SystemError 可能不满足 instanceof Error ⇒ 按结构化字段取信息
      if (typeof error === 'object' && error !== null && 'message' in error) {
        const structured = error as { code?: unknown; message?: unknown };
        const code = typeof structured.code === 'string' ? `[${structured.code}] ` : '';
        const message =
          typeof structured.message === 'string' ? structured.message : '(非字符串消息)';
        return `${code}${message}`;
      }
      return typeof error === 'string' ? error : '(非 Error/字符串错误)';
    };

    try {
      await graphqlApp?.close();
    } catch (error) {
      errors.push({ stage: 'GraphQL 服务关闭', error });
    }

    // ① 数据库收尾：预检 ＋ 同事务精确删除（失败即整体回滚，不假报零残留）。
    //    仅**测试失败注入**时故意传入错误库名，用于验证"数据库失败 ⇒ 一个字节都不删"。
    const injectDbFailure = process.env.TASK09_P2_INJECT_DB_CLEANUP_FAILURE === '1';
    let dbCleanupSucceeded = false;
    try {
      await runTask09GuardedCleanup({
        dataSource,
        helper: '恢复审计等级实库规格 afterAll 精确回收',
        owned,
        extraRows,
        expectedDatabase: injectDbFailure
          ? '__INJECTED_DB_CLEANUP_FAILURE__'
          : (process.env.E2E_REAL_DB_NAME ?? 'lithography_task09_test_e2e'),
      });
      dbCleanupSucceeded = true;
    } catch (error) {
      errors.push({ stage: '数据库清理', error });
    }

    // ② 只有数据库明确成功且**待删文件已无存活引用**时，才允许删除字节。
    //    数据库预检拒绝、事务回滚、提交结果未知或引用查询失败 ⇒ 保留唯一目录与其下所有字节，
    //    输出可定位的脱敏诊断，并让 runner 非零（不在本次捕获里吞掉主错误）。
    let filesKeptIntentionally = false;
    if (!dbCleanupSucceeded) {
      filesKeptIntentionally = true;
    } else {
      try {
        // 引用核验覆盖"包目录本身 + 其下子文件 + 单独登记的路径"，
        // 不能只按文件路径精确等值：backup_asset.local_reference 记录的是包目录。
        const referencedPaths = [...new Set(createdFilePaths)];
        const packagePrefixes = [...new Set(createdPackageDirectories)];
        const references =
          referencedPaths.length === 0
            ? []
            : await dataSource.query(
                `SELECT \`backup_id\` FROM \`backup_asset\` WHERE ` +
                  `\`local_reference\` IN (${referencedPaths.map(() => '?').join(', ')})` +
                  packagePrefixes.map(() => ' OR INSTR(`local_reference`, ?) = 1').join(''),
                [...referencedPaths, ...packagePrefixes],
              );
        if (references.length > 0) {
          filesKeptIntentionally = true;
          errors.push({
            stage: '文件引用核验',
            error: new Error(
              `待删文件/包目录仍被 ${references.length} 条 backup_asset 行引用，保留字节（不删可能仍被引用的文件）`,
            ),
          });
        }
      } catch (error) {
        filesKeptIntentionally = true;
        errors.push({ stage: '文件引用查询', error });
      }
    }

    if (filesKeptIntentionally) {
      errors.push({
        stage: '文件保留诊断',
        error: new Error(
          `数据库清理未明确成功或引用未核实 ⇒ 未执行文件清理；本轮唯一文件根=${fileRoot.root}（可据此人工核对/回收）`,
        ),
      });
    } else {
      try {
        // 仅测试失败注入：在**已登记的 packages 父目录**放入未登记文件，
        // 旧递归删除会连带删掉它；新实现必须保留字节并让 runner 非零。
        if (process.env.TASK09_P2_INJECT_FILE_CLEANUP_FAILURE === '1') {
          writeFileSync(
            join(fileRoot.root, 'packages', 'INJECTED-unregistered.bin'),
            'keep-me',
            'utf8',
          );
        }
        // 数据库与文件不能同事务：此处只删本轮登记路径；遇未登记项或非空目录即抛错。
        cleanupOwnedFileRoot(fileRoot, createdFilePaths);
      } catch (error) {
        errors.push({ stage: '文件清理', error });
      }
    }

    // ③ 连接关闭尽力执行，但不替换/吞掉任何已记录错误。
    try {
      await dataSource.destroy();
    } catch (error) {
      errors.push({ stage: '连接关闭', error });
    }

    if (errors.length > 0) {
      throw new Error(
        `本轮收尾失败（唯一文件根=${fileRoot.root}；文件${filesKeptIntentionally ? '已按安全策略保留' : '已按登记清单处理'}）：` +
          errors.map(({ stage, error }) => `[${stage}] ${describeError(error)}`).join(' | '),
        { cause: errors.map(({ stage, error }) => ({ stage, error })) },
      );
    }
  });

  /** 造数：管理员账号（等级是本轮审计事实的来源） */
  async function seedAccount(adminLevel: 1 | 2): Promise<{ accountId: number; loginName: string }> {
    const loginName = `t09p2-l${adminLevel}-${randomUUID().slice(0, 8)}`;
    const { accountId } = await createTestAccount(
      dataSource,
      null,
      {
        loginName,
        loginEmail: `${loginName}@task09.invalid`,
        loginPassword: `T09p2#${adminLevel}${randomUUID().slice(0, 8)}`,
        status: AccountStatus.ACTIVE,
        accessGroup: [IdentityTypeEnum.SUPER_ADMIN],
        identityType: IdentityTypeEnum.SUPER_ADMIN,
      },
      owned,
    );
    // 等级事实取当前库（`base_user_account.admin_level`），不信任任何静态等级。
    await dataSource.query('UPDATE base_user_account SET admin_level = ? WHERE id = ?', [
      adminLevel,
      accountId,
    ]);
    return { accountId, loginName };
  }

  /** 两份可读、可校验的真实包；包记录和恢复运行分开创建，便于核对预检阶段。 */
  async function seedRestorePackages(input: {
    tag: string;
    payload?: Record<string, unknown[]>;
    scopeRowCounts?: Record<string, number>;
  }): Promise<{ sourceBackupId: string; protectionBackupId: string; protectionDir: string }> {
    const sourceBackupId = randomUUID();
    const protectionBackupId = randomUUID();
    const sourceDir = buildPackage(fileRoot, createdFilePaths, createdPackageDirectories, {
      dirName: `${input.tag}-source`,
      backupId: sourceBackupId,
      organizationId,
      installationId,
      payload: input.payload ?? emptyPayload(),
      scopeRowCounts: input.scopeRowCounts ?? scopeCounts(),
    });
    const protectionDir = buildPackage(fileRoot, createdFilePaths, createdPackageDirectories, {
      dirName: `${input.tag}-protection`,
      backupId: protectionBackupId,
      organizationId,
      installationId,
      payload: emptyPayload(),
      scopeRowCounts: scopeCounts(),
    });

    for (const [backupId, localReference] of [
      [sourceBackupId, sourceDir],
      [protectionBackupId, protectionDir],
    ] as Array<[string, string]>) {
      await dataSource.getRepository(BackupAssetEntity).insert({
        backupId,
        runId: backupRunId,
        organizationId,
        localCleanupRunId: null,
        installationId,
        formatVersion: 1,
        dataVersion: 'v1',
        manifestChecksum: null,
        localReference,
        cloudReference: null,
        encryptionKeyId: TEST_KEY_ID,
        verifiedAt: null,
        retentionUntil: null,
        failureReason: null,
        deletedAt: null,
        localCleanupError: null,
        storageReference: `task09/p2/${backupId}`,
        fileSha256: 'a'.repeat(64),
        byteSize: '1024',
        cloudStatus: 'PENDING',
        localStatus: 'PENDING',
        cloudReceipt: null,
        attemptCount: 0,
        lastAttemptAt: null,
      });
      // 登记本轮真实创建的资产（真实 ID ＋ 创建时确定的关键字段）
      recordOwnedResource(owned, 'backupAsset', backupId, {
        runId: backupRunId,
        organizationId,
        storageReference: `task09/p2/${backupId}`,
        fileSha256: 'a'.repeat(64),
        localCleanupRunId: null,
      });
    }

    return { sourceBackupId, protectionBackupId, protectionDir };
  }

  /** 造数：为不关心预检的规格创建已受理的恢复运行。 */
  async function seedRestore(input: {
    tag: string;
    accountId: number;
    payload?: Record<string, unknown[]>;
    scopeRowCounts?: Record<string, number>;
  }): Promise<string> {
    const { sourceBackupId, protectionBackupId } = await seedRestorePackages(input);
    const restoreId = randomUUID();
    await dataSource.getRepository(BackupRestoreRunEntity).insert({
      restoreId,
      backupId: sourceBackupId,
      protectionBackupId,
      targetInstallationId: installationId,
      checkStatus: 'PASSED',
      confirmation: {
        accepted_at: new Date().toISOString(),
        accepted_by_account_id: input.accountId,
        restore_id: restoreId,
        backup_id: sourceBackupId,
        protection_backup_id: protectionBackupId,
        organization_id: organizationId,
      },
      organizationId,
      startedByAccountId: input.accountId,
      status: 'RUNNING',
      checkSnapshot: JSON.stringify({
        schema_version: 1,
        checked_at: new Date().toISOString(),
        findings: [],
      }),
      restoredScope: null,
      resultSummary: null,
      startedAt: new Date(),
      finishedAt: null,
    });
    // 登记本轮真实创建的恢复运行（真实 ID ＋ 创建时确定的关键字段）
    recordOwnedResource(owned, 'backupRestoreRun', restoreId, {
      backupId: sourceBackupId,
      protectionBackupId,
      organizationId,
      startedByAccountId: input.accountId,
    });

    return restoreId;
  }

  /**
   * 登记本次恢复产生的**真实运行事实**（逐条按真实主键登记，不按 restoreId/公司批量推断）：
   * - 审计事件（`management_audit_event.event_id`）；
   * - 冻结行（`local_write_hold.hold_id`）；
   * - 范围锁行（`local_write_scope_lock.id`）。
   */
  async function registerRestoreFacts(input: { restoreId: string }): Promise<void> {
    const events = await dataSource.query(
      'SELECT event_id, actor_account_id, organization_id, operation, target_type, target_id, result ' +
        'FROM `management_audit_event` WHERE `target_type` = ? AND `target_id` = ?',
      ['LOCAL_RESTORE', input.restoreId],
    );
    for (const event of events as Array<Record<string, unknown>>) {
      recordOwnedResource(owned, 'managementAuditEvent', String(event.event_id), {
        actorAccountId: Number(event.actor_account_id),
        organizationId:
          event.organization_id === null || event.organization_id === undefined
            ? null
            : Number(event.organization_id),
        operation: String(event.operation),
        targetType: String(event.target_type),
        targetId: String(event.target_id),
        result: String(event.result),
      });
    }

    const holds = await dataSource.query(
      'SELECT hold_id, installation_id, organization_id, hold_type, status, restore_id ' +
        'FROM `local_write_hold` WHERE `restore_id` = ?',
      [input.restoreId],
    );
    for (const hold of holds as Array<Record<string, unknown>>) {
      extraRows.register(
        'local_write_hold',
        { hold_id: String(hold.hold_id) },
        {
          installation_id: String(hold.installation_id),
          organization_id: Number(hold.organization_id),
          hold_type: String(hold.hold_type),
          status: String(hold.status),
          restore_id: String(hold.restore_id),
        },
      );
    }

    // 范围锁行没有 restore_id，只有 installation_id + organization_id。
    // 本轮公司是**一次性新建**的（隔离库内此前不存在）⇒ 该公司的全部范围锁行都归本轮。
    const locks = await dataSource.query(
      'SELECT id, installation_id, organization_id FROM `local_write_scope_lock` WHERE `organization_id` = ?',
      [organizationId],
    );
    for (const lock of locks as Array<Record<string, unknown>>) {
      extraRows.register(
        'local_write_scope_lock',
        { id: Number(lock.id) },
        {
          installation_id: String(lock.installation_id),
          organization_id: Number(lock.organization_id),
        },
      );
    }
  }

  /** 任务 10 的实际查询服务读回该恢复的审计事件 */
  async function readRestoreEvents(
    restoreId: string,
    scopeOrganizationId: number | null,
  ): Promise<
    Array<{
      eventId: string;
      actorAccountId: number;
      actorAdminLevel: number;
      organizationId: number | null;
      operation: string;
      targetId: string;
      result: string;
      detail: unknown;
    }>
  > {
    const page = await auditQuery.listEvents({
      organizationId: scopeOrganizationId,
      pagination: { page: 1, pageSize: 50, withTotal: true },
    });
    return page.items
      .filter((item) => item.targetType === 'LOCAL_RESTORE' && item.targetId === restoreId)
      .map((item) => ({
        eventId: item.eventId,
        actorAccountId: item.actorAccountId,
        actorAdminLevel: item.actorAdminLevel,
        organizationId: item.organizationId,
        operation: item.operation,
        targetId: item.targetId,
        result: item.result,
        detail: item.detail,
      }));
  }

  const sessionFor = (accountId: number) =>
    ({
      accountId,
      organizationId: null,
      roles: ['SUPER_ADMIN'],
      activeRole: 'SUPER_ADMIN',
      adminLevel: null,
    }) as never;

  it('L2 二级管理员执行成功：终态审计事件的等级是 2（不是一级）', async () => {
    const restoreId = await seedRestore({ tag: 'l2-success', accountId: level2AccountId });

    const outcome = await usecase.execute({
      session: sessionFor(level2AccountId),
      restoreId,
    });
    // 登记本次恢复产生的真实审计/冻结/范围锁事实（收尾精确回收）
    await registerRestoreFacts({ restoreId });

    expect(outcome.status).toBe('SUCCEEDED');

    // 任务 10 读侧：本公司二级管理员看到的事件，等级必须是 2
    const events = await readRestoreEvents(restoreId, organizationId);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.actorAccountId).toBe(level2AccountId);
      expect(event.actorAdminLevel).toBe(2);
    }
  });

  it('L1 一级管理员执行成功：终态审计事件的等级是 1', async () => {
    const restoreId = await seedRestore({ tag: 'l1-success', accountId: level1AccountId });

    const outcome = await usecase.execute({
      session: sessionFor(level1AccountId),
      restoreId,
    });
    await registerRestoreFacts({ restoreId });

    expect(outcome.status).toBe('SUCCEEDED');

    // 一级是全局范围：用 null 读回
    const events = await readRestoreEvents(restoreId, null);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.actorAccountId).toBe(level1AccountId);
      expect(event.actorAdminLevel).toBe(1);
    }
  });

  it('预检和受理均不产生恢复成功审计，执行完毕才可读到成功终态', async () => {
    const { sourceBackupId, protectionBackupId, protectionDir } = await seedRestorePackages({
      tag: 'precheck-accept-boundary',
    });
    const asset = await dataSource.getRepository(BackupAssetEntity).findOneByOrFail({
      backupId: sourceBackupId,
    });
    const precheck = await moduleRef.get(BackupRestorePrecheckService).execute({
      asset,
      currentInstallationId: installationId,
      allowedOrganizationId: organizationId,
      startedByAccountId: level2AccountId,
      // 包与数据库资产是真实夹具；本规格不重复测试保护副本生成用例。
      createProtectionCopy: () =>
        Promise.resolve({
          backupId: protectionBackupId,
          packagePath: protectionDir,
        }),
    });
    const { restoreId } = precheck;
    const restoreRuns = dataSource.getRepository(BackupRestoreRunEntity);
    const command = { restoreId, session: sessionFor(level2AccountId) };
    try {
      expect(precheck.outcome).toBe('PASSED');
      expect(await restoreRuns.findOneByOrFail({ restoreId })).toMatchObject({
        status: 'PENDING',
        protectionBackupId: null,
        confirmation: null,
      });
      expect(await usecase.execute(command)).toMatchObject({ status: 'FAILED' });
      expect(await readRestoreEvents(restoreId, organizationId)).toEqual([]);

      expect(await acceptUsecase.execute(command)).toMatchObject({
        accepted: true,
        protectionBackupId,
      });
      expect(await restoreRuns.findOneByOrFail({ restoreId })).toMatchObject({
        status: 'RUNNING',
      });
      expect(await readRestoreEvents(restoreId, organizationId)).toEqual([]);

      expect(await usecase.execute(command)).toMatchObject({ status: 'SUCCEEDED' });
      expect(await readRestoreEvents(restoreId, organizationId)).toEqual([
        expect.objectContaining({
          result: 'SUCCEEDED',
          detail: expect.objectContaining({
            stage: LOCAL_RESTORE_AUDIT_STAGES.EXECUTION_SUCCEEDED,
          }),
        }),
      ]);
    } finally {
      const run = await restoreRuns.findOneByOrFail({ restoreId });
      recordOwnedResource(owned, 'backupRestoreRun', restoreId, {
        backupId: sourceBackupId,
        protectionBackupId: run.protectionBackupId === null ? null : protectionBackupId,
        organizationId,
        startedByAccountId: level2AccountId,
      });
      await registerRestoreFacts({ restoreId });
    }
  });

  it('同一已受理恢复并发执行：第二个请求不写审计，终态成功只记录一次', async () => {
    const restoreId = await seedRestore({ tag: 'concurrent-execute', accountId: level2AccountId });
    const writer = moduleRef.get<LocalRestoreRecordWriter>(LOCAL_RESTORE_RECORD_WRITER, {
      strict: false,
    });
    const originalWrite = writer.write.bind(writer);
    let signalWriter: () => void = () => undefined;
    let resumeWriter: () => void = () => undefined;
    const enteredWriter = new Promise<void>((resolve) => {
      signalWriter = resolve;
    });
    const unblockWriter = new Promise<void>((resolve) => {
      resumeWriter = resolve;
    });
    // 只控制两次请求的重叠时序；放行后仍调用真实 writer。
    const writerSpy = jest.spyOn(writer, 'write').mockImplementationOnce(async (...args) => {
      signalWriter();
      await unblockWriter;
      return await originalWrite(...args);
    });
    const input = { session: sessionFor(level2AccountId), restoreId };
    const first = usecase.execute(input);

    try {
      const firstEnteredWriter = await Promise.race([
        enteredWriter.then(() => true),
        first.then(() => false),
      ]);
      expect(firstEnteredWriter).toBe(true);
      const second = await usecase.execute(input);
      expect(second).toMatchObject({
        status: 'FAILED',
        reasonCode: 'RESTORE_EXECUTION_ALREADY_RUNNING',
      });
      expect(await readRestoreEvents(restoreId, organizationId)).toEqual([]);

      resumeWriter();
      expect(await first).toMatchObject({ status: 'SUCCEEDED' });
      expect(await readRestoreEvents(restoreId, organizationId)).toEqual([
        expect.objectContaining({
          result: 'SUCCEEDED',
          detail: expect.objectContaining({
            stage: LOCAL_RESTORE_AUDIT_STAGES.EXECUTION_SUCCEEDED,
          }),
        }),
      ]);

      expect(await usecase.execute(input)).toMatchObject({ status: 'FAILED' });
      expect(await readRestoreEvents(restoreId, organizationId)).toHaveLength(1);
      expect(writerSpy).toHaveBeenCalledTimes(1);
    } finally {
      resumeWriter();
      await first.catch(() => undefined);
      writerSpy.mockRestore();
      await registerRestoreFacts({ restoreId });
    }
  });

  it('L3 二级管理员执行失败（受控写入失败）：失败终态审计事件的等级也是 2', async () => {
    // 故障注入：载荷里放一行违反库级 CHECK 的业务行 ⇒ 写回必然失败
    const payload = emptyPayload();
    payload['local_upload_task'] = [
      {
        recordUuid: null,
        sourceVersion: null,
        taskKind: 'BACKUP_UPLOAD',
        manifestChecksum: null,
        organizationId,
        accountId: level2AccountId,
        installationId,
        entityType: 'NOT_A_VALID_ENTITY_TYPE',
        entityLocalId: 900001,
        entityVersion: 'v-task09-p2',
        idempotencyKey: `task09-p2-fail-${randomUUID()}`,
        status: 'PENDING',
        attemptCount: 0,
        lastAttemptAt: null,
        remoteId: null,
        remoteReceipt: null,
        errorCode: null,
        errorMessage: null,
      },
    ];
    const scopeRowCounts = scopeCounts();
    scopeRowCounts['local_upload_task'] = 1;

    const restoreId = await seedRestore({
      tag: 'l2-failure',
      accountId: level2AccountId,
      payload,
      scopeRowCounts,
    });

    const outcome = await usecase.execute({
      session: sessionFor(level2AccountId),
      restoreId,
    });
    await registerRestoreFacts({ restoreId });

    expect(outcome.status).toBe('FAILED');

    const events = await readRestoreEvents(restoreId, organizationId);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.actorAccountId).toBe(level2AccountId);
      expect(event.actorAdminLevel).toBe(2);
      expect(event.result).toBe('FAILED');
    }
    try {
      graphqlUser = {
        sub: level2AccountId,
        accountId: level2AccountId,
        username: level2LoginName,
        accessGroup: [IdentityTypeEnum.SUPER_ADMIN],
        activeRole: IdentityTypeEnum.SUPER_ADMIN,
        restriction: 'NONE',
        adminLevel: 2,
        adminOrganizationId: organizationId,
      };
      const response = await request(graphqlApp!.getHttpServer())
        .post('/graphql')
        .send({
          query: `query($pagination: PaginationArgs!) { managementAuditEvents(pagination: $pagination) {
          items { targetId result detail { stage reason } } } }`,
          variables: { pagination: { mode: 'OFFSET', page: 1, pageSize: 100 } },
        });
      expect(response.body.errors).toBeUndefined();
      expect(response.body.data.managementAuditEvents.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            targetId: restoreId,
            result: 'FAILED',
            detail: expect.objectContaining({ stage: 'RESTORE_ROLLED_BACK' }),
          }),
        ]),
      );
      const serialized = JSON.stringify(response.body);
      expect(serialized).not.toContain('chk_local_upload_task_entity_type');
      expect(serialized).not.toContain(fileRoot.root);
    } finally {
      graphqlUser = null;
    }
  });

  it('真实恢复事件经 GraphQL 显示并按管理员公司限制（JWT 身份为替身）', async () => {
    const restoreId = await seedRestore({ tag: 'graphql-success', accountId: level2AccountId });
    try {
      // seedRestore 只建立已受理运行，尚未执行，不能提前冒充成功审计。
      expect(await readRestoreEvents(restoreId, organizationId)).toHaveLength(0);
      const result = await usecase.execute({ session: sessionFor(level2AccountId), restoreId });
      expect(result.status).toBe('SUCCEEDED');
      const beforeRetry = await readRestoreEvents(restoreId, organizationId);
      const retry = await usecase.execute({ session: sessionFor(level2AccountId), restoreId });
      expect(retry.status).toBe('FAILED');
      expect(await readRestoreEvents(restoreId, organizationId)).toEqual(beforeRetry);
      const query = `query($pagination: PaginationArgs!) {
        managementAuditEvents(pagination: $pagination) {
          items { eventId targetId operation result organizationId actorAdminLevel detail { stage reason } }
          total
        }
      }`;
      const body = { query, variables: { pagination: { mode: 'OFFSET', page: 1, pageSize: 100 } } };
      const user = {
        sub: level2AccountId,
        accountId: level2AccountId,
        username: level2LoginName,
        accessGroup: [IdentityTypeEnum.SUPER_ADMIN],
        activeRole: IdentityTypeEnum.SUPER_ADMIN,
        restriction: 'NONE',
        adminLevel: 2,
        adminOrganizationId: organizationId,
      };
      graphqlUser = user;
      const allowed = await request(graphqlApp!.getHttpServer()).post('/graphql').send(body);
      expect(allowed.body.errors).toBeUndefined();
      const records = allowed.body.data.managementAuditEvents.items as Array<
        Record<string, unknown>
      >;
      expect(records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            targetId: restoreId,
            operation: 'RESTORE_LOCAL_BUSINESS',
            result: 'SUCCEEDED',
            organizationId,
            actorAdminLevel: 2,
            detail: expect.objectContaining({ stage: 'RESTORE_SUCCEEDED' }),
          }),
        ]),
      );
      graphqlUser = { ...user, adminOrganizationId: 999999 };
      const other = await request(graphqlApp!.getHttpServer()).post('/graphql').send(body);
      expect(other.body.errors).toBeUndefined();
      expect(other.body.data.managementAuditEvents.items).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ targetId: restoreId })]),
      );
      graphqlUser = { ...user, adminLevel: 1, adminOrganizationId: null };
      const global = await request(graphqlApp!.getHttpServer()).post('/graphql').send(body);
      expect(global.body.errors).toBeUndefined();
      expect(global.body.data.managementAuditEvents.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ targetId: restoreId })]),
      );
      graphqlUser = {
        ...user,
        accessGroup: [IdentityTypeEnum.ENGINEER],
        activeRole: IdentityTypeEnum.ENGINEER,
      };
      const denied = await request(graphqlApp!.getHttpServer()).post('/graphql').send(body);
      expect(denied.body.errors).toBeDefined();
      graphqlUser = null;
      const anonymous = await request(graphqlApp!.getHttpServer()).post('/graphql').send(body);
      expect(anonymous.body.errors).toBeDefined();
    } finally {
      graphqlUser = null;
      await registerRestoreFacts({ restoreId });
    }
  });

  it('真实签名与数据库会话校验后读取真实恢复审计（未经过登录接口）', async () => {
    const restoreId = await seedRestore({ tag: 'real-jwt', accountId: level2AccountId });
    const closeFailure = process.env.TASK10_RQ_AUTH_CLOSE_FAILURE;
    let authApp: INestApplication | undefined;
    const errors: Array<{ stage: string; error: unknown }> = [];
    try {
      const result = await usecase.execute({ session: sessionFor(level2AccountId), restoreId });
      expect(result.status).toBe('SUCCEEDED');
      // 该轻量实库容器不含生产数据库模块；显式装配同一个字段加密订阅器。
      new AccountFieldEncryptionRegistrar().onModuleInit();
      dataSource.subscribers.push(
        new FieldEncryptionSubscriber(new FieldEncryptionService(moduleRef.get(ConfigService))),
      );
      const userInfoRepository = dataSource.getRepository(UserInfoEntity);
      const userInfo = await userInfoRepository.findOneByOrFail({ accountId: level2AccountId });
      userInfo.metaDigest = [IdentityTypeEnum.SUPER_ADMIN];
      await userInfoRepository.save(userInfo);
      const level1Info = await userInfoRepository.findOneByOrFail({ accountId: level1AccountId });
      level1Info.metaDigest = [IdentityTypeEnum.SUPER_ADMIN];
      await userInfoRepository.save(level1Info);
      const otherCode = `TASK10-OTHER-${randomUUID().slice(0, 8)}`;
      const otherIds = await seedTestOrganizations({
        dataSource,
        organizations: [{ organizationCode: otherCode, name: '任务10外公司', kind: 'PEER' }],
        ownership: owned,
      });
      const otherAccount = await seedAccount(2);
      await seedTestMemberships({
        dataSource,
        memberships: [
          {
            accountLoginName: otherAccount.loginName,
            organizationCode: otherCode,
            memberRole: 'SUPER_ADMIN',
            status: 'ACTIVE',
          },
        ],
        organizationIdsByCode: otherIds,
        ownership: owned,
      });
      const engineerLogin = `task10-eng-${randomUUID().slice(0, 8)}`;
      const engineer = await createTestAccount(
        dataSource,
        null,
        {
          loginName: engineerLogin,
          loginEmail: `${engineerLogin}@test.invalid`,
          loginPassword: `Test#${randomUUID()}`,
          status: AccountStatus.ACTIVE,
          accessGroup: [IdentityTypeEnum.ENGINEER],
          identityType: IdentityTypeEnum.ENGINEER,
        },
        owned,
      );
      const customerLogin = `task10-client-${randomUUID().slice(0, 8)}`;
      const customer = await createTestAccount(
        dataSource,
        null,
        {
          loginName: customerLogin,
          loginEmail: `${customerLogin}@test.invalid`,
          loginPassword: `Test#${randomUUID()}`,
          status: AccountStatus.ACTIVE,
          accessGroup: [IdentityTypeEnum.CUSTOMER],
          identityType: IdentityTypeEnum.CUSTOMER,
        },
        owned,
      );
      const accountQuery = new AccountQueryService(
        dataSource.getRepository(AccountEntity),
        dataSource.getRepository(UserInfoEntity),
      );
      const resolution = new ResolveSessionRestrictionUsecase(
        moduleRef.get(EngineerRegistrationQueryService),
        moduleRef.get(OrganizationMembershipQueryService),
      );
      const validation = new ValidateAccessTokenSessionUsecase(
        accountQuery,
        resolution,
        new PinoLogger({}),
      );
      const secret = randomUUID() + randomUUID();
      const strategy = new JwtStrategy({ secret }, validation, new PinoLogger({}));
      const listUsecase = new ListManagementAuditEventsUsecase(
        auditQuery,
        accountQuery,
        new OrganizationQueryService(dataSource.getRepository(OrganizationEntity)),
      );
      const authModule = await Test.createTestingModule({
        imports: [
          PassportModule.register({ defaultStrategy: 'jwt' }),
          GraphQLModule.forRoot<ApolloDriverConfig>({
            driver: ApolloDriver,
            autoSchemaFile: true,
            context: ({ req }: { req: unknown }) => ({ req }),
          }),
        ],
        providers: [
          AdminOperationRecordsResolver,
          AuthResolver,
          // 本规格不测试登录 mutation；会话读取依旧走真实 resolver 和 JWT 复核。
          { provide: LoginWithPasswordUsecase, useValue: { execute: jest.fn() } },
          { provide: FetchUserInfoUsecase, useValue: { executeForLoginFlow: jest.fn() } },
          { provide: JwtStrategy, useValue: strategy },
          { provide: ListManagementAuditEventsUsecase, useValue: listUsecase },
        ],
      }).compile();
      authApp = authModule.createNestApplication();
      await authApp.init();
      const token = sign(
        {
          sub: level2AccountId,
          username: level2LoginName,
          email: null,
          accessGroup: [IdentityTypeEnum.SUPER_ADMIN],
          activeRole: IdentityTypeEnum.SUPER_ADMIN,
          type: 'access',
          credentialVersion: 0,
        },
        secret,
        { expiresIn: '5m' },
      );
      const identity = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${token}`)
        .send({
          query:
            'query { mySessionIdentity { accountId role adminLevel adminOrganizationId restriction } }',
        });
      expect(identity.body.errors).toBeUndefined();
      expect(identity.body.data.mySessionIdentity).toMatchObject({
        accountId: level2AccountId,
        role: 'SUPER_ADMIN',
        adminLevel: 2,
        adminOrganizationId: organizationId,
        restriction: 'NONE',
      });
      const body = {
        query: `query($pagination: PaginationArgs!) {
        managementAuditEvents(pagination: $pagination) { items { targetId result actorAdminLevel organizationId } }
      }`,
        variables: { pagination: { mode: 'OFFSET', page: 1, pageSize: 100 } },
      };
      const response = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${token}`)
        .send(body);
      expect(response.body.errors).toBeUndefined();
      expect(response.body.data.managementAuditEvents.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            targetId: restoreId,
            result: 'SUCCEEDED',
            actorAdminLevel: 2,
            organizationId,
          }),
        ]),
      );
      const tokenFor = (accountId: number, username: string) =>
        sign(
          {
            sub: accountId,
            username,
            email: null,
            accessGroup: [IdentityTypeEnum.SUPER_ADMIN],
            activeRole: IdentityTypeEnum.SUPER_ADMIN,
            type: 'access',
            credentialVersion: 0,
          },
          secret,
          { expiresIn: '5m' },
        );
      const globalResponse = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${tokenFor(level1AccountId, 'level-one-test')}`)
        .send(body);
      expect(globalResponse.body.errors).toBeUndefined();
      expect(globalResponse.body.data.managementAuditEvents.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ targetId: restoreId })]),
      );
      const otherResponse = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${tokenFor(otherAccount.accountId, otherAccount.loginName)}`)
        .send(body);
      expect(otherResponse.body.errors).toBeUndefined();
      expect(otherResponse.body.data.managementAuditEvents.items).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ targetId: restoreId })]),
      );
      const engineerToken = sign(
        {
          sub: engineer.accountId,
          username: engineerLogin,
          email: null,
          accessGroup: [IdentityTypeEnum.ENGINEER],
          activeRole: IdentityTypeEnum.ENGINEER,
          type: 'access',
          credentialVersion: 0,
        },
        secret,
        { expiresIn: '5m' },
      );
      const engineerIdentity = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${engineerToken}`)
        .send({ query: 'query { mySessionIdentity { accountId role restriction } }' });
      expect(engineerIdentity.body.errors).toBeUndefined();
      expect(engineerIdentity.body.data.mySessionIdentity).toMatchObject({
        accountId: engineer.accountId,
        role: 'ENGINEER',
      });
      const engineerResponse = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${engineerToken}`)
        .send(body);
      expect(engineerResponse.body.errors).toBeDefined();
      expect(engineerResponse.body.data?.managementAuditEvents).toBeUndefined();

      const customerToken = sign(
        {
          sub: customer.accountId,
          username: customerLogin,
          email: null,
          accessGroup: [IdentityTypeEnum.CUSTOMER],
          activeRole: IdentityTypeEnum.CUSTOMER,
          type: 'access',
          credentialVersion: 0,
        },
        secret,
        { expiresIn: '5m' },
      );
      const customerIdentity = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ query: 'query { mySessionIdentity { accountId role } }' });
      expect(customerIdentity.body.errors).toBeUndefined();
      expect(customerIdentity.body.data.mySessionIdentity).toMatchObject({
        accountId: customer.accountId,
        role: 'CUSTOMER',
      });
      const customerResponse = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', `Bearer ${customerToken}`)
        .send(body);
      expect(customerResponse.body.errors).toBeDefined();
      expect(customerResponse.body.data?.managementAuditEvents).toBeUndefined();

      const anonymous = await request(authApp.getHttpServer()).post('/graphql').send(body);
      expect(anonymous.body.errors).toBeDefined();
      expect(anonymous.body.data?.managementAuditEvents).toBeUndefined();
      const denied = await request(authApp.getHttpServer())
        .post('/graphql')
        .set('Authorization', 'Bearer invalid')
        .send(body);
      expect(denied.body.errors).toBeDefined();

      if (closeFailure === 'close' || closeFailure === 'body-and-close') {
        expect(await readRestoreEvents(restoreId, organizationId)).toEqual([
          expect.objectContaining({ result: 'SUCCEEDED' }),
        ]);
        const close = authApp.close.bind(authApp);
        jest.spyOn(authApp, 'close').mockImplementationOnce(async () => {
          // 先真正释放连接，再模拟关闭报错，避免故障注入自己制造打开的句柄。
          await close();
          throw new Error('TASK10_RQ_INJECTED_AUTH_CLOSE_FAILURE');
        });
        if (closeFailure === 'body-and-close') {
          throw new Error('TASK10_RQ_INJECTED_BODY_FAILURE');
        }
      }
    } catch (error) {
      errors.push({ stage: '用例断言', error });
    }
    try {
      await authApp?.close();
    } catch (error) {
      errors.push({ stage: '应用关闭', error });
    }
    // 审计及恢复副作用必须登记；afterAll 才能按现有台账精确回收。
    try {
      await registerRestoreFacts({ restoreId });
    } catch (error) {
      errors.push({ stage: '恢复夹具登记', error });
    }
    if (errors.length === 1) {
      throw errors[0].error;
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors.map(({ error }) => error),
        errors.map(({ stage, error }) => `[${stage}] ${String(error)}`).join(' | '),
      );
    }
  });

  it('实库复核处置事件幂等与提交回执读回', async () => {
    const restoreId = await seedRestore({ tag: 'incident-dedupe', accountId: level2AccountId });
    const service = moduleRef.get(ManagementAuditService);
    const params = {
      actorAccountId: level2AccountId,
      actorAdminLevel: 2,
      organizationId,
      restoreId,
      backupId: 'test-only',
      protectionBackupId: null,
      result: 'FAILED' as const,
      stage: LOCAL_RESTORE_AUDIT_STAGES.INCIDENT_RELEASE_RELEASED,
      operatorReason: '核实后解除冻结',
    };
    try {
      // 历史 TEXT 明细可能不是 JSON；不能阻止当前处置事件写入与查验。
      await dataSource.query(
        'INSERT INTO management_audit_event (event_id, actor_account_id, actor_admin_level, organization_id, operation, target_type, target_id, result, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          randomUUID(),
          level2AccountId,
          2,
          organizationId,
          'RESTORE_LOCAL_BUSINESS',
          'LOCAL_RESTORE',
          restoreId,
          'FAILED',
          '历史自由文本',
        ],
      );
      const terminal = {
        actorAccountId: level2AccountId,
        actorAdminLevel: 2 as const,
        organizationId,
        restoreId,
        backupId: 'test-only',
        protectionBackupId: null,
        operation: 'RESTORE_LOCAL_BUSINESS' as const,
        result: 'FAILED' as const,
        reasonCode: 'RESTORE_EXECUTION_FAILED',
      };
      await service.appendRestoreEvent({
        ...terminal,
        stage: LOCAL_RESTORE_AUDIT_STAGES.EXECUTION_ROLLED_BACK,
      });
      await service.appendRestoreEvent({
        ...terminal,
        stage: LOCAL_RESTORE_AUDIT_STAGES.EXECUTION_ROLLBACK_FAILED,
      });
      await service.appendRestoreEvent({
        ...terminal,
        stage: LOCAL_RESTORE_AUDIT_STAGES.EXECUTION_ROLLBACK_FAILED,
      });
      const terminalEvents = await readRestoreEvents(restoreId, organizationId);
      expect(
        terminalEvents.filter(
          (event) =>
            typeof event.detail === 'object' &&
            event.detail !== null &&
            'stage' in event.detail &&
            event.detail.stage === LOCAL_RESTORE_AUDIT_STAGES.EXECUTION_ROLLBACK_FAILED,
        ),
      ).toHaveLength(1);
      expect(
        await service.countRestoreIncidentEventsByStage({ restoreId, stage: params.stage }),
      ).toBe(0);
      await service.appendRestoreIncidentEvent(params);
      expect(
        await service.countRestoreIncidentEventsByStage({ restoreId, stage: params.stage }),
      ).toBe(1);
      await service.appendRestoreIncidentEvent({ ...params, operatorReason: '后续重复请求' });
      expect(
        await service.countRestoreIncidentEventsByStage({ restoreId, stage: params.stage }),
      ).toBe(1);
      const events = await readRestoreEvents(restoreId, organizationId);
      const matching = events.filter(
        (event) =>
          typeof event.detail === 'object' &&
          event.detail !== null &&
          'stage' in event.detail &&
          event.detail.stage === params.stage,
      );
      expect(matching).toHaveLength(1);
      expect(matching[0].detail).toMatchObject({
        stage: params.stage,
        reason: params.operatorReason,
      });
    } finally {
      await registerRestoreFacts({ restoreId });
    }
  });

  it.each([
    { mode: 'rollback-fails', stage: 'RESTORE_ROLLBACK_FAILED' },
    { mode: 'hold-release-fails', stage: 'RESTORE_HOLD_RETAINED' },
  ])('受控故障注入 $mode 时真实库保留冻结并记录正确终态', async ({ mode, stage }) => {
    const restoreId = await seedRestore({ tag: mode, accountId: level2AccountId });
    const writer = moduleRef.get<LocalRestoreRecordWriter>(LOCAL_RESTORE_RECORD_WRITER, {
      strict: false,
    });
    const writeSpy = jest
      .spyOn(writer, 'write')
      .mockRejectedValueOnce(new Error('test restore fault'));
    const holdService = moduleRef.get(LocalWriteHoldService);
    const releaseSpy = jest.spyOn(holdService, 'release');
    if (mode === 'rollback-fails') writeSpy.mockRejectedValueOnce(new Error('test rollback fault'));
    else releaseSpy.mockRejectedValueOnce(new Error('test release fault'));
    try {
      const result = await usecase.execute({ session: sessionFor(level2AccountId), restoreId });
      expect(result.status).toBe('FAILED');
      expect(result.holdRetained).toBe(true);
      const events = await readRestoreEvents(restoreId, organizationId);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            result: 'FAILED',
            detail: expect.objectContaining({ stage }),
          }),
        ]),
      );
      const holds: Array<{ status: string }> = await dataSource.query(
        'SELECT status FROM local_write_hold WHERE restore_id = ?',
        [restoreId],
      );
      expect(holds.some((hold) => hold.status === 'ACTIVE')).toBe(true);
      graphqlUser = {
        sub: level2AccountId,
        accountId: level2AccountId,
        username: level2LoginName,
        accessGroup: [IdentityTypeEnum.SUPER_ADMIN],
        activeRole: IdentityTypeEnum.SUPER_ADMIN,
        restriction: 'NONE',
        adminLevel: 2,
        adminOrganizationId: organizationId,
      };
      const response = await request(graphqlApp!.getHttpServer())
        .post('/graphql')
        .send({
          query: `query($pagination: PaginationArgs!) { managementAuditEvents(pagination: $pagination) {
          items { targetId result detail { stage reason } } } }`,
          variables: { pagination: { mode: 'OFFSET', page: 1, pageSize: 100 } },
        });
      expect(response.body.errors).toBeUndefined();
      expect(response.body.data.managementAuditEvents.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            targetId: restoreId,
            result: 'FAILED',
            detail: expect.objectContaining({ stage }),
          }),
        ]),
      );
    } finally {
      graphqlUser = null;
      writeSpy.mockRestore();
      releaseSpy.mockRestore();
      try {
        // 断言已证明冻结保留；只解除本次新建恢复的冻结，避免污染后续用例。
        await holdService.release({ installationId, organizationId, restoreId, now: new Date() });
      } finally {
        await registerRestoreFacts({ restoreId });
      }
    }
  });

  it('L4 授权可见：外公司二级管理员看不到本公司事件；一级看得到', async () => {
    const restoreId = await seedRestore({ tag: 'l2-visibility', accountId: level2AccountId });

    await usecase.execute({ session: sessionFor(level2AccountId), restoreId });
    await registerRestoreFacts({ restoreId });

    // 本公司二级管理员：可见
    expect((await readRestoreEvents(restoreId, organizationId)).length).toBeGreaterThan(0);
    // 外公司二级管理员：不可见（外公司数据区看不到本公司事件）
    expect((await readRestoreEvents(restoreId, 999999)).length).toBe(0);
    // 一级管理员（全局）：可见
    expect((await readRestoreEvents(restoreId, null)).length).toBeGreaterThan(0);
  });
});
