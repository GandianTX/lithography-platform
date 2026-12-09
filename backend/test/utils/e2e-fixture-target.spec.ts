// test/utils/e2e-fixture-target.spec.ts

/**
 * 夹具目标实例守卫的离线回归：不连接数据库，不读取任何真实配置文件。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_DATABASES_ENV,
  assertFixtureTargetInstance,
  assertSingleTargetAllowedDatabases,
  DEFAULT_FIXTURE_ENV_FILE,
  FIXTURE_ENV_FILE_ENV,
  FIXTURE_EXPECTED_SERVER_UUID_ENV,
  readFixtureTargetInstance,
  resolveFixtureEnvFile,
} from './e2e-fixture-target';

const SERVER_UUID = '357f1917-f37f-11f1-8cd6-eeee73efc98d';
const TARGET_DB = 'lithography_issue11_s4_main';

let workspace = '';

const writeConfig = (name: string, lines: readonly string[]): string => {
  const file = join(workspace, name);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
};

const validLines = (): string[] => [
  'DB_HOST=127.0.0.1',
  'DB_PORT=33306',
  'DB_USER=fixture_user',
  'DB_PASS=fixture-only-placeholder',
  `DB_NAME=${TARGET_DB}`,
  'DB_TIMEZONE=+08:00',
  `${FIXTURE_EXPECTED_SERVER_UUID_ENV}=${SERVER_UUID}`,
];

const target = () => readFixtureTargetInstance(writeConfig('valid.env', validLines()));

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'e2e-fixture-target-'));
});

afterAll(() => {
  if (workspace.length > 0) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

describe('resolveFixtureEnvFile', () => {
  it('未设置时保持原有默认文件', () => {
    expect(resolveFixtureEnvFile({})).toBe(DEFAULT_FIXTURE_ENV_FILE);
    expect(DEFAULT_FIXTURE_ENV_FILE).toBe('env/.env.e2e');
  });

  it('显式设置时原样返回该路径', () => {
    const explicit = '/home/example/private/fixture.env';
    expect(resolveFixtureEnvFile({ [FIXTURE_ENV_FILE_ENV]: explicit })).toBe(explicit);
  });

  it.each([
    ['空字符串', ''],
    ['仅空白', '   '],
    ['首尾空白', ' /tmp/fixture.env '],
    ['控制字符', '/tmp/fixture\u0000.env'],
    ['目录结尾', '/tmp/env/'],
    ['反斜杠目录结尾', 'C:\\env\\'],
  ])('设置%s时明确拒绝且不回退默认文件', (_label, value) => {
    expect(() => resolveFixtureEnvFile({ [FIXTURE_ENV_FILE_ENV]: value })).toThrow(
      new RegExp(FIXTURE_ENV_FILE_ENV),
    );
  });
});

describe('readFixtureTargetInstance', () => {
  it('读取库名与实例 UUID，并归一化为小写', () => {
    const file = writeConfig('uppercase.env', [
      `DB_NAME=${TARGET_DB.toUpperCase()}`,
      `${FIXTURE_EXPECTED_SERVER_UUID_ENV}=${SERVER_UUID.toUpperCase()}`,
    ]);
    const instance = readFixtureTargetInstance(file);
    expect(instance.expectedDatabase).toBe(TARGET_DB);
    expect(instance.expectedServerUuid).toBe(SERVER_UUID);
    expect(instance.envFile).toBe(file);
  });

  it('配置文件不存在时拒绝', () => {
    expect(() => readFixtureTargetInstance(join(workspace, 'missing.env'))).toThrow(/不存在/);
  });

  it('缺少 DB_NAME 时拒绝', () => {
    const file = writeConfig('no-db.env', [
      `DB_HOST=127.0.0.1`,
      `${FIXTURE_EXPECTED_SERVER_UUID_ENV}=${SERVER_UUID}`,
    ]);
    expect(() => readFixtureTargetInstance(file)).toThrow(/缺少 DB_NAME/);
  });

  it('缺少实例 UUID 时失败关闭', () => {
    const file = writeConfig('no-uuid.env', ['DB_HOST=127.0.0.1', `DB_NAME=${TARGET_DB}`]);
    expect(() => readFixtureTargetInstance(file)).toThrow(
      new RegExp(FIXTURE_EXPECTED_SERVER_UUID_ENV),
    );
  });

  it('实例 UUID 形态不合法时拒绝', () => {
    const file = writeConfig('bad-uuid.env', [
      `DB_NAME=${TARGET_DB}`,
      `${FIXTURE_EXPECTED_SERVER_UUID_ENV}=not-a-uuid`,
    ]);
    expect(() => readFixtureTargetInstance(file)).toThrow(/不是合法 UUID/);
  });
});

describe('assertSingleTargetAllowedDatabases', () => {
  it('单一目标且与配置一致时通过', () => {
    expect(assertSingleTargetAllowedDatabases(TARGET_DB, TARGET_DB)).toBe(TARGET_DB);
  });

  it('缺少白名单时拒绝依赖默认值', () => {
    expect(() => assertSingleTargetAllowedDatabases(undefined, TARGET_DB)).toThrow(
      new RegExp(ALLOWED_DATABASES_ENV),
    );
    expect(() => assertSingleTargetAllowedDatabases('  ', TARGET_DB)).toThrow(
      new RegExp(ALLOWED_DATABASES_ENV),
    );
  });

  it('白名单含多个库时拒绝，不自行放宽', () => {
    expect(() => assertSingleTargetAllowedDatabases(`${TARGET_DB},other_db`, TARGET_DB)).toThrow(
      /只允许一个目标库/,
    );
  });

  it('白名单与目标库不一致时拒绝', () => {
    expect(() => assertSingleTargetAllowedDatabases('lithography_e2e', TARGET_DB)).toThrow(
      /不一致/,
    );
  });
});

describe('assertFixtureTargetInstance', () => {
  it('实际库名与实例 UUID 都一致时通过，并先查询两项事实', async () => {
    const statements: string[] = [];
    const facts = await assertFixtureTargetInstance((sql) => {
      statements.push(sql);
      return Promise.resolve([{ databaseName: TARGET_DB, serverUuid: SERVER_UUID }]);
    }, target());
    expect(facts).toEqual({ database: TARGET_DB, serverUuid: SERVER_UUID });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('DATABASE()');
    expect(statements[0]).toContain('@@server_uuid');
  });

  it('库名一致但实例 UUID 不同时拒绝', async () => {
    await expect(
      assertFixtureTargetInstance(
        () =>
          Promise.resolve([
            { databaseName: TARGET_DB, serverUuid: '909f9587-9fce-11f1-a353-00e0709ef3a9' },
          ]),
        target(),
      ),
    ).rejects.toThrow(/server_uuid/);
  });

  it('实例 UUID 一致但库名不同时拒绝', async () => {
    await expect(
      assertFixtureTargetInstance(
        () => Promise.resolve([{ databaseName: 'lithography_e2e', serverUuid: SERVER_UUID }]),
        target(),
      ),
    ).rejects.toThrow(/DATABASE\(\)/);
  });

  it('读取不到当前库或 UUID 时失败关闭', async () => {
    await expect(assertFixtureTargetInstance(() => Promise.resolve([]), target())).rejects.toThrow(
      /无法读取/,
    );
    await expect(
      assertFixtureTargetInstance(
        () => Promise.resolve([{ databaseName: null, serverUuid: SERVER_UUID }]),
        target(),
      ),
    ).rejects.toThrow(/没有选中数据库/);
    await expect(
      assertFixtureTargetInstance(
        () => Promise.resolve([{ databaseName: TARGET_DB, serverUuid: null }]),
        target(),
      ),
    ).rejects.toThrow(/无法读取 @@server_uuid/);
  });
});
