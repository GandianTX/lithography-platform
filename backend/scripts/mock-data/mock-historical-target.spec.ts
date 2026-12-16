import {
  assertHistoricalDemoRuntime,
  isHistoricalDemoApi,
  parseHistoricalOptions,
  createHistoricalWriteGate,
  type HistoricalTarget,
  type ProbeSnapshot,
  type SocketSnapshot,
} from './mock-historical-target';

const target: HistoricalTarget = {
  database: 'lithography_hist_fixture_test',
  serverUuid: '12345678-abcd-abcd-abcd-123456789abc',
  apiPort: 14081,
  dbPort: 13381,
  redisPort: 16381,
  apiPid: 501,
  apiStart: '1048',
  apiDbUser: 'hist_api_fixture',
};
const live: SocketSnapshot = {
  start: target.apiStart,
  listeners: ['127.0.0.1:14081'],
  sockets: [{ local: '127.0.0.1:28114', remote: '127.0.0.1:13381' }],
};
const db: ProbeSnapshot = {
  database: target.database,
  serverUuid: target.serverUuid,
  port: target.dbPort,
  sessions: [{ client: '127.0.0.1:28114', user: target.apiDbUser, database: target.database }],
};

it('allows a fully matched API process and pool, then rechecks every invocation', () => {
  const check = jest.fn(() => live);
  const gate = createHistoricalWriteGate(target, check, () => db);
  gate();
  gate();
  expect(check).toHaveBeenCalledTimes(4);
});

it.each([
  [
    'correct probe but API uses a second schema',
    live,
    { ...db, sessions: [{ ...db.sessions[0], database: 'other_test' }] },
  ],
  [
    'correct probe but API uses a different instance port',
    { ...live, sockets: [{ ...live.sockets[0], remote: '127.0.0.1:13382' }] },
    db,
  ],
  [
    'mixed pool includes another target',
    {
      ...live,
      sockets: [...live.sockets, { local: '127.0.0.1:29114', remote: '127.0.0.1:13382' }],
    },
    db,
  ],
  ['matching socket absent from probe session table', live, { ...db, sessions: [] }],
  ['process replaced', { ...live, start: '2000' }, db],
  ['same name wrong UUID', live, { ...db, serverUuid: 'aaaaaaaa-abcd-abcd-abcd-123456789abc' }],
] as const)('%s prevents the first business write', (_name, sockets, sessions) => {
  const write = jest.fn();
  const gate = createHistoricalWriteGate(
    target,
    () => sockets,
    () => sessions,
  );
  expect(() => {
    gate();
    write();
  }).toThrow();
  expect(write).not.toHaveBeenCalled();
});

it('rejects a pool whose connection changes during proof', () => {
  const inspect = jest
    .fn(() => live)
    .mockReturnValueOnce(live)
    .mockReturnValueOnce({
      ...live,
      sockets: [{ ...live.sockets[0], local: '127.0.0.1:28115' }],
    });
  expect(() => createHistoricalWriteGate(target, inspect, () => db)()).toThrow();
});

const demoArgs = [
  '--mode=demo',
  '--database=maintenance_demo_preview',
  '--uuid=' + target.serverUuid,
  '--api=http://127.0.0.1:14081',
  '--originals=/var/local/demo-originals',
  '--journal=/home/test/demo-state',
  '--preflight',
];

it('requires explicit demo parameters and refuses production or unknown runtime classification', () => {
  expect(parseHistoricalOptions(demoArgs).demo?.readOnly).toBe(true);
  expect(
    parseHistoricalOptions([...demoArgs.slice(0, -1), '--confirm=APPLY-MOCK-HISTORICAL-DEMO']).demo
      ?.readOnly,
  ).toBe(false);
  expect(() => parseHistoricalOptions(demoArgs.slice(1))).toThrow();
  expect(() => parseHistoricalOptions(demoArgs.slice(0, -1))).toThrow();
  expect(() =>
    parseHistoricalOptions(
      demoArgs.map((arg) => arg.replace('maintenance_demo_preview', 'lithography_prod')),
    ),
  ).toThrow();
  expect(() =>
    parseHistoricalOptions(demoArgs.map((arg) => arg.replace('127.0.0.1', 'localhost'))),
  ).toThrow();
  expect(() =>
    parseHistoricalOptions(
      demoArgs.map((arg) => arg.replace('127.0.0.1:14081', '127.0.0.1:14081/redirect')),
    ),
  ).toThrow();
  expect(() => assertHistoricalDemoRuntime('production')).toThrow();
  expect(() => assertHistoricalDemoRuntime(undefined)).toThrow();
  expect(() => assertHistoricalDemoRuntime('development')).not.toThrow();
});

it('keeps the same actual socket and process gates in demo mode and rejects misrouting before transport', () => {
  const demoTarget = {
    ...target,
    mode: 'demo' as const,
    database: 'existing_preview_db',
    apiDbUser: 'preview_api',
  };
  const transport = jest.fn();
  const result = {
    ...db,
    database: demoTarget.database,
    sessions: [{ ...db.sessions[0], user: demoTarget.apiDbUser, database: demoTarget.database }],
  };
  const gate = createHistoricalWriteGate(
    demoTarget,
    () => live,
    () => result,
  );
  gate();
  for (const bad of [
    { ...result, database: db.database },
    { ...result, sessions: [{ ...result.sessions[0], database: db.database }] },
    { ...result, serverUuid: 'aaaaaaaa-abcd-abcd-abcd-123456789abc' },
  ]) {
    expect(() => {
      createHistoricalWriteGate(
        demoTarget,
        () => live,
        () => bad,
      )();
      transport();
    }).toThrow();
  }
  expect(transport).not.toHaveBeenCalled();
});

it('recognizes only the exact compiled Node API entries in the selected checkout', () => {
  const base = '/workspace/backend';
  const exe = '/toolchain/bin/node';
  expect(isHistoricalDemoApi(base, exe, base + '/dist/src/bootstraps/api/main.js')).toBe(true);
  expect(isHistoricalDemoApi(base, exe, base + '/dist/bootstraps/api/main.js')).toBe(true);
  expect(isHistoricalDemoApi(base, exe, base + '/dist/src/bootstraps/worker/main.js')).toBe(false);
  expect(isHistoricalDemoApi(base, exe, '/other/backend/dist/src/bootstraps/api/main.js')).toBe(
    false,
  );
  expect(
    isHistoricalDemoApi(base, '/usr/bin/bash', base + '/dist/src/bootstraps/api/main.js'),
  ).toBe(false);
});
