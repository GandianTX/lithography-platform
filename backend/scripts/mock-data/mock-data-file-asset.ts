// scripts/mock-data/mock-data-file-asset.ts
//
// Mock 原件文件资产：目录归属认领、暂存→无覆盖发布、只读核对。
// 安全约束（对齐 dev-sample-files 的既有护栏，独立实现不复用其 dev 引用派生）：
// - 目录必须绝对路径、basename === 数据库名、非符号链接、realpath 一致；
// - 拒绝 root/homedir/tmpdir/cwd 及项目目录（cwd 内部或包含 cwd）；
// - 目录认领 marker（含 database/serverUuid/datasetVersion），跨库共用即拒绝；
// - 拒绝父子嵌套（祖先与后代均不得存在任何 marker，两种嵌套顺序都拒绝）；
// - 暂存文件排他创建（wx、0600、fsync、回读核对、对象身份复核）；
// - 发布用硬链接排他创建，目标已存在且内容相同 → UNCHANGED，不同 → 拒绝，绝不覆盖；
// - 任何失败路径都不删除暂存文件（保留诊断），不做按路径/前缀/递归清理。

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const MOCK_STORAGE_MARKER_FILENAME = '.lithography-mock-data-owner.json';
const MARKER_FORMAT_VERSION = 1;
const STAGING_PREFIX = '.mock-data-staging-';
/** 存储引用白名单：与 stored_file 存储层 32hex+小写扩展名形态一致。 */
export const MOCK_STORAGE_REFERENCE_PATTERN = /^[0-9a-f]{32}\.txt$/;

export interface MockStorageMarkerContent {
  readonly formatVersion: number;
  readonly database: string;
  readonly serverUuid: string;
  readonly datasetVersion: string;
}

function sha256OfBuffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isDirectoryWithin(child: string, ancestor: string): boolean {
  return child === ancestor || child.startsWith(ancestor + path.sep);
}

/**
 * 目录布局守卫：绝对路径、basename === 数据库名、非符号链接、
 * 不是 root/homedir/tmpdir/cwd，不在项目目录（cwd）内部，也不包含项目目录。
 */
export function assertMockStorageDirectoryLayout(directory: string, database: string): string {
  if (!path.isAbsolute(directory)) {
    throw new Error(`存储根目录必须为绝对路径：${directory}`);
  }
  const resolved = path.resolve(directory);
  if (resolved === path.parse(resolved).root) {
    throw new Error(`存储根目录不允许是文件系统根：${resolved}`);
  }
  if (resolved === os.homedir()) {
    throw new Error('存储根目录不允许是用户主目录');
  }
  if (resolved === os.tmpdir()) {
    throw new Error('存储根目录不允许是系统临时目录共享根；请使用以目标库名命名的专属子目录');
  }
  const cwd = process.cwd();
  if (resolved === cwd || isDirectoryWithin(resolved, cwd)) {
    throw new Error(`存储根目录不允许位于项目目录（源码/构建）内：${resolved}`);
  }
  if (isDirectoryWithin(cwd, resolved)) {
    throw new Error(`存储根目录不允许包含项目目录：${resolved}`);
  }
  if (path.basename(resolved) !== database) {
    throw new Error(
      `存储根目录必须以目标库名命名（目录归属约束）：目录名 ${path.basename(resolved)}，目标库 ${database}`,
    );
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw new Error(`存储根目录不允许是符号链接：${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`存储根目录必须是目录：${resolved}`);
  }
  const realPath = fs.realpathSync(resolved);
  if (realPath !== resolved) {
    throw new Error(`存储根目录 realpath 与声明不一致：${resolved} -> ${realPath}`);
  }
  return resolved;
}

function readMarkerIfExists(markerPath: string): MockStorageMarkerContent | null {
  if (!fs.existsSync(markerPath)) {
    return null;
  }
  const raw = fs.readFileSync(markerPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`Mock 存储目录 marker 内容异常：${markerPath}`);
  }
  const content = parsed as Record<string, unknown>;
  const readText = (key: string): string => {
    const value = content[key];
    return typeof value === 'string' ? value : '';
  };
  return {
    formatVersion: Number(content['formatVersion'] ?? -1),
    database: readText('database'),
    serverUuid: readText('serverUuid'),
    datasetVersion: readText('datasetVersion'),
  };
}

function assertNoMarkerInAncestors(directory: string): void {
  let cursor = path.dirname(directory);
  const root = path.parse(directory).root;
  while (cursor !== root) {
    const marker = path.join(cursor, MOCK_STORAGE_MARKER_FILENAME);
    if (fs.existsSync(marker)) {
      throw new Error(
        `存储根目录与上级 Mock 目录嵌套：${directory} 位于已认领目录 ${cursor} 内；已拒绝`,
      );
    }
    cursor = path.dirname(cursor);
  }
}

function assertNoMarkerInDescendants(directory: string): void {
  const stack: ReadonlyArray<{ dir: string; depth: number }>[] = [];
  let frontier: ReadonlyArray<{ dir: string; depth: number }> = [{ dir: directory, depth: 0 }];
  const maxDepth = 4;
  while (frontier.length > 0) {
    stack.push(frontier);
    const next: { dir: string; depth: number }[] = [];
    for (const item of frontier) {
      if (item.depth >= maxDepth) {
        continue;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(item.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (!entry.isDirectory()) {
          continue;
        }
        const childDir = path.join(item.dir, entry.name);
        if (fs.existsSync(path.join(childDir, MOCK_STORAGE_MARKER_FILENAME))) {
          throw new Error(
            `存储根目录与下级 Mock 目录嵌套：${directory} 包含已认领目录 ${childDir}；已拒绝`,
          );
        }
        next.push({ dir: childDir, depth: item.depth + 1 });
      }
    }
    frontier = next;
  }
}

/**
 * 目录认领（幂等）：已有 marker 必须三项（database/serverUuid/datasetVersion）全匹配，
 * 否则拒绝（跨库共用或数据集漂移）；无 marker 时先做嵌套守卫再排他创建。
 */
export function claimMockStorageDirectory(
  directory: string,
  database: string,
  serverUuid: string,
  datasetVersion: string,
): string {
  const resolved = assertMockStorageDirectoryLayout(directory, database);
  const markerPath = path.join(resolved, MOCK_STORAGE_MARKER_FILENAME);
  const existing = readMarkerIfExists(markerPath);
  if (existing) {
    if (
      existing.formatVersion !== MARKER_FORMAT_VERSION ||
      existing.database !== database ||
      existing.serverUuid !== serverUuid ||
      existing.datasetVersion !== datasetVersion
    ) {
      throw new Error(
        `存储目录已归属其他目标（跨库共用或数据集漂移）：marker database=${existing.database}, serverUuid=${existing.serverUuid}, datasetVersion=${existing.datasetVersion}；本请求 database=${database}, serverUuid=${serverUuid}, datasetVersion=${datasetVersion}`,
      );
    }
    return resolved;
  }
  assertNoMarkerInAncestors(resolved);
  assertNoMarkerInDescendants(resolved);
  const marker: MockStorageMarkerContent = {
    formatVersion: MARKER_FORMAT_VERSION,
    database,
    serverUuid,
    datasetVersion,
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return resolved;
}

export interface MockFilePublicationResult {
  readonly status: 'PUBLISHED' | 'UNCHANGED';
  readonly storageReference: string;
  readonly publishedPath: string;
  /** 暂存文件一律保留（不删除），供故障诊断与归属确认。 */
  readonly stagingPath: string;
  readonly byteSize: number;
  readonly sha256: string;
}

function readOwnedFileBytes(filePath: string): Buffer {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`目标路径是符号链接，拒绝读取/发布：${filePath}`);
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) {
        break;
      }
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function assertExistingTargetMatches(
  targetPath: string,
  expectedBytes: Buffer,
  expectedSha256: string,
): void {
  const existing = readOwnedFileBytes(targetPath);
  if (
    existing.byteLength !== expectedBytes.byteLength ||
    sha256OfBuffer(existing) !== expectedSha256
  ) {
    throw new Error(
      `目标已存在且内容不同（输出碰撞），拒绝覆盖：${targetPath}（已有 ${existing.byteLength} 字节，期望 ${expectedBytes.byteLength} 字节）`,
    );
  }
}

/**
 * 暂存 → 无覆盖发布。先写入本轮独占的暂存文件（wx+fsync+回读核对+对象身份复核），
 * 再以硬链接排他发布；EEXIST 时核对既有内容：相同 → UNCHANGED，不同 → 拒绝。
 * 所有失败路径保留暂存文件与既有目标，不做任何清理。
 */
export function publishMockFileAsset(
  directory: string,
  storageReference: string,
  content: Buffer,
  expectedByteSize: number,
  expectedSha256: string,
): MockFilePublicationResult {
  if (!MOCK_STORAGE_REFERENCE_PATTERN.test(storageReference)) {
    throw new Error(`存储引用不符合白名单形态：${storageReference}`);
  }
  const bytes = Buffer.from(content);
  const actualSha256 = sha256OfBuffer(bytes);
  if (bytes.byteLength !== expectedByteSize || actualSha256 !== expectedSha256) {
    throw new Error(
      `原件字节数或 SHA-256 与数据集声明不一致：声明 ${expectedByteSize}/${expectedSha256}，实际 ${bytes.byteLength}/${actualSha256}`,
    );
  }
  const targetPath = path.join(directory, storageReference);
  const stagingPath = path.join(
    directory,
    `${STAGING_PREFIX}${crypto.randomBytes(8).toString('hex')}`,
  );

  const stagingFd = fs.openSync(stagingPath, 'wx', 0o600);
  try {
    fs.writeFileSync(stagingFd, bytes);
    fs.fsyncSync(stagingFd);
    const stagedViaFd = fs.fstatSync(stagingFd);
    fs.closeSync(stagingFd);
    const stagedOnDisk = fs.lstatSync(stagingPath);
    if (stagedViaFd.ino !== stagedOnDisk.ino || stagedOnDisk.size !== bytes.byteLength) {
      throw new Error(`暂存对象身份复核失败（路径被替换）：${stagingPath}`);
    }
    const written = readOwnedFileBytes(stagingPath);
    if (written.byteLength !== expectedByteSize || sha256OfBuffer(written) !== expectedSha256) {
      throw new Error(`暂存文件回读校验失败：${stagingPath}`);
    }
    try {
      fs.linkSync(stagingPath, targetPath);
      return {
        status: 'PUBLISHED',
        storageReference,
        publishedPath: targetPath,
        stagingPath,
        byteSize: expectedByteSize,
        sha256: expectedSha256,
      };
    } catch (caught) {
      if (
        typeof caught === 'object' &&
        caught !== null &&
        'code' in caught &&
        (caught as { code?: string }).code === 'EEXIST'
      ) {
        assertExistingTargetMatches(targetPath, bytes, expectedSha256);
        return {
          status: 'UNCHANGED',
          storageReference,
          publishedPath: targetPath,
          stagingPath,
          byteSize: expectedByteSize,
          sha256: expectedSha256,
        };
      }
      throw caught;
    }
  } catch (caught) {
    // 失败路径：保留暂存文件（可能已被引用/归属不明），不做删除。
    try {
      fs.closeSync(stagingFd);
    } catch {
      // 已关闭
    }
    throw caught instanceof Error ? caught : new Error(String(caught));
  }
}

export type MockFileVerificationStatus = 'PRESENT' | 'MISSING' | 'MISMATCH';

export interface MockFileVerification {
  readonly status: MockFileVerificationStatus;
  readonly actualByteSize: number | null;
  readonly actualSha256: string | null;
}

/** 只读核对已发布原件；符号链接按异常拒绝，缺失返回 MISSING 不抛错。 */
export function verifyMockFileAsset(
  directory: string,
  storageReference: string,
  expectedByteSize: number,
  expectedSha256: string,
): MockFileVerification {
  const targetPath = path.join(directory, storageReference);
  if (!fs.existsSync(targetPath)) {
    return { status: 'MISSING', actualByteSize: null, actualSha256: null };
  }
  const bytes = readOwnedFileBytes(targetPath);
  if (bytes.byteLength !== expectedByteSize || sha256OfBuffer(bytes) !== expectedSha256) {
    return {
      status: 'MISMATCH',
      actualByteSize: bytes.byteLength,
      actualSha256: sha256OfBuffer(bytes),
    };
  }
  return { status: 'PRESENT', actualByteSize: bytes.byteLength, actualSha256: expectedSha256 };
}
