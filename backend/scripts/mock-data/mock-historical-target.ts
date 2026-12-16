import { basename, join } from 'node:path';

export type HistoricalTarget = Readonly<{
  mode?: 'demo';
  database: string;
  serverUuid: string;
  apiPort: number;
  dbPort: number;
  redisPort: number;
  apiPid: number;
  apiStart: string;
  apiDbUser: string;
}>;

export type SocketSnapshot = Readonly<{
  start: string;
  listeners: readonly string[];
  sockets: readonly { local: string; remote: string }[];
}>;

export type ProbeSnapshot = Readonly<{
  database: string;
  serverUuid: string;
  port: number;
  sessions: readonly { client: string; database: string; user: string }[];
}>;

export const HIST_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const HIST_DATABASE = /^lithography_hist_[a-z0-9_]+_test$/;
export function isHistoricalDemoDatabase(database: string) {
  return (
    /^[a-z][a-z0-9_]{0,63}$/.test(database) &&
    !/prod/.test(database) &&
    !HIST_DATABASE.test(database) &&
    !['mysql', 'sys', 'information_schema', 'performance_schema'].includes(database)
  );
}

export function isHistoricalDemoApi(
  backend: string,
  executable: string,
  entry: string | undefined,
) {
  return (
    basename(executable) === 'node' &&
    [
      join(backend, 'dist/bootstraps/api/main.js'),
      join(backend, 'dist/src/bootstraps/api/main.js'),
    ].some((path) => path === entry)
  );
}

export function assertHistoricalDemoRuntime(nodeEnv: string | undefined) {
  if (nodeEnv !== 'development' && nodeEnv !== 'test')
    throw new Error('演示模式禁止生产或未确认的 API 运行环境');
}

export function parseHistoricalOptions(argv: readonly string[]) {
  const fail = () => {
    throw new Error('历史补档参数或执行确认无效；未连接服务');
  };
  const value = (arg: string | undefined, prefix: string) => {
    if (!arg?.startsWith(prefix)) return fail();
    const result = arg.slice(prefix.length);
    if (!result) return fail();
    return result;
  };
  const demo = argv[0] === '--mode=demo';
  const args = demo ? argv.slice(1) : argv;
  const database = value(args[0], '--database=');
  const serverUuid = value(args[1], '--uuid=').toLowerCase();
  if (
    !HIST_UUID.test(serverUuid) ||
    !(demo ? isHistoricalDemoDatabase(database) : HIST_DATABASE.test(database))
  )
    return fail();
  if (!demo) {
    if (args.length !== 3 || args[2] !== '--confirm=APPLY-MOCK-HISTORICAL-RECORDS') return fail();
    return { database, serverUuid, demo: null };
  }
  if (args.length !== 6) return fail();
  const apiOrigin = value(args[2], '--api=');
  const originals = value(args[3], '--originals=');
  const directory = value(args[4], '--journal=');
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/.test(apiOrigin) ||
    !originals.startsWith('/') ||
    !directory.startsWith('/')
  )
    return fail();
  const readOnly = args[5] === '--preflight';
  if (!readOnly && args[5] !== '--confirm=APPLY-MOCK-HISTORICAL-DEMO') return fail();
  return { database, serverUuid, demo: { apiOrigin, originals, directory, readOnly } };
}

const port = (n: number) => Number.isInteger(n) && n >= 1024 && n <= 65535;

export function assertHistoricalTarget(target: HistoricalTarget) {
  if (
    !(target.mode === 'demo'
      ? isHistoricalDemoDatabase(target.database)
      : HIST_DATABASE.test(target.database)) ||
    !HIST_UUID.test(target.serverUuid) ||
    ![target.apiPort, target.dbPort, target.redisPort].every(port) ||
    new Set([target.apiPort, target.dbPort, target.redisPort]).size !== 3 ||
    !Number.isSafeInteger(target.apiPid) ||
    target.apiPid <= 1 ||
    !/^[0-9]+$/.test(target.apiStart) ||
    !(target.mode === 'demo'
      ? /^[a-z][a-z0-9_]{0,31}$/.test(target.apiDbUser) && target.apiDbUser !== 'root'
      : /^hist_api_[a-z0-9_]+$/.test(target.apiDbUser))
  ) {
    throw new Error('历史补档目标不是已登记的专用回环环境');
  }
}

export function createHistoricalWriteGate(
  target: HistoricalTarget,
  inspect: () => SocketSnapshot,
  probe: () => ProbeSnapshot,
) {
  return () => {
    assertHistoricalTarget(target);
    const first = inspect();
    const result = probe();
    const last = inspect();
    if (
      result.database !== target.database ||
      result.serverUuid.toLowerCase() !== target.serverUuid.toLowerCase() ||
      result.port !== target.dbPort
    ) {
      throw new Error('独立探针目标不符');
    }
    const before = apiClients(target, first);
    const after = apiClients(target, last);
    if (before.join(',') !== after.join(',')) {
      throw new Error('API 数据库连接在核验中变化，已停止写入');
    }
    // Every API DB socket must match exactly one session, and vice versa for the
    // dedicated API database principal. A second schema on the same server fails too.
    const sessions = result.sessions.filter((session) => session.user === target.apiDbUser);
    if (
      sessions.length !== before.length ||
      !before.every(
        (client) =>
          sessions.filter(
            (session) => session.client === client && session.database === target.database,
          ).length === 1,
      )
    ) {
      throw new Error('API 实际数据库会话与专用库不一致，已停止写入');
    }
  };
}

function apiClients(target: HistoricalTarget, snapshot: SocketSnapshot): string[] {
  const loopback = (value: number) => '127.0.0.1:' + String(value);
  const listening = loopback(target.apiPort);
  if (
    snapshot.start !== target.apiStart ||
    snapshot.listeners.length !== 1 ||
    snapshot.listeners[0] !== listening
  ) {
    throw new Error('API 监听身份或进程代次变化，已停止写入');
  }

  const clients: string[] = [];
  for (const { local, remote } of snapshot.sockets) {
    if (!/^127\.0\.0\.1:[0-9]+$/.test(local) || !/^127\.0\.0\.1:[0-9]+$/.test(remote)) {
      throw new Error('API 存在非回环连接，已停止写入');
    }
    if (local === listening || remote === loopback(target.redisPort)) continue;
    if (remote !== loopback(target.dbPort)) {
      throw new Error('API 存在其他连接目标，已停止写入');
    }
    clients.push(local);
  }
  if (clients.length === 0 || new Set(clients).size !== clients.length) {
    throw new Error('无法唯一确定 API 数据库连接池，已停止写入');
  }
  return clients.sort();
}
