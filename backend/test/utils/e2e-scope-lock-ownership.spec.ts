// test/utils/e2e-scope-lock-ownership.spec.ts

/**
 * `local_write_scope_lock` 只读归属预检的离线反例。
 *
 * 全部用例只用 SQL 替身：不连接数据库、不读取环境文件、不发任何限制性语句。
 * 覆盖 Issue #11 S2 补充的四类边界：
 * 1. 造数前不存在但无法排除之后的外部写入者 ⇒ 不得认领；
 * 2. `INSERT IGNORE` 未证明插入成功（affectedRows=0）⇒ 不得认领；
 * 3. 键/归属事实漂移、出现台账外入向引用 ⇒ 在任何 UPDATE/DELETE 前拒绝；
 * 4. 预检通过后后续步骤失败 ⇒ 替身里"调用了 ROLLBACK"不等于真实 MySQL 已回滚。
 */
import type { QueryRunner } from 'typeorm';
import { runGuardedQueryRunnerTransaction } from './e2e-owned-fixture';
import {
  assertScopeLockAbsent,
  deleteScopeLockRowByPlan,
  planScopeLockCleanup,
  readScopeLockInstallationId,
  recordScopeLockCreationFact,
  runScopeLockCleanupStep,
  SCOPE_LOCK_UNIQUE_KEY,
  type ScopeLockCleanupPlan,
  type ScopeLockCreationFact,
  type ScopeLockQuery,
} from './e2e-scope-lock-ownership';

const INSTALLATION_ID = '5e9fb387-f37f-11f1-bba7-eeee73efc98d';
const ORGANIZATION_ID = 9904401;
const SCOPE = { installationId: INSTALLATION_ID, organizationId: ORGANIZATION_ID };

interface FakeIndex {
  readonly name: string;
  readonly nonUnique: number;
  readonly columns: readonly string[];
}

interface FakeDbOptions {
  readonly columns?: readonly string[];
  readonly indexes?: readonly FakeIndex[];
  readonly lockedRows?: readonly Record<string, unknown>[];
  readonly existingRows?: readonly Record<string, unknown>[];
  readonly inbound?: readonly Record<string, unknown>[];
  readonly installations?: readonly Record<string, unknown>[];
  /** DELETE 语句返回的 affectedRows；缺省 1 */
  readonly deleteAffectedRows?: number;
}

interface FakeDb {
  readonly statements: string[];
  /** 每次调用重新求值：语句在测试执行期间不断累积 */
  readonly destructive: () => string[];
  readonly query: ScopeLockQuery;
}

const DEFAULT_COLUMNS = ['id', 'installation_id', 'organization_id', 'created_at'] as const;

const DEFAULT_INDEXES: readonly FakeIndex[] = [
  { name: 'PRIMARY', nonUnique: 0, columns: ['id'] },
  { name: SCOPE_LOCK_UNIQUE_KEY, nonUnique: 0, columns: ['installation_id', 'organization_id'] },
];

const lockedRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 7,
  installation_id: INSTALLATION_ID,
  organization_id: ORGANIZATION_ID,
  created_at: '2026-12-09 12:00:00.000',
  ...overrides,
});

const createFakeDb = (options: FakeDbOptions = {}): FakeDb => {
  const statements: string[] = [];
  const columns = options.columns ?? DEFAULT_COLUMNS;
  const indexes = options.indexes ?? DEFAULT_INDEXES;

  const query: ScopeLockQuery = (sql, parameters) => {
    const text = sql.trim().replace(/\s+/g, ' ');
    statements.push(text);
    const reply = (value: unknown): Promise<unknown> => Promise.resolve(value);

    if (text.includes('information_schema.COLUMNS')) {
      return reply(columns.map((column) => ({ column_name: column })));
    }
    if (text.includes('information_schema.STATISTICS')) {
      return reply(
        indexes.flatMap((index) =>
          index.columns.map((column, position) => ({
            index_name: index.name,
            non_unique: index.nonUnique,
            seq_in_index: position + 1,
            column_name: column,
          })),
        ),
      );
    }
    if (text.includes('information_schema.KEY_COLUMN_USAGE')) {
      return reply(options.inbound ?? []);
    }
    if (text.includes('FROM local_installation')) {
      return reply(options.installations ?? [{ installation_id: INSTALLATION_ID }]);
    }
    if (text.includes('local_write_scope_lock') && text.includes('FOR UPDATE')) {
      // 断言只按唯一键的整组列定位
      expect(parameters).toEqual([INSTALLATION_ID, ORGANIZATION_ID]);
      return reply(options.lockedRows ?? [lockedRow()]);
    }
    if (text.includes('local_write_scope_lock') && text.includes('LIMIT 2')) {
      return reply(options.existingRows ?? []);
    }
    if (text.startsWith('DELETE FROM')) {
      return reply({ affectedRows: options.deleteAffectedRows ?? 1 });
    }
    return reply([]);
  };

  return {
    statements,
    destructive: (): string[] =>
      statements.filter((statement) => /^(UPDATE|DELETE|INSERT)/i.test(statement)),
    query,
  };
};

const creation = (rowId = '7'): ScopeLockCreationFact =>
  recordScopeLockCreationFact({ affectedRows: 1, insertId: rowId });

describe('范围锁行归属预检（离线，SQL 替身）', () => {
  it('造数前预检：0 行通过，命中即拒绝且只发 SELECT', async () => {
    const empty = createFakeDb();
    await expect(assertScopeLockAbsent(empty.query, SCOPE)).resolves.toBeUndefined();
    expect(empty.destructive()).toEqual([]);

    const taken = createFakeDb({ existingRows: [{ id: 9 }] });
    await expect(assertScopeLockAbsent(taken.query, SCOPE)).rejects.toThrow(/范围行先于本轮存在/);
    expect(taken.destructive()).toEqual([]);
  });

  it('造数前预检通过不等于归属证明：收尾时行存在但无创建事实 ⇒ 拒绝', async () => {
    const db = createFakeDb({ existingRows: [], lockedRows: [lockedRow({ id: 9 })] });
    // 造数前不存在只能证明那一刻的事实
    await assertScopeLockAbsent(db.query, SCOPE);
    // 之后出现的外部写入者无法排除：没有"本轮普通 INSERT 成功"的事实
    await expect(
      planScopeLockCleanup({ query: db.query, scope: SCOPE, creation: null }),
    ).rejects.toThrow(/无法证明本轮唯一写入者/);
    expect(db.destructive()).toEqual([]);
  });

  it('INSERT IGNORE 未插入（affectedRows=0）不得当成本轮插入成功', () => {
    expect(() => recordScopeLockCreationFact({ affectedRows: 0, insertId: 0 })).toThrow(
      /未证明本轮插入成功/,
    );
    expect(() => recordScopeLockCreationFact({ insertId: 7 })).toThrow(/未证明本轮插入成功/);
    expect(() => recordScopeLockCreationFact({ affectedRows: 1, insertId: 0 })).toThrow(
      /insertId 非法/,
    );
    expect(() => recordScopeLockCreationFact({ affectedRows: 2, insertId: 7 })).toThrow(
      /未证明本轮插入成功/,
    );
  });

  it('范围行 ID 与登记不一致（外部写入者）⇒ 拒绝且零破坏性语句', async () => {
    const db = createFakeDb({ lockedRows: [lockedRow({ id: 9 })] });
    await expect(
      planScopeLockCleanup({ query: db.query, scope: SCOPE, creation: creation('7') }),
    ).rejects.toThrow(/范围行 ID 与本轮插入不一致/);
    expect(db.destructive()).toEqual([]);
  });

  it('归属事实漂移 ⇒ 拒绝且零破坏性语句', async () => {
    const organization = createFakeDb({
      lockedRows: [lockedRow({ organization_id: ORGANIZATION_ID + 1 })],
    });
    await expect(
      planScopeLockCleanup({ query: organization.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(/organization_id 漂移/);

    const installation = createFakeDb({
      lockedRows: [lockedRow({ installation_id: '00000000-0000-0000-0000-000000000000' })],
    });
    await expect(
      planScopeLockCleanup({ query: installation.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(/installation_id 漂移/);

    const missingCreatedAt = createFakeDb({ lockedRows: [lockedRow({ created_at: null })] });
    await expect(
      planScopeLockCleanup({
        query: missingCreatedAt.query,
        scope: SCOPE,
        creation: creation(),
      }),
    ).rejects.toThrow(/created_at 为空/);

    expect(organization.destructive()).toEqual([]);
    expect(installation.destructive()).toEqual([]);
    expect(missingCreatedAt.destructive()).toEqual([]);
  });

  it('唯一键或列集合漂移 ⇒ 拒绝且零破坏性语句', async () => {
    const driftedColumns = createFakeDb({
      columns: [...DEFAULT_COLUMNS, 'write_scope'],
    });
    await expect(
      planScopeLockCleanup({ query: driftedColumns.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(/列集合与预期不一致/);

    const missingUnique = createFakeDb({
      indexes: [{ name: 'PRIMARY', nonUnique: 0, columns: ['id'] }],
    });
    await expect(
      planScopeLockCleanup({ query: missingUnique.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(new RegExp(`唯一键 ${SCOPE_LOCK_UNIQUE_KEY} 不符`));

    const reorderedUnique = createFakeDb({
      indexes: [
        { name: 'PRIMARY', nonUnique: 0, columns: ['id'] },
        {
          name: SCOPE_LOCK_UNIQUE_KEY,
          nonUnique: 0,
          columns: ['organization_id', 'installation_id'],
        },
      ],
    });
    await expect(
      planScopeLockCleanup({ query: reorderedUnique.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(new RegExp(`唯一键 ${SCOPE_LOCK_UNIQUE_KEY} 不符`));

    const nonUniqueScopeKey = createFakeDb({
      indexes: [
        { name: 'PRIMARY', nonUnique: 0, columns: ['id'] },
        {
          name: SCOPE_LOCK_UNIQUE_KEY,
          nonUnique: 1,
          columns: ['installation_id', 'organization_id'],
        },
      ],
    });
    await expect(
      planScopeLockCleanup({ query: nonUniqueScopeKey.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(/唯一键/);

    expect(driftedColumns.destructive()).toEqual([]);
    expect(missingUnique.destructive()).toEqual([]);
    expect(reorderedUnique.destructive()).toEqual([]);
    expect(nonUniqueScopeKey.destructive()).toEqual([]);
  });

  it('出现台账外入向引用 ⇒ 拒绝且零破坏性语句', async () => {
    const db = createFakeDb({
      inbound: [
        {
          constraint_name: 'fk_unexpected_scope_lock_reference',
          child_schema: 'lithography_issue11_s4_main',
          child_table: 'unexpected_table',
          child_column: 'scope_lock_id',
          parent_column: 'id',
        },
      ],
    });
    await expect(
      planScopeLockCleanup({ query: db.query, scope: SCOPE, creation: creation() }),
    ).rejects.toThrow(/存在台账外引用/);
    expect(db.destructive()).toEqual([]);
  });

  it('证据完整时只返回 PLAN，不执行删除', async () => {
    const db = createFakeDb();
    const plan = await planScopeLockCleanup({
      query: db.query,
      scope: SCOPE,
      creation: creation('7'),
    });

    expect(plan).toEqual({
      status: 'PLANNED_ONLY',
      table: 'local_write_scope_lock',
      where: { id: '7', installation_id: INSTALLATION_ID, organization_id: ORGANIZATION_ID },
      expected: { installation_id: INSTALLATION_ID, organization_id: ORGANIZATION_ID },
      order: 'BEFORE_FIXTURE_ROWS_AND_ORGANIZATION',
    });
    expect(db.statements.some((statement) => statement.includes('FOR UPDATE'))).toBe(true);
    expect(db.destructive()).toEqual([]);
  });

  it('安装标识读取：无安装身份返回 null，多行拒绝', async () => {
    const none = createFakeDb({ installations: [] });
    await expect(readScopeLockInstallationId(none.query)).resolves.toBeNull();

    const duplicated = createFakeDb({
      installations: [{ installation_id: INSTALLATION_ID }, { installation_id: INSTALLATION_ID }],
    });
    await expect(readScopeLockInstallationId(duplicated.query)).rejects.toThrow(/命中 2 行/);
  });
});

/**
 * 边界说明：替身里的 `ROLLBACK` 只是拒绝过程调用了驱动方法，
 * **不能**证明真实 MySQL 已回滚。这里断言的是"预检通过后后续失败时，
 * 收尾不会把调用成功当成提交成功"，真实回滚必须在 S4 用第二条物理连接读回。
 */
const createStuckRollbackRunner = (calls: string[]): QueryRunner => {
  let active = false;
  const settle = (): Promise<void> => Promise.resolve();
  return {
    manager: { query: (): Promise<unknown> => Promise.resolve([]) },
    databaseConnection: {
      destroy: (): Promise<void> => {
        calls.push('DESTROY');
        active = false;
        return settle();
      },
    },
    connect: (): Promise<void> => {
      calls.push('CONNECT');
      return settle();
    },
    startTransaction: (): Promise<void> => {
      calls.push('START TRANSACTION');
      active = true;
      return settle();
    },
    commitTransaction: (): Promise<void> => {
      calls.push('COMMIT');
      active = false;
      return settle();
    },
    rollbackTransaction: (): Promise<void> => {
      // 替身：调用返回成功，但事务状态保持不变（模拟真实回滚未生效）
      calls.push('ROLLBACK');
      return settle();
    },
    release: (): Promise<void> => {
      calls.push('RELEASE');
      return settle();
    },
    get isTransactionActive(): boolean {
      return active;
    },
  } as unknown as QueryRunner;
};

describe('预检通过后失败时的收尾证据边界（离线，SQL 替身）', () => {
  it('回滚调用返回成功不等于已回滚：事务仍活动时销毁独占连接，不宣称已提交', async () => {
    const calls: string[] = [];
    const outcome = await runGuardedQueryRunnerTransaction({
      createRunner: () => createStuckRollbackRunner(calls),
      label: '范围锁收尾',
      work: async (runner) => {
        // 预检通过后，后续步骤失败
        await runner.manager.query('SELECT 1');
        throw new Error('注入：预检通过后的删除步骤失败');
      },
    });

    expect(calls).toEqual(expect.arrayContaining(['ROLLBACK']));
    // 驱动仍报告事务活动 ⇒ 必须销毁连接，不能普通归池
    expect(calls).toEqual(expect.arrayContaining(['DESTROY']));
    expect(calls).not.toContain('RELEASE');
    expect(calls).not.toContain('COMMIT');
    expect(outcome.committed).toBe(false);
    expect(outcome.errors.join('；')).toContain('注入：预检通过后的删除步骤失败');
    // 真实"已回滚"只能在 S4 用第二条物理连接按真实 ID 读回确认，替身结果不作为证据
  });
});

describe('范围锁行专用删除（离线，SQL 替身）', () => {
  it('预检通过后按完整三列条件精确删除一次，零 UPDATE', async () => {
    const db = createFakeDb();
    await runScopeLockCleanupStep({
      manager: { query: db.query },
      scope: SCOPE,
      creation: creation('7'),
    });

    const deletes = db.statements.filter((statement) => statement.startsWith('DELETE FROM'));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toContain('`id` = ?');
    expect(deletes[0]).toContain('`installation_id` = ?');
    expect(deletes[0]).toContain('`organization_id` = ?');
    expect(db.statements.some((statement) => statement.startsWith('UPDATE'))).toBe(false);
    expect(db.destructive()).toEqual(deletes);
  });

  it('affectedRows≠1：拒绝并保留现场', async () => {
    const db = createFakeDb({ deleteAffectedRows: 0 });
    await expect(
      runScopeLockCleanupStep({
        manager: { query: db.query },
        scope: SCOPE,
        creation: creation('7'),
      }),
    ).rejects.toThrow(/范围锁行删除未命中/);
    expect(db.destructive().length).toBeGreaterThan(0);
  });

  it('预检拒绝（外部写入者）：零 DELETE、零 UPDATE', async () => {
    const db = createFakeDb({ lockedRows: [lockedRow({ id: 9 })] });
    await expect(
      runScopeLockCleanupStep({
        manager: { query: db.query },
        scope: SCOPE,
        creation: creation('7'),
      }),
    ).rejects.toThrow(/范围行 ID 与本轮插入不一致/);
    expect(db.destructive()).toEqual([]);
  });

  it('计划形态非法：不发任何语句', async () => {
    const forgedTable = {
      status: 'PLANNED_ONLY',
      table: 'organization',
      where: { id: '7', installation_id: INSTALLATION_ID, organization_id: ORGANIZATION_ID },
      expected: { installation_id: INSTALLATION_ID, organization_id: ORGANIZATION_ID },
      order: 'BEFORE_FIXTURE_ROWS_AND_ORGANIZATION',
    } as unknown as ScopeLockCleanupPlan;
    const forgedStatus = {
      ...forgedTable,
      table: 'local_write_scope_lock',
      status: 'EXECUTED',
    } as unknown as ScopeLockCleanupPlan;

    const db = createFakeDb();
    await expect(deleteScopeLockRowByPlan(db.query, forgedTable)).rejects.toThrow(/计划目标表/);
    await expect(deleteScopeLockRowByPlan(db.query, forgedStatus)).rejects.toThrow(/计划状态/);
    expect(db.statements).toHaveLength(0);
    expect(db.destructive()).toEqual([]);
  });
});
