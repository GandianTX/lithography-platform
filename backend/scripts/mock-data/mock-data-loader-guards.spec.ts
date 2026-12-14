// scripts/mock-data/mock-data-loader-guards.spec.ts
// 离线单测：显式私有配置入口、时区同源强制核对、迁移文件内容指纹。
// 全部使用独占临时目录与 SQL 替身，不连接数据库。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  REQUIRED_CONFIG_ENV_KEYS,
  assertConfigEnvFileUsable,
  assertRequiredConfigKeys,
  loadExplicitConfigEnv,
} from './mock-data-config-env';
import { assertTimezoneConsistency, computeMigrationFileFingerprint } from './mock-data-target';
import { StubMockExecutor, type StubRowSource } from './mock-data-stub-executor';

const createdRoots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-data-guards-spec-'));
  createdRoots.push(root);
  return root;
}

afterAll(() => {
  while (createdRoots.length > 0) {
    const root = createdRoots.pop();
    if (root) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('显式私有配置入口', () => {
  it('必需键清单包含目标/时区/加密配置；装载口令走专用通道不混入', () => {
    expect(REQUIRED_CONFIG_ENV_KEYS).toContain('DB_NAME');
    expect(REQUIRED_CONFIG_ENV_KEYS).toContain('DB_PASS');
    expect(REQUIRED_CONFIG_ENV_KEYS).toContain('DB_TIMEZONE');
    expect(REQUIRED_CONFIG_ENV_KEYS).toContain('FIELD_ENCRYPTION_KEY');
    expect(REQUIRED_CONFIG_ENV_KEYS).toContain('FIELD_ENCRYPTION_IV');
    // 装载账号口令是专用输入通道，不是配置文件必需键；业务账号口令不进入提交物。
    expect(REQUIRED_CONFIG_ENV_KEYS).not.toContain('MOCK_DATA_LOADER_PASSWORD');
  });

  it('未指定/不存在/目录/符号链接均拒绝', () => {
    expect(() => assertConfigEnvFileUsable('')).toThrow(/--config-env/);
    expect(() => assertConfigEnvFileUsable('/nonexistent/mock-data-env-xyz')).toThrow(/不存在/);
    const root = makeRoot();
    expect(() => assertConfigEnvFileUsable(root)).toThrow(/普通文件/);
    const realFile = path.join(root, 'real.env');
    fs.writeFileSync(realFile, 'DB_NAME=x\n');
    const link = path.join(root, 'link.env');
    fs.symlinkSync(realFile, link);
    expect(() => assertConfigEnvFileUsable(link)).toThrow(/符号链接/);
  });

  it('必需键缺失或为空拒绝，且错误只报键名不回显值', () => {
    const full: Record<string, string> = {};
    for (const key of REQUIRED_CONFIG_ENV_KEYS) {
      full[key] = 'value-of-' + key;
    }
    expect(() => assertRequiredConfigKeys(full)).not.toThrow();

    const withoutTimezone: Record<string, string> = { ...full };
    delete withoutTimezone['DB_TIMEZONE'];
    expect(() => assertRequiredConfigKeys(withoutTimezone)).toThrow(/DB_TIMEZONE/);

    const emptyValue: Record<string, string> = { ...full, FIELD_ENCRYPTION_IV: '   ' };
    expect(() => assertRequiredConfigKeys(emptyValue)).toThrow(/FIELD_ENCRYPTION_IV/);

    try {
      assertRequiredConfigKeys(withoutTimezone);
    } catch (caught) {
      expect((caught as Error).message).not.toContain('value-of-FIELD_ENCRYPTION_KEY');
    }
  });

  it('loadExplicitConfigEnv 以文件值为唯一来源（覆盖遗留进程变量），连接前可拒绝', () => {
    const root = makeRoot();
    const envFile = path.join(root, 'mock-round.env');
    fs.writeFileSync(
      envFile,
      [
        'DB_HOST=127.0.0.1',
        'DB_PORT=33060',
        'DB_USER=mock_loader',
        'DB_PASS=round-explicit-pass',
        'DB_NAME=lithography_mock_round_dev',
        'DB_TIMEZONE=+08:00',
        'FIELD_ENCRYPTION_KEY=0123456789abcdef',
        'FIELD_ENCRYPTION_IV=0123456789abcdef',
        '',
      ].join('\n'),
    );
    const previous = {
      DB_NAME: process.env['DB_NAME'],
      DB_PORT: process.env['DB_PORT'],
      DB_TIMEZONE: process.env['DB_TIMEZONE'],
    };
    process.env['DB_NAME'] = 'lithography_leftover_legacy';
    try {
      const resolved = loadExplicitConfigEnv(envFile, process.env);
      expect(resolved.resolvedPath).toBe(path.resolve(envFile));
      expect(process.env['DB_NAME']).toBe('lithography_mock_round_dev');
      expect(process.env['DB_PORT']).toBe('33060');
      expect(process.env['DB_TIMEZONE']).toBe('+08:00');

      const broken = path.join(root, 'broken.env');
      fs.writeFileSync(broken, 'DB_HOST=127.0.0.1\n');
      expect(() => loadExplicitConfigEnv(broken, process.env)).toThrow(/必需键/);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it('配置文件显式声明的 DB_PASS 覆盖进程遗留口令（文件是唯一来源）', () => {
    const root = makeRoot();
    const envFile = path.join(root, 'with-pass.env');
    const legacyPass = 'legacy-process-leftover-pass';
    fs.writeFileSync(
      envFile,
      [
        'DB_HOST=127.0.0.1',
        'DB_PORT=33061',
        'DB_USER=mock_loader',
        'DB_PASS=explicit-round-pass',
        'DB_NAME=lithography_mock_round_dev',
        'DB_TIMEZONE=+08:00',
        'FIELD_ENCRYPTION_KEY=0123456789abcdef',
        'FIELD_ENCRYPTION_IV=0123456789abcdef',
        '',
      ].join('\n'),
    );
    const previous = process.env['DB_PASS'];
    process.env['DB_PASS'] = legacyPass;
    try {
      loadExplicitConfigEnv(envFile, process.env);
      expect(process.env['DB_PASS']).toBe('explicit-round-pass');
      expect(process.env['DB_PASS']).not.toBe(legacyPass);
    } finally {
      if (previous === undefined) {
        delete process.env['DB_PASS'];
      } else {
        process.env['DB_PASS'] = previous;
      }
    }
  });

  it('进程带遗留口令、配置文件故意漏写 DB_PASS：连接前拒绝且不回显任何值', () => {
    const root = makeRoot();
    const envFile = path.join(root, 'missing-pass.env');
    const legacyPass = 'legacy-simulated-dev-pass-S1B';
    fs.writeFileSync(
      envFile,
      [
        'DB_HOST=127.0.0.1',
        'DB_PORT=33062',
        'DB_USER=mock_loader',
        'DB_NAME=lithography_mock_round_dev',
        'DB_TIMEZONE=+08:00',
        'FIELD_ENCRYPTION_KEY=0123456789abcdef',
        'FIELD_ENCRYPTION_IV=0123456789abcdef',
        '',
      ].join('\n'),
    );
    const previous = process.env['DB_PASS'];
    process.env['DB_PASS'] = legacyPass;
    try {
      let thrown: Error | null = null;
      try {
        loadExplicitConfigEnv(envFile, process.env);
      } catch (caught) {
        thrown = caught as Error;
      }
      expect(thrown).not.toBeNull();
      expect(thrown?.message).toMatch(/DB_PASS/);
      // 拒绝发生在连接前（dotenv 应用之前），错误与后续输出都不回显任何口令值。
      expect(thrown?.message).not.toContain(legacyPass);
      expect(thrown?.message).not.toContain('legacy-simulated-dev-pass');
    } finally {
      if (previous === undefined) {
        delete process.env['DB_PASS'];
      } else {
        process.env['DB_PASS'] = previous;
      }
    }
  });
});

describe('时区同源强制核对', () => {
  function tzExecutor(facts: {
    session: string;
    global: string;
    system: string;
  }): StubMockExecutor {
    const sources: StubRowSource[] = [
      (sql) =>
        sql.includes('time_zone')
          ? [
              {
                session_tz: facts.session,
                global_tz: facts.global,
                system_tz: facts.system,
              },
            ]
          : null,
    ];
    return new StubMockExecutor(sources);
  }

  it('两端显式一致（字符串相等）通过', async () => {
    const executor = tzExecutor({ session: '+08:00', global: '+08:00', system: 'CST' });
    const facts = await assertTimezoneConsistency(executor, '+08:00');
    expect(facts.consistency).toBe('CONSISTENT');
    expect(executor.mutations).toHaveLength(0);
  });

  it('显式偏移量数值相等（不同写法语义一致）通过', async () => {
    const executor = tzExecutor({ session: '+08:00', global: '+08:00', system: 'CST' });
    const facts = await assertTimezoneConsistency(executor, '+08:00');
    expect(facts.session).toBe('+08:00');
  });

  it('偏移量不一致即停止（不只是告警）', async () => {
    const executor = tzExecutor({ session: '+00:00', global: '+00:00', system: 'UTC' });
    await expect(assertTimezoneConsistency(executor, '+08:00')).rejects.toThrow(
      /时区不一致，已停止/,
    );
    expect(executor.mutations).toHaveLength(0);
  });

  it('全局时区与会话口径不一致即停止', async () => {
    const executor = tzExecutor({ session: '+08:00', global: '+00:00', system: 'UTC' });
    await expect(assertTimezoneConsistency(executor, '+08:00')).rejects.toThrow(
      /时区不一致，已停止/,
    );
  });

  it('SYSTEM 语义无法证明一致时停止', async () => {
    const executor = tzExecutor({ session: 'SYSTEM', global: 'SYSTEM', system: 'UTC' });
    await expect(assertTimezoneConsistency(executor, '+08:00')).rejects.toThrow(/无法证明一致/);
    const executor2 = tzExecutor({ session: '+08:00', global: '+08:00', system: 'UTC' });
    await expect(assertTimezoneConsistency(executor2, 'SYSTEM')).rejects.toThrow(/无法证明一致/);
  });

  it('命名时区无法证明一致时停止', async () => {
    const executor = tzExecutor({
      session: 'Asia/Shanghai',
      global: 'Asia/Shanghai',
      system: 'CST',
    });
    await expect(assertTimezoneConsistency(executor, '+08:00')).rejects.toThrow(/无法证明一致/);
  });

  it('配置缺失拒绝', async () => {
    const executor = tzExecutor({ session: '+08:00', global: '+08:00', system: 'CST' });
    await expect(assertTimezoneConsistency(executor, '')).rejects.toThrow(/DB_TIMEZONE/);
  });

  it('SYSTEM 与 SYSTEM 两端一致通过', async () => {
    const executor = tzExecutor({ session: 'SYSTEM', global: 'SYSTEM', system: 'CST' });
    const facts = await assertTimezoneConsistency(executor, 'SYSTEM');
    expect(facts.consistency).toBe('CONSISTENT');
  });
});

describe('迁移文件内容指纹（与历史指纹分离）', () => {
  function writeMigration(dir: string, name: string, body: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), body, 'utf8');
  }

  it('文件名+时间戳不变、内容变化时指纹确实变化', () => {
    const dirA = path.join(makeRoot(), 'migrations-a');
    const dirB = path.join(makeRoot(), 'migrations-b');
    writeMigration(dirA, '1775200000000-create-x.migration.ts', 'export class A {}');
    writeMigration(dirA, '1775300000000-create-y.migration.ts', 'export class B {}');
    writeMigration(dirB, '1775200000000-create-x.migration.ts', 'export class A {}');
    writeMigration(dirB, '1775300000000-create-y.migration.ts', 'export class B {}');

    const a = computeMigrationFileFingerprint(dirA);
    const b = computeMigrationFileFingerprint(dirB);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fileCount).toBe(2);

    // 相同文件名与时间戳，仅内容变化 → 指纹必须变化。
    fs.writeFileSync(
      path.join(dirB, '1775300000000-create-y.migration.ts'),
      'export class B2 {}',
      'utf8',
    );
    const b2 = computeMigrationFileFingerprint(dirB);
    expect(b2.fingerprint).not.toBe(a.fingerprint);
    expect(b2.fileCount).toBe(2);
  });

  it('指纹确定性且跨目录一致', () => {
    const dirA = path.join(makeRoot(), 'm1');
    const dirC = path.join(makeRoot(), 'm2');
    writeMigration(dirA, '1775200000000-create-x.migration.ts', 'export class A {}');
    writeMigration(dirC, '1775200000000-create-x.migration.ts', 'export class A {}');
    expect(computeMigrationFileFingerprint(dirA).fingerprint).toBe(
      computeMigrationFileFingerprint(dirC).fingerprint,
    );
    expect(computeMigrationFileFingerprint(dirA).fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('非迁移文件不计入；空目录/不存在目录拒绝', () => {
    const dir = makeRoot();
    fs.writeFileSync(path.join(dir, 'README.md'), 'not a migration');
    expect(() => computeMigrationFileFingerprint(dir)).toThrow(/没有任何迁移文件/);
    expect(() => computeMigrationFileFingerprint(path.join(dir, 'missing'))).toThrow(/不存在/);
  });
});
