import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DataSource } from 'typeorm';

import { runMockDataCli } from '../mock-data-loader';

const database = 'lithography_mock_cli_dev';
const serverUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function prepareInvocation(startupEnv: string | undefined, fileDeclaration?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-cli-environment-'));
  const env = { ...process.env };
  env['DB_NAME'] = 'lithography_previous_dev';
  if (startupEnv === undefined) {
    delete env['NODE_ENV'];
  } else {
    env['NODE_ENV'] = startupEnv;
  }
  jest.replaceProperty(process, 'env', env);
  const config = path.join(root, 'test.env');
  const storage = path.join(root, database);
  fs.writeFileSync(
    config,
    [
      'DB_HOST=127.0.0.1',
      'DB_PORT=33060',
      'DB_USER=mock_loader',
      'DB_PASS=synthetic-test-fixture',
      `DB_NAME=${database}`,
      'DB_TIMEZONE=+08:00',
      'FIELD_ENCRYPTION_KEY=0123456789abcdef',
      'FIELD_ENCRYPTION_IV=0123456789abcdef',
      ...(fileDeclaration === undefined ? [] : [fileDeclaration]),
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  return { root, config, storage };
}

function cliArgs(config: string, storage: string, mode: 'precheck' | 'write'): string[] {
  return [
    '--mode',
    mode,
    '--config-env',
    config,
    '--expect-database',
    database,
    '--expect-server-uuid',
    serverUuid,
    '--storage-root',
    storage,
    ...(mode === 'write' ? ['--confirm', 'APPLY-MOCK-DATA'] : []),
  ];
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Mock Data CLI 启动环境门禁', () => {
  it.each([
    ['precheck', 'production', 'NODE_ENV=development', /禁止在 production/],
    ['write', 'production', 'NODE_ENV=development', /禁止在 production/],
    ['precheck', 'development', 'NODE_ENV=production', /禁止在 production/],
    ['write', undefined, 'NODE_ENV=production', /禁止在 production/],
    ['precheck', 'production', undefined, /禁止在 production/],
    ['write', ' Production ', 'NODE_ENV=development', /禁止在 production/],
    ['write', 'development', 'NODE_ENV=test', /NODE_ENV.*冲突/],
    ['write', 'development', 'node_env=production', /标准键名 NODE_ENV/],
  ] as const)('在首次连接前拒绝 %s（启动 %s，配置 %s）', async (mode, startup, file, expected) => {
    const { root, config, storage } = prepareInvocation(startup, file);
    try {
      const initialize = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockRejectedValue(new Error('连接替身：不允许真正连接数据库'));
      await expect(runMockDataCli(cliArgs(config, storage, mode))).rejects.toThrow(expected);
      expect(initialize).not.toHaveBeenCalled();
      expect(fs.readdirSync(root)).toEqual(['test.env']);
      expect(process.env['NODE_ENV']).toBe(startup);
      expect(process.env['DB_NAME']).toBe('lithography_previous_dev');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['development', 'NODE_ENV=development'],
    [undefined, 'NODE_ENV=development'],
  ] as const)('合法预检仍进入真实目标守卫（启动 %s，配置 %s）', async (startup, file) => {
    const { root, config, storage } = prepareInvocation(startup, file);
    try {
      const initialize = jest
        .spyOn(DataSource.prototype, 'initialize')
        .mockImplementation(function (this: DataSource) {
          return Promise.resolve(this);
        });
      const query = jest
        .spyOn(DataSource.prototype, 'query')
        .mockRejectedValue(new Error('目标守卫只读 SQL 替身'));
      jest.spyOn(DataSource.prototype, 'destroy').mockResolvedValue(undefined);
      await expect(runMockDataCli(cliArgs(config, storage, 'precheck'))).rejects.toThrow(
        '目标守卫只读 SQL 替身',
      );
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.[0]).toContain('SELECT DATABASE()');
      expect(process.env['NODE_ENV']).toBe(startup);
      expect(process.env['DB_NAME']).toBe(database);
      expect(fs.readdirSync(root)).toEqual(['test.env']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
