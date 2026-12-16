import {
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
