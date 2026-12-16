import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { HISTORICAL_VERSION, historicalScenes } from './mock-historical-scenes';
import { HIST_DATABASE, HIST_UUID, isHistoricalDemoDatabase } from './mock-historical-target';

export type Json = Record<string, unknown>;
export function record(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('历史补档记录格式无效');
  }
  return Object.fromEntries(Object.entries(value));
}
export function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('历史补档记录 ID 无效');
  }
  return value;
}

export interface HistoricalJournal {
  read(key: string, stage: Stage): Json | null;
  append(key: string, stage: Stage, value: Json): void;
}
export const historicalStages = [
  'upload-pending',
  'upload-receipt',
  'create-pending',
  'submit-pending',
  'verified',
] as const;
type Stage = (typeof historicalStages)[number];

export function requirePrivate(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (
    realpathSync(path) !== path ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error('历史补档只接受本机同用户的私有文件和目录');
}

export function loadPrivate(path: string): string {
  requirePrivate(path, false);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 65536
    )
      throw new Error('历史补档私有文件无效');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const parse = (path: string): Json => record(JSON.parse(loadPrivate(path)) as unknown);
function persist(directory: string, name: string, data: Json) {
  const fd = openSync(join(directory, name), 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dirFd = openSync(directory, 'r');
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

export type HistoricalJournalTarget = {
  database: string;
  serverUuid: string;
  demo?: {
    directory: string;
    enrollmentId: string;
    apiOrigin: string;
    originals: string;
  };
};

export function historicalJournalPath(root: string, target: HistoricalJournalTarget) {
  if (target.demo) {
    const directory = join(root, 'demo-journal', target.database + '--' + target.serverUuid);
    if (
      !isHistoricalDemoDatabase(target.database) ||
      !HIST_UUID.test(target.serverUuid) ||
      !HIST_UUID.test(target.demo.enrollmentId) ||
      target.demo.directory !== directory
    )
      throw new Error('演示持久日志位置或目标登记无效');
    return directory;
  }
  if (!HIST_DATABASE.test(target.database) || !HIST_UUID.test(target.serverUuid)) {
    throw new Error('历史补档日志目标无效');
  }
  return join(root, 'journal', target.database + '--' + target.serverUuid.toLowerCase());
}

/** Only an independently enrolled and intact journal can be used. Never auto-create or adopt one. */
export async function withHistoricalJournal<R>(
  root: string,
  target: HistoricalJournalTarget,
  run: (journal: HistoricalJournal) => Promise<R>,
  readOnly = false,
): Promise<R> {
  requirePrivate(root, true);
  requirePrivate(join(root, target.demo ? 'demo-journal' : 'journal'), true);
  const directory = historicalJournalPath(root, target);
  requirePrivate(directory, true);
  const seal = parse(join(directory, 'enrollment.json'));
  if (
    seal.database !== target.database ||
    seal.serverUuid !== target.serverUuid.toLowerCase() ||
    seal.version !== HISTORICAL_VERSION ||
    (target.demo
      ? seal.mode !== 'demo' ||
        seal.enrollmentId !== target.demo.enrollmentId ||
        seal.apiOrigin !== target.demo.apiOrigin ||
        seal.originals !== target.demo.originals
      : seal.mode !== undefined)
  )
    throw new Error('持久日志目标或版本不符；禁止重新认领');
  const known = new Set(
    historicalScenes.flatMap(({ key }) =>
      historicalStages.map((stage) => key + '.' + stage + '.json'),
    ),
  );
  if (
    readdirSync(directory).some(
      (name) => name !== 'enrollment.json' && name !== '.running' && !known.has(name),
    )
  ) {
    throw new Error('持久日志含未经登记的记录');
  }
  const lockPath = join(directory, '.running');
  if (readOnly) {
    if (lstatSync(lockPath, { throwIfNoEntry: false })) throw new Error('演示日志有未处理的运行锁');
  } else persist(directory, '.running', { pid: process.pid });
  const file = (key: string, stage: Stage) => {
    const name = key + '.' + stage + '.json';
    if (!known.has(name)) throw new Error('未知历史补档场景');
    return name;
  };
  // Never remove someone else's lock: the try only starts after exclusive creation succeeds.
  try {
    return await run({
      read(key, stage) {
        const path = join(directory, file(key, stage));
        return lstatSync(path, { throwIfNoEntry: false }) ? parse(path) : null;
      },
      append(key, stage, value) {
        if (readOnly) throw new Error('只读预检禁止写入持久日志');
        persist(directory, file(key, stage), value);
      },
    });
  } finally {
    if (!readOnly) unlinkSync(lockPath);
  }
}
