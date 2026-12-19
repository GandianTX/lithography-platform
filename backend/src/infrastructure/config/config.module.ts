// src/infrastructure/config/config.module.ts
import { Module } from '@nestjs/common';
import { ConfigFactory, ConfigModule, registerAs } from '@nestjs/config';
import { parseBooleanInput } from '@core/common/normalize/normalize.helper';
import { IncomingMessage, ServerResponse } from 'http';
import {
  DEFAULT_LOCAL_BACKUP_CLOUD_MAX_UPLOAD_FILE_BYTES,
  DEFAULT_LOCAL_BACKUP_CLOUD_MAX_UPLOAD_PACKAGE_BYTES,
  DEFAULT_LOCAL_BACKUP_CLOUD_TIMEOUT_MS,
} from '@src/infrastructure/cloud/local-backup-cloud.config';
import databaseConfig from './database.config';

const isProductionEnv = (): boolean => process.env.NODE_ENV === 'production';

const getOptionalEnv = (key: string): string | undefined => {
  const value = process.env[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const getRequiredEnv = (key: string): string => {
  const value = getOptionalEnv(key);
  if (!value) {
    throw new Error(`${key} is required`);
  }
  return value;
};

const parseStrictInteger = (raw: string): number => {
  const normalized = raw.trim();
  if (!/^-?\d+$/.test(normalized)) {
    return Number.NaN;
  }
  return Number(normalized);
};

const getRequiredIntEnv = (key: string): number => {
  const value = getRequiredEnv(key);
  const parsed = parseStrictInteger(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${key} must be a valid integer`);
  }
  return parsed;
};

const getIntEnvWithDefault = (key: string, defaultValue: number): number => {
  const value = getOptionalEnv(key);
  if (!value) {
    return defaultValue;
  }
  const parsed = parseStrictInteger(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${key} must be a valid integer`);
  }
  return parsed;
};

const getBooleanEnvWithDefault = (key: string, defaultValue: boolean): boolean => {
  const raw = process.env[key];
  const parsed = parseBooleanInput(raw);
  if (parsed === undefined) {
    return defaultValue;
  }
  return parsed;
};

const PRODUCTION_REQUIRED_KEYS = [
  'APP_HOST',
  'APP_PORT',
  'APP_CORS_ENABLED',
  'APP_CORS_CREDENTIALS',
  'GRAPHQL_SANDBOX_ENABLED',
  'GRAPHQL_INTROSPECTION_ENABLED',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_PASS',
  'DB_NAME',
  'DB_SYNCHRONIZE',
  'DB_LOGGING',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_DB',
  'REDIS_TLS',
  'BULLMQ_PREFIX',
  'JWT_SECRET',
  'JWT_ENABLE_REFRESH',
  'PAGINATION_HMAC_SECRET',
  'FIELD_ENCRYPTION_KEY',
  'FIELD_ENCRYPTION_IV',
  'AI_PROVIDER_MODE',
  'AI_QUEUE_DEBUG_ENABLED',
  'EMAIL_QUEUE_DEBUG_ENABLED',
] as const;

const PRODUCTION_BOOLEAN_KEYS = [
  'APP_CORS_ENABLED',
  'APP_CORS_CREDENTIALS',
  'GRAPHQL_SANDBOX_ENABLED',
  'GRAPHQL_INTROSPECTION_ENABLED',
  'DB_SYNCHRONIZE',
  'DB_LOGGING',
  'REDIS_TLS',
  'JWT_ENABLE_REFRESH',
  'AI_QUEUE_DEBUG_ENABLED',
  'EMAIL_QUEUE_DEBUG_ENABLED',
] as const;

const PRODUCTION_INTEGER_KEYS = [
  'APP_PORT',
  'DB_PORT',
  'DB_POOL_SIZE',
  'REDIS_PORT',
  'REDIS_DB',
] as const;

const collectRequiredEnvErrors = (): string[] => {
  const errors: string[] = [];
  for (const key of PRODUCTION_REQUIRED_KEYS) {
    if (!getOptionalEnv(key)) {
      errors.push(`${key} is required in production`);
    }
  }
  return errors;
};

const collectBooleanEnvErrors = (): string[] => {
  const errors: string[] = [];
  for (const key of PRODUCTION_BOOLEAN_KEYS) {
    const raw = process.env[key];
    if (raw === undefined) {
      continue;
    }
    if (parseBooleanInput(raw) === undefined) {
      errors.push(`${key} must be a boolean-like value`);
    }
  }
  return errors;
};

const collectIntegerEnvErrors = (): string[] => {
  const errors: string[] = [];
  for (const key of PRODUCTION_INTEGER_KEYS) {
    const value = getOptionalEnv(key);
    if (!value) {
      continue;
    }
    if (!Number.isInteger(parseStrictInteger(value))) {
      errors.push(`${key} must be an integer`);
    }
  }
  return errors;
};

const collectDbAndCorsRuleErrors = (): string[] => {
  const errors: string[] = [];
  const dbSynchronize = parseBooleanInput(process.env.DB_SYNCHRONIZE);
  if (dbSynchronize === true) {
    errors.push('DB_SYNCHRONIZE must be false in production');
  }

  const corsEnabled = parseBooleanInput(process.env.APP_CORS_ENABLED);
  if (corsEnabled === true && !getOptionalEnv('APP_CORS_ORIGINS')) {
    errors.push('APP_CORS_ORIGINS is required when APP_CORS_ENABLED=true in production');
  }
  const bodyLimit = getOptionalEnv('APP_BODY_LIMIT');
  if (bodyLimit && !/^\d+(\.\d+)?(kb|mb|gb)$/i.test(bodyLimit)) {
    errors.push('APP_BODY_LIMIT must match a bounded byte size like "1kb", "2mb" or "1gb"');
  }
  return errors;
};

const collectAiProviderRuleErrors = (): string[] => {
  const errors: string[] = [];
  const providerMode = getOptionalEnv('AI_PROVIDER_MODE')?.toLowerCase();
  if (providerMode && providerMode !== 'mock' && providerMode !== 'remote') {
    errors.push('AI_PROVIDER_MODE must be either mock or remote');
  }
  if (providerMode === 'remote') {
    // 远程来源三选一：完整启用的 RAG、完整 Qwen、完整 OpenAI 任一即可满足远程来源检查。
    // RAG 模式解析与 ragDiagnosisConfig 工厂一致：未设置或空白默认 remote；
    // 显式 disabled 不计入，即使残留 URL／Key。URL 与 Key 须为去首尾空白后的非空值
    //（getOptionalEnv 已做 trim）。RAG 自身的完整性（显式 remote 缺 URL／Key 等）
    // 仍由 collectRagDiagnosisRuleErrors 独立校验，不因存在其他供应商而放行。
    const ragMode = getOptionalEnv('LITHO_RAG_MODE')?.toLowerCase() || 'remote';
    const ragReady =
      ragMode === 'remote' &&
      Boolean(getOptionalEnv('LITHO_RAG_BASE_URL') && getOptionalEnv('LITHO_RAG_API_KEY'));
    const qwenReady = Boolean(getOptionalEnv('QWEN_BASE_URL') && getOptionalEnv('QWEN_API_KEY'));
    const openAiReady = Boolean(
      getOptionalEnv('OPENAI_BASE_URL') && getOptionalEnv('OPENAI_API_KEY'),
    );
    if (!ragReady && !qwenReady && !openAiReady) {
      errors.push(
        'AI_PROVIDER_MODE=remote requires at least one remote provider config: LITHO_RAG_*, QWEN_* or OPENAI_*',
      );
    }
  }
  return errors;
};

const collectFieldEncryptionRuleErrors = (): string[] => {
  const errors: string[] = [];
  const fieldEncryptionKey = getOptionalEnv('FIELD_ENCRYPTION_KEY');
  if (fieldEncryptionKey && fieldEncryptionKey.length < 16) {
    errors.push('FIELD_ENCRYPTION_KEY length must be at least 16');
  }
  const fieldEncryptionIv = getOptionalEnv('FIELD_ENCRYPTION_IV');
  if (fieldEncryptionIv && fieldEncryptionIv.length < 16) {
    errors.push('FIELD_ENCRYPTION_IV length must be at least 16');
  }
  return errors;
};

const collectRagDiagnosisRuleErrors = (): string[] => {
  const errors: string[] = [];
  const mode = getOptionalEnv('LITHO_RAG_MODE')?.toLowerCase();
  if (mode && mode !== 'disabled' && mode !== 'remote') {
    errors.push('LITHO_RAG_MODE must be either disabled or remote');
  }

  // 显式 disabled 时功能未启用：残留的 URL、密钥、超时与私网开关都不参与预检，
  // 避免无关的 API／Worker 进程因残留配置而无法启动。
  if (mode === 'disabled') {
    return errors;
  }

  const allowRaw = process.env.LITHO_RAG_ALLOW_TAILNET_HTTP;
  if (allowRaw !== undefined && parseBooleanInput(allowRaw) === undefined) {
    errors.push('LITHO_RAG_ALLOW_TAILNET_HTTP must be a boolean-like value');
  }

  const timeoutRaw = getOptionalEnv('LITHO_RAG_TIMEOUT_MS');
  if (timeoutRaw && !Number.isInteger(parseStrictInteger(timeoutRaw))) {
    errors.push('LITHO_RAG_TIMEOUT_MS must be an integer');
  }

  const baseUrl = getOptionalEnv('LITHO_RAG_BASE_URL');
  const apiKey = getOptionalEnv('LITHO_RAG_API_KEY');
  if (Boolean(baseUrl) !== Boolean(apiKey)) {
    errors.push('LITHO_RAG_BASE_URL and LITHO_RAG_API_KEY must be configured together');
  }
  if (mode === 'remote' && (!baseUrl || !apiKey)) {
    errors.push('LITHO_RAG_MODE=remote requires LITHO_RAG_BASE_URL and LITHO_RAG_API_KEY');
  }
  return errors;
};

/** jsonwebtoken 支持的时长写法（如 `8h` / `28800`）与来源写法（绝对 origin） */
const WEB_SESSION_TTL_PATTERN = /^\d+(\.\d+)?(ms|s|m|h|d|w|y)?$/i;
const WEB_SESSION_ORIGIN_PATTERN = /^https?:\/\/[^/\s]+$/i;

const splitCsvEnv = (raw: string | undefined): string[] =>
  (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

const collectWebSessionRuleErrors = (): string[] => {
  const errors: string[] = [];

  if (parseBooleanInput(process.env.WEB_SESSION_ENABLED) !== true) {
    // 关闭时不做任何额外要求：既有生产启动行为完全不变
    return errors;
  }

  const allowedOrigins = splitCsvEnv(process.env.WEB_SESSION_ALLOWED_ORIGINS);

  if (allowedOrigins.length === 0) {
    errors.push('WEB_SESSION_ENABLED=true requires WEB_SESSION_ALLOWED_ORIGINS');
  }
  if (allowedOrigins.some((origin) => !WEB_SESSION_ORIGIN_PATTERN.test(origin))) {
    errors.push(
      'WEB_SESSION_ALLOWED_ORIGINS must be absolute origins like https://app.example.com (comma separated)',
    );
  }

  const ttlRaw = getOptionalEnv('WEB_SESSION_ACCESS_TOKEN_TTL');
  if (ttlRaw && !WEB_SESSION_TTL_PATTERN.test(ttlRaw)) {
    errors.push('WEB_SESSION_ACCESS_TOKEN_TTL must be a duration like 8h or 28800');
  }

  // 生产启用 Cookie 必须是 Secure（本地 http 才允许关闭，且必须显式声明）
  if (parseBooleanInput(process.env.WEB_SESSION_COOKIE_SECURE) !== true) {
    errors.push(
      'WEB_SESSION_COOKIE_SECURE must be true in production when WEB_SESSION_ENABLED=true',
    );
  }

  return errors;
};

const collectProductionRuleErrors = (): string[] => {
  return [
    ...collectDbAndCorsRuleErrors(),
    ...collectAiProviderRuleErrors(),
    ...collectFieldEncryptionRuleErrors(),
    ...collectRagDiagnosisRuleErrors(),
    ...collectWebSessionRuleErrors(),
  ];
};

const collectProductionEnvFreezeErrors = (): string[] => {
  return [
    ...collectRequiredEnvErrors(),
    ...collectBooleanEnvErrors(),
    ...collectIntegerEnvErrors(),
    ...collectProductionRuleErrors(),
  ];
};

const assertProductionEnvFreeze = (): void => {
  if (!isProductionEnv()) {
    return;
  }

  const errors = collectProductionEnvFreezeErrors();

  if (errors.length > 0) {
    throw new Error(`Production env freeze validation failed:\n- ${errors.join('\n- ')}`);
  }
};

assertProductionEnvFreeze();

/**
 * 生成 GraphQL 配置
 */
const graphqlConfig = () => {
  const isProduction = isProductionEnv();
  const sandboxEnabled = parseBooleanInput(process.env.GRAPHQL_SANDBOX_ENABLED) ?? !isProduction;
  const introspectionEnabled =
    parseBooleanInput(process.env.GRAPHQL_INTROSPECTION_ENABLED) ?? !isProduction;

  return {
    graphql: {
      schemaDestination: 'src/schema.graphql',
      introspection: introspectionEnabled,
      playground: sandboxEnabled,
      sortSchema: true,
      subscriptions: {
        // graphql-ws 是 Apollo 要求的关键字，不能改名
        // eslint-disable-next-line @typescript-eslint/naming-convention
        'graphql-ws': true,
      },
    },
  };
};

/**
 * 生成 Server 配置
 */
const serverConfig: ConfigFactory = () => ({
  server: {
    host: process.env.APP_HOST || '127.0.0.1',
    port: getIntEnvWithDefault('APP_PORT', 3000),
    /** JSON/表单请求体上限（默认 2mb）：任务 06 合法长文/多步骤表单所需；超限 413 */
    bodyLimit: process.env.APP_BODY_LIMIT || '2mb',
    cors: {
      enabled: getBooleanEnvWithDefault('APP_CORS_ENABLED', true),
      origins: process.env.APP_CORS_ORIGINS || '',
      credentials: getBooleanEnvWithDefault('APP_CORS_CREDENTIALS', true),
    },
  },
});

/**
 * 生成日志配置
 */
const buildCustomPropsFor4xx = (
  req: IncomingMessage,
  res: ServerResponse,
): Record<string, unknown> => {
  const statusCode = res.statusCode ?? 0;
  if (statusCode >= 400 && statusCode < 500) {
    const forwardedRaw = req.headers?.['x-forwarded-for'];
    const xForwardedFor = Array.isArray(forwardedRaw) ? forwardedRaw.join(',') : forwardedRaw;
    const userAgentRaw = req.headers?.['user-agent'];
    const userAgent = Array.isArray(userAgentRaw) ? userAgentRaw.join(',') : userAgentRaw;

    const remoteAddress = req.socket?.remoteAddress ?? null;
    const method = req.method ?? null;
    const url = req.url ?? null;
    const originalUrl = (req as unknown as { originalUrl?: string }).originalUrl ?? url;

    return {
      remoteAddress,
      xForwardedFor: xForwardedFor ?? null,
      method,
      url,
      originalUrl,
      userAgent: userAgent ?? null,
    };
  }
  return {};
};

const buildCustomLogLevel = () => {
  return (req: IncomingMessage, res: ServerResponse, err?: Error) => {
    // 忽略 favicon 请求
    if (req.url === '/favicon.ico') return 'silent';

    // 正常的日志记录逻辑
    if (res.statusCode >= 500 || err) return 'error';
    if (res.statusCode >= 400) return 'warn';
    if (res.statusCode > 200) return 'warn';

    // 只记录你允许的 /graphql POST 相关 200 状态日志
    if (res.statusCode === 200 && req.method === 'POST' && req.url === '/graphql') {
      return 'info'; // 正常记录
    }

    // 默认阻止 /graphql GET 相关的 200 状态日志，但保留次分支用于将来开放特殊情况
    if (res.statusCode === 200 && req.method === 'GET' && req.url === '/graphql') {
      return 'silent'; // 屏蔽
    }
    return 'silent';
  };
};

const buildLoggerTransport = (input: { readonly isDev: boolean; readonly logPath: string }) => {
  if (input.isDev) {
    return {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:dd HH:MM:ss',
        messageFormat: '{time} - [{context}] {method} {url} {statusCode} - {msg}',
        ignore: 'hostname,pid,req,context',
        // 简洁输出, 完全屏蔽上下文的输出
        // hideObject: true,
      },
    };
  }
  return {
    targets: [
      {
        target: 'pino/file',
        options: {
          destination: `${input.logPath}/app.log`,
          mkdir: true,
        },
        level: 'info',
      },
      {
        target: 'pino/file',
        options: {
          destination: `${input.logPath}/error.log`,
          mkdir: true,
        },
        level: 'error',
      },
    ],
  };
};

const loggerConfig: ConfigFactory = () => {
  const isDev = process.env.NODE_ENV !== 'production';
  const logPath = isDev ? './logs' : '/var/log/backend';
  const level = process.env.LOG_LEVEL ?? (isDev ? 'debug' : 'info');
  const includeRequestMeta = isDev ? true : process.env.LOG_INCLUDE_REQUEST_META === 'true';

  return {
    logger: {
      level,
      // 浏览器会话启用后，Cookie / Set-Cookie 都属于凭据载体：与 Authorization 同等脱敏，
      // 避免令牌片段经访问日志落盘
      redactFields: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
      ],
      file: {
        enabled: !isDev,
        path: logPath,
      },
      // 不自动展开 req/res，但允许你手动 logger.debug({ req, res }, ...)
      customProps: includeRequestMeta ? buildCustomPropsFor4xx : undefined,
      // 自定义日志级别函数
      customLogLevel: buildCustomLogLevel(),
      // 动态生成 transport 配置
      transport: buildLoggerTransport({ isDev, logPath }),
    },
  };
};

const redisConfig: ConfigFactory = () => {
  const passwordRaw = process.env.REDIS_PASSWORD;
  const password = passwordRaw && passwordRaw.trim().length > 0 ? passwordRaw : undefined;
  return {
    redis: {
      host: getRequiredEnv('REDIS_HOST'),
      port: getRequiredIntEnv('REDIS_PORT'),
      db: getRequiredIntEnv('REDIS_DB'),
      password,
      tls: process.env.REDIS_TLS === 'true',
    },
  };
};

const bullmqConfig: ConfigFactory = () => ({
  bullmq: {
    prefix: process.env.BULLMQ_PREFIX || 'bullmq',
  },
});

const qmWorkerEntryConfig: ConfigFactory = () => ({
  qmWorkerEntry: {
    ai: {
      enabled: parseBooleanInput(process.env.AI_QUEUE_DEBUG_ENABLED) ?? false,
    },
    email: {
      enabled: parseBooleanInput(process.env.EMAIL_QUEUE_DEBUG_ENABLED) ?? false,
    },
  },
});

const parseCsvEnv = (key: string): readonly string[] => {
  return (process.env[key] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
};

const capabilityRuntimeConfig: ConfigFactory = () => ({
  capabilityRuntime: {
    disabledIds: parseCsvEnv('CAPABILITY_DISABLED_IDS'),
  },
});

const aiWorkerConfig: ConfigFactory = () => ({
  aiWorker: {
    providerMode: process.env.AI_PROVIDER_MODE || 'mock',
    qwen: {
      baseUrl: process.env.QWEN_BASE_URL || '',
      apiKey: process.env.QWEN_API_KEY || '',
      generateTimeoutMs: getIntEnvWithDefault('QWEN_GENERATE_TIMEOUT_MS', 30000),
    },
    openai: {
      baseUrl: process.env.OPENAI_BASE_URL || '',
      apiKey: process.env.OPENAI_API_KEY || '',
      generateTimeoutMs: getIntEnvWithDefault('OPENAI_GENERATE_TIMEOUT_MS', 30000),
    },
  },
});

/**
 * 生成 RAG 公共诊断客户端配置。
 *
 * 三种模式：
 * - 显式 `disabled`：跳过 RAG 专属配置检查与参数解析；合法诊断请求由客户端按
 *   `CONFIG_ERROR` 失败关闭且零出站，残留的 URL／密钥／超时／开关均被忽略。
 * - 未设置：保留 `remote` 默认；生产允许 URL 与密钥都不设，但只配一项会在预检失败。
 * - 显式 `remote`：要求 `LITHO_RAG_BASE_URL` 与 `LITHO_RAG_API_KEY` 同时齐全。
 *
 * 其余运行期不可用的配置继续由客户端在 `diagnose` 时按 `CONFIG_ERROR` 失败关闭，
 * 不在启动期抛错，保证无 RAG 密钥的进程仍可启用原有功能。
 */
const ragDiagnosisConfig: ConfigFactory = () => {
  const mode = process.env.LITHO_RAG_MODE?.trim().toLowerCase() || 'remote';

  // 显式 disabled 时不解析 RAG 专属参数：残留的非法超时或布尔值不得阻断启动。
  if (mode === 'disabled') {
    return {
      ragDiagnosis: {
        mode,
        baseUrl: '',
        apiKey: '',
        allowInsecureHttp: false,
        timeoutMs: 30000,
      },
    };
  }

  return {
    ragDiagnosis: {
      mode,
      baseUrl: getOptionalEnv('LITHO_RAG_BASE_URL') ?? '',
      apiKey: getOptionalEnv('LITHO_RAG_API_KEY') ?? '',
      allowInsecureHttp: getBooleanEnvWithDefault('LITHO_RAG_ALLOW_TAILNET_HTTP', false),
      timeoutMs: getIntEnvWithDefault('LITHO_RAG_TIMEOUT_MS', 30000),
    },
  };
};

/**
 * 任务05 对话链路配置：
 * - `model` / `provider`：派发时写入工作流上下文的模型快照（未配置则由 provider 注册表决定）；
 * - `visualizationTtlSeconds`：图形临时通道有效期（默认 30 分钟，属建议值，待 03/负责人确认）。
 */
const aiConversationConfig: ConfigFactory = () => ({
  aiConversation: {
    animationPilotEnabled: process.env.AI_CONVERSATION_ANIMATION_PILOT_ENABLED === 'true',
    protocolVersion: process.env.AI_CONVERSATION_PROTOCOL_VERSION === '2' ? 2 : 1,
    model: getOptionalEnv('AI_CONVERSATION_MODEL') ?? 'qwen-plus',
    provider: getOptionalEnv('AI_CONVERSATION_PROVIDER') ?? null,
    visualizationTtlSeconds: getIntEnvWithDefault(
      'AI_CONVERSATION_VISUALIZATION_TTL_SECONDS',
      1800,
    ),
    export: {
      /** PDF 中文字体文件路径（CJK 字体为运行时资源，不入库；缺失时导出按设计失败关闭） */
      pdfFontPath:
        getOptionalEnv('AI_CONVERSATION_EXPORT_PDF_FONT_PATH') ??
        'var/fonts/NotoSansSC-Regular.otf',
      /** 受控原始 JSON 的技术授权凭据；未配置时受控 JSON 一律拒绝（安全默认） */
      rawJsonAuthorization: getOptionalEnv('AI_CONVERSATION_EXPORT_RAW_JSON_AUTHORIZATION') ?? '',
    },
  },
});

const emailDeliveryConfig: ConfigFactory = () => ({
  emailDelivery: {
    sendAsUser: getOptionalEnv('EMAIL_SEND_AS_USER'),
    sendmailPath: getOptionalEnv('EMAIL_SENDMAIL_PATH') ?? '/usr/sbin/sendmail',
  },
});

/** 维修报告导出 PDF 的默认 CJK 字体候选（路径 + TTC 内 face 名；可用环境变量覆盖） */
const DOCUMENT_EXPORT_DEFAULT_PDF_FONT_CANDIDATES: ReadonlyArray<{
  path: string;
  face?: string;
}> = [
  {
    path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    face: 'NotoSansCJKsc-Regular',
  },
  { path: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc' },
  { path: '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf' },
];

/**
 * 维修报告导出配置（必须注册到 ConfigModule.load，否则渲染器读不到字体配置）。
 * 导出本工厂仅用于注册与读取路径的定向测试。
 */
export const documentExportConfig: ConfigFactory = () => ({
  documentExport: {
    // 显式指定的 PDF CJK 字体文件路径；留空时按候选顺序自动探测
    pdfFontPath: getOptionalEnv('DOCUMENT_EXPORT_PDF_FONT_PATH') ?? '',
    // TTC 字体集内的 face 名（仅字体文件为集合时需要）
    pdfFontFace: getOptionalEnv('DOCUMENT_EXPORT_PDF_FONT_FACE') ?? '',
    pdfFontCandidates: DOCUMENT_EXPORT_DEFAULT_PDF_FONT_CANDIDATES,
  },
});

/** 历史维修记录文件存储默认 MIME 白名单（扩展名同源，见 file-storage 契约） */
const REFERENCE_DOCUMENT_DEFAULT_MIME_TYPES: readonly string[] = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'image/png',
  'image/jpeg',
  'text/plain',
  'text/markdown',
  'text/csv',
];

/** 生成历史维修记录文件存储配置（上传目录/大小上限/MIME 白名单，未配置时用安全缺省） */
const referenceDocumentStorageConfig: ConfigFactory = () => ({
  referenceDocumentStorage: {
    // 相对路径相对 backend 运行目录解析；不得指向 Git 仓库内未忽略目录（见 env/.env.example 注释）
    dir: getOptionalEnv('REFERENCE_DOCUMENT_STORAGE_DIR') ?? 'var/reference-documents',
    uploadMaxBytes: getIntEnvWithDefault('REFERENCE_DOCUMENT_UPLOAD_MAX_BYTES', 20 * 1024 * 1024),
    allowedMimeTypes: (() => {
      const parsed = parseCsvEnv('REFERENCE_DOCUMENT_ALLOWED_MIME_TYPES');

      return parsed.length > 0 ? parsed : REFERENCE_DOCUMENT_DEFAULT_MIME_TYPES;
    })(),
  },
});

/**
 * 生成本地运行数据配置（任务 09）。
 *
 * - `backupStorageDir`：备份包目录，必须与业务原件目录（`referenceDocumentStorage.dir`）
 *   物理分离，避免 R074-03 的受保护清理误伤业务原件；
 * - 保护密钥只记录"是否已配置"与密钥标识，**不在任何日志/接口中回显密钥本身**；
 * - 缺失保护密钥不阻断服务启动：S3 的封包用例按失败关闭处理（不产出可用包），
 *   而不是把硬编码密钥变成可用凭据。
 */
const localRuntimeConfig: ConfigFactory = () => ({
  localRuntime: {
    backupStorageDir: getOptionalEnv('LOCAL_BACKUP_STORAGE_DIR') ?? 'var/local-backups',
    // S3.1 云备份服务接入（地址 + 凭据 + 超时）：缺失即"云服务未接入"，不伪造成功
    cloudBackupBaseUrl: getOptionalEnv('LOCAL_BACKUP_CLOUD_BASE_URL') ?? null,
    cloudBackupCredential: getOptionalEnv('LOCAL_BACKUP_CLOUD_CREDENTIAL') ?? null,
    cloudBackupTimeoutMs: getIntEnvWithDefault(
      'LOCAL_BACKUP_CLOUD_TIMEOUT_MS',
      DEFAULT_LOCAL_BACKUP_CLOUD_TIMEOUT_MS,
    ),
    // 上传大小上限（单文件 128 MiB／整包 512 MiB）：超限在读字节之前失败关闭
    // 默认值取自 `local-backup-cloud.config.ts`（单一来源，与装配模块同口径）
    cloudBackupMaxUploadFileBytes: getIntEnvWithDefault(
      'LOCAL_BACKUP_CLOUD_MAX_UPLOAD_FILE_BYTES',
      DEFAULT_LOCAL_BACKUP_CLOUD_MAX_UPLOAD_FILE_BYTES,
    ),
    cloudBackupMaxUploadPackageBytes: getIntEnvWithDefault(
      'LOCAL_BACKUP_CLOUD_MAX_UPLOAD_PACKAGE_BYTES',
      DEFAULT_LOCAL_BACKUP_CLOUD_MAX_UPLOAD_PACKAGE_BYTES,
    ),
    // 云端**业务同步**入口（与云备份分开的地址与凭据：两种用途互不充数）
    businessSyncBaseUrl: getOptionalEnv('BUSINESS_SYNC_CLOUD_BASE_URL') ?? null,
    businessSyncCredential: getOptionalEnv('BUSINESS_SYNC_CLOUD_CREDENTIAL') ?? null,
    businessSyncTimeoutMs: getIntEnvWithDefault('BUSINESS_SYNC_CLOUD_TIMEOUT_MS', 30_000),
    protectionKeyConfigured: Boolean(getOptionalEnv('LOCAL_BACKUP_PROTECTION_KEY')),
    protectionKeyId: getOptionalEnv('LOCAL_BACKUP_PROTECTION_KEY_ID') ?? null,
    // S3.1 受保护封包实际消费密钥值（D-7）；不进日志、不经 API 返回、不落包
    protectionKey: getOptionalEnv('LOCAL_BACKUP_PROTECTION_KEY') ?? null,
  },
});

/**
 * 生成 JWT 配置
 */
const jwtConfig = registerAs('jwt', () => ({
  // 用于签名 JWT 的密钥（建议走环境变量管理）
  secret: getRequiredEnv('JWT_SECRET'),

  // Access Token 有效期
  expiresIn: process.env.JWT_EXPIRES_IN || '2h',

  // Refresh Token 有效期（如果实现刷新机制）
  refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',

  // 是否启用 JWT 的加密算法和算法选项（可选）
  algorithm: process.env.JWT_ALGORITHM || 'HS256',

  // 是否允许自动刷新（自定义业务用）
  enableRefresh: process.env.JWT_ENABLE_REFRESH === 'true',

  // 允许的 issuer、audience 等（更严格控制）
  issuer: process.env.JWT_ISSUER || 'ssts-local',
  audience: process.env.JWT_AUDIENCE || 'DESKTOP,SSTSTEST,SSTSWEB,SSTSWEAPP,SJWEB,SJWEAPP',
}));

/**
 * 生成管理员默认密码重置配置（任务 08.4）
 *
 * 缺失时**不提供默认值**：重置用例在运行期以 `ADMIN_USER_DEFAULT_PASSWORD_NOT_CONFIGURED`
 * 拒绝，避免把硬编码弱口令变成可用凭据。本键同时不进入生产必填清单——它只影响单个
 * 管理动作，缺失时按失败关闭处理即可，不应阻断整个服务启动。
 */
const adminAccountResetConfig: ConfigFactory = () => ({
  adminAccountReset: {
    defaultPassword: getOptionalEnv('ADMIN_DEFAULT_RESET_PASSWORD'),
  },
});

/**
 * 生成浏览器会话（网页登录保持）配置。
 *
 * 语义边界：
 * - `enabled=false`（默认）：三个 REST 端点不存在，登录/鉴权行为与改造前完全一致，
 *   不要求任何新增配置，不影响既有生产启动；
 * - `enabled=true`：必须显式配置可信来源；生产必须 `WEB_SESSION_COOKIE_SECURE=true`；
 *   配置不匹配时启动即失败，**不静默回退**（避免线上同时存在两套凭据判断）；
 * - `accessTokenTtl` 为空表示「网页登录沿用全局 `JWT_EXPIRES_IN`」，绝不改全局值；
 *   8 小时只能由部署侧显式配置，不是代码默认值。
 */
const webSessionConfig: ConfigFactory = () => {
  const enabled = parseBooleanInput(process.env.WEB_SESSION_ENABLED) ?? false;
  const accessTokenTtl = getOptionalEnv('WEB_SESSION_ACCESS_TOKEN_TTL');
  const allowedOrigins = splitCsvEnv(process.env.WEB_SESSION_ALLOWED_ORIGINS);
  const cookieSecure =
    parseBooleanInput(process.env.WEB_SESSION_COOKIE_SECURE) ?? isProductionEnv();

  if (!enabled) {
    return {
      webSession: {
        enabled: false,
        accessTokenTtl: undefined,
        cookieSecure,
        allowedOrigins,
      },
    };
  }

  const errors: string[] = [];

  if (allowedOrigins.length === 0) {
    errors.push('WEB_SESSION_ALLOWED_ORIGINS is required when WEB_SESSION_ENABLED=true');
  }
  if (allowedOrigins.some((origin) => !WEB_SESSION_ORIGIN_PATTERN.test(origin))) {
    errors.push(
      'WEB_SESSION_ALLOWED_ORIGINS must contain absolute origins (https://app.example.com)',
    );
  }
  if (accessTokenTtl && !WEB_SESSION_TTL_PATTERN.test(accessTokenTtl)) {
    errors.push('WEB_SESSION_ACCESS_TOKEN_TTL must be a duration like 8h or 28800');
  }
  if (isProductionEnv() && cookieSecure !== true) {
    errors.push('WEB_SESSION_COOKIE_SECURE must be true in production');
  }

  if (errors.length > 0) {
    throw new Error(`Web session config validation failed:\n- ${errors.join('\n- ')}`);
  }

  return {
    webSession: {
      enabled: true,
      accessTokenTtl,
      cookieSecure,
      allowedOrigins,
    },
  };
};

/**
 * 生成分页配置
 */
const paginationConfig = () => ({
  pagination: {
    hmacSecret: getRequiredEnv('PAGINATION_HMAC_SECRET'),
  },
});

/**
 * ConfigModule 注册的配置工厂清单。
 * 导出该清单用于「配置确实注册、渲染器确实能读到」的定向测试；
 * 新增配置必须加在此处，否则运行时读不到（不要只定义不注册）。
 */
export const APP_CONFIG_FACTORIES: readonly ConfigFactory[] = [
  graphqlConfig,
  serverConfig,
  loggerConfig,
  databaseConfig,
  redisConfig,
  bullmqConfig,
  qmWorkerEntryConfig,
  capabilityRuntimeConfig,
  aiWorkerConfig,
  ragDiagnosisConfig,
  aiConversationConfig,
  emailDeliveryConfig,
  referenceDocumentStorageConfig,
  localRuntimeConfig,
  adminAccountResetConfig,
  documentExportConfig,
  jwtConfig,
  webSessionConfig,
  paginationConfig,
];

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true, // 使 ConfigService 全局可用（无需再次 import）
      envFilePath: isProductionEnv()
        ? ['env/.env.production']
        : [`env/.env.${process.env.NODE_ENV || 'development'}`, 'env/.env.development'],
      load: [...APP_CONFIG_FACTORIES],
    }),
  ],
})
export class AppConfigModule {}
