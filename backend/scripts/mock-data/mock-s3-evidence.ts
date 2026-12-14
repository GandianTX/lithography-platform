export const S3_CHECKS = [
  'fresh-load',
  'identical-replay',
  'wrong-target-refused',
  'same-name-wrong-uuid-refused',
  'old-nonmanaged-catalog-refused',
  'same-version-partial-load',
  'stable-key-owner-conflict-refused',
  'other-lane-unchanged',
  'missing-confirmation-refused',
  'all-fixture-logins',
  'same-company-other-person-denied',
  'cross-company-denied',
  'first-level-selects-a-and-b',
  'browser-coverage',
  'original-download-hash',
  'backup-preflight',
  'backup-invalid-package-refused',
  'restore-disposable-target-readback',
  'actual-cloud-package-download',
  'usb-import-readback',
  'usb-invalid-package-refused',
  'conflict-both-originals',
  'conflict-registered-and-resolved',
  'ai-controlled-worker',
  'business-audit-readback',
  'audit-correction-and-restore-readback',
] as const;

interface Target {
  database: string;
  serverUuid: string;
}

export interface S3Evidence {
  target: Target;
  loader: Target;
  api: Target;
  probe: Target;
  mysqlOrigin: string;
  apiOrigin: string;
  redisOrigin: string;
  storageRoot: string;
  candidate: string;
  migration: string;
  versions: readonly string[];
  pendingMigrations: number;
  encryptionSourcesMatch: boolean;
  timeZone: string;
  checks: readonly {
    check: (typeof S3_CHECKS)[number];
    status: 'pass' | 'fail' | 'not-run';
    source: 'live' | 'controlled';
    evidenceId: string;
  }[];
  observations: readonly { key: string; sha256: string }[];
}

const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function validTarget(e: S3Evidence): boolean {
  const t = e.target;
  return (
    /^lithography_s3_[a-z0-9_]+_test$/.test(t.database) &&
    UUID.test(t.serverUuid) &&
    [e.loader, e.api, e.probe].every(
      (v) => v.database === t.database && v.serverUuid === t.serverUuid,
    )
  );
}

function runtimePorts(e: S3Evidence) {
  return [e.mysqlOrigin, e.apiOrigin, e.redisOrigin].map((endpoint) =>
    Number(endpoint.split(':').pop()),
  );
}

function validRuntime(e: S3Evidence): boolean {
  const ports = runtimePorts(e);
  return (
    /^mysql:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(e.mysqlOrigin) &&
    /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(e.apiOrigin) &&
    /^redis:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(e.redisOrigin) &&
    ports.every((port) => port < 65536) &&
    new Set(ports).size === ports.length &&
    /^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(e.storageRoot) &&
    e.storageRoot.endsWith('/' + e.target.database) &&
    e.pendingMigrations === 0 &&
    e.encryptionSourcesMatch === true &&
    Boolean(e.timeZone.trim())
  );
}

function readEvidence(e: S3Evidence, keys: readonly string[]): string {
  const checks = new Map(e.checks.map((entry) => [entry.check, entry]));
  if (
    checks.size !== S3_CHECKS.length ||
    e.checks.length !== S3_CHECKS.length ||
    S3_CHECKS.some(
      (key) =>
        checks.get(key)?.status !== 'pass' ||
        checks.get(key)?.source !== (key === 'ai-controlled-worker' ? 'controlled' : 'live') ||
        !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(checks.get(key)?.evidenceId ?? ''),
    )
  ) {
    throw new Error('S3: incomplete or failed live evidence');
  }
  const observations = new Map(e.observations.map(({ key, sha256 }) => [key, sha256]));
  if (
    observations.size !== e.observations.length ||
    observations.size !== keys.length ||
    keys.some((key) => !SHA.test(observations.get(key) ?? ''))
  ) {
    throw new Error('S3: missing or duplicate sanctioned readback');
  }
  return JSON.stringify(keys.map((key) => [key, observations.get(key)]));
}

function independent(a: S3Evidence, b: S3Evidence): boolean {
  return (
    a.target.serverUuid !== b.target.serverUuid &&
    a.target.database !== b.target.database &&
    runtimePorts(a).every((port) => !runtimePorts(b).includes(port)) &&
    !(a.storageRoot + '/').startsWith(b.storageRoot + '/') &&
    !(b.storageRoot + '/').startsWith(a.storageRoot + '/')
  );
}

/** Validates previously captured evidence; this function is not a probe or attestation. */
export function compareS3Evidence(
  a: S3Evidence,
  b: S3Evidence,
  expected: {
    readonly candidate: string;
    readonly migration: string;
    readonly versions: readonly string[];
    readonly keys: readonly string[];
  },
): void {
  const { candidate, migration, versions, keys } = expected;
  if (
    [versions, keys].some(
      (v) => !v.length || v.some((s) => !s.trim()) || new Set(v).size !== v.length,
    )
  )
    throw new Error('S3: freeze versions and stable observation keys first');
  if (![a, b].every((e) => validTarget(e) && validRuntime(e)) || !independent(a, b))
    throw new Error('S3: target or isolation mismatch');
  if (
    !SHA.test(candidate) ||
    !SHA.test(migration) ||
    ![a, b].every((e) => e.candidate === candidate && e.migration === migration) ||
    a.timeZone !== b.timeZone ||
    ![a, b].every((e) => JSON.stringify(e.versions) === JSON.stringify(versions))
  ) {
    throw new Error('S3: cross-lane version mismatch');
  }
  if (readEvidence(a, keys) !== readEvidence(b, keys))
    throw new Error('S3: normalized observations differ');
}
