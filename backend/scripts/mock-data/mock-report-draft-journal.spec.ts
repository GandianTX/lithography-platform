import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMockReportDraftJournal } from './mock-report-draft-journal';

const target = {
  database: 'lithography_s2d_report_test',
  serverUuid: '30cedc51-efec-11f1-b765-123456789abc',
};
const key = 'SUM-XC-DRAFT';
const creating = { kind: 'CREATING' } as const;
const bound = { kind: 'VERIFIED', reportId: 42 } as const;

describe('S2-D draft private append-only journal', () => {
  let parent: string;
  let dir: string;

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'mock-report-draft-journal-'));
    dir = join(parent, target.database);
    mkdirSync(dir, { mode: 0o700 });
  });

  afterEach(() => rmSync(parent, { force: true, recursive: true }));

  it('survives reopening and rejects stale writers around each transition', async () => {
    const a = createMockReportDraftJournal(dir, target, key);
    const b = createMockReportDraftJournal(dir, target, key);
    const results = await Promise.allSettled([
      a.replace(null, creating),
      b.replace(null, creating),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(createMockReportDraftJournal(dir, target, key).read()).resolves.toEqual(creating);
    await expect(b.replace(creating, bound)).resolves.toBeUndefined();
    await expect(a.replace(creating, { ...bound, reportId: 99 })).rejects.toThrow('覆盖');
    await expect(a.read()).resolves.toEqual(bound);
    await expect(
      createMockReportDraftJournal(dir, target, 'HIS-XC-DRAFT').read(),
    ).resolves.toBeNull();
  });

  it('never adopts existing marks for a different DB instance', () => {
    createMockReportDraftJournal(dir, target, key);
    expect(() =>
      createMockReportDraftJournal(
        dir,
        { ...target, serverUuid: '40cedc51-efec-11f1-b765-123456789abc' },
        key,
      ),
    ).toThrow('另一目标');
  });

  it('does not invent the target identity when a reservation already exists', () => {
    writeFileSync(join(dir, key + '.creating.json'), JSON.stringify(creating), { mode: 0o600 });
    expect(() => createMockReportDraftJournal(dir, target, key)).toThrow('缺目标标记');
  });
});
