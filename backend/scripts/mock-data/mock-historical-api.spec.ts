import { createHistoricalApi } from './mock-historical-api';
import { historicalActors, historicalScenes } from './mock-historical-scenes';
import { createHistoricalWriteGate, type HistoricalTarget } from './mock-historical-target';
import { HistoricalAccessDenied } from './mock-historical-workflow';

const target: HistoricalTarget = {
  database: 'lithography_hist_api_test',
  serverUuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  apiPort: 14081,
  dbPort: 13381,
  redisPort: 16381,
  apiPid: 501,
  apiStart: '1048',
  apiDbUser: 'hist_api_fixture',
};
const actor = { id: 30, companyId: 7, modelId: 12 };
const json = (data: unknown) => new Response(JSON.stringify(data));
const login = () =>
  json({
    data: {
      login: {
        accountId: 30,
        engineerOrganizationId: 7,
        accessToken: 'synthetic-offline-token',
        role: 'ENGINEER',
        restriction: 'NONE',
      },
    },
  });

it('uses the real gate ahead of every transport, not just at login', async () => {
  let apiDatabase = target.database;
  const net = jest.fn<Promise<Response>, Parameters<typeof fetch>>(() => Promise.resolve(login()));
  const gate = createHistoricalWriteGate(
    target,
    () => ({
      start: '1048',
      listeners: ['127.0.0.1:14081'],
      sockets: [{ local: '127.0.0.1:28114', remote: '127.0.0.1:13381' }],
    }),
    () => ({
      database: target.database,
      serverUuid: target.serverUuid,
      port: target.dbPort,
      sessions: [{ client: '127.0.0.1:28114', database: apiDatabase, user: target.apiDbUser }],
    }),
  );
  const auth = createHistoricalApi(target.apiPort, gate, net);
  apiDatabase = 'wrong_test';
  await expect(auth(historicalActors[0], actor, 'offline')).rejects.toThrow(/实际数据库会话/);
  expect(net).not.toHaveBeenCalled();
  apiDatabase = target.database;
  const session = await auth(historicalActors[0], actor, 'offline');
  apiDatabase = 'wrong_test';
  await expect(
    session.create({
      sourceType: 'HISTORICAL_CASE',
      draft: {
        title: 'offline',
        customerFactoryName: 'fake',
        equipmentModelId: 12,
        maintenanceDate: '2026-06-05',
        faults: [],
      },
    }),
  ).rejects.toThrow(/实际数据库会话/);
  expect(net).toHaveBeenCalledTimes(1);
});

it('paginates the current GraphQL list using the historical filter and reads the exact ID', async () => {
  const transport = jest
    .fn<Promise<Response>, Parameters<typeof fetch>>()
    .mockResolvedValueOnce(login())
    .mockResolvedValueOnce(
      json({
        data: {
          myMaintenanceRecordList: {
            items: Array.from({ length: 10 }, (_, index) => ({
              id: index + 1,
              sourceType: 'HISTORICAL_CASE',
              status: 'DRAFT',
              publishedDocumentId: null,
            })),
            page: 1,
            pageSize: 10,
            total: 11,
            orderingVersion: 'stable',
          },
        },
      }),
    )
    .mockResolvedValueOnce(
      json({
        data: {
          myMaintenanceRecordList: {
            items: [
              { id: 99, sourceType: 'HISTORICAL_CASE', status: 'DRAFT', publishedDocumentId: null },
            ],
            page: 2,
            pageSize: 10,
            total: 11,
            orderingVersion: 'stable',
          },
        },
      }),
    )
    .mockResolvedValueOnce(
      json({
        data: {
          myMaintenanceReport: {
            report: {
              id: 99,
              sourceType: 'HISTORICAL_CASE',
              repairRequestId: null,
              status: 'DRAFT',
            },
            canEdit: true,
            steps: [],
            faults: [],
            attachments: [],
          },
        },
      }),
    );
  const session = await createHistoricalApi(14081, () => undefined, transport)(
    historicalActors[0],
    actor,
    'offline',
  );
  await expect(session.findOwn(99, 'DRAFT')).resolves.toEqual({
    status: 'DRAFT',
    documentId: null,
  });
  for (const page of [1, 2]) {
    const call = transport.mock.calls[page][1];
    if (typeof call?.body !== 'string') throw new Error('missing test request body');
    const envelope: unknown = JSON.parse(call.body);
    expect(envelope).toMatchObject({
      query: expect.stringContaining('myMaintenanceRecordList'),
      variables: {
        p: { mode: 'OFFSET', page, pageSize: 10, withTotal: true },
        f: { sourceType: 'HISTORICAL_CASE', recordKind: 'DRAFT' },
      },
    });
  }
  await expect(session.detail(99)).resolves.toMatchObject({ id: 99, canEdit: true });
});
it('does not mistake lost authentication or transport errors for a resource permission negative', async () => {
  const net = jest
    .fn<Promise<Response>, Parameters<typeof fetch>>()
    .mockResolvedValueOnce(login())
    .mockResolvedValueOnce(json({ errors: [{ extensions: { code: 'NOT_FOUND' } }] }))
    .mockResolvedValueOnce(json({ errors: [{ extensions: { code: 'UNAUTHENTICATED' } }] }));
  const session = await createHistoricalApi(14081, () => undefined, net)(
    historicalActors[0],
    actor,
    'offline',
  );
  await expect(session.detail(99)).rejects.toBeInstanceOf(HistoricalAccessDenied);
  await expect(session.detail(99)).rejects.not.toBeInstanceOf(HistoricalAccessDenied);
});

it('uses the official save operation for explicit draft continuation and surfaces foreign denial', async () => {
  const net = jest
    .fn<Promise<Response>, Parameters<typeof fetch>>()
    .mockResolvedValueOnce(login())
    .mockResolvedValueOnce(
      json({
        data: {
          updateMaintenanceReportDraft: { reportId: 99, status: 'DRAFT', currentVersionNo: 0 },
        },
      }),
    )
    .mockResolvedValueOnce(json({ errors: [{ extensions: { code: 'NOT_FOUND' } }] }));
  const session = await createHistoricalApi(14081, () => undefined, net)(
    historicalActors[0],
    actor,
    'offline',
  );
  await expect(session.saveDraft(99, { title: 'explicit edit' })).resolves.toBeUndefined();
  expect(net.mock.calls[1][1]?.body).toEqual(
    expect.stringContaining('updateMaintenanceReportDraft'),
  );
  await expect(session.saveDraft(98, { title: 'cannot be written' })).rejects.toBeInstanceOf(
    HistoricalAccessDenied,
  );
});

function capturedUploadFixture() {
  const original = historicalScenes.find(({ key }) => key === 'HIS-XC-E1-D2')?.original;
  if (!original) throw new Error('missing captured scene');
  // Shape from the isolated HTTP 201. Keep only the checked contract fields.
  const data = {
    originalFilename: original.filename,
    businessType: 'MAINTENANCE_REPORT',
    status: 'VALID',
    bindingStatus: 'TEMPORARY',
    mimeType: original.mime,
    byteSize: original.byteSize,
    checksumSha256: original.sha256,
    fileId: '11111111-1111-4111-8111-111111111111',
    uploadContextId: '22222222-2222-4222-8222-222222222222',
  };
  return { original, data };
}

async function receiptSession(reply: unknown) {
  const transport = jest
    .fn<Promise<Response>, Parameters<typeof fetch>>()
    .mockResolvedValueOnce(login())
    .mockResolvedValueOnce(
      new Response(JSON.stringify(reply), {
        status: 201,
        headers: new Headers([['content-type', 'application/json']]),
      }),
    );
  const session = await createHistoricalApi(14081, () => undefined, transport)(
    historicalActors[0],
    actor,
    'offline',
  );
  return { session, transport };
}

it('accepts the actual 201 upload metadata nested in data', async () => {
  const { original, data } = capturedUploadFixture();
  const { session, transport } = await receiptSession({ data });
  await expect(session.upload(original)).resolves.toEqual({
    fileId: data.fileId,
    uploadContextId: data.uploadContextId,
  });
  expect(transport).toHaveBeenCalledTimes(2); // login, then exactly one upload
});

it.each([
  ['missing envelope', (data: ReturnType<typeof capturedUploadFixture>['data']) => data],
  ['non-object data', () => ({ data: [] })],
  [
    'digest mismatch',
    (data: ReturnType<typeof capturedUploadFixture>['data']) => ({
      data: { ...data, checksumSha256: '0'.repeat(64) },
    }),
  ],
  [
    'bytes encoded as a string',
    (data: ReturnType<typeof capturedUploadFixture>['data']) => ({
      data: { ...data, byteSize: String(data.byteSize) },
    }),
  ],
  [
    'invalid state',
    (data: ReturnType<typeof capturedUploadFixture>['data']) => ({
      data: { ...data, status: 'FAILED' },
    }),
  ],
  [
    'already bound',
    (data: ReturnType<typeof capturedUploadFixture>['data']) => ({
      data: { ...data, bindingStatus: 'BOUND' },
    }),
  ],
  [
    'wrong business type',
    (data: ReturnType<typeof capturedUploadFixture>['data']) => ({
      data: { ...data, businessType: 'REPAIR_REQUEST' },
    }),
  ],
  [
    'invalid upload context',
    (data: ReturnType<typeof capturedUploadFixture>['data']) => ({
      data: { ...data, uploadContextId: 'malformed' },
    }),
  ],
] as const)('rejects %s without retrying the upload', async (_name, shape) => {
  const { original, data } = capturedUploadFixture();
  const { session, transport } = await receiptSession(shape(data));
  await expect(session.upload(original)).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(2);
});
