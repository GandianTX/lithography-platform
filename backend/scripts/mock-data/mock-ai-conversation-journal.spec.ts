import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMockAiJournal } from './mock-ai-conversation-journal';

const target = {
  database: 'lithography_s2e_ai_test',
  serverUuid: '30cedc51-efec-11f1-b765-123456789abc',
};
const key = 'MOCK-S2E-AI-XC-01';
const creating = { kind: 'CREATING' } as const;
const bound = { kind: 'BOUND', conversationId: 42 } as const;

describe('S2-E private append-only journal', () => {
  let parent: string;
  let dir: string;

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'mock-ai-journal-'));
    dir = join(parent, target.database);
    mkdirSync(dir, { mode: 0o700 });
  });

  afterEach(() => rmSync(parent, { force: true, recursive: true }));

  it('survives reopening and rejects stale writers around each transition', async () => {
    const a = createMockAiJournal(dir, target, key);
    const b = createMockAiJournal(dir, target, key);
    const results = await Promise.allSettled([
      a.replace(null, creating),
      b.replace(null, creating),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(createMockAiJournal(dir, target, key).read()).resolves.toEqual(creating);
    await expect(b.replace(creating, bound)).resolves.toBeUndefined();
    await expect(a.replace(creating, { ...bound, conversationId: 99 })).rejects.toThrow('覆盖');
    await expect(a.read()).resolves.toEqual(bound);
    await expect(createMockAiJournal(dir, target, 'MOCK-S2E-AI-YG-01').read()).resolves.toBeNull();
  });

  it('never adopts existing marks for a different DB instance', () => {
    createMockAiJournal(dir, target, key);
    expect(() =>
      createMockAiJournal(
        dir,
        { ...target, serverUuid: '40cedc51-efec-11f1-b765-123456789abc' },
        key,
      ),
    ).toThrow('另一目标');
  });

  it('does not invent the target identity when a reservation already exists', () => {
    writeFileSync(join(dir, key + '.creating.json'), JSON.stringify(creating), { mode: 0o600 });
    expect(() => createMockAiJournal(dir, target, key)).toThrow('缺目标标记');
  });
});
