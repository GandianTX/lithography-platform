import { createHash } from 'node:crypto';

import { deriveMockDataUuid } from './mock-data-dataset';
import type { ReportJournal } from './mock-report-api';

const KEY = 'MOCK-S2F-HIS-YG-01';
const filename = 'mock-s2f-protection-original.txt';
const mimeType = 'text/plain';
const content = KEY + '\nSynthetic file for backup and USB record package acceptance.\n';
const bytes = () => Buffer.from(content, 'utf8');
const sha256 = createHash('sha256').update(bytes()).digest('hex');
const submissionRequestId = deriveMockDataUuid('s2f-protection-historical-v1', KEY);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export interface MockDraftSourceIdentity {
  readonly database: string;
  readonly serverUuid: string;
  readonly apiOrigin: string;
  readonly loginName: string;
  readonly organizationCode: string;
  readonly enabledModelId: number;
}

interface Broker {
  /** Must verify the live API socket and DB/probe identity, the exact actor and enabled model. */
  verify(): Promise<MockDraftSourceIdentity>;
  openJournal(target: MockDraftSourceIdentity): ReportJournal;
  /** Must use this verified actor and target only; raw errors must never escape the driver. */
  upload(
    target: MockDraftSourceIdentity,
    type: string,
    name: string,
    body: Buffer,
  ): Promise<unknown>;
  graphql(
    target: MockDraftSourceIdentity,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<unknown>;
  download(
    target: MockDraftSourceIdentity,
    fileId: string,
  ): Promise<{ bytes: Buffer; mimeType: string }>;
}

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  return Object.fromEntries(Object.entries(value));
}

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function targetKey(target: MockDraftSourceIdentity): string {
  const origin = new URL(target.apiOrigin);
  if (
    target.database !== 'lithography_s2f_source_test' ||
    !UUID.test(target.serverUuid) ||
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    !origin.port ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    target.loginName !== 'mock_yg_eng01' ||
    target.organizationCode !== 'MOCK-YG' ||
    !positive(target.enabledModelId)
  )
    throw new Error();
  return JSON.stringify([
    target.database,
    target.serverUuid,
    origin.origin,
    target.loginName,
    target.organizationCode,
    target.enabledModelId,
  ]);
}

async function staged(broker: Broker, target: MockDraftSourceIdentity, journal: ReportJournal) {
  const previous = await journal.read();
  if (previous?.kind === 'STAGED') {
    if (!UUID.test(previous.file.fileId) || !UUID.test(previous.file.uploadContextId))
      throw new Error();
    return previous.file;
  }
  if (previous !== null) throw new Error();
  const pending = { kind: 'UPLOAD_STARTED' } as const;
  await journal.replace(null, pending);
  const f = fields(await broker.upload(target, 'MAINTENANCE_REPORT', filename, bytes()));
  const { fileId, uploadContextId } = f;
  if (
    typeof fileId !== 'string' ||
    !UUID.test(fileId) ||
    typeof uploadContextId !== 'string' ||
    !UUID.test(uploadContextId) ||
    f.originalFilename !== filename ||
    f.mimeType !== mimeType ||
    f.status !== 'VALID' ||
    f.bindingStatus !== 'TEMPORARY' ||
    f.businessId !== null ||
    f.businessType !== 'MAINTENANCE_REPORT' ||
    f.byteSize !== bytes().length ||
    f.checksumSha256 !== sha256
  )
    throw new Error();
  const file = { fileId, uploadContextId };
  await journal.replace(pending, { kind: 'STAGED', file });
  return file;
}

export async function prepareMockProtectionReportSource(broker: Broker) {
  let stage = '核对专用源库';
  try {
    const target = await broker.verify();
    const identity = targetKey(target);
    async function recheck() {
      if (targetKey(await broker.verify()) !== identity) throw new Error();
    }

    stage = '核对暂存原件或预约上传';
    await recheck();
    const attachment = await staged(broker, target, broker.openJournal(target));
    const input = {
      sourceType: 'HISTORICAL_CASE',
      submissionRequestId,
      attachment,
      draft: {
        title: KEY,
        customerFactoryName: '远光科技',
        equipmentModelId: target.enabledModelId,
        maintenanceDate: '2026-06-02',
        handlingResult: 'FIXED',
        steps: [
          { stepCode: 's2f-step-01', actionText: '合成记录：完成读回测试', resultCode: 'RESOLVED' },
        ],
        faults: [{ branchKind: 'INITIAL', description: '合成故障，非设备数据' }],
      },
    };

    stage = '正式提交同一请求键';
    await recheck();
    const envelope = fields(
      await broker.graphql(
        target,
        'mutation P($input:SubmitMaintenanceReportInput!){submitMaintenanceReport(input:$input){status reportId versionId versionNo referenceDocumentId submissionRequestId}}',
        { input },
      ),
    );
    const result = fields(envelope.submitMaintenanceReport);
    const { reportId, versionId, versionNo, referenceDocumentId } = result;
    if (
      result.status !== 'SUBMITTED' ||
      result.submissionRequestId !== submissionRequestId ||
      !positive(reportId) ||
      !positive(versionId) ||
      !positive(versionNo) ||
      !positive(referenceDocumentId)
    )
      throw new Error();

    stage = '冻结资料与原件读回';
    await recheck();
    const data = fields(
      await broker.graphql(
        target,
        'query R($id:Int!){referenceDocument(id:$id){id title sourceReportId sourceReportVersionId sourceReportAttachment{fileId originalFilename mimeType byteSize}}}',
        { id: referenceDocumentId },
      ),
    );
    const ref = fields(data.referenceDocument);
    const original = fields(ref.sourceReportAttachment);
    if (
      ref.id !== referenceDocumentId ||
      ref.title !== KEY ||
      ref.sourceReportId !== reportId ||
      ref.sourceReportVersionId !== versionId ||
      original.fileId !== attachment.fileId ||
      original.originalFilename !== filename ||
      original.mimeType !== mimeType ||
      original.byteSize !== bytes().length
    )
      throw new Error();
    const got = await broker.download(target, attachment.fileId);
    if (got.mimeType !== mimeType || !got.bytes.equals(bytes())) throw new Error();

    return {
      key: KEY,
      reportId,
      versionId,
      versionNo,
      referenceDocumentId,
      original: { filename, mimeType, byteSize: bytes().length, sha256 },
    };
  } catch {
    throw new Error('S2-F 历史原件准备停止：' + stage + '；保留现场');
  }
}
