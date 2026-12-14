// scripts/mock-data-loader.ts
//
// 独立 Mock Data 装载入口（S1-A 收口：编排顺序修正 + 显式私有配置 + 指纹拆分）。
//
// 用法：
//   预检（默认，只读，不写任何行、不认领目录、不发布文件）：
//     npm run mock-data -- --mode precheck --config-env <本轮私有配置文件> \
//       --expect-database <库名> --expect-server-uuid <实例UUID> --storage-root <原件根目录>
//   S2-A：在同一入口指定 --dataset s2-catalog；仅处理公司、账号和机型，不传 --storage-root。
//   写入（需显式确认；仍要求库名/实例 UUID/迁移历史/时区全部匹配）：
//     npm run mock-data -- --mode write --confirm APPLY-MOCK-DATA --config-env <文件> \
//       --expect-database <库名> --expect-server-uuid <实例UUID> --storage-root <目录>
//
// 配置边界：
//   --config-env 必须显式指定本轮私有配置文件（未指定/不存在/必需键缺失 → 连接前拒绝）；
//   文件值以 override 方式成为唯一来源，不回退 env/.env.development 或 env/.env.e2e，
//   不与进程遗留目标变量混用；DB_PASS 为必需键，进程遗留口令一律不继承（缺即连接前拒绝）。
//   必需键：DB_HOST/DB_PORT/DB_USER/DB_PASS/DB_NAME/DB_TIMEZONE/
//   FIELD_ENCRYPTION_KEY/FIELD_ENCRYPTION_IV；写入且需建号时另经专用通道
//   提供 MOCK_DATA_LOADER_PASSWORD（业务账号口令不进入任何提交物）。
//
// 执行顺序（runMockDataWriteFlow，见 mock-data-orchestration.ts）：
//   目标守卫（含时区强制核对）→ 只读归属预检 → 装载密码校验 →
//   事务{加锁复核+预检计划比对 → 目录认领 → 文件发布 → 受控写入} → 提交后回读。
//   认领/发布之前的任何拒绝零文件操作、零写入；事务未确认提交但文件已发布时保留不删除。
//
// 指纹口径（输出中分离）：
//   migrationHistoryFingerprint = 数据库已执行历史（timestamp:name 序列）哈希；
//   migrationFileFingerprint    = 代码侧迁移文件名+内容哈希（内容改、名不变 → 指纹变）。
//
// 加密同源证据（输出中区分，绝不输出密钥值）：
//   loaderLocalRoundtripOk = 装载器自身 key/iv 加解密往返（仅证明装载器能用它）；
//   apiSameSourceEvidence  = 仅当目标库已有数据集账号时，经 meta_digest 解密核对
//                            才可证明与 API 同源；空库标注 UNPROVABLE_EMPTY_TARGET。

import 'reflect-metadata';
import 'tsconfig-paths/register';

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';

import databaseConfig from '@src/infrastructure/config/database.config';
import { createMigrationDataSource } from '@src/infrastructure/database/incremental-migration';
import {
  resolveMigrationName,
  resolveMigrationTimestamp,
} from '@src/infrastructure/database/migration-schema-contract';
import {
  createFieldCipher,
  type FieldCipher,
} from '@src/infrastructure/field-encryption/field-encryption.cipher';
import { hashPasswordWithTimestamp } from '@src/core/account/policy/password-hashing.policy';
import { assertBootstrapPassword } from '@src/infrastructure/database/bootstrap-password';
import { DataSource, EntityManager } from 'typeorm';

import {
  MOCK_DATA_CREATED_AT,
  computeMockOriginalFileBytesForDataset,
  getMockCustomerAccount,
  MOCK_XC_DATASET,
} from './mock-data/mock-data-dataset';
import {
  assertMockStorageDirectoryLayout,
  claimMockStorageDirectory,
  MOCK_STORAGE_MARKER_FILENAME,
  publishMockFileAsset,
  verifyMockFileAsset,
} from './mock-data/mock-data-file-asset';
import { applyMockDataPlan, readMockDataState } from './mock-data/mock-data-plan';
import { MOCK_S2_CATALOG, runMockCatalog } from './mock-data/mock-data-catalog';
import { runMockRepair } from './mock-data/mock-data-repair';
import { mockRepairManifest, MOCK_REPAIR_VERSION } from './mock-data/mock-data-repair-dataset';
import { parseMockDataCliArgs } from './mock-data/mock-data-cli-options';
import { loadExplicitConfigEnv } from './mock-data/mock-data-config-env';
import {
  runMockDataPrecheckFlow,
  runMockDataWriteFlow,
  resolveApiSameSourceEvidence,
} from './mock-data/mock-data-orchestration';
import {
  assertMockDataTarget,
  assertTimezoneConsistency,
  computeMigrationFileFingerprint,
  type MockDataExecutor,
  type MockMigrationEntry,
} from './mock-data/mock-data-target';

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

function info(message: string): void {
  process.stdout.write(`${message}\n`);
}

function fail(message: string): never {
  process.stderr.write(`❌ ${message}\n`);
  process.exitCode = 1;
  throw new Error(message);
}

/** CLI 环境注入点；与 seed-mock.getSeedEnv 同口径，不打印值。 */
function loaderEnvironment(): NodeJS.ProcessEnv {
  // eslint-disable-next-line local-architecture/no-runtime-config-outside-wiring
  return process.env;
}

function readLoaderEnv(key: string): string | undefined {
  return loaderEnvironment()[key];
}

function readCodeSha(explicit: string | null): string {
  if (explicit) {
    return explicit;
  }
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

function buildLoaderCipher(): FieldCipher {
  const key = readLoaderEnv('FIELD_ENCRYPTION_KEY');
  const iv = readLoaderEnv('FIELD_ENCRYPTION_IV');
  if (!key || key.length < 16 || !iv || iv.length < 16) {
    fail(
      'FIELD_ENCRYPTION_KEY 和 FIELD_ENCRYPTION_IV 均需至少 16 个字符，且必须与 API 使用的配置一致',
    );
  }
  const cipher = createFieldCipher(key, iv);
  const probe = 'mock-data-consistency-probe';
  if (cipher.decrypt(cipher.encrypt(probe)) !== probe) {
    fail('字段加密配置往返校验失败（key/iv 组合异常）');
  }
  return cipher;
}

function readExpectedMigrations(
  database: string,
  timezone: string,
): { entries: MockMigrationEntry[]; migrationsDir: string } {
  // 仅用于离线读取仓库迁移清单；该 DataSource 永不连接。
  // TypeORM 只在 initialize() 时才构建迁移实例，因此这里按同一 glob
  // 用 TypeORM 同款加载器显式 require 迁移类，再以同一口径解析 name/timestamp。
  const offline = createMigrationDataSource({
    host: '127.0.0.1',
    port: 3306,
    username: 'offline-placeholder',
    password: '',
    database,
    timezone,
    charset: 'utf8mb4',
  });
  const optionMigrations: unknown = offline.options.migrations;
  const migrationGlobs = Array.isArray(optionMigrations)
    ? optionMigrations.filter((glob): glob is string => typeof glob === 'string')
    : [];
  if (migrationGlobs.length === 0) {
    throw new Error('无法从迁移 DataSource 读取迁移文件 glob；拒绝装载');
  }
  const loaded = loadRepositoryMigrationEntries(
    path.dirname(migrationGlobs.find((glob) => /\.ts$/.test(glob)) ?? migrationGlobs[0]),
  );
  const migrationsDir = path.dirname(
    migrationGlobs.find((glob) => /\.ts$/.test(glob)) ?? migrationGlobs[0],
  );
  return { entries: loaded, migrationsDir };
}

/**
 * 离线 require 迁移文件并解析稳定键（不连接任何数据库）。
 * TypeORM 只在 initialize() 时才构建迁移实例；本装载器的离线 DataSource 永不连接，
 * 因此按仓库迁移文件的同一命名白名单显式加载，再以同一口径解析 name/timestamp。
 */
function loadRepositoryMigrationEntries(migrationDir: string): MockMigrationEntry[] {
  if (!fs.existsSync(migrationDir) || !fs.statSync(migrationDir).isDirectory()) {
    throw new Error(`迁移目录不存在或不是目录：${migrationDir}`);
  }
  const nodeRequire = createRequire(__filename);
  const files = fs
    .readdirSync(migrationDir)
    .filter((name) => /\.migration\.(ts|js)$/.test(name))
    .sort();
  if (files.length === 0) {
    throw new Error(`迁移目录中没有任何迁移文件：${migrationDir}`);
  }
  const entries: MockMigrationEntry[] = [];
  for (const file of files) {
    const moduleExports: unknown = nodeRequire(path.join(migrationDir, file));
    const exported: unknown[] =
      moduleExports !== null && typeof moduleExports === 'object'
        ? Object.values(moduleExports as Record<string, unknown>)
        : [moduleExports];
    for (const candidate of exported) {
      if (typeof candidate !== 'function') {
        continue;
      }
      try {
        const instance = new (candidate as new () => unknown)();
        const name = resolveMigrationName(instance);
        const timestamp = resolveMigrationTimestamp(instance);
        entries.push({ name, timestamp });
      } catch {
        // 非迁移导出（无 name/timestamp 口径）：跳过。
      }
    }
  }
  if (entries.length === 0) {
    throw new Error('未从仓库迁移文件加载到任何迁移类；拒绝装载');
  }
  return entries.sort((a, b) => a.timestamp - b.timestamp);
}

function createStandaloneExecutor(source: DataSource): MockDataExecutor {
  return {
    query: async (sql, params) => {
      const rows: unknown = await source.query(sql, params ? [...params] : undefined);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
    execute: async (sql, params) => {
      const raw: unknown = await source.query(sql, params ? [...params] : undefined);
      const record = (raw ?? {}) as { affectedRows?: unknown; insertId?: unknown };
      return {
        affectedRows: typeof record.affectedRows === 'number' ? record.affectedRows : 0,
        insertId: typeof record.insertId === 'number' ? record.insertId : null,
      };
    },
  };
}

function createManagerExecutor(manager: EntityManager): MockDataExecutor {
  return {
    query: async (sql, params) => {
      const rows: unknown = await manager.query(sql, params ? [...params] : undefined);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
    execute: async (sql, params) => {
      const raw: unknown = await manager.query(sql, params ? [...params] : undefined);
      const record = (raw ?? {}) as { affectedRows?: unknown; insertId?: unknown };
      return {
        affectedRows: typeof record.affectedRows === 'number' ? record.affectedRows : 0,
        insertId: typeof record.insertId === 'number' ? record.insertId : null,
      };
    },
  };
}

type PrecheckFlowResult = Awaited<ReturnType<typeof runMockDataPrecheckFlow>>;

export async function runMockDataCli(argv: readonly string[]): Promise<void> {
  const options = parseMockDataCliArgs(argv);

  // 1) 显式私有配置：未指定/不存在/必需键缺失 → 连接前拒绝；无任何回退。
  const { resolvedPath: configEnvPath, startupNodeEnv } = loadExplicitConfigEnv(
    options.configEnv,
    loaderEnvironment(),
  );
  const configuredTimezone = readLoaderEnv('DB_TIMEZONE');
  if (!configuredTimezone) {
    fail('显式配置文件缺少 DB_TIMEZONE；时区同源核对要求显式指定');
  }

  // 2) 配置目标与声明一致（连接前）。
  const mysql = (databaseConfig() as { mysql: MysqlConnectionConfig }).mysql;
  if (!mysql.username || !mysql.database) {
    fail('数据库配置不完整，至少需要 DB_USER 和 DB_NAME');
  }
  if (mysql.database !== options.expectDatabase) {
    fail(
      `配置目标库（${mysql.database}）与 --expect-database（${options.expectDatabase}）不一致；装载器、API 与探针必须指向同一授权目标`,
    );
  }
  const configuredStorageRoot = readLoaderEnv('REFERENCE_DOCUMENT_STORAGE_DIR');
  if (
    options.mode === 'write' &&
    options.storageRoot &&
    configuredStorageRoot &&
    path.resolve(options.storageRoot) !== path.resolve(configuredStorageRoot)
  ) {
    fail(
      `--storage-root 与配置文件 REFERENCE_DOCUMENT_STORAGE_DIR 不同源：${options.storageRoot} ≠ ${configuredStorageRoot}`,
    );
  }

  // 3) 加密配置（装载器本地往返；与 API 同源的证据在预检后单独标注）。
  const cipher = buildLoaderCipher();
  const { entries: expectedMigrations, migrationsDir } = readExpectedMigrations(
    mysql.database,
    configuredTimezone,
  );
  const fileFingerprint = computeMigrationFileFingerprint(migrationsDir);
  const dataset = MOCK_XC_DATASET;
  const fileBytes = computeMockOriginalFileBytesForDataset(dataset);
  const customer = getMockCustomerAccount(dataset);

  const dataSource = new DataSource({
    type: 'mysql',
    host: mysql.host,
    port: mysql.port,
    username: mysql.username,
    password: mysql.password,
    database: mysql.database,
    timezone: configuredTimezone,
    charset: mysql.charset,
    extra: mysql.extra,
    entities: [],
    logging: false,
    synchronize: false,
    migrationsRun: false,
  });
  await dataSource.initialize();
  try {
    let activeExecutor = createStandaloneExecutor(dataSource);

    // 4) 目标守卫 + 时区强制核对（任何归属读取之前；不一致即停止）。
    const assertTarget = async () => {
      const facts = await assertMockDataTarget(activeExecutor, {
        nodeEnv: startupNodeEnv,
        expectedDatabase: options.expectDatabase,
        expectedServerUuid: options.expectServerUuid,
        mode: options.mode,
        confirm: options.confirm,
        expectedMigrations,
      });
      const timezone = await assertTimezoneConsistency(activeExecutor, configuredTimezone);
      return { facts, timezone };
    };

    if (options.dataset === 's2-repair') {
      const root = assertMockStorageDirectoryLayout(options.storageRoot, options.expectDatabase);
      const markerPath = path.join(root, MOCK_STORAGE_MARKER_FILENAME);
      let directoryOwned = false;
      const result = await runMockRepair({
        mode: options.mode,
        executor: activeExecutor,
        cipher,
        assertTarget: async () => {
          const { facts } = await assertTarget();
          const markerStat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
          if (markerStat) {
            if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
              throw new Error('S2-C 原件目录 marker 非普通文件');
            }
            const marker: unknown = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
            if (
              !marker ||
              typeof marker !== 'object' ||
              !('database' in marker) ||
              marker.database !== facts.database ||
              !('serverUuid' in marker) ||
              marker.serverUuid !== facts.serverUuid ||
              !('datasetVersion' in marker) ||
              marker.datasetVersion !== MOCK_REPAIR_VERSION
            ) {
              throw new Error('S2-C 原件目录不属于本库、实例与数据集版本');
            }
            directoryOwned = true;
          }
          return facts;
        },
        inTransaction: (fn) =>
          dataSource.transaction((manager) => fn(createManagerExecutor(manager))),
        verify: (file) => {
          const entry = fs.lstatSync(path.join(root, file.reference), { throwIfNoEntry: false });
          if (!entry) return 'MISSING';
          if (!directoryOwned || !entry.isFile() || entry.isSymbolicLink()) return 'MISMATCH';
          return verifyMockFileAsset(root, file.reference, file.byteSize, file.sha256).status;
        },
        claim: (target) => {
          claimMockStorageDirectory(root, target.database, target.serverUuid, MOCK_REPAIR_VERSION);
          directoryOwned = true;
        },
        publish: (file) =>
          publishMockFileAsset(
            root,
            file.reference,
            Buffer.from(file.text, 'utf8'),
            file.byteSize,
            file.sha256,
          ).status,
      });
      info(
        JSON.stringify(
          {
            mode: options.mode,
            datasetVersion: MOCK_REPAIR_VERSION,
            codeSha: readCodeSha(options.codeSha),
            migrationFileFingerprint: fileFingerprint.fingerprint,
            ...result,
            assets: mockRepairManifest(),
            apiSameSource: 'NOT_VERIFIED_BY_LOADER',
          },
          null,
          2,
        ),
      );
      return;
    }

    if (options.dataset === 's2-catalog') {
      // Same explicit connection, target and timezone guards. This catalog never takes a file port.
      const plan = await runMockCatalog({
        mode: options.mode,
        cipher,
        executor: activeExecutor,
        assertTarget,
        inTransaction: (fn) =>
          dataSource.transaction((manager) => fn(createManagerExecutor(manager))),
        hashForNewAccounts: () => {
          const password = readLoaderEnv('MOCK_DATA_LOADER_PASSWORD');
          if (!password) {
            throw new Error('创建固定 Mock 账号需要显式装载密码；未写入');
          }
          assertBootstrapPassword('S2-A 固定账号', password);
          return hashPasswordWithTimestamp(password, MOCK_DATA_CREATED_AT);
        },
      });
      info(
        JSON.stringify(
          {
            mode: options.mode,
            datasetVersion: MOCK_S2_CATALOG.version,
            codeSha: readCodeSha(options.codeSha),
            target: { database: options.expectDatabase, serverUuid: options.expectServerUuid },
            migrationFileFingerprint: fileFingerprint.fingerprint,
            plan,
            fieldEncryption: {
              loaderLocalRoundtripOk: true,
              apiSameSourceEvidence: resolveApiSameSourceEvidence(
                Object.keys(plan.existingAccountIds).length > 0,
              ),
              note: '已有密文可解密只证明装载器能读取对应字段；不证明与运行中的 API 同源。',
            },
            storage: 'NOT_USED',
          },
          null,
          2,
        ),
      );
      return;
    }

    // 5) 编排（预检与写入共用同一入口；依赖注入真实端口）。
    const readState = (lock: boolean) =>
      readMockDataState(activeExecutor, dataset, cipher, { lock });
    const verifyFile = () =>
      verifyMockFileAsset(
        options.storageRoot,
        dataset.originalFile.storageReference,
        fileBytes.byteSize,
        fileBytes.sha256,
      );

    type TargetPair = Awaited<ReturnType<typeof assertTarget>>;
    // 闭包内赋值用 holder 属性承载（保证 TS 收窄正确）。
    const guard: {
      timezoneFacts: TargetPair['timezone'] | null;
      targetFacts: TargetPair['facts'] | null;
    } = { timezoneFacts: null, targetFacts: null };
    let precheckAccountsExisted = false;
    let flowPlan: PrecheckFlowResult['plan'] | null = null;

    if (options.mode === 'precheck') {
      const result = await runMockDataPrecheckFlow({
        dataset,
        cipher,
        assertTarget: async () => {
          const both = await assertTarget();
          guard.timezoneFacts = both.timezone;
          guard.targetFacts = both.facts;
          return both.facts;
        },
        readState,
        verifyFile,
      });
      precheckAccountsExisted = result.precheckAccountsExisted;
      flowPlan = result.plan;
    } else {
      const result = await runMockDataWriteFlow({
        dataset,
        cipher,
        assertTarget: async () => {
          const both = await assertTarget();
          guard.timezoneFacts = both.timezone;
          guard.targetFacts = both.facts;
          return both.facts;
        },
        readState,
        inTransaction: (fn) =>
          dataSource.transaction(async (manager) => {
            const previous = activeExecutor;
            activeExecutor = createManagerExecutor(manager);
            try {
              return await fn();
            } finally {
              activeExecutor = previous;
            }
          }),
        claimDirectory: (database, serverUuid) => ({
          directory: claimMockStorageDirectory(
            options.storageRoot,
            database,
            serverUuid,
            dataset.datasetVersion,
          ),
        }),
        publishFile: () => {
          const publication = publishMockFileAsset(
            options.storageRoot,
            dataset.originalFile.storageReference,
            Buffer.from(dataset.originalFile.content, 'utf8'),
            fileBytes.byteSize,
            fileBytes.sha256,
          );
          return {
            status: publication.status,
            publishedPath: publication.publishedPath,
            stagingPath: publication.stagingPath,
          };
        },
        verifyFile,
        apply: (plan, passwordHash) =>
          applyMockDataPlan(activeExecutor, dataset, plan, { cipher, passwordHash }),
        loaderPassword: readLoaderEnv('MOCK_DATA_LOADER_PASSWORD') ?? null,
        assertPasswordPolicy: assertBootstrapPassword,
        hashPassword: (password) => hashPasswordWithTimestamp(password, MOCK_DATA_CREATED_AT),
      });
      precheckAccountsExisted = result.precheckAccountsExisted;
      flowPlan = result.plan;
    }

    const targetFacts = guard.targetFacts;
    const timezoneFacts = guard.timezoneFacts;
    if (!targetFacts || !timezoneFacts || !flowPlan) {
      fail('内部状态异常：目标守卫或预检结果缺失');
    }

    // 6) 脱敏指纹输出（不含密码/令牌/密钥值）。
    const fingerprint = {
      codeSha: readCodeSha(options.codeSha),
      configEnvFile: configEnvPath,
      datasetVersion: dataset.datasetVersion,
      database: targetFacts.database,
      serverUuid: targetFacts.serverUuid,
      serverVersion: targetFacts.serverVersion,
      migrationHistoryFingerprint: targetFacts.migrationFingerprint,
      migrationHistoryExecutedCount: targetFacts.executedMigrationCount,
      migrationFileFingerprint: fileFingerprint.fingerprint,
      migrationFileCount: fileFingerprint.fileCount,
      timezone: {
        configured: configuredTimezone,
        session: timezoneFacts.session,
        global: timezoneFacts.global,
        system: timezoneFacts.system,
        consistency: timezoneFacts.consistency,
        note: '时区不一致或无法证明一致时已在装载前停止',
      },
      fieldEncryption: {
        loaderLocalRoundtripOk: true,
        apiSameSourceEvidence: resolveApiSameSourceEvidence(precheckAccountsExisted),
        note: '本地往返只证明装载器能用自己的密钥；已有密文可解密不证明 API 同源；须在实库阶段用真实 API 请求核对，不输出密钥值',
      },
      stableKeys: {
        organizationCode: dataset.organization.code,
        loginNames: dataset.accounts.map((account) => account.loginName),
        modelCode: dataset.equipmentModel.code,
        requestNo: dataset.repairRequest.requestNo,
        intakeRecordUuid: dataset.repairRequest.intakeRecordUuid,
        repairRecordUuid: dataset.repairRequest.repairRecordUuid,
        fileId: dataset.originalFile.fileId,
        storageReference: dataset.originalFile.storageReference,
      },
      originalFile: {
        mimeType: dataset.originalFile.mimeType,
        byteSize: fileBytes.byteSize,
        sha256: fileBytes.sha256,
        boundRequestNo: dataset.repairRequest.requestNo,
      },
    };

    if (options.mode === 'precheck') {
      info(
        JSON.stringify(
          {
            mode: 'precheck',
            plan: flowPlan,
            storage: { root: options.storageRoot, note: '预检不创建目录或文件' },
            fingerprint,
          },
          null,
          2,
        ),
      );
      info('预检完成：未写入任何行、未认领目录、未发布文件。');
      return;
    }

    info(
      JSON.stringify(
        {
          mode: 'write',
          plan: flowPlan,
          fingerprint,
        },
        null,
        2,
      ),
    );
    info(
      `写入完成：工单 ${dataset.repairRequest.requestNo}，提交人 ${customer.loginName}；文件发布与数据库引用同事务提交，未确认提交时已保留诊断。`,
    );
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  void runMockDataCli(process.argv.slice(2)).catch((caught: unknown) => {
    const message = caught instanceof Error ? caught.message : String(caught);
    process.stderr.write(`❌ Mock Data 装载失败: ${message}\n`);
    process.exitCode = 1;
  });
}
