import { createHash } from 'node:crypto';

interface Side {
  readonly version: number;
  readonly fileId: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly sha256: string;
}

interface ConflictEvidence {
  readonly recordUuid: string;
  readonly organizationId: number;
  readonly status: 'PENDING' | 'RESOLVED' | 'IGNORED';
  readonly confirmedByAccountId: number | null;
  readonly localVersion: number | null;
  readonly cloudVersion: number | null;
  readonly localSnapshot: string;
  readonly cloudSnapshot: string;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('冲突快照无效');
  return Object.fromEntries(Object.entries(value));
}

function body(raw: string, version: number): Record<string, unknown> {
  const snapshot = object(JSON.parse(raw) as unknown);
  if (snapshot.schema_version !== 1 || snapshot.version_no !== version)
    throw new Error('快照版本与原件清单不同');
  return object(snapshot.body);
}

function checkTarget(
  detail: ConflictEvidence,
  expected: { recordUuid: string; organizationId: number; local: Side; cloud: Side },
) {
  if (
    !UUID.test(expected.recordUuid) ||
    detail.recordUuid !== expected.recordUuid ||
    detail.organizationId !== expected.organizationId ||
    expected.organizationId <= 0 ||
    detail.status !== 'PENDING' ||
    detail.confirmedByAccountId !== null ||
    expected.local.fileId === expected.cloud.fileId ||
    expected.local.sha256 === expected.cloud.sha256 ||
    expected.cloud.version <= expected.local.version ||
    detail.localVersion !== expected.local.version ||
    detail.cloudVersion !== expected.cloud.version
  ) {
    throw new Error('冲突归属、待处理状态或双侧版本不符');
  }
}

export async function verifyMockConflictOriginals(
  detail: ConflictEvidence,
  expected: {
    readonly recordUuid: string;
    readonly organizationId: number;
    readonly local: Side;
    readonly cloud: Side;
  },
  // Map the source resource's real snapshot to file IDs; do not infer an ID from the fixture.
  sourceFileIds: (body: Record<string, unknown>) => readonly string[],
  // Use the approved source resource endpoints; comparison is not a download authorization.
  download: (side: 'local' | 'cloud', fileId: string) => Promise<{ bytes: Buffer; mime: string }>,
) {
  checkTarget(detail, expected);
  const sides = [
    ['local', detail.localSnapshot],
    ['cloud', detail.cloudSnapshot],
  ] as const;
  for (const [side, raw] of sides) {
    const wanted = expected[side];
    if (
      !UUID.test(wanted.fileId) ||
      !sourceFileIds(body(raw, wanted.version)).includes(wanted.fileId)
    )
      throw new Error('快照没有原件引用');
  }
  for (const [side] of sides) {
    const wanted = expected[side];
    const actual = await download(side, wanted.fileId);
    const sha = createHash('sha256').update(actual.bytes).digest('hex');
    if (
      !actual.bytes.length ||
      actual.bytes.length !== wanted.byteSize ||
      sha !== wanted.sha256 ||
      actual.mime !== wanted.mimeType
    )
      throw new Error('实际原件不符合该侧清单');
  }
}
