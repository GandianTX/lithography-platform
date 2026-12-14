import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

import type { HistoricalJournal, ReportJournal } from './mock-report-api';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const IDENTITY = 's2f-report-source-target.json';
const STARTED = 'historical.upload-started.json';
const STAGED = 'historical.staged.json';

function read(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error('S2-F 私有记录必须是普通文件，权限不得开放给其他账号');
  }
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function writeExclusive(root: string, name: string, value: unknown) {
  const fd = openSync(join(root, name), 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const parent = openSync(root, 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

function toRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('S2-F 私有记录损坏');
  return Object.fromEntries(Object.entries(value));
}

/** Only the two append-only transitions exist. A stale reservation is not an upload retry permit. */
export function createMockProtectionReportJournal(
  directory: string,
  target: { readonly database: string; readonly serverUuid: string },
): ReportJournal {
  const root = resolve(directory);
  const stat = lstatSync(root);
  if (
    !isAbsolute(directory) ||
    realpathSync(root) !== root ||
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    basename(root) !== target.database ||
    !/^lithography_s2f_source_test$/.test(target.database) ||
    !UUID.test(target.serverUuid)
  )
    throw new Error('S2-F 私有记录目录与已核验目标不符');

  const known = read(join(root, IDENTITY));
  if (known === undefined) {
    if (read(join(root, STARTED)) !== undefined || read(join(root, STAGED)) !== undefined) {
      throw new Error('目标标记缺失；不能接管既有记录');
    }
    writeExclusive(root, IDENTITY, { database: target.database, serverUuid: target.serverUuid });
  } else {
    const context = toRecord(known);
    if (context.database !== target.database || context.serverUuid !== target.serverUuid) {
      throw new Error('记录已归属另一 S2-F 实例');
    }
  }

  function readCurrent(): HistoricalJournal {
    const started = read(join(root, STARTED));
    const file = read(join(root, STAGED));
    if (file === undefined && started === undefined) return null;
    if (toRecord(started).kind !== 'UPLOAD_STARTED') throw new Error('原件上传记录损坏');
    if (file === undefined) return { kind: 'UPLOAD_STARTED' };
    const data = toRecord(file);
    const { fileId, uploadContextId } = toRecord(data.file);
    if (
      data.kind !== 'STAGED' ||
      typeof fileId !== 'string' ||
      typeof uploadContextId !== 'string' ||
      !UUID.test(fileId) ||
      !UUID.test(uploadContextId)
    )
      throw new Error('原件暂存记录损坏');
    return { kind: 'STAGED', file: { fileId, uploadContextId } };
  }

  return {
    read: () => Promise.resolve().then(readCurrent),
    replace: (before, after) =>
      Promise.resolve().then(() => {
        const current = readCurrent();
        if (JSON.stringify(current) !== JSON.stringify(before))
          throw new Error('原件记录并发变化，拒绝重试');
        if (before === null && after.kind === 'UPLOAD_STARTED') {
          writeExclusive(root, STARTED, after);
          return;
        }
        if (before?.kind === 'UPLOAD_STARTED' && after.kind === 'STAGED') {
          writeExclusive(root, STAGED, after);
          return;
        }
        throw new Error('非法原件记录状态转换');
      }),
  };
}
