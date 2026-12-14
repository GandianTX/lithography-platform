// scripts/mock-data/mock-data-file-asset.spec.ts
// 离线单测（独占临时目录）：目录归属认领、嵌套/符号链接/跨库拒绝、
// 无覆盖发布、输出碰撞、重跑不变、暂存保留与替换攻击。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { MOCK_XC_DATASET, computeMockOriginalFileBytesForDataset } from './mock-data-dataset';
import {
  MOCK_STORAGE_MARKER_FILENAME,
  assertMockStorageDirectoryLayout,
  claimMockStorageDirectory,
  publishMockFileAsset,
  verifyMockFileAsset,
} from './mock-data-file-asset';

const DATABASE = 'lithography_mock_xc_spec_dev';
const SERVER_UUID = '11111111-2222-3333-4444-555555555555';
const OTHER_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const FILE_BYTES = computeMockOriginalFileBytesForDataset(MOCK_XC_DATASET);
const REFERENCE = MOCK_XC_DATASET.originalFile.storageReference;
const CONTENT = Buffer.from(MOCK_XC_DATASET.originalFile.content, 'utf8');

const createdRoots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-data-file-spec-'));
  createdRoots.push(root);
  return root;
}

function makeTargetDir(database: string = DATABASE): string {
  const root = makeRoot();
  const dir = path.join(root, database);
  fs.mkdirSync(dir);
  return dir;
}

function writeForeignFile(dir: string, reference: string, content: string): void {
  fs.writeFileSync(path.join(dir, reference), content, { encoding: 'utf8' });
}

afterAll(() => {
  while (createdRoots.length > 0) {
    const root = createdRoots.pop();
    if (root) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('目录布局守卫', () => {
  it('接受以目标库名命名的专属目录', () => {
    const dir = makeTargetDir();
    expect(assertMockStorageDirectoryLayout(dir, DATABASE)).toBe(path.resolve(dir));
  });

  it('拒绝相对路径', () => {
    const dir = makeTargetDir();
    expect(() => assertMockStorageDirectoryLayout(`./${path.basename(dir)}`, DATABASE)).toThrow(
      /绝对路径/,
    );
  });

  it('拒绝目录名与目标库不一致', () => {
    const dir = makeTargetDir('other_db_dev');
    expect(() => assertMockStorageDirectoryLayout(dir, DATABASE)).toThrow(/目录归属约束/);
  });

  it('拒绝系统临时目录共享根', () => {
    expect(() => assertMockStorageDirectoryLayout(os.tmpdir(), DATABASE)).toThrow(/共享根/);
  });

  it('拒绝项目目录（源码/构建）内部', () => {
    expect(() =>
      assertMockStorageDirectoryLayout(path.join(process.cwd(), 'var', DATABASE), DATABASE),
    ).toThrow(/项目目录/);
  });

  it('拒绝符号链接目录', () => {
    const realRoot = makeRoot();
    const linkRoot = makeRoot();
    const real = path.join(realRoot, DATABASE);
    const link = path.join(linkRoot, DATABASE);
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'dir');
    expect(() => assertMockStorageDirectoryLayout(link, DATABASE)).toThrow(/符号链接/);
  });
});

describe('目录认领（marker 归属）', () => {
  it('首次认领创建 marker；重复认领幂等', () => {
    const dir = makeTargetDir();
    claimMockStorageDirectory(dir, DATABASE, SERVER_UUID, 'mock-xc-min-v1');
    expect(fs.existsSync(path.join(dir, MOCK_STORAGE_MARKER_FILENAME))).toBe(true);
    expect(() =>
      claimMockStorageDirectory(dir, DATABASE, SERVER_UUID, 'mock-xc-min-v1'),
    ).not.toThrow();
  });

  it('marker 归属其他数据库（跨库共用）拒绝', () => {
    const dir = makeTargetDir();
    fs.writeFileSync(
      path.join(dir, MOCK_STORAGE_MARKER_FILENAME),
      `${JSON.stringify({ formatVersion: 1, database: 'lithography_other_dev', serverUuid: SERVER_UUID, datasetVersion: 'mock-xc-min-v1' }, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    expect(() => claimMockStorageDirectory(dir, DATABASE, SERVER_UUID, 'mock-xc-min-v1')).toThrow(
      /跨库共用或数据集漂移/,
    );
  });

  it('marker 归属其他实例 UUID 拒绝', () => {
    const dir = makeTargetDir();
    claimMockStorageDirectory(dir, DATABASE, SERVER_UUID, 'mock-xc-min-v1');
    expect(() => claimMockStorageDirectory(dir, DATABASE, OTHER_UUID, 'mock-xc-min-v1')).toThrow(
      /跨库共用或数据集漂移/,
    );
  });

  it('marker 数据集版本漂移拒绝', () => {
    const dir = makeTargetDir();
    claimMockStorageDirectory(dir, DATABASE, SERVER_UUID, 'mock-xc-min-v1');
    expect(() => claimMockStorageDirectory(dir, DATABASE, SERVER_UUID, 'mock-xc-min-v2')).toThrow(
      /跨库共用或数据集漂移/,
    );
  });

  it('父子嵌套：先认领父目录，再认领其子目录拒绝', () => {
    const root = makeRoot();
    const parent = path.join(root, `${DATABASE}-p`);
    const child = path.join(parent, `${DATABASE}-c`);
    fs.mkdirSync(parent);
    fs.mkdirSync(child);
    claimMockStorageDirectory(parent, `${DATABASE}-p`, SERVER_UUID, 'mock-xc-min-v1');
    expect(() =>
      claimMockStorageDirectory(child, `${DATABASE}-c`, SERVER_UUID, 'mock-xc-min-v1'),
    ).toThrow(/嵌套/);
  });

  it('父子嵌套：先认领子目录，再认领其父目录拒绝', () => {
    const root = makeRoot();
    const parent = path.join(root, `${DATABASE}-p`);
    const child = path.join(parent, `${DATABASE}-c`);
    fs.mkdirSync(parent);
    fs.mkdirSync(child);
    claimMockStorageDirectory(child, `${DATABASE}-c`, SERVER_UUID, 'mock-xc-min-v1');
    expect(() =>
      claimMockStorageDirectory(parent, `${DATABASE}-p`, SERVER_UUID, 'mock-xc-min-v1'),
    ).toThrow(/嵌套/);
  });
});

describe('无覆盖发布与只读核对', () => {
  it('首次发布成功且字节/SHA-256 与声明一致', () => {
    const dir = makeTargetDir();
    const result = publishMockFileAsset(
      dir,
      REFERENCE,
      CONTENT,
      FILE_BYTES.byteSize,
      FILE_BYTES.sha256,
    );
    expect(result.status).toBe('PUBLISHED');
    const onDisk = fs.readFileSync(path.join(dir, REFERENCE));
    expect(onDisk.byteLength).toBe(FILE_BYTES.byteSize);
    const verification = verifyMockFileAsset(
      dir,
      REFERENCE,
      FILE_BYTES.byteSize,
      FILE_BYTES.sha256,
    );
    expect(verification.status).toBe('PRESENT');
  });

  it('原样重跑为 UNCHANGED 且不覆盖既有文件', () => {
    const dir = makeTargetDir();
    publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256);
    const before = fs.readFileSync(path.join(dir, REFERENCE));
    const result = publishMockFileAsset(
      dir,
      REFERENCE,
      CONTENT,
      FILE_BYTES.byteSize,
      FILE_BYTES.sha256,
    );
    expect(result.status).toBe('UNCHANGED');
    expect(fs.readFileSync(path.join(dir, REFERENCE)).equals(before)).toBe(true);
  });

  it('目标已存在且内容不同（输出碰撞）拒绝且不覆盖', () => {
    const dir = makeTargetDir();
    writeForeignFile(dir, REFERENCE, '占据内容（非本轮对象）');
    const foreign = fs.readFileSync(path.join(dir, REFERENCE));
    expect(() =>
      publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256),
    ).toThrow(/输出碰撞|内容不同/);
    expect(fs.readFileSync(path.join(dir, REFERENCE)).equals(foreign)).toBe(true);
  });

  it('内容与声明不符的发布输入拒绝', () => {
    const dir = makeTargetDir();
    expect(() =>
      publishMockFileAsset(
        dir,
        REFERENCE,
        Buffer.from('other'),
        FILE_BYTES.byteSize,
        FILE_BYTES.sha256,
      ),
    ).toThrow(/与数据集声明不一致/);
    expect(fs.existsSync(path.join(dir, REFERENCE))).toBe(false);
  });

  it('存储引用不符合白名单形态拒绝', () => {
    const dir = makeTargetDir();
    expect(() =>
      publishMockFileAsset(dir, '../escape.txt', CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256),
    ).toThrow(/白名单/);
    expect(() =>
      publishMockFileAsset(
        dir,
        'ok-but-no-hash.txt',
        CONTENT,
        FILE_BYTES.byteSize,
        FILE_BYTES.sha256,
      ),
    ).toThrow(/白名单/);
  });

  it('已发布文件被替换为不同内容后，重跑拒绝且不误删、不覆盖替换物', () => {
    const dir = makeTargetDir();
    publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256);
    const swapped = path.join(dir, REFERENCE);
    fs.writeFileSync(swapped, '替换物内容', { encoding: 'utf8' });
    expect(() =>
      publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256),
    ).toThrow(/输出碰撞|内容不同/);
    expect(fs.readFileSync(swapped, 'utf8')).toBe('替换物内容');
  });

  it('verify 核对：缺失/不匹配/正常三态', () => {
    const dir = makeTargetDir();
    expect(verifyMockFileAsset(dir, REFERENCE, FILE_BYTES.byteSize, FILE_BYTES.sha256).status).toBe(
      'MISSING',
    );
    publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256);
    expect(verifyMockFileAsset(dir, REFERENCE, FILE_BYTES.byteSize, FILE_BYTES.sha256).status).toBe(
      'PRESENT',
    );
    expect(
      verifyMockFileAsset(dir, REFERENCE, FILE_BYTES.byteSize + 1, FILE_BYTES.sha256).status,
    ).toBe('MISMATCH');
  });
});

describe('失败路径保留暂存与诊断（不误删、不按路径清理）', () => {
  it('发布成功后暂存文件保留', () => {
    const dir = makeTargetDir();
    const result = publishMockFileAsset(
      dir,
      REFERENCE,
      CONTENT,
      FILE_BYTES.byteSize,
      FILE_BYTES.sha256,
    );
    expect(fs.existsSync(result.stagingPath)).toBe(true);
  });

  it('历史残留暂存文件不阻塞发布、不被删除', () => {
    const dir = makeTargetDir();
    const staleStaging = path.join(dir, '.mock-data-staging-stale0000');
    fs.writeFileSync(staleStaging, '上一轮半成品', { encoding: 'utf8' });
    publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256);
    expect(fs.readFileSync(staleStaging, 'utf8')).toBe('上一轮半成品');
    expect(verifyMockFileAsset(dir, REFERENCE, FILE_BYTES.byteSize, FILE_BYTES.sha256).status).toBe(
      'PRESENT',
    );
  });

  it('发布失败（碰撞）时本轮暂存文件保留', () => {
    const dir = makeTargetDir();
    writeForeignFile(dir, REFERENCE, '占据内容');
    try {
      publishMockFileAsset(dir, REFERENCE, CONTENT, FILE_BYTES.byteSize, FILE_BYTES.sha256);
      throw new Error('应当拒绝');
    } catch (caught) {
      expect((caught as Error).message).toMatch(/输出碰撞|内容不同/);
    }
    const stagingFiles = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('.mock-data-staging-'));
    expect(stagingFiles.length).toBeGreaterThan(0);
    for (const stagingFile of stagingFiles) {
      expect(fs.existsSync(path.join(dir, stagingFile))).toBe(true);
    }
  });
});
