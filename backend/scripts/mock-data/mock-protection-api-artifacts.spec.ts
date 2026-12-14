import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readMockProtectionArtifacts } from './mock-protection-api-artifacts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

it('opens physical package files and stops if an original changes', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mock-protection-assets-')));
  try {
    mkdirSync(join(root, 'files'));
    writeFileSync(join(root, 'payload.enc'), 'synthetic encrypted sample');
    writeFileSync(join(root, 'files', 'original.txt'), 'source');
    const file = (p: string, data: string) => ({
      relative_path: p,
      byte_size: Buffer.byteLength(data),
      sha256: sha(data),
    });
    const source = file('files/original.txt', 'source');
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        files: [file('payload.enc', 'synthetic encrypted sample'), source],
        originals: [{ sha256: source.sha256 }],
      }),
    );
    expect(readMockProtectionArtifacts(root, 'BACKUP', source.sha256)).toMatchObject({
      originalCount: 1,
      payloadBytes: 26,
    });
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ items: [{ files: [source] }] }));
    expect(readMockProtectionArtifacts(root, 'USB', source.sha256).originalCount).toBe(1);
    writeFileSync(join(root, 'files', 'original.txt'), 'tamper');
    expect(() => readMockProtectionArtifacts(root, 'USB', source.sha256)).toThrow('校验');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
