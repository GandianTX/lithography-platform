import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { verifyMockConflictOriginals } from './mock-conflict-evidence';

const mimeType = 'text/plain';
const recordUuid = '12345678-2554-4c79-ad2a-aa2255ff8899';
const local = {
  version: 2,
  fileId: '02345678-2554-4c79-ad2a-aa2255ff8899',
  mimeType,
  byteSize: 60,
  sha256: '0a84d8b1aea266301547126d0b5550e9583778c45bdf6c556ea50000c541a1e5',
};
const cloud = {
  version: 3,
  fileId: '22345678-2554-4c79-ad2a-aa2255ff8899',
  mimeType,
  byteSize: 61,
  sha256: '430d0fd6b87b29ce76a89da72513aeafecd2c9e6c79d7b4b0f8573c808c8279a',
};
const expected = { recordUuid, organizationId: 28, local, cloud };
const wrap = (version: number, id: string) =>
  JSON.stringify({ schema_version: 1, version_no: version, body: { fileId: id } });
const detail = {
  recordUuid,
  organizationId: 28,
  status: 'PENDING' as const,
  confirmedByAccountId: null,
  localVersion: 2,
  cloudVersion: 3,
  localSnapshot: wrap(2, local.fileId),
  cloudSnapshot: wrap(3, cloud.fileId),
};
const fileIds = (b: Record<string, unknown>) => (typeof b.fileId === 'string' ? [b.fileId] : []);
const bytes = (side: 'local' | 'cloud') =>
  readFileSync(
    join(__dirname, 'fixtures/s2-conflict', side === 'local' ? 'local-v2.txt' : 'cloud-v3.txt'),
  );
const download = jest.fn((side: 'local' | 'cloud') =>
  Promise.resolve({ bytes: bytes(side), mime: mimeType }),
);

it('requires both source downloads and verifies the two different fixture files', async () => {
  await expect(
    verifyMockConflictOriginals(detail, expected, fileIds, download),
  ).resolves.toBeUndefined();
  expect(download.mock.calls).toEqual([
    ['local', local.fileId],
    ['cloud', cloud.fileId],
  ]);
});

it('preflights ownership and checks both references before downloading either', async () => {
  await expect(
    verifyMockConflictOriginals({ ...detail, organizationId: 2 }, expected, fileIds, download),
  ).rejects.toThrow('归属');
  await expect(
    verifyMockConflictOriginals(
      { ...detail, cloudSnapshot: wrap(3, local.fileId) },
      expected,
      fileIds,
      download,
    ),
  ).rejects.toThrow('原件引用');
  expect(download).not.toHaveBeenCalled();
});

it('does not accept an empty, substituted, or inaccessible object as a source download', async () => {
  const bad = () => Promise.resolve({ bytes: bytes('local'), mime: mimeType });
  await expect(verifyMockConflictOriginals(detail, expected, fileIds, bad)).rejects.toThrow('清单');
});
