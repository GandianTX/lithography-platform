import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

import {
  exportMockUsbPackage,
  importMockUsbPackage,
  runMockBackupPrecheck,
} from './mock-protection-api';
import { readMockProtectionArtifacts } from './mock-protection-api-artifacts';
import {
  prepareMockProtectionReportSource,
  type MockDraftSourceIdentity,
} from './mock-report-draft-source';
import { createMockProtectionReportJournal } from './mock-report-draft-source-journal';

import { deriveMockDataUuid } from './mock-data-dataset';
import { verifyDisposableMockDeleteAudit } from './mock-audit-delete-scenario';

const SOURCE = '/home/gandiantx/secure/s2f-protection-20261214-source';
const SIDE =
  process.argv[4] === 'import'
    ? 'destination'
    : process.argv[4]?.startsWith('audit-')
      ? 'audit'
      : 'source';
const ROOT = '/home/gandiantx/secure/s2f-protection-20261214-' + SIDE;
const DB = 'lithography_s2f_' + SIDE + '_test';
const PORT = SIDE === 'source' ? '33312' : SIDE === 'destination' ? '33313' : '33314';
const REDIS = SIDE === 'source' ? '36392' : SIDE === 'destination' ? '36393' : '36394';
const API_PORT = SIDE === 'source' ? '43121' : SIDE === 'destination' ? '43122' : '43123';
const ORIGIN = 'http://127.0.0.1:' + API_PORT;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const CONTAINER = 's2f-' + SIDE + '-mysql-20261214';

function command(cmd: string, args: string[]) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 12000,
  }).trim();
}
function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('固化数据形态不符');
  return Object.fromEntries(Object.entries(value));
}
function privatePath(name: string) {
  const p = join(ROOT, name),
    s = lstatSync(p);
  if (!s.isFile() || p !== realpathSync(p) || (s.mode & 0o077) !== 0)
    throw new Error('非专用私有文件');
  return p;
}
function read(name: string) {
  return readFileSync(privatePath(name), 'utf8').trim();
}
function sql(query: string) {
  return command('/usr/bin/mysql', [
    '--defaults-extra-file=' + privatePath('probe.cnf'),
    '--protocol=TCP',
    '-h127.0.0.1',
    '-P' + PORT,
    '-D',
    DB,
    '-NB',
    '-e',
    query,
  ]);
}
function positive(raw: unknown) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('缺少预期记录');
  return n;
}
function parts(q: string, len: number) {
  const s = sql(q);
  const values = s.split('\t');
  if (!s || s.includes('\n') || values.length !== len) throw new Error('独立读回不唯一');
  return values;
}
function route() {
  const id = read('evidence/container-id');
  const port = command('/usr/bin/docker', ['port', CONTAINER, PORT + '/tcp']);
  const facts = command('/usr/bin/docker', [
    'inspect',
    '--format',
    '{{.Id}} {{.State.Running}} {{with index .NetworkSettings.Networks "s2f-' +
      SIDE +
      '-network-20261214"}}{{.Gateway}} {{.IPAddress}}{{end}}',
    CONTAINER,
  ]).split(' ');
  if (
    !/^[a-f0-9]{64}$/.test(id) ||
    facts[0] !== id ||
    facts[1] !== 'true' ||
    port !== '127.0.0.1:' + PORT ||
    !facts.slice(2).every((s) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s)) ||
    facts.length !== 4
  )
    throw new Error('专用容器映射不符');
  return { gateway: facts[2], host: facts[3] };
}
function assertTarget(uuid: string) {
  if (
    !UUID.test(uuid) ||
    read('evidence/server-uuid') !== uuid ||
    sql(
      "SELECT CONCAT_WS(' ',DATABASE(),@@server_uuid,@@port,(SELECT COUNT(*) FROM migrations))",
    ) !==
      DB + ' ' + uuid + ' ' + PORT + ' 57'
  )
    throw new Error('实际库、UUID 或迁移不符');
  const pid = positive(read('run/api.pid'));
  const argv = readFileSync('/proc/' + String(pid) + '/cmdline', 'utf8').split('\0');
  if (
    !argv.includes('--env-file=' + privatePath('api.env')) ||
    !argv.some((p) => p.endsWith('/src/bootstraps/api/main.ts')) ||
    !command('/usr/bin/ss', ['-H', '-ltnp'])
      .split('\n')
      .some(
        (s) => s.includes('127.0.0.1:' + API_PORT + ' ') && s.includes('pid=' + String(pid) + ','),
      )
  )
    throw new Error('实际 API 目标不符');
  const r = route();
  const sockets = command('/usr/bin/ss', ['-Hntp', 'state', 'established']).split('\n');
  const pidLines = sockets.filter((s) => s.includes('pid=' + String(pid) + ','));
  const backLeg = sockets.flatMap((s) => {
    const m = /(\d+\.\d+\.\d+\.\d+):(\d+)\s+(\d+\.\d+\.\d+\.\d+):(\d+)\s/.exec(s + ' ');
    return m?.[1] === r.gateway && m?.[3] === r.host && m?.[4] === PORT
      ? [r.gateway + ':' + m[2]]
      : [];
  });
  const pool = sql(
    "SELECT CONCAT_WS(' ',DB,HOST) FROM information_schema.PROCESSLIST WHERE USER='s2f_api'",
  ).split('\n');
  if (
    !pidLines.some((s) => s.includes('127.0.0.1:' + REDIS + ' ')) ||
    pidLines.filter((s) => s.includes('127.0.0.1:' + PORT + ' ')).length !== pool.length ||
    pool.some((s) => !backLeg.some((h) => s === DB + ' ' + h))
  )
    throw new Error('API 活动连接不符');
}
function facts(uuid: string) {
  assertTarget(uuid);
  const [org, install] = parts(
    "SELECT o.id,i.installation_id FROM organization o CROSS JOIN local_installation i WHERE o.organization_code='MOCK-YG' AND o.status='ACTIVE' AND i.id=1",
    2,
  );
  if (!UUID.test(install)) throw new Error('安装身份不符');
  return {
    origin: ORIGIN,
    database: DB,
    serverUuid: uuid,
    organizationId: positive(org),
    installationId: install,
  };
}

const actors = { engineer: 'mock_yg_eng01', administrator: 'mock_yg_admin' } as const;
async function graphql(query: string, variables: Record<string, unknown>, token?: string) {
  const headers = new Headers([['content-type', 'application/json']]);
  if (token) headers.set('authorization', 'Bearer ' + token);
  const res = await fetch(ORIGIN + '/graphql', {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(25000),
  });
  const v = obj(await res.json());
  if (!res.ok || (Array.isArray(v.errors) && v.errors.length > 0))
    throw new Error('正式 GraphQL 拒绝');
  return obj(v.data);
}
async function login(who: keyof typeof actors, uuid: string) {
  const target = facts(uuid),
    name = actors[who],
    role = who === 'engineer' ? 'ENGINEER' : 'SUPER_ADMIN';
  const accountId = positive(
    sql(
      "SELECT a.id FROM base_user_account a JOIN organization_membership m ON a.id=m.account_id WHERE a.status='ACTIVE' AND m.status='ACTIVE' AND m.member_role='" +
        role +
        "' AND a.login_name='" +
        name +
        "' AND m.organization_id=" +
        String(target.organizationId),
    ),
  );
  const result = await graphql(
    'mutation L($i:AuthLoginInput!){login(input:$i){accessToken accountId role restriction engineerOrganizationId}}',
    {
      i: {
        loginName: name,
        loginPassword: read('fixture.secret'),
        type: 'PASSWORD',
        audience: 'SSTSWEB',
      },
    },
  );
  const s = obj(result.login);
  if (
    s.accountId !== accountId ||
    s.role !== role ||
    s.restriction !== 'NONE' ||
    (who === 'engineer' && s.engineerOrganizationId !== target.organizationId) ||
    typeof s.accessToken !== 'string' ||
    !s.accessToken
  )
    throw new Error('会话身份不符');
  return s.accessToken;
}
function append(name: string, value: object) {
  const d = join(ROOT, 'journal');
  if (realpathSync(d) !== d || (lstatSync(d).mode & 0o077) !== 0) throw new Error('日志根不可信');
  const fd = openSync(join(d, name), 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const parent = openSync(d, 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}
function checkedSource() {
  const r = obj(JSON.parse(read('evidence/report-source.json')));
  const out = obj(r.original);
  if (r.key !== 'MOCK-S2F-HIS-YG-01' || typeof out.sha256 !== 'string' || !SHA.test(out.sha256))
    throw new Error('原件凭证不符');
  return { reportId: positive(r.reportId), hash: out.sha256 };
}
function contained(dir: string, root: string) {
  if (!isAbsolute(dir) || !dir.startsWith(root + sep) || realpathSync(dir) !== dir)
    throw new Error('实物目录越界');
  return dir;
}
async function report(uuid: string) {
  const token = await login('engineer', uuid);
  const verify = (): Promise<MockDraftSourceIdentity> =>
    Promise.resolve().then(() => {
      const target = facts(uuid);
      return {
        database: target.database,
        serverUuid: target.serverUuid,
        apiOrigin: target.origin,
        loginName: actors.engineer,
        organizationCode: 'MOCK-YG',
        enabledModelId: positive(
          sql("SELECT id FROM equipment_model WHERE model_code='MOCK-LX-320' AND enabled=1"),
        ),
      };
    });
  const dir = join(ROOT, 'journal', DB);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return prepareMockProtectionReportSource({
    verify,
    openJournal: (target) => createMockProtectionReportJournal(dir, target),
    graphql: (_, query, variables) => graphql(query, variables, token),
    upload: async (_, kind, name, bytes) => {
      const data = new FormData();
      data.set('businessType', kind);
      data.set('file', new Blob([new Uint8Array(bytes)], { type: 'text/plain' }), name);
      const r = await fetch(ORIGIN + '/api/stored-files', {
        method: 'POST',
        redirect: 'error',
        body: data,
        headers: new Headers([['authorization', 'Bearer ' + token]]),
        signal: AbortSignal.timeout(25000),
      });
      if (r.status !== 201) throw new Error('上传未确认');
      return r.json() as Promise<unknown>;
    },
    download: async (_, id) => {
      if (!UUID.test(id)) throw new Error('原件标识不符');
      const r = await fetch(ORIGIN + '/api/stored-files/' + id + '/download', {
        redirect: 'error',
        headers: new Headers([['authorization', 'Bearer ' + token]]),
        signal: AbortSignal.timeout(25000),
      });
      if (!r.ok || Number(r.headers.get('content-length')) > 100000)
        throw new Error('原件下载失败');
      return {
        bytes: Buffer.from(await r.arrayBuffer()),
        mimeType: r.headers.get('content-type')?.split(';')[0] ?? '',
      };
    },
  });
}
async function importSourcePackage(uuid: string, deps: Parameters<typeof importMockUsbPackage>[0]) {
  function sourceProof(file: string) {
    const p = join(SOURCE, 'evidence', file);
    const st = lstatSync(p);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || realpathSync(p) !== p)
      throw new Error('源环境证据不符');
    return obj(JSON.parse(readFileSync(p, 'utf8')));
  }
  const p = sourceProof('usb-export.json');
  const original = obj(sourceProof('report-source.json').original);
  const { packageId, packagePath, manifestChecksum, recordUuid, versionNo, sourceServerUuid } = p;
  if (
    typeof packageId !== 'string' ||
    !UUID.test(packageId) ||
    typeof recordUuid !== 'string' ||
    !UUID.test(recordUuid) ||
    typeof sourceServerUuid !== 'string' ||
    !UUID.test(sourceServerUuid) ||
    sourceServerUuid === uuid ||
    typeof manifestChecksum !== 'string' ||
    !SHA.test(manifestChecksum) ||
    typeof original.sha256 !== 'string' ||
    !SHA.test(original.sha256) ||
    typeof versionNo !== 'number' ||
    versionNo !== 1 ||
    packagePath !== join(SOURCE, 'exchange', 'mock-s2f-usb-01')
  )
    throw new Error('源包回执不符');
  const hash = original.sha256;
  if (sql("SELECT COUNT(*) FROM maintenance_report WHERE record_uuid='" + recordUuid + "'") !== '0')
    throw new Error('目的库存在原报告，不覆盖');
  const token = await login('engineer', uuid);
  const pack = {
    packageId,
    packagePath,
    manifestChecksum,
    recordUuid,
    versionNo,
    sourceServerUuid,
  };
  return importMockUsbPackage(
    deps,
    pack,
    () =>
      Promise.resolve().then(
        () =>
          readMockProtectionArtifacts(contained(packagePath, join(SOURCE, 'exchange')), 'USB', hash)
            .manifest,
      ),
    async (identity) => {
      assertTarget(uuid);
      const [report, actualVersion, fid, registered] = parts(
        "SELECT r.id,r.current_version_no,f.file_id,f.checksum_sha256 FROM maintenance_report r JOIN organization o ON o.id=r.owner_organization_id JOIN maintenance_report_attachment a ON a.report_id=r.id JOIN stored_file f ON f.file_id=a.file_id WHERE o.organization_code='MOCK-YG' AND r.record_uuid='" +
          identity.recordUuid +
          "' AND f.binding_status='BOUND'",
        4,
      );
      if (Number(actualVersion) !== identity.versionNo || !UUID.test(fid) || registered !== hash)
        return false;
      const visible = await graphql(
        'query D($id:Int!){myMaintenanceReport(reportId:$id){report{id currentVersionNo} attachments{fileId originalFilename}}}',
        { id: positive(report) },
        token,
      );
      const detail = obj(visible.myMaintenanceReport);
      if (
        obj(detail.report).currentVersionNo !== versionNo ||
        !Array.isArray(detail.attachments) ||
        !detail.attachments.some((a) => obj(a).fileId === fid)
      )
        return false;
      const r = await fetch(ORIGIN + '/api/stored-files/' + fid + '/download', {
        redirect: 'error',
        headers: new Headers([['authorization', 'Bearer ' + token]]),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) return false;
      const b = Buffer.from(await r.arrayBuffer());
      return b.length === 80 && createHash('sha256').update(b).digest('hex') === hash;
    },
  );
}

async function verifiedAuditLogin(
  name: string,
  orgCode: string,
  uuid: string,
  kind: 'engineer' | 'l2' | 'l1',
) {
  assertTarget(uuid);
  if (
    SIDE !== 'audit' ||
    !/^(mock_(xc|yg)_(eng01|admin)|s2f_audit_l1_01)$/.test(name) ||
    !/^(MOCK-XC|MOCK-YG|MOCK-AUDIT-CLIENT)$/.test(orgCode)
  )
    throw new Error('审计账号不符');
  const role = kind === 'engineer' ? 'ENGINEER' : 'SUPER_ADMIN';
  const [id, org, level, restricted] = parts(
    "SELECT a.id,o.id,IFNULL(a.admin_level,0),a.must_change_password FROM base_user_account a JOIN organization_membership m ON m.account_id=a.id JOIN organization o ON o.id=m.organization_id WHERE a.status='ACTIVE' AND m.status='ACTIVE' AND a.login_name='" +
      name +
      "' AND o.organization_code='" +
      orgCode +
      "' AND m.member_role='" +
      role +
      "'",
    4,
  );
  if (Number(level) !== (kind === 'l1' ? 1 : kind === 'l2' ? 2 : 0))
    throw new Error('审计管理员级别不符');
  async function session(password: string, restrictedAllowed: boolean) {
    const v = await graphql(
      'mutation L($i:AuthLoginInput!){login(input:$i){accessToken accountId role restriction engineerOrganizationId}}',
      {
        i: {
          loginName: name,
          loginPassword: password,
          type: 'PASSWORD',
          audience: 'SSTSWEB',
          allowRestrictedSession: restrictedAllowed,
        },
      },
    );
    const x = obj(v.login);
    if (
      x.accountId !== positive(id) ||
      x.role !== role ||
      x.restriction !== (restrictedAllowed ? 'MUST_CHANGE_PASSWORD' : 'NONE') ||
      (kind === 'engineer' && x.engineerOrganizationId !== positive(org)) ||
      typeof x.accessToken !== 'string' ||
      !x.accessToken
    )
      throw new Error('审计身份不符');
    return x.accessToken;
  }
  if (kind !== 'l1') return session(read('fixture.secret'), false);
  const replacement = read('audit-l1-replacement.secret');
  if (restricted === '1') {
    const config = obj(JSON.parse(read('admin-bootstrap.json')));
    const accounts = config.level_one_accounts;
    if (!Array.isArray(accounts)) throw new Error('正式初始化配置不符');
    const current = obj(accounts[0]);
    if (current.login_name !== name || typeof current.password !== 'string')
      throw new Error('正式初始化账号不符');
    const token = await session(current.password, true);
    const receipt = await graphql(
      'mutation P($i:ChangeMyPasswordInput!){changeMyPassword(input:$i){isUpdated}}',
      { i: { currentPassword: current.password, newPassword: replacement } },
      token,
    );
    if (obj(receipt.changeMyPassword).isUpdated !== true) throw new Error('正式改密未确认');
    assertTarget(uuid);
  } else if (restricted !== '0') throw new Error('正式账号状态不符');
  return session(replacement, false);
}

async function auditScenario(uuid: string, code: 'MOCK-XC' | 'MOCK-YG') {
  if (SIDE !== 'audit') throw new Error('必须独立审计库');
  const suffix = code === 'MOCK-XC' ? 'xc' : 'yg';
  const other = code === 'MOCK-XC' ? 'MOCK-YG' : 'MOCK-XC';
  const title = 'MOCK-S2F-AUDIT-DISPOSABLE-' + suffix.toUpperCase() + ' 独立软删除正例';
  const [org, organizationName] = parts(
    "SELECT id,name FROM organization WHERE organization_code='" + code + "' AND status='ACTIVE'",
    2,
  );
  const otherOrganizationId = positive(
    sql("SELECT id FROM organization WHERE organization_code='" + other + "' AND status='ACTIVE'"),
  );
  const organizationId = positive(org);
  const engine = await verifiedAuditLogin('mock_' + suffix + '_eng01', code, uuid, 'engineer');
  const own = await verifiedAuditLogin('mock_' + suffix + '_admin', code, uuid, 'l2');
  const external = await verifiedAuditLogin(
    'mock_' + (suffix === 'xc' ? 'yg' : 'xc') + '_admin',
    other,
    uuid,
    'l2',
  );
  const admin = await verifiedAuditLogin('s2f_audit_l1_01', 'MOCK-AUDIT-CLIENT', uuid, 'l1');
  const target = {
    database: DB,
    serverUuid: uuid,
    organizationId,
    organizationName,
    organizationCode: code,
    actorAdminLevel: 1,
  };
  const model = positive(
    sql("SELECT id FROM equipment_model WHERE model_code='MOCK-LX-320' AND enabled=1"),
  );
  const submissionRequestId = deriveMockDataUuid('s2f-audit-doc-v1', code);
  const form = {
    sourceType: 'HISTORICAL_CASE',
    submissionRequestId,
    draft: {
      title,
      customerFactoryName: '合成审计工厂',
      equipmentModelId: model,
      maintenanceDate: '2026-06-02',
      handlingResult: 'FIXED',
      steps: [
        { stepCode: 'audit-test-01', actionText: '合成审计用排查步骤', resultCode: 'RESOLVED' },
      ],
      faults: [{ branchKind: 'INITIAL', description: '合成审计用初始故障' }],
    },
  };
  assertTarget(uuid);
  const r = await graphql(
    'mutation S($i:SubmitMaintenanceReportInput!){submitMaintenanceReport(input:$i){status referenceDocumentId submissionRequestId}}',
    { i: form },
    engine,
  );
  const report = obj(r.submitMaintenanceReport);
  if (report.status !== 'SUBMITTED' || report.submissionRequestId !== submissionRequestId)
    throw new Error('一次性资料回执不符');
  const documentId = positive(report.referenceDocumentId);
  return verifyDisposableMockDeleteAudit(
    {
      confirmation: 'S2F-DISPOSABLE-DOCUMENT',
      target,
      documentId,
      exactTitle: title,
      otherOrganizationId,
    },
    {
      probeLiveTarget: () =>
        Promise.resolve().then(() => {
          assertTarget(uuid);
          if (
            sql(
              "SELECT admin_level FROM base_user_account WHERE login_name='s2f_audit_l1_01' AND status='ACTIVE'",
            ) !== '1'
          )
            throw new Error('一级管理员事实变化');
          return target;
        }),
      adminGql: (q, v) => graphql(q, v, admin),
      ownLevel2Gql: (q, v) => graphql(q, v, own),
      otherLevel2Gql: (q, v) => graphql(q, v, external),
      reserveOnce: (key) =>
        Promise.resolve().then(() =>
          append('audit-' + suffix + '.reserved.json', { key, database: DB, serverUuid: uuid }),
        ),
    },
  );
}

let stage = '参数或目标';
async function main() {
  const [confirm, uuid, op, ...extra] = process.argv.slice(2);
  if (
    confirm !== '--confirm=S2F-SOURCE-ACCEPTANCE' ||
    !UUID.test(uuid ?? '') ||
    extra.length ||
    !['report', 'backup', 'usb', 'import', 'audit-xc', 'audit-yg'].includes(op)
  )
    throw new Error('参数不符');
  stage = op;
  if (op === 'audit-xc' || op === 'audit-yg')
    return auditScenario(uuid, op === 'audit-xc' ? 'MOCK-XC' : 'MOCK-YG');
  const target = facts(uuid);
  if (op === 'report') return report(uuid);
  const deps = {
    target: () => Promise.resolve().then(() => facts(uuid)),
    token: (who: keyof typeof actors) => login(who, uuid),
    reserve: (phase: string, t: typeof target) =>
      Promise.resolve().then(() => {
        if (
          !['manual-backup', 'restore-precheck', 'usb-export', 'usb-check', 'usb-import'].includes(
            phase,
          )
        )
          throw new Error('不允许的操作');
        append(phase + '.reserved.json', t);
      }),
  };
  if (op === 'import') return importSourcePackage(uuid, deps);
  const src = checkedSource();
  if (op === 'backup') {
    return runMockBackupPrecheck(deps, (id) =>
      Promise.resolve().then(() => {
        if (!UUID.test(id)) throw new Error('备份标识不符');
        const p = sql(
          "SELECT local_reference FROM backup_asset WHERE backup_id='" +
            id +
            "' AND organization_id=" +
            String(target.organizationId),
        );
        return readMockProtectionArtifacts(contained(p, join(ROOT, 'backup')), 'BACKUP', src.hash);
      }),
    );
  }
  return exportMockUsbPackage(
    deps,
    { privateRoot: join(ROOT, 'exchange'), name: 'mock-s2f-usb-01', reportId: src.reportId },
    (dir) =>
      Promise.resolve().then(() =>
        readMockProtectionArtifacts(contained(dir, join(ROOT, 'exchange')), 'USB', src.hash),
      ),
  );
}

void main()
  .then((r) => {
    process.stdout.write(JSON.stringify(r) + '\n');
  })
  .catch((e: unknown) => {
    const known =
      e instanceof Error &&
      /^(S2-F 历史原件准备停止|数据保护正式接口拒绝：|正式手动备份没有成功回执|备份资产读回和安装归属不符|包目录必须|备份缺少|实际导出回执不符)/.test(
        e.message,
      );
    process.stderr.write(
      'S2-F 停止：' +
        stage +
        (known && e instanceof Error ? '；' + e.message : '') +
        '；不自动重试。\n',
    );
    process.exitCode = 1;
  });
