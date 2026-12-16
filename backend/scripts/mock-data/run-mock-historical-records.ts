import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { createHistoricalApi } from './mock-historical-api';
import {
  loadPrivate,
  positive,
  record,
  requirePrivate,
  withHistoricalJournal,
} from './mock-historical-journal';
import {
  historicalActors,
  historicalSha256,
  type HistoricalOriginal,
} from './mock-historical-scenes';
import {
  assertHistoricalTarget,
  createHistoricalWriteGate,
  HIST_DATABASE,
  HIST_UUID,
  type HistoricalTarget,
  type ProbeSnapshot,
  type SocketSnapshot,
} from './mock-historical-target';
import {
  runHistoricalWorkflow,
  type HistoricalActorFact,
  type HistoricalFact,
  type HistoricalFile,
} from './mock-historical-workflow';

const root = join(homedir(), '.local/state/lithography/mock-historical-records');
const loop = '127.0.0.1';
const dbTimeZone = '+08:00';

function run(file: string, args: string[]) {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 7500,
      maxBuffer: 2_000_000,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trimEnd();
  } catch {
    throw new Error('隔离目标只读探针失败：' + file);
  }
}

function rows(value: string) {
  return value ? value.split('\n').map((row) => row.split('\t')) : [];
}
const numeric = (value: string) => positive(Number(value));
const lines = (text: string) => text.split('\n').filter(Boolean);

function expectedMigrations() {
  const directory = resolve(__dirname, '../../src/infrastructure/database/migrations');
  return readdirSync(directory)
    .filter((name) => /^\d{13}-.+\.migration\.ts$/.test(name))
    .sort()
    .map((name) => {
      const source = readFileSync(join(directory, name), 'utf8');
      const candidates = [
        ...source.matchAll(/^export class (\w+\d{13}) implements MigrationInterface/gm),
      ];
      if (candidates.length !== 1 || !candidates[0][1].endsWith(name.slice(0, 13)))
        throw new Error('无法确认候选迁移清单');
      return [name.slice(0, 13), candidates[0][1]];
    });
}

function targetPlan(argv: readonly string[]) {
  const db = argv[0]?.slice('--database='.length) ?? '';
  const uuid = argv[1]?.slice('--uuid='.length).toLowerCase() ?? '';
  if (
    argv.length !== 3 ||
    argv[0] !== '--database=' + db ||
    !HIST_DATABASE.test(db) ||
    !argv[1]?.startsWith('--uuid=') ||
    !HIST_UUID.test(uuid) ||
    argv[2] !== '--confirm=APPLY-MOCK-HISTORICAL-RECORDS'
  ) {
    throw new Error('只接受已授权专用库、实例 UUID 与显式写入确认；未连接任何服务');
  }
  requirePrivate(root, true);
  const directory = join(root, 'targets', db + '--' + uuid);
  requirePrivate(join(root, 'targets'), true);
  requirePrivate(directory, true);
  const p = record(JSON.parse(loadPrivate(join(directory, 'target.json'))) as unknown);
  if (
    p.database !== db ||
    p.serverUuid !== uuid ||
    typeof p.apiStart !== 'string' ||
    typeof p.apiDbUser !== 'string' ||
    typeof p.cryptoSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(p.cryptoSha256)
  )
    throw new Error('目标登记与本轮参数不符');
  const target: HistoricalTarget = {
    database: db,
    serverUuid: uuid,
    apiPort: positive(p.apiPort),
    dbPort: positive(p.dbPort),
    redisPort: positive(p.redisPort),
    apiPid: positive(p.apiPid),
    apiStart: p.apiStart,
    apiDbUser: p.apiDbUser,
  };
  assertHistoricalTarget(target);
  requirePrivate(join(directory, 'originals'), true);
  return { directory, target, cryptoSha256: p.cryptoSha256 };
}

function socketInspector(plan: ReturnType<typeof targetPlan>) {
  const { directory, target, cryptoSha256 } = plan;
  const pid = String(target.apiPid);
  const proc = '/proc/' + pid;
  const envDir = join(directory, 'originals');
  const who = new RegExp('(?:^|[,(])pid=' + pid + ',');
  return (): SocketSnapshot => {
    const argv = readFileSync(proc + '/cmdline', 'utf8').split('\0');
    const startEntry = readFileSync(proc + '/stat', 'utf8');
    const start = startEntry.slice(startEntry.lastIndexOf(')') + 2).split(' ')[19];
    if (
      start !== target.apiStart ||
      !argv.some((arg) => arg === resolve(__dirname, '../../src/bootstraps/api/main.ts'))
    )
      throw new Error('API 不再是登记的本地进程');
    const env = new Map(
      readFileSync(proc + '/environ', 'utf8')
        .split('\0')
        .filter(Boolean)
        .map(
          (line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const,
        ),
    );
    const key = env.get('FIELD_ENCRYPTION_KEY');
    const iv = env.get('FIELD_ENCRYPTION_IV');
    if (
      !key ||
      !iv ||
      historicalSha256(JSON.stringify([key, iv])) !== cryptoSha256 ||
      env.get('APP_HOST') !== loop ||
      env.get('APP_PORT') !== String(target.apiPort) ||
      env.get('DB_HOST') !== loop ||
      env.get('DB_PORT') !== String(target.dbPort) ||
      env.get('DB_NAME') !== target.database ||
      env.get('DB_USER') !== target.apiDbUser ||
      env.get('DB_TIMEZONE') !== dbTimeZone ||
      env.get('TZ') !== 'Asia/Shanghai' ||
      env.get('REDIS_HOST') !== loop ||
      env.get('REDIS_PORT') !== String(target.redisPort) ||
      env.get('DB_SYNCHRONIZE') !== 'false' ||
      env.get('REFERENCE_DOCUMENT_STORAGE_DIR') !== envDir
    )
      throw new Error('API 生效启动配置与隔离登记不符');
    const listening = lines(run('/usr/bin/ss', ['-H', '-ltnp']));
    const matches = listening.filter(
      (line) => line.split(/\s+/)[3] === loop + ':' + String(target.apiPort),
    );
    if (
      matches.length !== 1 ||
      !who.test(matches[0]) ||
      [...matches[0].matchAll(/pid=(\d+),/g)].some((match) => match[1] !== pid)
    )
      throw new Error('未能唯一匹配实际 API 监听进程');
    const listeners = listening
      .filter((line) => who.test(line))
      .map((line) => line.split(/\s+/)[3]);
    const sockets = lines(run('/usr/bin/ss', ['-H', '-tnp']))
      .filter((line) => who.test(line))
      .map((line) => {
        const [state, , , local, remote] = line.split(/\s+/);
        if (state !== 'ESTAB' && local !== loop + ':' + String(target.apiPort))
          throw new Error('API 存在尚未核实的连接');
        return { local, remote };
      });
    const unix = lines(run('/usr/bin/ss', ['-H', '-xnp'])).some((line) => who.test(line));
    if (unix) throw new Error('API 存在无法归属的 Unix 套接字');
    return { start, listeners, sockets };
  };
}

function databaseProbes(plan: ReturnType<typeof targetPlan>) {
  const { directory, target } = plan;
  const cnf = join(directory, 'probe.cnf');
  requirePrivate(cnf, false);
  const query = (sql: string) =>
    rows(
      run('/usr/bin/mysql', [
        '--defaults-extra-file=' + cnf,
        '--protocol=TCP',
        '--host=' + loop,
        '--port=' + String(target.dbPort),
        '--database=' + target.database,
        '--skip-column-names',
        '--batch',
        '--raw',
        '--connect-timeout=3',
        '-e',
        sql,
      ]),
    );
  function pool(): ProbeSnapshot {
    const result = query(
      "SELECT DATABASE(),@@server_uuid,@@port; SELECT HOST,COALESCE(DB,''),USER " +
        "FROM information_schema.PROCESSLIST WHERE USER='" +
        target.apiDbUser +
        "';",
    );
    if (result.length === 0 || result.some((row) => row.length !== 3))
      throw new Error('探针会话结果无效');
    const [[database, serverUuid, port], ...sessions] = result;
    return {
      database,
      serverUuid,
      port: numeric(port),
      sessions: sessions.map(([client, database, user]) => ({
        client: client.replace(/^localhost:/, '127.0.0.1:'),
        database,
        user,
      })),
    };
  }
  function migrations() {
    const expected = expectedMigrations();
    const observed = query('SELECT timestamp,name FROM migrations ORDER BY timestamp');
    if (!expected.length || JSON.stringify(expected) !== JSON.stringify(observed))
      throw new Error('迁移历史不等于当前候选清单；禁止装载');
  }
  function actors() {
    const result = new Map<(typeof historicalActors)[number]['login'], HistoricalActorFact>();
    const names = historicalActors.map(({ login }) => "'" + login + "'").join(',');
    const found = query(
      'SELECT a.login_name,a.id,m.organization_id,o.organization_code FROM base_user_account a ' +
        'JOIN organization_membership m ON m.account_id=a.id JOIN organization o ON o.id=m.organization_id ' +
        "WHERE a.status='ACTIVE' AND m.status='ACTIVE' AND m.member_role='ENGINEER' AND a.login_name IN (" +
        names +
        ')',
    );
    const models = query(
      "SELECT model_code,id FROM equipment_model WHERE enabled=1 AND model_code IN ('MOCK-LX-210','MOCK-LX-320')",
    );
    for (const actor of historicalActors) {
      const a = found.filter((row) => row[0] === actor.login);
      const m = models.filter((row) => row[0] === actor.model);
      if (a.length !== 1 || a[0][3] !== actor.company || m.length !== 1)
        throw new Error('四位工程师、公司或启用机型未就绪');
      result.set(actor.login, {
        id: numeric(a[0][1]),
        companyId: numeric(a[0][2]),
        modelId: numeric(m[0][1]),
      });
    }
    return result;
  }
  function facts(accounts: ReadonlyMap<string, HistoricalActorFact>): HistoricalFact[] {
    const ids = [...accounts.values()].map(({ id }) => String(positive(id))).join(',');
    const data = query(
      "SELECT id,maintenance_engineer_account_id,created_by_account_id,owner_organization_id,source_type,COALESCE(repair_request_id,0),CAST(created_at AS CHAR),status,COALESCE(submission_request_id,'')," +
        '(SELECT COUNT(*) FROM reference_document d WHERE d.source_report_id=maintenance_report.id),' +
        '(SELECT COUNT(*) FROM maintenance_report_version v WHERE v.report_id=maintenance_report.id) ' +
        "FROM maintenance_report WHERE source_type='HISTORICAL_CASE' AND (maintenance_engineer_account_id IN (" +
        ids +
        ') OR created_by_account_id IN (' +
        ids +
        ')) ORDER BY id',
    );
    return data.map(
      ([
        id,
        author,
        creator,
        company,
        source,
        repair,
        createdAt,
        status,
        key,
        documents,
        versions,
      ]) => ({
        id: numeric(id),
        authorId: numeric(author),
        creatorId: numeric(creator),
        companyId: numeric(company),
        source,
        repairRequestId: repair === '0' ? null : numeric(repair),
        createdAt,
        status,
        submissionKey: key || null,
        documentCount: Number(documents),
        versionCount: Number(versions),
      }),
    );
  }
  function uploadedIds(accounts: ReadonlyMap<string, HistoricalActorFact>) {
    const accountIds = [...accounts.values()].map(({ id }) => String(positive(id))).join(',');
    return query(
      "SELECT file_id FROM stored_file WHERE business_type='MAINTENANCE_REPORT' AND uploaded_by_account_id IN (" +
        accountIds +
        ')',
    ).map(([fileId]) => {
      if (!HIST_UUID.test(fileId)) throw new Error('独立探针读到无效原件标识');
      return fileId;
    });
  }
  function verifyStaged(
    file: HistoricalFile,
    spec: HistoricalOriginal,
    actor: HistoricalActorFact,
    reportId: number | null,
  ) {
    if (!HIST_UUID.test(file.fileId) || !HIST_UUID.test(file.uploadContextId))
      throw new Error('原件身份无效');
    const result = query(
      "SELECT uploaded_by_account_id,owner_organization_id,checksum_sha256,status,binding_status,business_type,upload_context_id,COALESCE(business_id,'-') " +
        "FROM stored_file WHERE file_id='" +
        file.fileId +
        "'",
    );
    const row = [
      String(actor.id),
      String(actor.companyId),
      spec.sha256,
      'VALID',
      reportId === null ? 'TEMPORARY' : 'BOUND',
      'MAINTENANCE_REPORT',
      file.uploadContextId,
      reportId === null ? '-' : String(positive(reportId)),
    ];
    if (result.length !== 1 || JSON.stringify(result[0]) !== JSON.stringify(row))
      throw new Error('暂存原件回执与独立探针对不上');
  }
  return { pool, migrations, actors, facts, uploadedIds, verifyStaged };
}

async function main() {
  const plan = targetPlan(process.argv.slice(2));
  const { directory, target } = plan;
  const db = databaseProbes(plan);
  const gate = createHistoricalWriteGate(target, socketInspector(plan), db.pool);
  gate();
  db.migrations();
  const actors = db.actors();
  const passwords = record(JSON.parse(loadPrivate(join(directory, 'engineers.json'))) as unknown);
  const login = createHistoricalApi(target.apiPort, gate);
  const result = await withHistoricalJournal(root, target, (journal) =>
    runHistoricalWorkflow({
      actors,
      facts: () => db.facts(actors),
      uploadedIds: () => db.uploadedIds(actors),
      gate,
      journal,
      verifyStaged: db.verifyStaged,
      login(actor, expected) {
        const secret = passwords[actor.login];
        if (typeof secret !== 'string' || !secret.length)
          throw new Error('缺少已授权测试工程师凭据');
        return login(actor, expected, secret);
      },
    }),
  );
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (require.main === module) {
  void main().catch(() => {
    process.stderr.write(
      '历史补档已停止。不要重建预约、更换请求键或自动重跑；请在隔离环境只读核对状态。\n',
    );
    process.exitCode = 1;
  });
}
