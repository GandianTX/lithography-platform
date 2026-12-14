import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import JSZip from 'jszip';

import {
  describeMockHistoricalOriginal,
  inspectMockReportExport,
  runMockReportApi,
  type HistoricalJournal,
} from './mock-report-api';

const defaultTarget = {
  apiOrigin: 'http://127.0.0.1:43084',
  database: 'lithography_s2d_report_test',
  serverUuid: '00000000-0000-4000-8000-000000000009',
  summaryRequestId: 42,
  equipmentModelId: 7,
};
const ORIGINAL = '00000000-0000-4000-8000-000000000001';
const CONTEXT = '00000000-0000-4000-8000-000000000002';
const historyMarker = 'MOCK-S2D-HIS-YG-01';
const original = describeMockHistoricalOriginal();

async function docxPayload(marker: string) {
  const zip = new JSZip();
  const date = new Date('2026-06-01T00:00:00Z');
  zip.file('[Content_Types].xml', '<Types/>', { date });
  zip.file('word/document.xml', '<w:document><w:t>' + marker + '</w:t></w:document>', { date });
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  return {
    format: 'DOCX',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    byteSize: bytes.length,
    contentBase64: bytes.toString('base64'),
  };
}

function payload(format: string, bytes: Buffer) {
  return {
    format,
    mimeType: 'application/pdf',
    byteSize: bytes.length,
    contentBase64: bytes.toString('base64'),
  };
}

interface Call {
  readonly path: string;
  readonly token: string | null;
  readonly query?: string;
  readonly vars?: unknown;
}

interface Behavior {
  readonly target?: typeof defaultTarget;
  readonly loseHistoricalReply?: boolean;
  readonly failUpload?: boolean;
  readonly badDownload?: boolean;
}

function harness(behavior: Behavior = {}) {
  const calls: Call[] = [];
  let journalState: HistoricalJournal = null;
  const writes: HistoricalJournal[] = [];
  let historyAlreadyWritten = false;
  let historicalSubmission: unknown;
  const json = (data: unknown) => Response.json({ data });
  const originalBytes = readFileSync(join(__dirname, 'fixtures/s2-report', original.filename));
  const fake: typeof fetch = async (target, init) => {
    const url =
      target instanceof URL ? target : new URL(typeof target === 'string' ? target : target.url);
    const token = new Headers(init?.headers).get('Authorization');
    const path = url.pathname;
    if (path === '/api/stored-files') {
      calls.push({ path, token });
      if (behavior.failUpload) throw new TypeError('socket closed after upload');
      const body = init?.body;
      expect(body).toBeInstanceOf(FormData);
      if (!(body instanceof FormData)) throw new Error('missing multipart');
      expect(body.get('businessType')).toBe('MAINTENANCE_REPORT');
      const file = body.get('file');
      if (!(file instanceof File)) throw new Error('missing original file');
      expect(Buffer.from(await file.arrayBuffer())).toEqual(originalBytes);
      return Response.json(
        {
          fileId: ORIGINAL,
          uploadContextId: CONTEXT,
          originalFilename: original.filename,
          mimeType: original.mimeType,
          byteSize: original.byteSize,
          checksumSha256: original.sha256,
          businessType: 'MAINTENANCE_REPORT',
          status: 'VALID',
          bindingStatus: 'TEMPORARY',
        },
        { status: 201 },
      );
    }
    if (path.endsWith('/download')) {
      calls.push({ path, token });
      return new Response(
        behavior.badDownload ? 'not the fixture' : new Uint8Array(originalBytes),
        {
          headers: new Headers([['content-type', original.mimeType]]),
        },
      );
    }
    if (typeof init?.body !== 'string') throw new Error('expected GraphQL JSON');
    const body = JSON.parse(init.body) as {
      query: string;
      variables: {
        input?: {
          submissionRequestId?: string;
          sourceType?: string;
          savedVersion?: unknown;
          format?: string;
        };
        id?: number;
      };
    };
    const { query, variables: vars } = body;
    calls.push({ path, token, query, vars });
    const r = (x: number) => ({
      reportId: x,
      versionId: x + 10,
      versionNo: 1,
      status: 'SUBMITTED',
      submissionRequestId: vars.input?.submissionRequestId,
      referenceDocumentId: x + 20,
    });
    if (query.includes('myWorkOrderSummary')) {
      return json({
        myWorkOrderSummary: {
          repairRequestId: 42,
          requestNo: 'MOCK-RR-S2-YG-03',
          closedAt: '2026-06-02T03:00:00.000Z',
          sourceConfirmation: 'a'.repeat(64),
        },
      });
    }
    if (query.includes('submitMaintenanceReport')) {
      const history = vars.input?.sourceType === 'HISTORICAL_CASE';
      if (history) {
        historicalSubmission = vars.input;
        if (behavior.loseHistoricalReply && !historyAlreadyWritten) {
          historyAlreadyWritten = true;
          throw new TypeError('response lost');
        }
      } else {
        expect(vars.input).toMatchObject({ draft: {}, sourceConfirmation: 'a'.repeat(64) });
      }
      return json({ submitMaintenanceReport: r(history ? 2 : 1) });
    }
    if (query.includes('confirmHistoricalReportSubmission')) {
      expect(vars.input).toEqual(historicalSubmission);
      return json({
        confirmHistoricalReportSubmission: {
          retired: false,
          submissionRequestId: vars.input?.submissionRequestId,
          submission: r(2),
        },
      });
    }
    if (query.includes('myMaintenanceReport')) {
      return json({
        myMaintenanceReport: {
          report: { id: vars.id, status: 'SUBMITTED', currentVersionNo: 1 },
          attachments:
            vars.id === 2
              ? [
                  {
                    fileId: ORIGINAL,
                    originalFilename: original.filename,
                    mimeType: original.mimeType,
                    byteSize: original.byteSize,
                  },
                ]
              : [],
        },
      });
    }
    if (query.includes('referenceDocument'))
      return json({ referenceDocument: { id: vars.id, title: 'Formal fixture' } });
    if (query.includes('exportMaintenanceReport')) {
      expect(vars.input?.savedVersion).toEqual({ reportId: 2, versionNo: 1 });
      const body =
        vars.input?.format === 'DOCX'
          ? await docxPayload(historyMarker)
          : payload('PDF', Buffer.from('%PDF-TEST'));
      return json({ exportMaintenanceReport: body });
    }
    throw new Error('Unexpected test operation');
  };
  const run = () =>
    runMockReportApi(
      {
        verifyTarget: () => Promise.resolve(behavior.target ?? defaultTarget),
        actorToken: (name) => Promise.resolve('offline-token:' + name),
        fetch: fake,
        readPdfText: (b) => {
          expect(b.toString()).toBe('%PDF-TEST');
          return Promise.resolve(historyMarker);
        },
      },
      {
        read: () => Promise.resolve(journalState),
        replace: (before, after) => {
          expect(journalState).toEqual(before);
          journalState = after;
          writes.push(after);
          return Promise.resolve();
        },
      },
    );
  return { calls, run, writes };
}

describe('S2-D report acceptance driver', () => {
  it('uses the correct engineers, verifies the uploaded and downloaded bytes and opens both exports', async () => {
    const h = harness();
    const result = await h.run();
    expect(result.summary.reportId).toBe(1);
    expect(result.historical.reportId).toBe(2);
    expect(result.original).toEqual({ ...original, fileId: ORIGINAL });
    expect(result.exports.map((x) => x.format)).toEqual(['DOCX', 'PDF']);
    expect(h.writes).toEqual([
      { kind: 'UPLOAD_STARTED' },
      { kind: 'STAGED', file: { fileId: ORIGINAL, uploadContextId: CONTEXT } },
    ]);
    expect(h.calls.find((c) => c.query?.includes('myWorkOrderSummary'))?.token).toBe(
      'Bearer offline-token:mock_yg_eng02',
    );
    expect(h.calls.find((c) => c.path === '/api/stored-files')?.token).toBe(
      'Bearer offline-token:mock_yg_eng01',
    );
    await expect(h.run()).resolves.toEqual(result);
    expect(h.calls.filter((c) => c.path === '/api/stored-files')).toHaveLength(1);
  });

  it('confirms the same historical request after transport uncertainty', async () => {
    const h = harness({ loseHistoricalReply: true });
    await expect(h.run()).resolves.toMatchObject({ historical: { reportId: 2 } });
    expect(h.calls.filter((c) => c.query?.includes('submitMaintenanceReport'))).toHaveLength(2);
    expect(
      h.calls.filter((c) => c.query?.includes('confirmHistoricalReportSubmission')),
    ).toHaveLength(1);
  });

  it('does not re-upload a possibly written original', async () => {
    const h = harness({ failUpload: true });
    await expect(h.run()).rejects.toThrow(/未返回可确认/);
    await expect(h.run()).rejects.toThrow(/不重复上传/);
    expect(h.calls.filter((c) => c.path === '/api/stored-files')).toHaveLength(1);
  });

  it('refuses to send credentials to a different origin or a previous isolation database', async () => {
    for (const target of [
      { ...defaultTarget, apiOrigin: 'http://127.0.0.1.example.org:43084' },
      { ...defaultTarget, database: 'lithography_s2c_repair_test' },
    ]) {
      const h = harness({ target });
      await expect(h.run()).rejects.toThrow(/专用回环/);
      expect(h.calls).toEqual([]);
    }
  });

  it('does not accept a tampered download or an unrelated export', async () => {
    await expect(harness({ badDownload: true }).run()).rejects.toThrow(/哈希不符/);
    const doc = await docxPayload('different');
    await expect(
      inspectMockReportExport(doc, 'DOCX', historyMarker, () => Promise.resolve('')),
    ).rejects.toThrow(/未找到/);
  });
});
