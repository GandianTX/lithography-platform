// scripts/mock-data/mock-data-config-env.ts
//
// 显式私有配置入口：本轮装载必须显式指定 --config-env 文件。
// - 未指定、路径不存在或不是普通文件：连接前拒绝；
// - 必需键缺失：连接前拒绝（错误只报键名，不回显任何值）；
// - 不回退 env/.env.development 或 env/.env.e2e，也不与进程遗留目标变量混用
//   （加载采用 override，使文件值成为唯一来源）。
// - DB_PASS 属于必需键：进程里遗留的任何数据库口令（含开发库口令）一律不继承；
//   配置文件漏写 DB_PASS 时即使进程已带口令也在连接前拒绝（S1-B 收口）。
// 装载账号口令另有专用通道 MOCK_DATA_LOADER_PASSWORD（建号时才需要），
// 与业务账号口令互不混用；业务账号口令不进入任何提交物。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as dotenv from 'dotenv';

export const REQUIRED_CONFIG_ENV_KEYS = [
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_PASS',
  'DB_NAME',
  'DB_TIMEZONE',
  'FIELD_ENCRYPTION_KEY',
  'FIELD_ENCRYPTION_IV',
] as const;

export function assertConfigEnvFileUsable(filePath: string): string {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error('缺少 --config-env：本轮装载必须显式指定私有配置文件，不回退开发/E2E 配置');
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`--config-env 文件不存在：${resolved}；连接前拒绝`);
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw new Error(`--config-env 文件不允许是符号链接：${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(`--config-env 必须是普通文件：${resolved}`);
  }
  return resolved;
}

/** 只校验键存在且非空；不输出任何值。 */
export function assertRequiredConfigKeys(raw: Record<string, string>): void {
  const missing = REQUIRED_CONFIG_ENV_KEYS.filter(
    (key) => typeof raw[key] !== 'string' || raw[key].trim().length === 0,
  );
  if (missing.length > 0) {
    throw new Error(`--config-env 缺少必需键：${missing.join(', ')}；连接前拒绝（不回显任何值）`);
  }
}

/** 读取并校验显式配置文件，然后以其值覆盖进程环境（文件成为唯一来源）。 */
export function loadExplicitConfigEnv(filePath: string): string {
  const resolved = assertConfigEnvFileUsable(filePath);
  const parsed = dotenv.parse(fs.readFileSync(resolved));
  assertRequiredConfigKeys(parsed);
  const result = dotenv.config({ path: resolved, override: true, quiet: true });
  if (result.error) {
    throw new Error(`--config-env 解析失败：${resolved}`);
  }
  return resolved;
}
