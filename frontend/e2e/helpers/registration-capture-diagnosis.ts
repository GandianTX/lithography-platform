// e2e/helpers/registration-capture-diagnosis.ts
//
// 注册提交结论的分类与收尾诊断（第三轮 P2）。
//
// 这里刻意不依赖台账 / 数据库 / Playwright 运行时：分类与诊断是纯函数，
// 既能在 afterAll 里安全使用，也能被单测直接覆盖（无需重启浏览器或连库）。

/**
 * 注册提交的四种结论：
 * - captured：已取得真实账号 ID 且关联核验通过，台账已闭合；
 * - rejected：响应只给出「已证实本次未写入」的业务拒绝（重复账号），本次未新增账号；
 * - unverified：已取得账号 ID 但关联核验失败，台账未闭合；
 * - unknown：可能已提交但缺可核验结论（普通执行错误 / 错误与账号 ID 并存 / 缺明确业务码 /
 *   超时 / 响应体不可读 / 页面关闭）。
 *
 * Issue #10 S1：只有业务细码 `extensions.errorCode ===
 * ACCOUNT_REGISTRATION_ACCOUNT_EXISTS` 且没有冲突数据时才能判 rejected。不得按文案、
 * HTTP 状态或 `extensions.code` 大类推断。rejected 只表示「本次请求未提交写入」，
 * **不表示**「库里不存在这个账号」——重复账号场景下既有行仍然存在，必须保留。
 */
export type RegistrationCaptureOutcome =
  | { readonly kind: 'captured'; readonly accountId: number }
  | { readonly kind: 'rejected'; readonly detail: string }
  | { readonly kind: 'unverified'; readonly accountId: number; readonly detail: string }
  | { readonly kind: 'unknown'; readonly detail: string };

export type RegistrationResponseReading =
  | { readonly kind: 'account'; readonly accountId: number }
  | { readonly kind: 'rejected'; readonly detail: string }
  | { readonly kind: 'unknown'; readonly detail: string };

/**
 * Web 注册「重复账号」的 GraphQL 业务细码（仅用于离线 / 隔离 E2E 诊断）。
 *
 * 取值对齐后端 DomainError：`ACCOUNT_ERROR.REGISTRATION_ACCOUNT_EXISTS =
 * 'ACCOUNT_REGISTRATION_ACCOUNT_EXISTS'`（backend/src/core/common/errors/domain-error.ts）。
 * 按 GraphQL 错误契约，`extensions.errorCode` 属业务细码、生产可能隐藏，因此这里只作为
 * 「已证实本次未写入」的测试证据，生产前端不得依赖它做分支。
 */
export const REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE = 'ACCOUNT_REGISTRATION_ACCOUNT_EXISTS';

/** 诊断文本里附带的响应片段做长度截断，避免把整段 API 正文写进报告 */
const truncate = (text: string, limit = 300): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

/** 单条错误的可外发线索：只取白名单字段，不带响应正文 / 请求体 / 令牌 */
interface RegistrationResponseErrorClue {
  readonly code: string | null;
  readonly errorCode: string | null;
  readonly message: string | null;
}

const readErrorClueText = (value: unknown, limit = 120): string | null =>
  typeof value === 'string' && value.length > 0 ? truncate(value, limit) : null;

function readRegistrationResponseErrorClues(
  errors: readonly unknown[],
): RegistrationResponseErrorClue[] {
  return errors.map((entry) => {
    const error = (entry ?? null) as {
      extensions?: { code?: unknown; errorCode?: unknown } | null;
      message?: unknown;
    } | null;

    return {
      code: readErrorClueText(error?.extensions?.code, 64),
      errorCode: readErrorClueText(error?.extensions?.errorCode, 64),
      message: readErrorClueText(error?.message),
    };
  });
}

/** 把错误线索拼成一行诊断文本（仅白名单字段，可回溯原始错误） */
function describeRegistrationResponseErrors(
  clues: readonly RegistrationResponseErrorClue[],
): string {
  return clues
    .map((clue, index) =>
      [
        `#${index + 1}`,
        clue.message === null ? null : `message=${JSON.stringify(clue.message)}`,
        clue.code === null ? null : `code=${clue.code}`,
        clue.errorCode === null ? null : `errorCode=${clue.errorCode}`,
      ]
        .filter((part): part is string => part !== null)
        .join(' '),
    )
    .join('；');
}

/** 全部错误都携带重复账号业务细码，才算「已证实的本次未写入拒绝」 */
function isDuplicateAccountRejection(clues: readonly RegistrationResponseErrorClue[]): boolean {
  return (
    clues.length > 0 &&
    clues.every((clue) => clue.errorCode === REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE)
  );
}

/**
 * 只看响应体判断提交结论（纯函数）：
 * - 无 `errors` 且 `data.registerWeb.accountId` 为正整数 → 已取得账号 ID；
 * - `errors` 与有效账号 ID 并存 → 冲突数据，按待确认处理（ID 只作只读线索，不入台账）；
 * - 全部 `errors` 都带重复账号业务细码 → 明确拒绝（本次未新增账号）；
 * - 其余 `errors`（普通执行错误 / 缺细码 / 混合）→ 提交结果待确认；
 * - 既无 `errors` 也无有效账号 ID → 可能已提交但缺可核验响应。
 */
export function readRegistrationAccountFromResponse(body: unknown): RegistrationResponseReading {
  const record = (body ?? {}) as {
    data?: { registerWeb?: { accountId?: unknown } | null } | null;
    errors?: unknown;
  };

  const rawAccountId = record.data?.registerWeb?.accountId;
  const accountId =
    typeof rawAccountId === 'number' && Number.isSafeInteger(rawAccountId) && rawAccountId > 0
      ? rawAccountId
      : null;

  const errors = Array.isArray(record.errors) ? record.errors : [];

  if (errors.length === 0) {
    if (accountId !== null) {
      return { accountId, kind: 'account' };
    }

    return {
      detail: truncate('响应缺少有效账号 ID（既无 GraphQL errors，也没有可核验的账号 ID）'),
      kind: 'unknown',
    };
  }

  const clues = readRegistrationResponseErrorClues(errors);
  const described = describeRegistrationResponseErrors(clues);

  // 错误与账号 ID 同时出现：数据与错误互相矛盾，不能据此声称未写入，也不能据此入账。
  if (accountId !== null) {
    return {
      detail: truncate(
        `响应同时包含账号 ID ${accountId} 与 GraphQL errors，按提交结果待确认处理：${described}`,
      ),
      kind: 'unknown',
    };
  }

  if (isDuplicateAccountRejection(clues)) {
    return {
      detail: truncate(`该登录邮箱或登录名已被注册（本次未新增账号）：${described}`),
      kind: 'rejected',
    };
  }

  return {
    detail: truncate(`GraphQL errors 未能证明本次未写入，按提交结果待确认处理：${described}`),
    kind: 'unknown',
  };
}

/**
 * 收尾诊断：captured 无话可说（返回 null），其余三种都必须显式出现在收尾报告里。
 * 未知资源只登记，不据业务名称推导删除。
 */
export function describeCaptureDiagnosis(
  capture: { readonly outcome: RegistrationCaptureOutcome | null } | null,
  context: { readonly loginEmail: string },
): string | null {
  const outcome = capture?.outcome ?? null;
  if (outcome === null) {
    return null;
  }

  switch (outcome.kind) {
    case 'captured':
      return null;
    case 'rejected':
      // 只声明「本次未新增」，不声明「库里没有」：重复账号的既有行必须保留，也不得按邮箱推导删除。
      return `注册提交被明确拒绝（本次未新增账号；库中可能已有同邮箱或同登录名的既有账号，保留原有行、不做删除）：${outcome.detail}；本轮关联信息：loginEmail=${context.loginEmail}`;
    case 'unverified':
      return `已取得账号 ID ${outcome.accountId} 但关联核验失败，台账未闭合：${outcome.detail}；本轮关联信息：loginEmail=${context.loginEmail}、accountId=${outcome.accountId}`;
    case 'unknown':
      // 普通执行错误 / 错误与账号 ID 并存 / 缺业务细码 / 响应缺失一律落到这里：
      // 只保留原错误与只读线索，既不声称未写入，也不把账号登记为可删除资源。
      return `提交结果待确认（可能已提交，或响应中的错误无法证明本次未写入）：${outcome.detail}；本轮关联信息：loginEmail=${context.loginEmail}；仅做只读核查，不按业务名称推导删除`;
  }
}

/** 只读核查用的登录邮箱白名单：合成邮箱由用例生成，禁止任何拼接注入 */
const PROBE_EMAIL_PATTERN = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,64}\.[A-Za-z]{2,10}$/;

/**
 * 待确认提交的只读核查 SQL（禁止 DELETE / UPDATE）：
 * 以本轮合成登录邮箱这一可追溯事实查账号及其直接关联行，让接手人看到
 * 「可能已提交」的实际 ID。不得据公司名称或前缀推导删除。
 */
export function buildRegistrationAttemptProbeSql(loginEmail: string): string {
  if (!PROBE_EMAIL_PATTERN.test(loginEmail)) {
    throw new Error(`待确认核查只接受合成登录邮箱，拒绝拼接：${JSON.stringify(loginEmail)}`);
  }

  const accountIds = `(SELECT id FROM base_user_account WHERE login_email = '${loginEmail}')`;
  const organizationIds = `(SELECT organization_id FROM organization_membership WHERE account_id IN ${accountIds})`;

  return [
    `SELECT 'account', id, login_email FROM base_user_account WHERE login_email = '${loginEmail}'`,
    `SELECT 'user_info', id, account_id, customer_organization_id FROM base_user_info WHERE account_id IN ${accountIds}`,
    `SELECT 'membership', id, account_id, organization_id FROM organization_membership WHERE account_id IN ${accountIds}`,
    `SELECT 'organization', id, name, is_managed_company FROM organization WHERE id IN ${organizationIds}`,
  ].join('; ');
}
