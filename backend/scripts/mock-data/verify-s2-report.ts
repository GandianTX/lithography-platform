// Explicit integration acceptance entry point; never used by Seed, deployment, or normal startup.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { runMockReportApi } from './mock-report-api';
import { createMockReportJournal } from './mock-report-journal';

const DB = 'lithography_s2d_report_test';
const ORIGIN = 'http://127.0.0.1:43084';
const ROOT = '/home/gandiantx/secure/s2d-report-20261214';
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('验收契约缺失');
  return Object.fromEntries(Object.entries(value));
}

function privateFile(name: string): string {
  const path = join(ROOT, name);
  const stat = lstatSync(path);
  if (
    !isAbsolute(path) ||
    realpathSync(path) !== path ||
    dirname(path) !== ROOT ||
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error('验收配置不是本轮专用私有文件');
  }
  return path;
}

function positiveInt(x: unknown): number {
  const n = Number(x);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('所需正整数不存在');
  return n;
}

function command(file: string, args: string[], input?: Buffer): string {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      input,
      timeout: 10000,
      maxBuffer: 8_000_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    // Do not print a child's STDERR or the runtime environment.
    throw new Error('本地验收探针失败：' + file);
  }
}

function content(path: string): string {
  return readFileSync(privateFile(path), 'utf8').trim();
}

function probe(query: string): string {
  return command('/usr/bin/mysql', [
    '--defaults-extra-file=' + privateFile('probe.cnf'),
    '--protocol=TCP',
    '--host=127.0.0.1',
    '--port=33310',
    '--database=' + DB,
    '-NB',
    '-e',
    query,
  ]);
}

function verifyLiveApiSession(pid: number, uuid: string) {
  const signature = '--env-file=' + privateFile('api.env');
  const argv = readFileSync('/proc/' + String(pid) + '/cmdline', 'utf8').split('\0');
  if (
    !argv.includes(signature) ||
    !argv.some((arg) => arg.endsWith('/src/bootstraps/api/main.ts'))
  ) {
    throw new Error('API PID 不是本轮启动的服务');
  }
  const listeners = command('/usr/bin/ss', ['-H', '-ltnp']);
  const process = 'pid=' + String(pid) + ',';
  if (
    !listeners
      .split('\n')
      .some((line) => line.includes('127.0.0.1:43084 ') && line.includes(process))
  ) {
    throw new Error('API 没有在本轮回环端口监听');
  }
  const sockets = command('/usr/bin/ss', ['-Hntp', 'state', 'established']);
  const ports = [
    ...new Set(
      sockets.split('\n').flatMap((line) => {
        if (!line.includes(process)) return [];
        const port = /127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:33310\s/.exec(line)?.[1];
        return port === undefined ? [] : [positiveInt(port)];
      }),
    ),
  ];
  if (ports.length === 0) throw new Error('未找到 API 到本轮 MySQL 的存活连接');
  const joined = probe(
    "SELECT DISTINCT CONCAT_WS(' ',@@server_uuid,DB) FROM information_schema.PROCESSLIST " +
      "WHERE USER='s2d_api' AND SUBSTRING_INDEX(HOST,':',-1) IN (" +
      ports.join(',') +
      ')',
  );
  if (joined !== uuid + ' ' + DB) throw new Error('API 会话与已登记的库/UUID 不一致');
}

function verifyCatalogActors() {
  const rows = probe(
    'SELECT a.login_name,a.id,m.organization_id FROM base_user_account a JOIN organization_membership m ' +
      "ON m.account_id=a.id JOIN organization o ON o.id=m.organization_id WHERE a.status='ACTIVE' " +
      "AND m.status='ACTIVE' AND m.member_role='ENGINEER' AND o.organization_code='MOCK-YG' " +
      "AND a.login_name IN ('mock_yg_eng01','mock_yg_eng02') ORDER BY a.login_name",
  )
    .split('\n')
    .map((line) => line.split('\t'));
  if (
    rows.length !== 2 ||
    rows[0][0] !== 'mock_yg_eng01' ||
    rows[1][0] !== 'mock_yg_eng02' ||
    rows[0][2] !== rows[1][2]
  )
    throw new Error('S2-D 前置工程师或可信归属不一致');
  return new Map(
    rows.map(([name, id, company]) => [
      name,
      { id: positiveInt(id), company: positiveInt(company) },
    ]),
  );
}

function verifyFrozenEvidence(result: Awaited<ReturnType<typeof runMockReportApi>>): void {
  for (const report of [result.summary, result.historical]) {
    const reportId = positiveInt(report.reportId);
    const versionId = positiveInt(report.versionId);
    const versionNo = positiveInt(report.versionNo);
    const documentId = positiveInt(report.referenceDocumentId);
    const matches = probe(
      'SELECT COUNT(*) FROM maintenance_report_version v JOIN reference_document d ' +
        'ON d.source_report_version_id=v.id AND d.source_report_id=v.report_id ' +
        'WHERE v.id=' +
        String(versionId) +
        ' AND v.report_id=' +
        String(reportId) +
        ' AND v.version_no=' +
        String(versionNo) +
        ' AND d.id=' +
        String(documentId),
    );
    if (matches !== '1') throw new Error('冻结版本与正式资料的独立读回不符');
  }
  const { fileId, sha256 } = result.original;
  if (!UUID.test(fileId) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('原件绑定标识不符');
  const history = result.historical;
  const matches = probe(
    'SELECT COUNT(*) FROM maintenance_report_version_attachment v JOIN maintenance_report_attachment a ' +
      'ON a.id=v.attachment_id AND a.report_id=v.report_id JOIN stored_file f ON f.file_id=a.file_id ' +
      'WHERE v.version_id=' +
      String(positiveInt(history.versionId)) +
      ' AND v.report_id=' +
      String(positiveInt(history.reportId)) +
      " AND f.binding_status='BOUND' AND f.business_type='MAINTENANCE_REPORT'" +
      " AND f.file_id='" +
      fileId +
      "' AND f.checksum_sha256='" +
      sha256 +
      "'",
  );
  if (matches !== '1') throw new Error('原件没有绑定到指定冻结版本');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== '--confirm=S2D-REPORT-ACCEPTANCE') {
    throw new Error('只接受显式 --confirm=S2D-REPORT-ACCEPTANCE；未连接任何服务');
  }
  const manifest = record(JSON.parse(content('verified-target.json')) as unknown);
  const uuid = manifest.serverUuid;
  if (
    typeof uuid !== 'string' ||
    !UUID.test(uuid) ||
    manifest.database !== DB ||
    manifest.apiOrigin !== ORIGIN ||
    manifest.dbPort !== 33310
  )
    throw new Error('需提供本轮正式登记的 S2-D 库、UUID 和端口');
  const pid = positiveInt(manifest.apiPid);
  const verifiedUuid: string = uuid;
  function assertIdentity() {
    if (
      probe("SELECT CONCAT_WS(' ',DATABASE(),@@server_uuid,@@port)") !==
      DB + ' ' + verifiedUuid + ' 33310'
    ) {
      throw new Error('实际 MySQL 指向未获授权的实例');
    }
    verifyLiveApiSession(pid, verifiedUuid);
  }
  assertIdentity();
  const actors = verifyCatalogActors();
  const accepted = actors.get('mock_yg_eng02');
  if (!accepted) throw new Error('缺少接单工程师');
  const { id: acceptedId, company: acceptedCompany } = accepted;
  function target() {
    assertIdentity();
    const source = probe(
      'SELECT id,equipment_model_id,accepted_by_engineer_account_id,service_organization_id FROM repair_request ' +
        "WHERE request_no='MOCK-RR-S2-YG-03' AND closure_status='CLOSED' AND deprecated=0 " +
        "AND equipment_model_id IN (SELECT id FROM equipment_model WHERE model_code='MOCK-LX-320' AND enabled=1)",
    ).split('\t');
    if (
      source.length !== 4 ||
      positiveInt(source[2]) !== acceptedId ||
      positiveInt(source[3]) !== acceptedCompany
    ) {
      throw new Error('没有核实到本人已接且已结单的可信源工单');
    }
    return {
      database: DB,
      serverUuid: verifiedUuid,
      apiOrigin: ORIGIN,
      summaryRequestId: positiveInt(source[0]),
      equipmentModelId: positiveInt(source[1]),
    };
  }
  const verified = target();
  const journal = createMockReportJournal(join(ROOT, 'journal', DB), verified);

  const result = await runMockReportApi(
    {
      verifyTarget: () => Promise.resolve().then(target),
      actorToken: async (loginName) => {
        const account = actors.get(loginName);
        if (!account) throw new Error('测试工程师不在本轮范围');
        const response = await fetch(ORIGIN + '/graphql', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
          headers: new Headers([['content-type', 'application/json']]),
          body: JSON.stringify({
            query:
              'mutation L($i:AuthLoginInput!){login(input:$i){accessToken accountId role restriction engineerOrganizationId}}',
            variables: {
              i: {
                loginName,
                loginPassword: content('fixture.secret'),
                type: 'PASSWORD',
                audience: 'SSTSWEB',
              },
            },
          }),
        });
        if (!response.ok) throw new Error('本轮测试工程师登录失败');
        const envelope = record(await response.json());
        const session = record(record(envelope.data).login);
        if (
          session.accountId !== account.id ||
          session.role !== 'ENGINEER' ||
          session.restriction !== 'NONE' ||
          session.engineerOrganizationId !== account.company ||
          typeof session.accessToken !== 'string' ||
          !session.accessToken
        )
          throw new Error('本轮测试工程师身份或组织不符');
        return session.accessToken;
      },
      readPdfText: (bytes) =>
        Promise.resolve().then(() => command('/usr/bin/pdftotext', ['-', '-'], bytes)),
    },
    journal,
  );
  assertIdentity();
  verifyFrozenEvidence(result);
  process.stdout.write(
    JSON.stringify(
      { database: DB, serverUuid: verifiedUuid, ...result, frozenLinksVerified: true },
      null,
      2,
    ) + '\n',
  );
}

void main().catch(() => {
  // Raw transport or SQL errors may contain credentials; do not emit them.
  process.stderr.write(
    'S2-D 验收停止；不覆盖现有报告或原件，不自动重试。核对本轮私有配置和应用证据。\n',
  );
  process.exitCode = 1;
});
