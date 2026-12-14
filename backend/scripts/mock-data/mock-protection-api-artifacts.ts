import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

type FileFact = { relative_path: string; sha256: string; byte_size: number };
const MAX_FIXTURE_FILE = 32 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;
function isArray(value: unknown): boolean {
  return Array.isArray(value);
}

function readBounded(directory: string, name: string): Buffer {
  const segments = name.split('/');
  if (segments.some((s) => !/^[a-zA-Z0-9_.-]+$/.test(s) || s === '.' || s === '..')) {
    throw new Error('包内路径不合规');
  }
  const path = join(directory, ...segments);
  const stat = lstatSync(path);
  if (
    realpathSync(path) !== path ||
    !stat.isFile() ||
    stat.size < 1 ||
    stat.size > MAX_FIXTURE_FILE
  ) {
    throw new Error('包内文件必须是隔离目录内的小型普通文件');
  }
  return readFileSync(path);
}

function proveFiles(directory: string, files: readonly FileFact[]) {
  if (!isArray(files) || files.length > 100) throw new Error('包文件清单规模异常');
  const proven = new Map<string, { length: number; sha256: string }>();
  for (const file of files) {
    if (
      typeof file.relative_path !== 'string' ||
      !SHA.test(file.sha256) ||
      proven.has(file.relative_path)
    ) {
      throw new Error('包文件清单条目不符');
    }
    const bytes = readBounded(directory, file.relative_path);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== file.byte_size || sha256 !== file.sha256)
      throw new Error('包文件字节或校验值不符');
    proven.set(file.relative_path, { length: bytes.length, sha256 });
  }
  return proven;
}

export function readMockProtectionArtifacts(
  directory: string,
  kind: 'BACKUP' | 'USB',
  expectedOriginalSha: string,
) {
  if (
    ![
      directory.startsWith('/'),
      realpathSync(directory) === directory,
      lstatSync(directory).isDirectory(),
      SHA.test(expectedOriginalSha),
    ].every(Boolean)
  ) {
    throw new Error('包目录必须在已验证隔离根，无符号链接且声明预期原件');
  }
  const manifest = readBounded(directory, 'manifest.json');
  const data = JSON.parse(manifest.toString('utf8')) as {
    items?: Array<{ files: FileFact[] }>;
    files?: FileFact[];
    originals?: Array<{ sha256: string | null }>;
  };
  if (kind === 'BACKUP') {
    const files = proveFiles(directory, data.files ?? []);
    const payloadBytes = files.get('payload.enc')?.length ?? 0;
    const actualOriginal = [...files].some(
      ([path, info]) => path.startsWith('files/') && info.sha256 === expectedOriginalSha,
    );
    if (
      !payloadBytes ||
      !actualOriginal ||
      !data.originals?.some((f) => f.sha256 === expectedOriginalSha)
    ) {
      throw new Error('备份缺少已声明的合成原件或加密载荷');
    }
    return { manifest, payloadBytes, originalCount: data.originals.length };
  }
  if (data.items?.length !== 1) throw new Error('USB 正例必须只有一个确认的条目');
  const files = proveFiles(directory, data.items[0].files);
  if (![...files.values()].some((f) => f.sha256 === expectedOriginalSha))
    throw new Error('USB 包未包含预期合成原件');
  return { manifest, payloadBytes: 0, originalCount: files.size };
}
