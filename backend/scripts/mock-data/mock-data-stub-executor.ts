// scripts/mock-data/mock-data-stub-executor.ts
//
// 仅供离线 spec 使用：SQL 替身执行器（不连接任何数据库、不写任何文件）。
// 生产代码不得引用本模块。

import type { MockDataExecutor, MockDataExecuteResult } from './mock-data-target';

export type StubRowSource = (
  sql: string,
  params: readonly unknown[],
) => Record<string, unknown>[] | null;

export interface RecordedStatement {
  readonly sql: string;
  readonly params?: readonly unknown[];
}

export class StubMockExecutor implements MockDataExecutor {
  readonly statements: RecordedStatement[] = [];
  readonly mutations: RecordedStatement[] = [];
  private nextInsertId = 5000;

  constructor(private readonly sources: readonly StubRowSource[]) {}

  query(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    this.statements.push({ sql, params });
    const resolvedParams = params ?? [];
    for (const source of this.sources) {
      const rows = source(sql, resolvedParams);
      if (rows !== null) {
        return Promise.resolve(rows);
      }
    }
    return Promise.reject(new Error(`SQL 替身未配置该查询: ${sql.slice(0, 120)}`));
  }

  execute(sql: string, params?: readonly unknown[]): Promise<MockDataExecuteResult> {
    this.mutations.push({ sql, params });
    const insertId = this.nextInsertId;
    this.nextInsertId += 1;
    return Promise.resolve({ affectedRows: 1, insertId });
  }

  hasMutationMatching(predicate: (sql: string) => boolean): boolean {
    return this.mutations.some((mutation) => predicate(mutation.sql));
  }
}

export function matchesFromTable(sql: string, table: string): boolean {
  return sql.includes(`FROM ${table}`);
}

export function matchesAll(sql: string, fragments: readonly string[]): boolean {
  return fragments.every((fragment) => sql.includes(fragment));
}

export function hasNoMutatingSql(executor: StubMockExecutor): boolean {
  const mutating = /(INSERT INTO|UPDATE |DELETE FROM|CREATE TABLE|DROP TABLE|ALTER TABLE)/i;
  return (
    executor.mutations.length === 0 &&
    executor.statements.every((statement) => !mutating.test(statement.sql))
  );
}
