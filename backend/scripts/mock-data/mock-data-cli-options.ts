// scripts/mock-data/mock-data-cli-options.ts
//
// 装载器 CLI 参数解析（纯函数，便于离线测试）。参数不含任何凭据：
// 装载密码只从环境变量读取，确认值通过 --confirm 显式传入。

export interface MockDataCliOptions {
  readonly mode: 'precheck' | 'write';
  readonly dataset: 's1-minimal' | 's2-catalog' | 's2-repair';
  /** 本轮私有配置文件（显式指定；不回退开发/E2E 配置）。 */
  readonly configEnv: string;
  readonly expectDatabase: string;
  readonly expectServerUuid: string;
  readonly storageRoot: string;
  readonly confirm: string | null;
  readonly codeSha: string | null;
}

function readFlag(argv: readonly string[], name: string): string | null {
  const prefix = `--${name}`;
  const index = argv.indexOf(prefix);
  if (index < 0) {
    return null;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`参数 ${prefix} 缺少取值`);
  }
  return value;
}

export function parseMockDataCliArgs(argv: readonly string[]): MockDataCliOptions {
  const knownFlags = new Set([
    '--mode',
    '--dataset',
    '--config-env',
    '--expect-database',
    '--expect-server-uuid',
    '--storage-root',
    '--confirm',
    '--code-sha',
  ]);
  for (const arg of argv) {
    if (arg.startsWith('--') && !knownFlags.has(arg)) {
      throw new Error(`未知参数：${arg}`);
    }
  }

  const rawMode = readFlag(argv, 'mode') ?? 'precheck';
  if (rawMode !== 'precheck' && rawMode !== 'write') {
    throw new Error(`--mode 仅支持 precheck|write，收到 ${rawMode}`);
  }
  const mode: 'precheck' | 'write' = rawMode;

  const dataset = readFlag(argv, 'dataset') ?? 's1-minimal';
  if (dataset !== 's1-minimal' && dataset !== 's2-catalog' && dataset !== 's2-repair') {
    throw new Error('--dataset 仅支持 s1-minimal|s2-catalog|s2-repair');
  }
  if (argv.filter((arg) => arg === '--dataset').length > 1) {
    throw new Error('--dataset 不允许重复指定');
  }

  const configEnv = readFlag(argv, 'config-env');
  if (!configEnv) {
    throw new Error(
      '缺少 --config-env（本轮私有配置文件；不回退开发/E2E 配置，不混用遗留进程变量）',
    );
  }
  const expectDatabase = readFlag(argv, 'expect-database');
  if (!expectDatabase) {
    throw new Error('缺少 --expect-database（目标库名，必须与实际 DATABASE() 一致）');
  }
  const expectServerUuid = readFlag(argv, 'expect-server-uuid');
  if (!expectServerUuid) {
    throw new Error('缺少 --expect-server-uuid（目标实例 UUID，必须与实际 @@server_uuid 一致）');
  }
  const storageRoot = readFlag(argv, 'storage-root') ?? '';
  if (dataset === 's2-catalog' && storageRoot) {
    throw new Error('s2-catalog 不涉及原件或文件目录，不接受 --storage-root');
  }
  if (dataset !== 's2-catalog' && !storageRoot) {
    throw new Error('缺少 --storage-root（原件存储根目录，必须与 API 同源配置一致）');
  }
  const confirm = readFlag(argv, 'confirm');
  if (confirm !== null && mode !== 'write') {
    throw new Error('预检模式不接受 --confirm（悬空确认即拒绝）');
  }
  if (mode === 'write' && confirm === null) {
    throw new Error('写入模式必须显式传 --confirm APPLY-MOCK-DATA');
  }
  const codeSha = readFlag(argv, 'code-sha');

  return {
    mode,
    dataset,
    configEnv,
    expectDatabase,
    expectServerUuid,
    storageRoot,
    confirm,
    codeSha,
  };
}
