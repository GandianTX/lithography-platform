// Explicit integration driver. Not imported by startup, Seed, E2E, or production stacks.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

import { openMockAiApi } from './mock-ai-api';
import { createMockAiJournal } from './mock-ai-conversation-journal';
import { MOCK_AI_SCENARIOS, type VerifiedMockAiFacts } from './mock-ai-conversation-workflow';

const ROOT = '/home/gandiantx/secure/s2e-ai-20261214';
const DB = 'lithography_s2e_ai_test';
const DBPORT = '33311';
const REDISPORT = '36391';
const APIPORT = '43120';
const API = 'http://127.0.0.1:' + APIPORT;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MIRROR_KEYS = [
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_TIMEZONE',
  'FIELD_ENCRYPTION_KEY',
  'FIELD_ENCRYPTION_IV',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_DB',
  'REDIS_PASSWORD',
  'REDIS_TLS',
  'BULLMQ_PREFIX',
  'REFERENCE_DOCUMENT_STORAGE_DIR',
] as const;

function obj(x: unknown): Record<string, unknown> {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) throw new Error('配置/响应不合法');
  return Object.fromEntries(Object.entries(x));
}

function privateFile(file: string): string {
  const path = join(ROOT, file);
  const st = lstatSync(path);
  if (!st.isFile() || realpathSync(path) !== path || (st.mode & 0o077) !== 0)
    throw new Error('验收文件不可信');
  return path;
}

function content(file: string): string {
  return readFileSync(privateFile(file), 'utf8').trim();
}

function run(file: string, args: string[], input?: Buffer): string {
  return execFileSync(file, args, {
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 8_000_000,
    timeout: 12000,
  }).trim();
}

function int(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('参数应为正整数');
  return n;
}

function probe(sql: string) {
  return run('/usr/bin/mysql', [
    '--defaults-extra-file=' + privateFile('probe.cnf'),
    '--protocol=TCP',
    '-h127.0.0.1',
    '-P' + DBPORT,
    '-D',
    DB,
    '-NB',
    '-e',
    sql,
  ]);
}

function validateProcess(pid: number, process: 'api' | 'worker') {
  const path = privateFile(process + '.env');
  const args = readFileSync('/proc/' + String(pid) + '/cmdline', 'utf8').split('\0');
  if (
    !args.includes('--env-file=' + path) ||
    !args.some((a) => a.endsWith('/src/bootstraps/' + process + '/main.ts'))
  ) {
    throw new Error('验收进程不是本轮入口');
  }
  // The process must not override file-backed config at startup.
  const inherited = readFileSync('/proc/' + String(pid) + '/environ', 'utf8')
    .split('\0')
    .map((x) => x.slice(0, x.indexOf('=')));
  if (
    [...MIRROR_KEYS, 'DB_USER', 'AI_PROVIDER_MODE', 'APP_HOST', 'APP_PORT'].some((k) =>
      inherited.includes(k),
    )
  )
    throw new Error('发现可覆盖隔离配置的继承环境变量');
  return parseEnv(readFileSync(path, 'utf8'));
}

function socketsFor(sockets: string, pid: number, port: string): string[] {
  const connection = new RegExp('127\\.0\\.0\\.1:(\\d+)\\s+127\\.0\\.0\\.1:' + port + '\\s');
  return sockets.split('\n').flatMap((s) => {
    if (!s.includes('pid=' + String(pid) + ',')) return [];
    const match = connection.exec(s);
    return match?.[1] ? [match[1]] : [];
  });
}

function verifiedDockerRoute() {
  const recorded = content('evidence/container-id');
  if (!/^[a-f0-9]{64}$/.test(recorded)) throw new Error('MySQL 容器登记不符');
  // Inspect only route metadata, never container environment or credentials.
  const format =
    '{{json .Id}} {{json .State.Running}} {{json .NetworkSettings.Ports}} {{json .NetworkSettings.Networks}}';
  const result = run('/usr/bin/docker', [
    'container',
    'inspect',
    '--format',
    format,
    's2e-ai-mysql-20261214',
  ]);
  const parts = /^"([a-f0-9]{64})" (true|false) (\{.*\}) (\{.*\})$/.exec(result);
  if (!parts || parts[1] !== recorded || parts[2] !== 'true') throw new Error('MySQL 容器登记不符');
  const ports = obj(JSON.parse(parts[3]));
  const bindings: unknown = ports[DBPORT + '/tcp'];
  const route = Array.isArray(bindings) && bindings.length === 1 ? obj(bindings[0]) : {};
  if (
    route.HostIp !== '127.0.0.1' ||
    route.HostPort !== DBPORT ||
    Object.entries(ports).some(([key, value]) => key !== DBPORT + '/tcp' && value !== null)
  )
    throw new Error('MySQL 发布路由不符');
  const networks = obj(JSON.parse(parts[4]));
  const routeNetwork = 's2e-ai-network-20261214';
  if (Object.keys(networks).join(' ') !== routeNetwork) throw new Error('MySQL 发布路由不符');
  const network = obj(networks[routeNetwork]);
  return { gateway: ipv4(network.Gateway), container: ipv4(network.IPAddress) };
}

function ipv4(raw: unknown): string {
  if (typeof raw !== 'string' || !/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(raw))
    throw new Error('MySQL 发布路由不符');
  return raw;
}

function verifyPool(
  sockets: string,
  pid: number,
  account: string,
  serverUuid: string,
  route: ReturnType<typeof verifiedDockerRoute>,
) {
  const ports = socketsFor(sockets, pid, DBPORT);
  if (!ports.length || !socketsFor(sockets, pid, REDISPORT).length)
    throw new Error('验收进程未同时连入专用 MySQL 与 Redis');
  // Docker's loopback publish may change the source port. Match the server-observed
  // connections on the verified gateway -> container leg, not frontend ports.
  const bridged = sockets.split('\n').flatMap((s) => {
    const m = /(\d+\.\d+\.\d+\.\d+):(\d+)\s+(\d+\.\d+\.\d+\.\d+):(\d+)\s/.exec(s + ' ');
    return m && m[1] === route.gateway && m[3] === route.container && m[4] === DBPORT ? [m[2]] : [];
  });
  if (bridged.length === 0) throw new Error('MySQL 发布路由不符');
  const rows = probe(
    "SELECT CONCAT_WS(' ',@@server_uuid,DB,HOST) FROM information_schema.PROCESSLIST WHERE USER='" +
      account +
      "'",
  ).split('\n');
  if (
    rows.length !== ports.length ||
    rows.some((row) => {
      const [uuid, db, host] = row.split(' ');
      return (
        uuid !== serverUuid || db !== DB || !bridged.some((n) => host === route.gateway + ':' + n)
      );
    })
  )
    throw new Error('验收进程连接实例或库不符');
}

function validateConfigs(
  api: Readonly<Record<string, string | undefined>>,
  worker: Readonly<Record<string, string | undefined>>,
) {
  if (MIRROR_KEYS.some((k) => !api[k] || api[k] !== worker[k]))
    throw new Error('API 和 Worker 数据、时区或加密配置不同源');
  if (
    api.DB_HOST !== '127.0.0.1' ||
    api.REDIS_HOST !== '127.0.0.1' ||
    api.DB_PORT !== DBPORT ||
    api.REDIS_PORT !== REDISPORT ||
    api.DB_NAME !== DB ||
    api.APP_HOST !== '127.0.0.1' ||
    api.APP_PORT !== APIPORT ||
    api.DB_USER !== 's2e_api' ||
    worker.DB_USER !== 's2e_worker' ||
    !api.BULLMQ_PREFIX?.startsWith('s2e-ai-') ||
    api.REFERENCE_DOCUMENT_STORAGE_DIR !== join(ROOT, 'storage', DB) ||
    [api, worker].some(
      (c) =>
        c.AI_PROVIDER_MODE !== 'mock' ||
        c.DB_SYNCHRONIZE !== 'false' ||
        Object.keys(c).some((k) => /^(LITHO_RAG|OPENAI|QWEN)_/.test(k) && Boolean(c[k])),
    )
  ) {
    throw new Error('API、Worker 或存储不是本轮专用受控配置');
  }
}

function verifyProcesses(apiPid: number, workerPid: number, uuid: string) {
  const api = validateProcess(apiPid, 'api');
  const worker = validateProcess(workerPid, 'worker');
  validateConfigs(api, worker);
  if (apiPid === workerPid) throw new Error('API 和 Worker PID 必须独立');
  const listens = run('/usr/bin/ss', ['-H', '-ltnp']);
  if (
    !listens
      .split('\n')
      .some(
        (line) =>
          line.includes('127.0.0.1:' + APIPORT + ' ') &&
          line.includes('pid=' + String(apiPid) + ','),
      )
  )
    throw new Error('API 未监听预期的回环端口');
  const sockets = run('/usr/bin/ss', ['-Hntp', 'state', 'established']);
  const route = verifiedDockerRoute();
  verifyPool(sockets, apiPid, 's2e_api', uuid, route);
  verifyPool(sockets, workerPid, 's2e_worker', uuid, route);
}

function declaredTarget() {
  const manifest = obj(JSON.parse(content('verified-target.json')));
  const uuid = manifest.serverUuid;
  if (
    typeof uuid !== 'string' ||
    !UUID.test(uuid) ||
    manifest.database !== DB ||
    manifest.dbPort !== Number(DBPORT) ||
    manifest.redisPort !== Number(REDISPORT) ||
    manifest.apiOrigin !== API ||
    manifest.workerMode !== 'isolated-mock'
  )
    throw new Error('本轮目标未明确登记');
  const apiPid = int(manifest.apiPid);
  const workerPid = int(manifest.workerPid);
  return {
    serverUuid: uuid,
    assert: () => {
      if (
        probe("SELECT CONCAT_WS(' ',DATABASE(),@@server_uuid,@@port)") !==
        DB + ' ' + uuid + ' ' + DBPORT
      )
        throw new Error('独立探针库名或 UUID 不符');
      verifyProcesses(apiPid, workerPid, uuid);
    },
  };
}

type Scenario = (typeof MOCK_AI_SCENARIOS)[number];

function actor(plan: Scenario) {
  const rows = probe(
    'SELECT a.id,o.id FROM base_user_account a JOIN organization_membership m ON m.account_id=a.id ' +
      "JOIN organization o ON o.id=m.organization_id WHERE a.status='ACTIVE' AND m.status='ACTIVE' " +
      "AND m.member_role='ENGINEER' AND a.login_name='" +
      plan.loginName +
      "' AND o.organization_code='" +
      plan.organizationCode +
      "'",
  ).split('\t');
  if (rows.length !== 2) throw new Error('工程师缺失或归属不可信');
  const accountId = int(rows[0]);
  const organizationId = int(rows[1]);
  let request: VerifiedMockAiFacts['request'] = null;
  if (plan.requestNo !== null) {
    const id = int(
      probe(
        "SELECT id FROM repair_request WHERE deprecated=0 AND request_no='" +
          plan.requestNo +
          "' AND service_organization_id=" +
          String(organizationId),
      ),
    );
    request = { id, number: plan.requestNo, serviceOrganizationCode: plan.organizationCode };
  }
  return {
    accountId,
    organizationId,
    facts: {
      loginName: plan.loginName,
      organizationCode: plan.organizationCode,
      role: 'ENGINEER',
      request,
    },
  };
}

async function login(plan: Scenario, facts: ReturnType<typeof actor>) {
  const response = await fetch(API + '/graphql', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: new Headers([['content-type', 'application/json']]),
    body: JSON.stringify({
      query:
        'mutation L($i:AuthLoginInput!){login(input:$i){accessToken accountId role restriction engineerOrganizationId}}',
      variables: {
        i: {
          loginName: plan.loginName,
          loginPassword: content('fixture.secret'),
          type: 'PASSWORD',
          audience: 'SSTSWEB',
        },
      },
    }),
  });
  if (!response.ok) throw new Error('工程师登录失败');
  const s = obj(obj(obj(await response.json()).data).login);
  if (
    s.accountId !== facts.accountId ||
    s.role !== 'ENGINEER' ||
    s.restriction !== 'NONE' ||
    s.engineerOrganizationId !== facts.organizationId ||
    typeof s.accessToken !== 'string' ||
    !s.accessToken
  )
    throw new Error('工程师真实会话归属不符');
  return s.accessToken;
}

let phase = '参数';

function parseOperation(argv: string[]) {
  const [confirm, name, op, ...args] = argv;
  const plan = MOCK_AI_SCENARIOS.find((p) => p.key === name);
  const lengths = new Map([
    ['prepare', 0],
    ['submit', 1],
    ['status', 1],
    ['retry', 2],
    ['pdf-v1', 2],
    ['pdf-v2', 2],
  ]);
  if (
    confirm !== '--confirm=S2E-AI-ACCEPTANCE' ||
    !plan ||
    !op ||
    !lengths.has(op) ||
    args.length !== lengths.get(op)
  )
    throw new Error('需要本轮显式操作和已登记场景');
  const [value, version] = args;
  if (op.startsWith('pdf-')) {
    int(value);
    int(version);
  } else if (op !== 'prepare' && value !== '1' && value !== '2') throw new Error('轮次须为 1 或 2');
  if (op === 'retry') int(version);
  return { plan, op, value, version };
}

type VerifiedAiApi = Awaited<ReturnType<typeof openMockAiApi>>;

async function execute(
  api: VerifiedAiApi,
  op: string,
  value: string | undefined,
  version: string | undefined,
) {
  const turn = value === '2' ? 2 : 1;
  switch (op) {
    case 'prepare':
      return { prepared: true };
    case 'submit':
      return api.submit(turn);
    case 'status':
      return api.status(turn);
    case 'retry':
      return api.retry(turn, int(version));
    case 'pdf-v1':
    case 'pdf-v2':
      return api.exportPdf(int(value), int(version), op === 'pdf-v1' ? [1] : [1, 2]);
    default:
      throw new Error('未知操作');
  }
}

async function main() {
  const { plan, op, value, version } = parseOperation(process.argv.slice(2));
  phase = '已登记目标';
  const db = declaredTarget();
  phase = '实际目标、会话与归属';
  const api = await openMockAiApi(plan, {
    allowCreate: op === 'prepare',
    verifyTarget: () =>
      Promise.resolve().then(() => {
        db.assert();
        return {
          apiOrigin: API,
          database: DB,
          workerMode: 'isolated-mock' as const,
          serverUuid: db.serverUuid,
          actor: actor(plan).facts,
        };
      }),
    actorToken: () => {
      db.assert();
      return login(plan, actor(plan));
    },
    journalFor: (t, key) => createMockAiJournal(join(ROOT, 'journal', DB), t, key),
    readPdfText: (bytes) =>
      Promise.resolve().then(() => run('/usr/bin/pdftotext', ['-', '-'], bytes)),
  });
  phase = '正式操作';
  const out = await execute(api, op, value, version);
  process.stdout.write(
    JSON.stringify({
      database: DB,
      scenario: plan.key,
      operation: op,
      conversationId: api.conversationId,
      result: out,
    }) + '\n',
  );
}

const SAFE_FAILURES = new Set([
  'MySQL 发布路由不符',
  'MySQL 容器登记不符',
  'API 和 Worker PID 必须独立',
  'API 和 Worker 数据、时区或加密配置不同源',
  'API 未监听预期的回环端口',
  'API、Worker 或存储不是本轮专用受控配置',
  'Mock AI 会话创建回执或归属不符',
  'Mock AI 会话回执引用不符',
  'Mock AI 正式接口拒绝；不自动重发',
  'Mock AI 隔离目标或角色发生变化',
  '参数应为正整数',
  '发现可覆盖隔离配置的继承环境变量',
  '工程师登录失败',
  '工程师真实会话归属不符',
  '工程师缺失或归属不可信',
  '本轮目标未明确登记',
  '独立探针库名或 UUID 不符',
  '配置/响应不合法',
  '验收文件不可信',
  '验收进程不是本轮入口',
  '验收进程未同时连入专用 MySQL 与 Redis',
  '验收进程连接实例或库不符',
]);

void main().catch((error: unknown) => {
  const code =
    error instanceof Error && SAFE_FAILURES.has(error.message) ? '；' + error.message : '';
  process.stderr.write(
    'S2-E 验收已停止（' + phase + '）' + code + '；未自动重试。核对本轮独立证据。\n',
  );
  process.exitCode = 1;
});
