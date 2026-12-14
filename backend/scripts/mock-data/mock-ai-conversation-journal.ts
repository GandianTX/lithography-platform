import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

import {
  MOCK_AI_DATASET,
  MOCK_AI_SCENARIOS,
  type AiScenarioKey,
  type MockAiReservation,
} from './mock-ai-conversation-workflow';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type Identity = Readonly<{ database: string; serverUuid: string }>;

function readJson(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 2048) {
    throw new Error('Mock AI 日志文件不可信');
  }
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Mock AI 日志内容损坏');
  }
  return Object.fromEntries(Object.entries(value));
}

function append(directory: string, filename: string, data: object) {
  const fd = openSync(join(directory, filename), 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const parent = openSync(directory, 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

function assertJournalTarget(directory: string, target: Identity, key: AiScenarioKey) {
  const stat = lstatSync(directory);
  if (
    !isAbsolute(directory) ||
    realpathSync(directory) !== directory ||
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    !/^lithography_s2e_[a-z0-9_]*test$/.test(target.database) ||
    !UUID.test(target.serverUuid) ||
    basename(directory) !== target.database ||
    !MOCK_AI_SCENARIOS.some((scenario) => scenario.key === key)
  ) {
    throw new Error('Mock AI 日志目录与专用验收目标不符');
  }
}

/** The caller must match the live API and independent DB probe before obtaining this journal. */
export function createMockAiJournal(directory: string, target: Identity, key: AiScenarioKey) {
  assertJournalTarget(directory, target, key);

  const pendingFile = key + '.creating.json';
  const boundFile = key + '.bound.json';
  const targetFile = 'mock-ai-target.json';
  const identity = {
    dataset: MOCK_AI_DATASET,
    database: target.database,
    serverUuid: target.serverUuid,
  };

  const existing = readJson(join(directory, targetFile));
  if (existing === undefined) {
    for (const scenario of MOCK_AI_SCENARIOS) {
      for (const suffix of ['.creating.json', '.bound.json']) {
        if (readJson(join(directory, scenario.key + suffix)) !== undefined)
          throw new Error('Mock AI 日志缺目标标记，不能接管');
      }
    }
    append(directory, targetFile, identity);
  } else {
    const actual = record(existing);
    if (
      actual.dataset !== identity.dataset ||
      actual.database !== identity.database ||
      actual.serverUuid !== identity.serverUuid
    ) {
      throw new Error('Mock AI 日志已归属另一目标或数据集版本');
    }
  }

  function read(): MockAiReservation | null {
    const pending = readJson(join(directory, pendingFile));
    const bound = readJson(join(directory, boundFile));
    if (pending === undefined && bound === undefined) return null;
    if (record(pending).kind !== 'CREATING') throw new Error('Mock AI 预约标记不符');
    if (bound === undefined) return { kind: 'CREATING' };
    const receipt = record(bound);
    const id = receipt.conversationId;
    if (receipt.kind !== 'BOUND' || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
      throw new Error('Mock AI 会话回执不符');
    return { kind: 'BOUND', conversationId: id };
  }

  return {
    read: () => Promise.resolve().then(read),
    replace: (before: MockAiReservation | null, after: MockAiReservation) =>
      Promise.resolve().then(() => {
        const current = read();
        if (before === null && current === null && after.kind === 'CREATING') {
          append(directory, pendingFile, after);
          return;
        }
        if (
          before?.kind === 'CREATING' &&
          current?.kind === 'CREATING' &&
          after.kind === 'BOUND' &&
          Number.isSafeInteger(after.conversationId) &&
          after.conversationId > 0
        ) {
          append(directory, boundFile, after);
          return;
        }
        throw new Error('Mock AI 不允许覆盖或跳过已记录的状态');
      }),
  };
}
