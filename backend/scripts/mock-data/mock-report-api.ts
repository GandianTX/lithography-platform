import { createHash } from 'node:crypto';

import JSZip from 'jszip';

import {
  buildMockSummaryInput,
  submitMockSummary,
  type MockSummaryInput,
} from './mock-report-summary-workflow';
import { deriveMockDataUuid } from './mock-data-dataset';

type Data = Record<string, unknown>;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FILE = 'mock-s2d-historical-original.txt';
const CONTENT =
  'MOCK-S2D-HIS-YG-01：历史维修报告合成原件。\n用合成读数记录对准复测；不含真实设备资料。\n';
const MIME = 'text/plain';
const WORK_ORDER = 'MOCK-RR-S2-YG-03';
const HISTORICAL = 'MOCK-S2D-HIS-YG-01';
const RECEIPT = 'reportId versionId versionNo status submissionRequestId referenceDocumentId';

type ReportFormat = 'DOCX' | 'PDF';

interface VerifiedFixtureTarget {
  readonly apiOrigin: string;
  readonly database: string;
  readonly serverUuid: string;
  readonly summaryRequestId: number;
  readonly equipmentModelId: number;
}

interface ReportApiDeps {
  /** Caller must independently match the live API socket to the DB session and verify both actors. */
  readonly verifyTarget: () => Promise<VerifiedFixtureTarget>;
  /** Return private, authenticated sessions for the exact expected fixture login. */
  readonly actorToken: (loginName: 'mock_yg_eng01' | 'mock_yg_eng02') => Promise<string>;
  readonly fetch?: typeof fetch;
  /** Opening PDF must use a real parser; a magic header alone does not count as verification. */
  readonly readPdfText: (bytes: Buffer) => Promise<string>;
}

interface StagedOriginal {
  readonly fileId: string;
  readonly uploadContextId: string;
}

export type HistoricalJournal =
  | null
  | { readonly kind: 'UPLOAD_STARTED' }
  | { readonly kind: 'STAGED'; readonly file: StagedOriginal };

/** Durable, target-specific private journal; replace must compare-and-set atomically. */
export interface ReportJournal {
  readonly read: () => Promise<HistoricalJournal>;
  readonly replace: (
    previous: HistoricalJournal,
    next: NonNullable<HistoricalJournal>,
  ) => Promise<void>;
}

interface Receipt {
  readonly status: string;
  readonly reportId: number;
  readonly versionId: number;
  readonly versionNo: number;
  readonly referenceDocumentId: number;
  readonly submissionRequestId: string;
}

class NoApiResult extends Error {
  constructor() {
    super('隔离 API 未返回可确认结果');
  }
}

function obj(raw: unknown): Data {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('API 数据形态不符');
  return Object.fromEntries(Object.entries(raw));
}

function str(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('API 字符串字段缺失');
  return raw;
}

function id(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0)
    throw new Error('API 记录 ID 无效');
  return raw;
}

function receipt(raw: unknown, expected: string): Receipt {
  const r = obj(raw);
  if (r.status !== 'SUBMITTED' || r.submissionRequestId !== expected)
    throw new Error('正式回执与原提交标识不符');
  return {
    status: 'SUBMITTED',
    submissionRequestId: expected,
    reportId: id(r.reportId),
    versionId: id(r.versionId),
    versionNo: id(r.versionNo),
    referenceDocumentId: id(r.referenceDocumentId),
  };
}

function originOf(t: VerifiedFixtureTarget): URL {
  const url = new URL(t.apiOrigin);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !/^lithography_s2d_[a-z0-9_]*test$/.test(t.database) ||
    !UUID.test(t.serverUuid)
  ) {
    throw new Error('只允许已核对的 S2-D 专用回环实例');
  }
  return url;
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function describeMockHistoricalOriginal() {
  const bytes = Buffer.from(CONTENT, 'utf8');
  return { filename: FILE, mimeType: MIME, byteSize: bytes.length, sha256: hash(bytes) };
}

function createSession(base: URL, token: string, net: typeof fetch) {
  async function request(path: string, init: RequestInit): Promise<Response> {
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new Error('拒绝向非隔离 API 发送会话');
    const headers = new Headers(init.headers);
    headers.set('authorization', 'Bearer ' + token);
    try {
      return await net(url, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new NoApiResult();
    }
  }

  async function graphql(query: string, vars: Data): Promise<Data> {
    const response = await request('/graphql', {
      method: 'POST',
      headers: new Headers([['content-type', 'application/json']]),
      body: JSON.stringify({ query, variables: vars }),
    });
    if (!response.ok) {
      if (response.status >= 500) throw new NoApiResult();
      throw new Error('正式 GraphQL 请求被拒绝：HTTP ' + String(response.status));
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new NoApiResult();
    }
    const envelope = obj(raw);
    if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
      throw new Error('正式 GraphQL 返回业务拒绝，不自动重试');
    }
    return obj(envelope.data);
  }
  return { request, graphql };
}

type Session = ReturnType<typeof createSession>;

async function summary(c: Session, target: VerifiedFixtureTarget) {
  const found = obj(
    (
      await c.graphql(
        'query Q($id:Int!){myWorkOrderSummary(repairRequestId:$id){repairRequestId requestNo closedAt sourceConfirmation}}',
        { id: target.summaryRequestId },
      )
    ).myWorkOrderSummary,
  );
  if (found.repairRequestId !== target.summaryRequestId) throw new Error('API 源工单和探针不一致');
  const input = buildMockSummaryInput(
    {
      requestNo: str(found.requestNo),
      requestId: id(found.repairRequestId),
      sourceConfirmation: str(found.sourceConfirmation),
      assignedEngineer: 'mock_yg_eng02',
      closureStatus:
        typeof found.closedAt === 'string' && Number.isFinite(Date.parse(found.closedAt))
          ? 'CLOSED'
          : 'UNKNOWN',
    },
    { requestNo: WORK_ORDER, engineer: 'mock_yg_eng02' },
  );
  return submitMockSummary(input, {
    submit: async (i: MockSummaryInput) => {
      try {
        return { kind: 'RECEIPT', receipt: await formal(c, i) };
      } catch (e) {
        if (!(e instanceof NoApiResult)) throw e;
        return { kind: 'UNKNOWN_TRANSPORT_OUTCOME' };
      }
    },
    confirm: (i) => confirm(c, i, 'confirmWorkOrderSummarySubmission'),
  });
}

type FormalInput = Readonly<{ submissionRequestId: string }>;

async function formal(c: Session, input: FormalInput) {
  const result = await c.graphql(
    'mutation S($input:SubmitMaintenanceReportInput!){submitMaintenanceReport(input:$input){' +
      RECEIPT +
      '}}',
    { input },
  );
  return receipt(result.submitMaintenanceReport, input.submissionRequestId);
}

async function confirm(
  c: Session,
  input: FormalInput,
  field: 'confirmWorkOrderSummarySubmission' | 'confirmHistoricalReportSubmission',
) {
  const result = obj(
    (
      await c.graphql(
        'mutation C($input:SubmitMaintenanceReportInput!){' +
          field +
          '(input:$input){submissionRequestId retired submission{' +
          RECEIPT +
          '}}}',
        { input },
      )
    )[field],
  );
  if (
    result.submissionRequestId !== input.submissionRequestId ||
    typeof result.retired !== 'boolean'
  ) {
    throw new Error('确认回执没有匹配原请求');
  }
  return {
    retired: result.retired,
    submissionRequestId: input.submissionRequestId,
    submission:
      result.submission === null ? null : receipt(result.submission, input.submissionRequestId),
  };
}

async function stage(c: Session, journal: ReportJournal): Promise<StagedOriginal> {
  const previous = await journal.read();
  if (previous?.kind === 'STAGED') {
    if (!UUID.test(previous.file.fileId) || !UUID.test(previous.file.uploadContextId))
      throw new Error('原件日志损坏');
    return previous.file;
  }
  if (previous !== null) throw new Error('上次上传未确认；保留现场，不重复上传');
  const started = { kind: 'UPLOAD_STARTED' } as const;
  await journal.replace(null, started);
  const data = new FormData();
  data.set('businessType', 'MAINTENANCE_REPORT');
  data.set('file', new Blob([CONTENT], { type: MIME }), FILE);
  const response = await c.request('/api/stored-files', { method: 'POST', body: data });
  if (response.status !== 201) throw new Error('正式原件暂存未确认，禁止自动重试');
  const f = obj(await response.json());
  const spec = describeMockHistoricalOriginal();
  if (
    f.originalFilename !== FILE ||
    f.businessType !== 'MAINTENANCE_REPORT' ||
    f.status !== 'VALID' ||
    f.bindingStatus !== 'TEMPORARY' ||
    f.mimeType !== MIME ||
    f.byteSize !== spec.byteSize ||
    f.checksumSha256 !== spec.sha256 ||
    !UUID.test(str(f.fileId)) ||
    !UUID.test(str(f.uploadContextId))
  ) {
    throw new Error('暂存原件与合成源文件不符');
  }
  const file = { fileId: str(f.fileId), uploadContextId: str(f.uploadContextId) };
  await journal.replace(started, { kind: 'STAGED', file });
  return file;
}

async function historical(c: Session, equipmentModelId: number, journal: ReportJournal) {
  const model = id(equipmentModelId);
  const file = await stage(c, journal);
  const input = {
    sourceType: 'HISTORICAL_CASE',
    submissionRequestId: deriveMockDataUuid('s2-historical-v1', HISTORICAL),
    attachment: file,
    draft: {
      title: HISTORICAL + ' 合成历史维修记录',
      customerFactoryName: '远光科技',
      equipmentModelId: model,
      maintenanceDate: '2026-06-02',
      handlingResult: 'FIXED',
      steps: [
        { stepCode: 's2d-step-01', actionText: '对照合成记录复测定位', resultCode: 'RESOLVED' },
      ],
      faults: [{ branchKind: 'INITIAL', description: '样例定位偏移告警' }],
    },
  };
  let frozen: Receipt;
  try {
    frozen = await formal(c, input);
  } catch (e) {
    if (!(e instanceof NoApiResult)) throw e;
    const state = await confirm(c, input, 'confirmHistoricalReportSubmission');
    if (state.retired || !state.submission)
      throw new Error('未获历史报告正式回执；不更换提交键', { cause: e });
    frozen = state.submission;
  }
  return { frozen, file };
}

async function readBack(c: Session, r: Receipt, fileId?: string) {
  const detail = obj(
    (
      await c.graphql(
        'query D($id:Int!){myMaintenanceReport(reportId:$id){report{id status currentVersionNo} attachments{fileId originalFilename mimeType byteSize}}}',
        { id: r.reportId },
      )
    ).myMaintenanceReport,
  );
  const report = obj(detail.report);
  if (
    report.id !== r.reportId ||
    report.status !== 'SUBMITTED' ||
    report.currentVersionNo !== r.versionNo
  ) {
    throw new Error('真实报告读回与正式冻结回执不匹配');
  }
  const ref = obj(
    (
      await c.graphql('query R($id:Int!){referenceDocument(id:$id){id title}}', {
        id: r.referenceDocumentId,
      })
    ).referenceDocument,
  );
  if (ref.id !== r.referenceDocumentId || typeof ref.title !== 'string' || !ref.title.trim()) {
    throw new Error('正式资料读回不符');
  }
  if (!fileId) return;
  const spec = describeMockHistoricalOriginal();
  const files = Array.isArray(detail.attachments) ? detail.attachments.map(obj) : [];
  if (
    !files.some(
      (f) =>
        f.fileId === fileId &&
        f.originalFilename === FILE &&
        f.mimeType === MIME &&
        f.byteSize === spec.byteSize,
    )
  )
    throw new Error('正式报告的原件引用不符');
  const response = await c.request('/api/stored-files/' + fileId + '/download', { method: 'GET' });
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== MIME) {
    throw new Error('正式原件下载失败');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== spec.byteSize || hash(bytes) !== spec.sha256)
    throw new Error('正式下载原件哈希不符');
}

export async function inspectMockReportExport(
  raw: unknown,
  format: ReportFormat,
  marker: string,
  readPdfText: ReportApiDeps['readPdfText'],
) {
  const payload = obj(raw);
  const encoded = str(payload.contentBase64);
  if (encoded.length > 20_000_000 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded))
    throw new Error('导出编码不符');
  const bytes = Buffer.from(encoded, 'base64');
  if (
    bytes.toString('base64') !== encoded ||
    bytes.length !== payload.byteSize ||
    payload.format !== format
  ) {
    throw new Error('导出文档字节或格式不符');
  }
  const expectedMime =
    format === 'PDF'
      ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (payload.mimeType !== expectedMime) throw new Error('导出 MIME 不符');
  const text = format === 'PDF' ? await readPdfText(bytes) : await readDocx(bytes);
  if (!text.replace(/\s+/g, '').includes(marker.replace(/\s+/g, ''))) {
    throw new Error('打开导出文档后未找到指定内容');
  }
  return { format, mimeType: expectedMime, byteSize: bytes.length, sha256: hash(bytes) };
}

async function readDocx(bytes: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  if (!zip.file('[Content_Types].xml')) throw new Error('DOCX 类型定义缺失');
  const doc = zip.file('word/document.xml');
  if (!doc) throw new Error('DOCX 正文缺失');
  return (await doc.async('string')).replace(/<[^>]*>/g, '');
}

/** S2-D acceptance driver. Target verification must succeed before any private token or API write. */
export async function runMockReportApi(deps: ReportApiDeps, journal: ReportJournal) {
  const t = await deps.verifyTarget();
  const base = originOf(t);
  const net = deps.fetch ?? fetch;
  const author = createSession(base, await deps.actorToken('mock_yg_eng02'), net);
  const historyAuthor = createSession(base, await deps.actorToken('mock_yg_eng01'), net);
  const work = await summary(author, t);
  await readBack(author, work);
  const { frozen, file } = await historical(historyAuthor, t.equipmentModelId, journal);
  await readBack(historyAuthor, frozen, file.fileId);
  const exports = [];
  for (const format of ['DOCX', 'PDF'] as const) {
    const body = await historyAuthor.graphql(
      'mutation E($input:MaintenanceReportExportInput!){exportMaintenanceReport(input:$input){format mimeType fileName byteSize contentBase64}}',
      {
        input: { format, savedVersion: { reportId: frozen.reportId, versionNo: frozen.versionNo } },
      },
    );
    exports.push(
      await inspectMockReportExport(
        body.exportMaintenanceReport,
        format,
        HISTORICAL,
        deps.readPdfText,
      ),
    );
  }
  return {
    summary: work,
    historical: frozen,
    original: {
      ...describeMockHistoricalOriginal(),
      fileId: file.fileId,
    },
    exports,
  };
}
