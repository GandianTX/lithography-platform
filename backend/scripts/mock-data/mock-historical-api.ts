import { positive, record, type Json } from './mock-historical-journal';
import { checkHistoricalBytes, type HistoricalActor } from './mock-historical-scenes';
import { HIST_UUID } from './mock-historical-target';
import {
  HistoricalAccessDenied,
  HistoricalOutcomeUnknown,
  type HistoricalActorFact,
  type HistoricalFormal,
  type HistoricalInput,
  type HistoricalSession,
} from './mock-historical-workflow';

const receiptFields = 'reportId status versionId versionNo referenceDocumentId submissionRequestId';
function receipt(value: unknown, key: string): HistoricalFormal {
  const r = record(value);
  if (r.status !== 'SUBMITTED' || r.versionNo !== 1 || r.submissionRequestId !== key)
    throw new Error('正式提交回执与原请求不符');
  return {
    reportId: positive(r.reportId),
    versionId: positive(r.versionId),
    referenceDocumentId: positive(r.referenceDocumentId),
  };
}
function string(raw: unknown) {
  if (typeof raw !== 'string' || !raw.length) throw new Error('历史补档 API 字段不符');
  return raw;
}
function uuid(raw: unknown) {
  const value = string(raw);
  if (!HIST_UUID.test(value)) throw new Error('正式原件回执标识无效');
  return value;
}

export function createHistoricalApi(apiPort: number, gate: () => void, net: typeof fetch = fetch) {
  if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65535)
    throw new Error('历史补档不接受非专用回环 API');
  const origin = 'http://127.0.0.1:' + String(apiPort);
  async function request(path: string, init: RequestInit, token?: string) {
    gate();
    const url = new URL(path, origin);
    if (url.origin !== origin) throw new Error('禁止转发隔离会话');
    const headers = new Headers(init.headers);
    if (token) headers.set('authorization', 'Bearer ' + token);
    try {
      return await net(url, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new HistoricalOutcomeUnknown('API 传输结果不明');
    }
  }
  async function responseObject(response: Response): Promise<Json> {
    try {
      return record(await response.json());
    } catch {
      throw new HistoricalOutcomeUnknown('没有可确认的业务回执');
    }
  }
  async function gql(query: string, variables: Json, token?: string) {
    const response = await request(
      '/graphql',
      {
        method: 'POST',
        headers: new Headers([['content-type', 'application/json']]),
        body: JSON.stringify({ query, variables }),
      },
      token,
    );
    if (response.status >= 500) throw new HistoricalOutcomeUnknown('API 返回服务错误');
    if (!response.ok) throw new Error('GraphQL HTTP 请求失败：' + String(response.status));
    const data = await responseObject(response);
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const codes = data.errors.map((value: unknown) => record(record(value).extensions).code);
      if (codes.every((code: unknown) => code === 'NOT_FOUND' || code === 'FORBIDDEN'))
        throw new HistoricalAccessDenied('正式资源不可访问');
      if (codes.some((code: unknown) => code === 'INTERNAL_SERVER_ERROR'))
        throw new HistoricalOutcomeUnknown('API 未确认业务结果');
      throw new Error('GraphQL 未接受请求；保留现场');
    }
    return record(data.data);
  }
  return async (
    actor: HistoricalActor,
    expected: HistoricalActorFact,
    password: string,
  ): Promise<
    HistoricalSession & {
      saveDraft: (id: number, draft: Partial<HistoricalInput['draft']>) => Promise<void>;
    }
  > => {
    const login = record(
      (
        await gql(
          'mutation Login($i:AuthLoginInput!){login(input:$i){accessToken accountId role restriction engineerOrganizationId}}',
          {
            i: {
              loginName: actor.login,
              loginPassword: password,
              audience: 'SSTSWEB',
              type: 'PASSWORD',
            },
          },
        )
      ).login,
    );
    if (
      login.accountId !== expected.id ||
      login.engineerOrganizationId !== expected.companyId ||
      login.role !== 'ENGINEER' ||
      login.restriction !== 'NONE'
    )
      throw new Error('工程师会话归属不符');
    const token = string(login.accessToken);
    async function bytes(path: string) {
      const response = await request(path, { method: 'GET' }, token);
      if (response.status === 404 || response.status === 403)
        throw new HistoricalAccessDenied('正式原件不可访问');
      if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'text/plain')
        throw new Error('正式合成原件下载或 MIME 不符');
      return new Uint8Array(await response.arrayBuffer());
    }
    return {
      async upload(spec) {
        checkHistoricalBytes(spec, Buffer.from(spec.text, 'utf8'));
        const body = new FormData();
        body.set('businessType', 'MAINTENANCE_REPORT');
        body.set('file', new Blob([spec.text], { type: spec.mime }), spec.filename);
        const response = await request('/api/stored-files', { method: 'POST', body }, token);
        if (response.status !== 201) throw new HistoricalOutcomeUnknown('上传未获得正式回执');
        // The stored-file REST endpoint wraps its successful metadata in data.
        const result = record((await responseObject(response)).data);
        if (
          result.originalFilename !== spec.filename ||
          result.businessType !== 'MAINTENANCE_REPORT' ||
          result.status !== 'VALID' ||
          result.bindingStatus !== 'TEMPORARY' ||
          result.mimeType !== spec.mime ||
          result.byteSize !== spec.byteSize ||
          result.checksumSha256 !== spec.sha256
        )
          throw new Error('上传回执的原件完整性不符');
        return { fileId: uuid(result.fileId), uploadContextId: uuid(result.uploadContextId) };
      },
      async create(input) {
        const r = record(
          (
            await gql(
              'mutation C($i:CreateMaintenanceReportDraftInput!){createMaintenanceReportDraft(input:$i){reportId status currentVersionNo}}',
              { i: input },
              token,
            )
          ).createMaintenanceReportDraft,
        );
        if (r.status !== 'DRAFT' || r.currentVersionNo !== 0) throw new Error('历史草稿回执不符');
        return positive(r.reportId);
      },
      // Explicit continuation for an acceptance operator. The dataset runner never
      // invokes this on a previously claimed draft (nor on a lost create response).
      async saveDraft(id, draft) {
        const r = record(
          (
            await gql(
              'mutation U($i:UpdateMaintenanceReportDraftInput!){updateMaintenanceReportDraft(input:$i){reportId status currentVersionNo}}',
              { i: { reportId: positive(id), draft } },
              token,
            )
          ).updateMaintenanceReportDraft,
        );
        if (r.reportId !== id || r.status !== 'DRAFT' || r.currentVersionNo !== 0)
          throw new Error('历史草稿续填回执不符');
      },
      async submit(input) {
        const data = await gql(
          'mutation S($i:SubmitMaintenanceReportInput!){submitMaintenanceReport(input:$i){' +
            receiptFields +
            '}}',
          { i: input },
          token,
        );
        return receipt(data.submitMaintenanceReport, input.submissionRequestId);
      },
      async confirm(input) {
        const r = record(
          (
            await gql(
              'mutation C($i:SubmitMaintenanceReportInput!){confirmHistoricalReportSubmission(input:$i){retired submissionRequestId submission{' +
                receiptFields +
                '}}}',
              { i: input },
              token,
            )
          ).confirmHistoricalReportSubmission,
        );
        if (r.retired !== false || r.submissionRequestId !== input.submissionRequestId)
          throw new Error('原提交键无法确认；不更换键或原件');
        return receipt(r.submission, input.submissionRequestId);
      },
      async detail(id) {
        const r = record(
          (
            await gql(
              'query R($id:Int!){myMaintenanceReport(reportId:$id){canEdit report{id sourceType repairRequestId status title ' +
                'customerFactoryName equipmentModelId equipmentModelText maintenanceDate handlingResult actualCause repairActions verificationResult supplementaryNote currentVersionNo aiUsage updatedAt} ' +
                'steps{stepNo stepCode actionText resultCode resultText} faults{branchKind description action} attachments{id fileId originalFilename mimeType byteSize}}}',
              { id: positive(id) },
              token,
            )
          ).myMaintenanceReport,
        );
        const report = record(r.report);
        if (typeof r.canEdit !== 'boolean' || !Array.isArray(r.attachments))
          throw new Error('维修报告详情字段缺失');
        return {
          id: positive(report.id),
          source: string(report.sourceType),
          repairRequestId:
            report.repairRequestId === null ? null : positive(report.repairRequestId),
          status: string(report.status),
          canEdit: r.canEdit,
          content: { ...report, steps: r.steps, faults: r.faults },
          files: r.attachments.map((raw: unknown) => {
            const file = record(raw);
            return {
              id: positive(file.id),
              fileId: file.fileId === null ? null : uuid(file.fileId),
              filename: string(file.originalFilename),
              mime: string(file.mimeType),
              size: positive(file.byteSize),
            };
          }),
        };
      },
      async findOwn(id, kind) {
        let version: string | undefined;
        let count: number | undefined;
        let found: { status: string; documentId: number | null } | undefined;
        const seen = new Set<number>();
        const pageSize = 10;
        for (let page = 1; page <= 500; page++) {
          const data = record(
            (
              await gql(
                'query L($p:PaginationArgs!,$f:MaintenanceReportFilterInput){myMaintenanceRecordList(pagination:$p,filter:$f,withOrderingVersion:true){items{id sourceType status publishedDocumentId} total page pageSize orderingVersion}}',
                {
                  p: { mode: 'OFFSET', page, pageSize, withTotal: true },
                  f: { sourceType: 'HISTORICAL_CASE', recordKind: kind },
                },
                token,
              )
            ).myMaintenanceRecordList,
          );
          const currentVersion = string(data.orderingVersion);
          const total = data.total === 0 ? 0 : positive(data.total);
          if (
            (version !== undefined && version !== currentVersion) ||
            (count !== undefined && count !== total) ||
            data.page !== page ||
            data.pageSize !== pageSize ||
            !Array.isArray(data.items) ||
            data.items.length !== Math.min(pageSize, Math.max(0, total - (page - 1) * pageSize))
          )
            throw new Error('新版列表分页漂移，需重新核对');
          version = currentVersion;
          count = total;
          for (const raw of data.items as unknown[]) {
            const item = record(raw);
            const key = positive(item.id);
            if (seen.has(key) || item.sourceType !== 'HISTORICAL_CASE')
              throw new Error('新版列表重复或来源不符');
            seen.add(key);
            if (key === id)
              found = {
                status: string(item.status),
                documentId:
                  item.publishedDocumentId === null ? null : positive(item.publishedDocumentId),
              };
          }
          if (page * pageSize >= total) {
            if (found) return found;
            throw new HistoricalAccessDenied('本人新版列表不含该登记 ID');
          }
        }
        throw new Error('新版列表核验超过离线工具允许的分页上限');
      },
      async document(id) {
        const d = record(
          (
            await gql(
              'query D($id:Int!){referenceDocument(id:$id){id sourceKind sourceReportId sourceReportVersionId}}',
              { id: positive(id) },
              token,
            )
          ).referenceDocument,
        );
        if (d.id !== id || d.sourceKind !== 'INDEPENDENT_REPORT') throw new Error('资料来源不符');
        return {
          reportId: positive(d.sourceReportId),
          versionId: positive(d.sourceReportVersionId),
        };
      },
      download: (fileId) => bytes('/api/stored-files/' + uuid(fileId) + '/download'),
      downloadPublished: (documentId, attachmentId) =>
        bytes(
          '/api/reference-documents/' +
            String(positive(documentId)) +
            '/source-attachments/' +
            String(positive(attachmentId)) +
            '/download',
        ),
    };
  };
}
