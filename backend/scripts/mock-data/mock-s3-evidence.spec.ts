import { compareS3Evidence, S3_CHECKS, type S3Evidence } from './mock-s3-evidence';

function lane(n: number): S3Evidence {
  const target = {
    database: 'lithography_s3_lane' + n + '_test',
    serverUuid: '10000000-2000-3000-4000-50000000000' + n,
  };
  return {
    candidate: 'a'.repeat(64),
    migration: 'b'.repeat(64),
    versions: ['fixture-v1'],
    target,
    loader: target,
    api: target,
    probe: target,
    mysqlOrigin: 'mysql://127.0.0.1:3338' + n,
    apiOrigin: 'http://127.0.0.1:4308' + n,
    redisOrigin: 'redis://127.0.0.1:3438' + n,
    storageRoot: '/tmp/isolated/' + target.database,
    timeZone: 'Asia/Shanghai',
    encryptionSourcesMatch: true,
    pendingMigrations: 0,
    checks: S3_CHECKS.map((check) => ({
      check,
      status: 'pass',
      evidenceId: check,
      source: check === 'ai-controlled-worker' ? 'controlled' : 'live',
    })),
    observations: [{ key: 'order-stable-key', sha256: 'c'.repeat(64) }],
  };
}

const expected = {
  candidate: 'a'.repeat(64),
  migration: 'b'.repeat(64),
  versions: ['fixture-v1'],
  keys: ['order-stable-key'],
};

function verify(b: S3Evidence) {
  compareS3Evidence(lane(1), b, expected);
}

it('rejects two matching lanes that do not use the frozen candidate', () => {
  const candidate = 'e'.repeat(64);
  expect(() =>
    compareS3Evidence({ ...lane(1), candidate }, { ...lane(2), candidate }, expected),
  ).toThrow('cross-lane version mismatch');
});

it.each([
  'conflict-registered-and-resolved',
  'restore-disposable-target-readback',
  'actual-cloud-package-download',
])('does not substitute controlled output for %s', (blocked) => {
  const b = lane(2);
  const checks = b.checks.map((v) =>
    v.check === blocked ? { ...v, source: 'controlled' as const } : v,
  );
  expect(() => verify({ ...b, checks })).toThrow('incomplete or failed live evidence');
});

it('accepts independent lanes with identical normalized observations', () => {
  expect(() => verify(lane(2))).not.toThrow();
});

it.each([
  { api: lane(1).api },
  { target: lane(1).target },
  { redisOrigin: lane(1).redisOrigin },
  { mysqlOrigin: lane(1).mysqlOrigin },
  { mysqlOrigin: 'mysql://127.0.0.1:43081' },
  { mysqlOrigin: 'mysql://0.0.0.0:33382' },
  { apiOrigin: lane(1).apiOrigin + '/' },
  { migration: 'd'.repeat(64) },
  { versions: [] },
  { pendingMigrations: 1 },
  { encryptionSourcesMatch: false },
  { storageRoot: lane(1).storageRoot + '/lithography_s3_lane2_test' },
  { checks: lane(2).checks.slice(0, -1) },
  { checks: lane(2).checks.map((v) => ({ ...v, status: 'not-run' as const })) },
  { observations: [{ key: 'order-stable-key', sha256: 'd'.repeat(64) }] },
])('rejects drift or incomplete evidence: %j', (overrides) => {
  expect(() => verify({ ...lane(2), ...overrides })).toThrow();
});
