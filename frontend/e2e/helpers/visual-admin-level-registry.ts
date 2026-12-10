// e2e/helpers/visual-admin-level-registry.ts

// Test-only: track confirmed, temporary changes made by one visual capture.
import { mysqlQuery, runGuardedFixtureWrite } from './real-backend';

type Account = 'mock_super_admin' | 'mock_admin_peer';
type Level = '1' | '2' | 'NULL';
type Mutation = { id: string; original: Level; assigned: Exclude<Level, 'NULL'> };

function accountPredicate(login: Account): string {
  if (login !== 'mock_super_admin' && login !== 'mock_admin_peer') {
    throw new Error('截图测试只能调整预先登记的管理员夹具');
  }

  return `login_name = '${login}'`;
}

function readFixture(predicate: string): { id: string; level: Level } {
  const row = mysqlQuery(
    `SELECT id, COALESCE(admin_level, 'NULL') FROM base_user_account WHERE ${predicate}`,
  );
  const match = /^([1-9][0-9]*)\t(1|2|NULL)$/.exec(row);

  if (match === null) {
    throw new Error('管理员夹具没有返回唯一、有效的账号 ID 和等级');
  }

  return { id: match[1], level: match[2] as Level };
}

function compareAndSet(
  env: Record<string, string>,
  identity: string,
  from: Level,
  to: Level,
): string {
  return runGuardedFixtureWrite(
    env,
    `UPDATE base_user_account SET admin_level = ${to} WHERE ${identity} AND admin_level <=> ${from}; SELECT ROW_COUNT();`,
  );
}

export function createVisualAdminLevelRegistry(env: Record<string, string>) {
  const confirmed = new Map<Account, Mutation>();

  return {
    assign(login: Account, assigned: '1' | '2'): void {
      if (assigned !== '1' && assigned !== '2') {
        throw new Error('截图测试的临时管理员等级只能是 1 或 2');
      }
      if (confirmed.has(login)) {
        throw new Error(`管理员 ${login} 已登记临时赋级，拒绝重复修改`);
      }

      const predicate = accountPredicate(login);
      const { id, level: original } = readFixture(predicate);

      if (original === assigned) {
        return;
      }

      let rows: string;
      try {
        rows = compareAndSet(env, `id = ${id} AND ${predicate}`, original, assigned);
      } catch (cause) {
        throw new Error(`管理员 ${login}（ID ${id}）临时赋级未获确认，不登记恢复；请核查隔离库`, {
          cause,
        });
      }

      if (rows !== '1') {
        throw new Error(
          `管理员 ${login}（ID ${id}）临时赋级影响行数异常：${JSON.stringify(rows)}，不登记恢复`,
        );
      }

      confirmed.set(login, { id, original, assigned });
    },

    restore(login: Account): void {
      const mutation = confirmed.get(login);

      if (mutation === undefined) {
        return;
      }

      const { id, original, assigned } = mutation;
      const identity = `id = ${id} AND ${accountPredicate(login)}`;
      // Only restore while the row still matches our written value, including NULL support.
      const rows = compareAndSet(env, identity, assigned, original);

      if (rows !== '1') {
        throw new Error(
          `管理员 ${login}（ID ${id}）恢复未确认，影响行数：${JSON.stringify(rows)}；不尝试覆盖当前值`,
        );
      }

      confirmed.delete(login);
      if (readFixture(identity).level !== original) {
        throw new Error(`管理员 ${login}（ID ${id}）恢复后回读不符；不重试写入`);
      }
    },
  };
}
