export type HistoricalTarget = Readonly<{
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
const port = (n: number) => Number.isInteger(n) && n >= 1024 && n <= 65535;

export function assertHistoricalTarget(target: HistoricalTarget) {
  if (
    !HIST_DATABASE.test(target.database) ||
    !HIST_UUID.test(target.serverUuid) ||
    ![target.apiPort, target.dbPort, target.redisPort].every(port) ||
    new Set([target.apiPort, target.dbPort, target.redisPort]).size !== 3 ||
    !Number.isSafeInteger(target.apiPid) ||
    target.apiPid <= 1 ||
    !/^[0-9]+$/.test(target.apiStart) ||
    !/^hist_api_[a-z0-9_]+$/.test(target.apiDbUser)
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
