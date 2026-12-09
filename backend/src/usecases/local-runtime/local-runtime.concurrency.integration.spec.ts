/// <reference types="jest" />
import type { UsecaseSession } from '@app-types/auth/session.types';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { loadExplicitEnvConfig } from '@src/infrastructure/database/incremental-migration';
import { createTypeOrmPersistenceTransactionContext } from '@src/infrastructure/database/transaction/typeorm-persistence-transaction-context';
import { TypeOrmTransactionModule } from '@src/infrastructure/database/transaction/typeorm-transaction.module';
import { LoggerModule } from '@src/infrastructure/logger/logger.module';
import { LithographyModule } from '@src/modules/lithography/lithography.module';
import { LocalRuntimeService } from '@src/modules/lithography/local-runtime.service';
import type { LocalUploadTaskInsertData } from '@src/modules/lithography/local-runtime.types';
import {
  assertManagerOnExpectedE2eDatabase,
  assertPhysicalCleanupConsent,
} from '../../../test/utils/e2e-db-guard';
import {
  assertFixtureIdsAvailable,
  assertRegisteredRowsAbsent,
  finalizeFixtureTeardown,
  OwnedFixtureLedger,
  runGuardedQueryRunnerTransaction,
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
  matchesOriginalInstallation,
  planInstallationRestore,
} from '../../../test/utils/installation-restore-guard';
import {
  assertLockObservationCapability,
  runTwoBranchTransactionRace,
} from '../../../test/utils/upload-race-runner';
import { join } from 'path';
import { DataSource, type QueryRunner } from 'typeorm';
import { LocalRuntimeUsecasesModule } from './local-runtime-usecases.module';
import { UpdateLocalRuntimeSettingsUsecase } from './update-local-runtime-settings.usecase';

/**
 * 本地运行数据真实 MySQL 并发验收（上传幂等入队、设置补丁合并）。
 *
 * 默认跳过；启用时必须显式声明隔离库与清理许可：
 *   LOCAL_RUNTIME_CONCURRENCY_INTEGRATION=1 E2E_ALLOW_PHYSICAL_CLEANUP=1 \
 *     E2E_FIXTURE_ENV_FILE=<独立实例配置> \
 *     npx jest src/usecases/local-runtime/local-runtime.concurrency.integration.spec.ts --runInBand
 *
 * 环境文件默认仍为 env/.env.e2e；显式设置 E2E_FIXTURE_ENV_FILE 时改读该文件。
 * 实例绑定：环境文件必须声明 E2E_FIXTURE_EXPECTED_SERVER_UUID；业务连接（本入口的
 * 锁观察复用同一连接，无独立观察连接）在任何夹具写入或设置修改之前核验实际
 * DATABASE() 与 @@server_uuid，任一不符即失败关闭（PR #45 Request changes；
 * 离线回归见 test/utils/e2e-entry-fixture-target.spec.ts）。
 *
 * 竞争同步点来自真实锁等待（performance_schema.data_lock_waits），
 * 不使用固定 sleep 猜测执行顺序。
 *
 * 夹具策略：环境门禁通过后才允许写入；上传任务按返回 ID 立即登记，
 * 清理只按登记 ID 精确删除；安装设置按原始值受控恢复，不删除任何共享行。
 */
const ENABLED = process.env.LOCAL_RUNTIME_CONCURRENCY_INTEGRATION === '1';
const describeIntegration = ENABLED ? describe : describe.skip;

const ROUND_TAG = 'LOCAL-RUNTIME-CONC';

// 模块级状态：入口门禁包装函数（导出给离线回归共用）需要在门禁全部通过时置位
let setupAllowed = false;

/**
 * 本地运行时并发入口的启动门禁序列：beforeAll 与离线回归
 * （test/utils/e2e-entry-fixture-target.spec.ts）共用同一段代码。本入口无独立
 * 观察连接，锁观察能力门禁与实例核验作用于同一条业务连接。
 */
export interface LocalRuntimeConcurrencyGatePorts extends Pick<
  EntryFixtureGatePorts,
  'prepareConnections' | 'initializeFixtures'
> {
  readonly env: NodeJS.ProcessEnv;
  readonly assertObservationCapability?: EntryFixtureGatePorts['assertObservationCapability'];
  readonly onGatePassed?: () => void;
}

export const runLocalRuntimeConcurrencyEntryGate = async (
  ports: LocalRuntimeConcurrencyGatePorts,
): Promise<EntryFixtureGateResult> =>
  runEntryFixtureTargetGate(
    {
      roundTag: ROUND_TAG,
      declaredDatabase: ports.env.LOCAL_RUNTIME_INTEGRATION_DATABASE ?? 'lithography_e2e',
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
const FIXTURE_KEYS = [
  'CONC-S5C-SAME-KEY',
  'CONC-S5C-TARGET-A',
  'CONC-S5C-TARGET-B',
  'CONC-PARTIAL-OK',
];
const FIXTURE_ENTITY_LOCAL_ID = 9904621;
const SETTINGS_SITE_NAME = 'S5C 并发站点';

const SETTINGS_SESSION: UsecaseSession = {
  accountId: 9904601,
  roles: ['SUPER_ADMIN'],
  activeRole: 'SUPER_ADMIN',
} as UsecaseSession;

type InstallationOrigin = {
  local_site_name: string | null;
  auto_upload_enabled: boolean | number;
  backup_interval_days: number;
  updated_at: Date;
};

jest.setTimeout(180_000);

describeIntegration('本地运行数据真实并发验收', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let localRuntimeService: LocalRuntimeService;
  let updateSettingsUsecase: UpdateLocalRuntimeSettingsUsecase;
  let installationId = '';
  let originalInstallation: InstallationOrigin | null = null;
  let settingsInterval: number | null = null;
  let expectedDatabase = '';
  const ledger = new OwnedFixtureLedger(ROUND_TAG);

  const query = async <T = Record<string, unknown>>(
    sql: string,
    parameters?: unknown[],
  ): Promise<T[]> => dataSource.query<T[]>(sql, parameters);

  const readLockWaiterCount = async (): Promise<number> => {
    const rows = await query<{ total: number | string }>(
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
    throw new Error(`等待锁竞争超时：期望 ${expected} 个等待者，实际观察到 ${observed} 个。`);
  };

  const readOriginInstallation = async (): Promise<InstallationOrigin> => {
    const rows = await query<InstallationOrigin>(
      `SELECT local_site_name, auto_upload_enabled, backup_interval_days, updated_at
         FROM local_installation WHERE id = 1`,
    );
    if (!rows[0]) {
      throw new Error('隔离库缺少本地安装身份（local_installation id=1），拒绝继续。');
    }
    return rows[0];
  };

  /** 固定幂等键/目标版本已被占用时不创建、不覆盖，直接失败保留原数据 */
  const assertFixtureKeysAvailable = async (): Promise<void> => {
    const rows = await query<{ id: number }>(
      `SELECT id FROM local_upload_task
        WHERE idempotency_key IN (${FIXTURE_KEYS.map(() => '?').join(', ')})
           OR (installation_id = ? AND entity_local_id = ?)`,
      [...FIXTURE_KEYS, installationId, FIXTURE_ENTITY_LOCAL_ID],
    );
    if (rows.length > 0) {
      throw new Error(
        `上传任务夹具键已被占用（${rows.map((row) => row.id).join(', ')}），拒绝创建并保留原数据。`,
      );
    }
  };

  type UploadRaceOutcome = { taskId: number; created: boolean };
  type UploadRaceRawResult = { task: { id: number }; created: boolean };

  /** 把竞争分支的原始入队结果转换为断言用结果 */
  const toUploadRaceOutcome = (
    settled: PromiseSettledResult<UploadRaceRawResult>,
  ): PromiseSettledResult<UploadRaceOutcome> =>
    settled.status === 'fulfilled'
      ? {
          status: 'fulfilled',
          value: { taskId: settled.value.task.id, created: settled.value.created },
        }
      : settled;

  /**
   * 提交成功后立即按**创建输入与实际返回 ID**同步登记，不做 SELECT。
   * 若在登记前依赖回读，回读失败会让已提交行从账本与残留核对中消失。
   * 未创建任务的竞争分支不重复登记。
   */
  const registerCommittedTask = (
    result: UploadRaceRawResult,
    payload: Omit<LocalUploadTaskInsertData, 'installationId'>,
  ): void => {
    if (!result.created) return;
    ledger.registerCreated('local_upload_task', result.task.id, {
      installation_id: installationId,
      entity_type: payload.entityType,
      entity_local_id: payload.entityLocalId,
      entity_version: payload.entityVersion,
      idempotency_key: payload.idempotencyKey,
    });
  };

  const describeSettledReason = (reason: unknown): string =>
    reason instanceof Error ? reason.message : String(reason);

  const assertNoRaceTeardownErrors = (errors: readonly string[]): void => {
    if (errors.length > 0) {
      throw new Error(`上传竞争分支收尾失败：${errors.join('；')}`);
    }
  };

  /**
   * 用两条独立事务调用真实模块服务：先让 A 完成插入但不提交，
   * 再让 B 在唯一键上等待，最后放行 A 提交，验证 B 的冲突后锁定回读路径。
   * 连接、事务、等待与释放均由统一竞争执行器托管，异常路径不提交。
   */
  const runUploadRace = async (
    first: Omit<LocalUploadTaskInsertData, 'installationId'>,
    second: Omit<LocalUploadTaskInsertData, 'installationId'>,
  ): Promise<
    [PromiseSettledResult<UploadRaceOutcome>, PromiseSettledResult<UploadRaceOutcome>]
  > => {
    const race = await runTwoBranchTransactionRace<UploadRaceRawResult>({
      createRunner: () => dataSource.createQueryRunner(),
      runFirst: (runner) =>
        localRuntimeService.enqueueUploadTask(
          { installationId, ...first },
          createTypeOrmPersistenceTransactionContext(runner.manager),
        ),
      runSecond: (runner) =>
        localRuntimeService.enqueueUploadTask(
          { installationId, ...second },
          createTypeOrmPersistenceTransactionContext(runner.manager),
        ),
      waitForCompetition: () => waitForLockWaiters(1),
      onFirstCommitted: (result) => {
        registerCommittedTask(result, first);
        return Promise.resolve();
      },
      onSecondCommitted: (result) => {
        registerCommittedTask(result, second);
        return Promise.resolve();
      },
    });
    assertNoRaceTeardownErrors(race.errors);
    return [toUploadRaceOutcome(race.first), toUploadRaceOutcome(race.second)];
  };

  const expectFulfilled = (
    result: PromiseSettledResult<UploadRaceOutcome>,
    label: string,
  ): UploadRaceOutcome => {
    if (result.status !== 'fulfilled') {
      throw new Error(`${label} 执行失败：${describeSettledReason(result.reason)}`);
    }
    return result.value;
  };

  /**
   * 恢复安装设置：同一事务内先锁定行、核验当前值只可能是「原始值」或「本轮设置用例写入值」，
   * 再按原始值写回并在同一连接内核对；任一步不符即放弃写入，避免覆盖他人数据。
   * 连接、事务、回滚、销毁与释放统一由守卫收尾，失败阶段逐项上报。
   */
  const restoreInstallation = async (): Promise<string[]> => {
    if (!originalInstallation || settingsInterval === null) {
      return ['缺少安装设置原始值或本轮设置值，未执行恢复'];
    }
    const origin = originalInstallation;
    const runInterval = settingsInterval;
    const outcome = await runGuardedQueryRunnerTransaction({
      createRunner: () => dataSource.createQueryRunner(),
      label: '安装设置恢复',
      work: async (runner) => {
        assertPhysicalCleanupConsent();
        await assertManagerOnExpectedE2eDatabase(runner.manager, expectedDatabase);
        const rows = (await runner.query(
          `SELECT local_site_name, auto_upload_enabled, backup_interval_days, updated_at
             FROM local_installation WHERE id = 1 FOR UPDATE`,
        )) as InstallationOrigin[];
        const current = rows[0];
        if (!current) {
          throw new Error('安装设置行缺失，拒绝写回');
        }
        // 本轮设置用例只会写入站点名与备份周期；其余组合视为外部改写，整批放弃写回
        const decision = planInstallationRestore(origin, current, SETTINGS_SITE_NAME, runInterval);
        if (!decision.allowed) {
          throw new Error(decision.reason);
        }
        await runner.query(
          `UPDATE local_installation
              SET local_site_name = ?, auto_upload_enabled = ?, backup_interval_days = ?, updated_at = ?
            WHERE id = 1
              AND local_site_name <=> ?
              AND auto_upload_enabled <=> ?
              AND backup_interval_days <=> ?
              AND updated_at <=> ?`,
          [
            origin.local_site_name,
            origin.auto_upload_enabled,
            origin.backup_interval_days,
            origin.updated_at,
            current.local_site_name,
            current.auto_upload_enabled,
            current.backup_interval_days,
            current.updated_at,
          ],
        );
        const restoredRows = (await runner.query(
          `SELECT local_site_name, auto_upload_enabled, backup_interval_days, updated_at
             FROM local_installation WHERE id = 1`,
        )) as InstallationOrigin[];
        const restored = restoredRows[0];
        if (!restored || !matchesOriginalInstallation(origin, restored)) {
          throw new Error('安装设置恢复后与原始值不一致');
        }
      },
    });
    return [...outcome.errors];
  };

  beforeAll(async () => {
    // 启动门禁（显式配置、预期实例 UUID、业务连接的 DATABASE()/@@server_uuid 核验、
    // 既有清理许可与库名白名单、锁观察能力）全部通过后才进入夹具初始化；
    // 校验失败时 setupAllowed 保持 false，afterAll 清理步骤按既有门禁跳过
    const gateResult = await runLocalRuntimeConcurrencyEntryGate({
      env: process.env,
      prepareConnections: async (config) => {
        moduleRef = await Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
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
            LocalRuntimeUsecasesModule,
          ],
        }).compile();

        dataSource = moduleRef.get(DataSource);
        return [
          { label: '业务连接（含锁观察）', source: dataSource },
        ] satisfies EntryFixtureGateConnection[];
      },
      initializeFixtures: async () => {
        // 设置用例的 SUPER_ADMIN 会话需要可复核的账号行（admin_level=1 一级，全局范围）：
        // 本轮以固定 ID 显式创建并登记，不再依赖环境遗留数据（此前从未实库运行过本 spec，
        // 旧实例中的同名账号属于更早夹具轮次，不属于本 spec 的事实来源）
        await assertFixtureIdsAvailable(
          dataSource,
          'base_user_account',
          [SETTINGS_SESSION.accountId],
          ROUND_TAG,
        );
        await query(
          `INSERT INTO base_user_account (id, login_name, login_password, status, admin_level)
           VALUES (?, 's5c_runtime_admin_9904601', 's5c-local-runtime-fixture', 'ACTIVE', 1)`,
          [SETTINGS_SESSION.accountId],
        );
        ledger.registerCreated('base_user_account', SETTINGS_SESSION.accountId, {
          login_name: 's5c_runtime_admin_9904601',
          status: 'ACTIVE',
          admin_level: 1,
        });
        // 先登记原始设置，后续任何写入成功后断言失败都按原值条件恢复
        originalInstallation = await readOriginInstallation();
        const originalInterval = Number(originalInstallation.backup_interval_days);
        settingsInterval = originalInterval >= 365 ? originalInterval - 1 : originalInterval + 1;
        const installationRows = await query<{ installation_id: string }>(
          'SELECT installation_id FROM local_installation WHERE id = 1',
        );
        installationId = installationRows[0]?.installation_id ?? '';
        if (!installationId) {
          throw new Error('隔离库缺少本地安装身份标识，拒绝继续。');
        }
        await assertFixtureKeysAvailable();
        localRuntimeService = moduleRef.get(LocalRuntimeService);
        updateSettingsUsecase = moduleRef.get(UpdateLocalRuntimeSettingsUsecase);
      },
    });
    expectedDatabase = gateResult.database;
  });

  afterAll(async () => {
    await finalizeFixtureTeardown({
      steps: [
        {
          label: `清理夹具（目标库 ${expectedDatabase || '(未确认)'}）`,
          run: async () => {
            if (!setupAllowed) return;
            await runOwnedFixtureCleanup({
              dataSource,
              expectedDatabase,
              rows: ledger.list(),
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
          label: '恢复安装设置',
          run: async () => {
            if (!setupAllowed || originalInstallation === null) return;
            const restoreErrors = await restoreInstallation();
            if (restoreErrors.length > 0) {
              throw new Error(restoreErrors.join('；'));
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

  it('相同幂等键并发入队：仅一个任务，竞争方返回同一任务且无死锁', async () => {
    const data = {
      entityType: 'ATTACHMENT' as const,
      entityLocalId: 9904620,
      entityVersion: 'v1',
      idempotencyKey: 'CONC-S5C-SAME-KEY',
    };
    const settled = await runUploadRace(data, data);
    const first = expectFulfilled(settled[0], '先写入分支');
    const second = expectFulfilled(settled[1], '竞争分支');
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.taskId).toBe(first.taskId);

    const rows = await query<{ total: number | string }>(
      "SELECT COUNT(*) AS total FROM local_upload_task WHERE installation_id = ? AND idempotency_key = 'CONC-S5C-SAME-KEY'",
      [installationId],
    );
    expect(Number(rows[0]?.total ?? 0)).toBe(1);
  });

  it('相同目标与版本但不同幂等键并发入队：仅一个任务，竞争方按同一任务返回', async () => {
    const first = {
      entityType: 'ATTACHMENT' as const,
      entityLocalId: FIXTURE_ENTITY_LOCAL_ID,
      entityVersion: 'v1',
      idempotencyKey: 'CONC-S5C-TARGET-A',
    };
    const second = {
      entityType: 'ATTACHMENT' as const,
      entityLocalId: FIXTURE_ENTITY_LOCAL_ID,
      entityVersion: 'v1',
      idempotencyKey: 'CONC-S5C-TARGET-B',
    };
    const settled = await runUploadRace(first, second);

    const openedTask = expectFulfilled(settled[0], '先写入分支');
    const racedTask = expectFulfilled(settled[1], '竞争分支');
    expect(openedTask.created).toBe(true);
    expect(racedTask.created).toBe(false);
    expect(racedTask.taskId).toBe(openedTask.taskId);

    const rows = await query<{ total: number | string; task_keys: string }>(
      `SELECT COUNT(*) AS total, GROUP_CONCAT(idempotency_key ORDER BY idempotency_key) AS task_keys
         FROM local_upload_task WHERE installation_id = ? AND entity_local_id = ?`,
      [installationId, FIXTURE_ENTITY_LOCAL_ID],
    );
    expect(Number(rows[0]?.total ?? 0)).toBe(1);
    expect(rows[0]?.task_keys).toBe('CONC-S5C-TARGET-A');
  });

  it('并发一方失败：成功入队的任务已登记并由受保护清理收尾', async () => {
    const successPayload = {
      entityType: 'ATTACHMENT' as const,
      entityLocalId: 9904622,
      entityVersion: 'v1',
      idempotencyKey: 'CONC-PARTIAL-OK',
    };
    // 空幂等键违反 CHECK 约束，用来制造必然失败的另一分支
    const failurePayload = {
      entityType: 'ATTACHMENT' as const,
      entityLocalId: 9904623,
      entityVersion: 'v1',
      idempotencyKey: '',
    };

    const race = await runTwoBranchTransactionRace<UploadRaceRawResult>({
      createRunner: () => dataSource.createQueryRunner(),
      runFirst: (runner) =>
        localRuntimeService.enqueueUploadTask(
          { installationId, ...successPayload },
          createTypeOrmPersistenceTransactionContext(runner.manager),
        ),
      runSecond: (runner) =>
        localRuntimeService.enqueueUploadTask(
          { installationId, ...failurePayload },
          createTypeOrmPersistenceTransactionContext(runner.manager),
        ),
      // 失败分支由 CHECK 约束决定，不需要等待锁竞争即可放行成功分支
      waitForCompetition: () => Promise.resolve(),
      onFirstCommitted: (result) => {
        registerCommittedTask(result, successPayload);
        return Promise.resolve();
      },
      onSecondCommitted: (result) => {
        registerCommittedTask(result, failurePayload);
        return Promise.resolve();
      },
    });
    assertNoRaceTeardownErrors(race.errors);

    expect(race.first.status).toBe('fulfilled');
    expect(race.second.status).toBe('rejected');
    const created = expectFulfilled(toUploadRaceOutcome(race.first), '成功分支');
    expect(ledger.has('local_upload_task', created.taskId)).toBe(true);

    const rows = await query<{ total: number | string }>(
      'SELECT COUNT(*) AS total FROM local_upload_task WHERE idempotency_key = ?',
      ['CONC-PARTIAL-OK'],
    );
    expect(Number(rows[0]?.total ?? 0)).toBe(1);
  });

  it('本地设置并发修改不同字段：两个补丁均保留，不发生读—合并—写覆盖', async () => {
    if (!originalInstallation || settingsInterval === null) {
      throw new Error('缺少安装设置原始值，拒绝执行并发设置用例。');
    }
    const nextInterval = settingsInterval;
    const siteName = SETTINGS_SITE_NAME;

    const runner: QueryRunner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let released = false;
    try {
      await runner.query('SELECT id FROM local_installation WHERE id = 1 FOR UPDATE');
      const site = updateSettingsUsecase.execute({
        session: SETTINGS_SESSION,
        settings: { localSiteName: siteName },
      });
      await waitForLockWaiters(1);
      const interval = updateSettingsUsecase.execute({
        session: SETTINGS_SESSION,
        settings: { backupIntervalDays: nextInterval },
      });
      await waitForLockWaiters(2);
      released = true;
      await runner.commitTransaction();
      await Promise.all([site, interval]);
    } finally {
      if (!released && runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
      await runner.release();
    }

    const rows = await query<InstallationOrigin>(
      'SELECT local_site_name, auto_upload_enabled, backup_interval_days, updated_at FROM local_installation WHERE id = 1',
    );
    expect(rows[0]?.local_site_name).toBe(siteName);
    expect(Number(rows[0]?.backup_interval_days)).toBe(nextInterval);
    expect(Boolean(rows[0]?.auto_upload_enabled)).toBe(
      Boolean(originalInstallation.auto_upload_enabled),
    );
  });
});
