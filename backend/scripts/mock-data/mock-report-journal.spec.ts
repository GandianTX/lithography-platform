import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMockReportJournal } from './mock-report-journal';

describe('S2-D isolated upload journal', () => {
  it('recovers without reuploading, refuses another UUID, and rejects a stale writer', async () => {
    const parent = mkdtempSync(join(tmpdir(), 's2d-journal-test-'));
    try {
      const target = {
        database: 'lithography_s2d_report_test',
        serverUuid: '00000000-0000-4000-8000-000000000001',
      };
      const root = join(parent, target.database);
      mkdirSync(root, { mode: 0o700 });
      const first = createMockReportJournal(root, target);
      const second = createMockReportJournal(root, target);
      const started = { kind: 'UPLOAD_STARTED' } as const;
      await first.replace(null, started);
      await expect(second.replace(null, started)).rejects.toThrow(/并发变化/);
      await expect(second.read()).resolves.toEqual(started);
      const uploaded = {
        kind: 'STAGED',
        file: {
          fileId: '00000000-0000-4000-8000-000000000002',
          uploadContextId: '00000000-0000-4000-8000-000000000003',
        },
      } as const;
      await second.replace(started, uploaded);
      await expect(createMockReportJournal(root, target).read()).resolves.toEqual(uploaded);
      expect(() =>
        createMockReportJournal(root, { ...target, serverUuid: uploaded.file.fileId }),
      ).toThrow(/另一/);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
