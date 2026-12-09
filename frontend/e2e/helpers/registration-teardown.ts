// e2e/helpers/registration-teardown.ts
//
// 注册 Playwright 用例的收尾编排（Issue #10 S2）。
//
// 背景：修复前 afterAll 里「待确认提交的只读核查」与残留计数是裸调用，任何一次
// mysql 读失败都会让后面的台账清理、哨兵核验与哨兵回收整段跳过——已登记资源留在
// 库里，报告里也看不到原本的失败原因。
//
// 现在的口径：
// - 只读核查 / 台账清理 / 哨兵核验 / 哨兵回收 / 残留核对各自是**有名称的独立步骤**，
//   任一步抛错都不短路后续步骤（复用 real-backend 的 runTeardownSteps）；
// - 原 UI/接口失败、提交结论诊断、核查结果与各步骤失败出现在同一份报告里，互不覆盖
//   （复用 real-backend 的 throwPrimaryAndTeardown）；
// - 只读核查失败只记「未完成」，不给出任何数值，也不允许据此声称零残留；
// - 核查查到的未知账号只进报告：不入台账、不删除、不重发注册请求；
// - 删除范围仍由 registration-round-cleanup 的既有门禁决定，本文件不产生任何写入。

import {
  mysqlQuery,
  runTeardownSteps,
  type TeardownStep,
  throwPrimaryAndTeardown,
} from './real-backend';
import {
  buildRegistrationAttemptProbeSql,
  describeCaptureDiagnosis,
  type RegistrationCaptureOutcome,
} from './registration-capture-diagnosis';

/**
 * S4 窄注入开关：只让「待确认提交只读核查」抛错，台账清理 / 哨兵核验 / 哨兵回收
 * 仍走真实依赖。默认不存在，只由隔离验收显式设置。
 */
export const REGISTRATION_PROBE_FAULT_ENV = 'E2E_REG_NM_PROBE_FAULT';

/** 只读核查的查询实现：入参是合成登录邮箱，返回 mysql -N -B 的制表符输出 */
export type RegistrationProbeQuery = (loginEmail: string) => string;

/**
 * 核查状态：
 * - not-run：本轮提交结论不需要核查（例如正常成功、明确拒绝）；
 * - completed：核查已执行并得到可核验结果（可能为「未查到账号行」）；
 * - incomplete：核查抛错或结果结构不符——只能记「未完成」，不得当零残留。
 */
export type RegistrationProbeStatus = 'not-run' | 'completed' | 'incomplete';

export interface RegistrationProbeState {
  readonly status: RegistrationProbeStatus;
  /** 仅 completed 时有值：核查命中的账号 ID（只用于报告与对账，永不入台账） */
  readonly accountIds: readonly number[];
  readonly detail: string;
}

export interface RegistrationAttemptProbe {
  readonly step: TeardownStep;
  readonly state: () => RegistrationProbeState;
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const parseProbeRows = (output: string): string[][] =>
  output
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => line.trimEnd().split('\t'));

const toPositiveAccountId = (value: string | undefined): number | null => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

/**
 * 待确认提交的只读核查步骤。
 *
 * 只接受合成登录邮箱（SQL 由 registration-capture-diagnosis 生成，仅 SELECT）；
 * 失败时把状态记为 incomplete 并上抛，由收尾汇总继续执行后续步骤。
 */
export function createRegistrationAttemptProbe(options: {
  readonly enabled: boolean;
  readonly loginEmail: string;
  /** 注入点：S4 经 env 开关或直接传入替身；缺省走真实 mysql 只读查询 */
  readonly runQuery?: RegistrationProbeQuery;
}): RegistrationAttemptProbe {
  let state: RegistrationProbeState = {
    accountIds: [],
    detail: '本轮提交结论不需要待确认核查',
    status: 'not-run',
  };

  const step: TeardownStep = {
    label: '待确认提交只读核查（只读，不删除）',
    run: () => {
      if (!options.enabled) {
        return;
      }

      const runQuery =
        options.runQuery ??
        ((loginEmail: string) => mysqlQuery(buildRegistrationAttemptProbeSql(loginEmail)));

      let output: string;
      try {
        output = runQuery(options.loginEmail).trim();
      } catch (error) {
        state = { accountIds: [], detail: describeError(error), status: 'incomplete' };
        throw new Error(`待确认提交只读核查未完成：${describeError(error)}`, { cause: error });
      }

      const rows = parseProbeRows(output);
      const firstTable = rows[0]?.[0];

      // 结果集顺序是核查 SQL 的口径之一：首行不是 account 说明查询/口径漂移，
      // 此时任何数字都不可信，只能记未完成。
      if (firstTable !== undefined && firstTable !== 'account') {
        const detail = `核查结果首行不是账号行：${JSON.stringify(rows[0])}`;
        state = { accountIds: [], detail, status: 'incomplete' };
        throw new Error(`待确认提交只读核查结果结构不符（${detail}），未完成`);
      }

      const accountIds = rows
        .filter((row) => row[0] === 'account')
        .map((row) => toPositiveAccountId(row[1]))
        .filter((id): id is number => id !== null);

      state = {
        accountIds,
        detail: rows.length === 0 ? '该登录邮箱未查到账号行' : output.replace(/\n/g, ' | '),
        status: 'completed',
      };
    },
  };

  return { state: () => state, step };
}

/**
 * S4 注入入口：显式设置 `E2E_REG_NM_PROBE_FAULT=1` 时返回一个必定抛错的核查实现。
 *
 * 只替换只读核查本身，台账清理 / 哨兵核验 / 回收仍使用真实依赖，便于验证
 * 「核查失败不关闭清理」。
 */
export function resolveRegistrationProbeQuery(): RegistrationProbeQuery | undefined {
  if ((process.env[REGISTRATION_PROBE_FAULT_ENV] ?? '').trim() !== '1') {
    return undefined;
  }

  return () => {
    throw new Error('注入：待确认只读核查失败（仅影响核查，清理依赖保持真实）');
  };
}

/** 只有「提交结果待确认 / 已取号但未核实」才需要只读核查 */
export function shouldProbeRegistrationAttempt(
  outcome: RegistrationCaptureOutcome | null,
): boolean {
  return outcome !== null && (outcome.kind === 'unknown' || outcome.kind === 'unverified');
}

/**
 * 台账外待确认账号的对账口径。
 *
 * - completed → 给出可比较的数值（0 表示核查确认未查到）；
 * - not-run → 本轮不存在待确认提交，可比较值为 0；
 * - incomplete → 返回 incomplete，**不**退化成 0：调用方只能记「未完成」。
 */
export function resolvePendingAccountCount(
  state: RegistrationProbeState,
):
  | { readonly status: 'resolved'; readonly count: number }
  | { readonly status: 'incomplete'; readonly detail: string } {
  if (state.status === 'incomplete') {
    return { detail: state.detail, status: 'incomplete' };
  }

  if (state.status === 'not-run') {
    return { count: 0, status: 'resolved' };
  }

  return { count: state.accountIds.length, status: 'resolved' };
}

export interface RegistrationTeardownInput {
  readonly loginEmail: string;
  readonly capture: { readonly outcome: RegistrationCaptureOutcome | null } | null;
  /** 原 UI/接口失败：必须与原错误一起进入报告，不能被收尾结果覆盖 */
  readonly uiFailure: unknown;
  /** 已命名、按执行顺序排列的独立步骤（台账清理 / 哨兵核验 / 独立回收 / 残留核对） */
  readonly steps: readonly TeardownStep[];
  /** 待确认只读核查步骤（排在最前）；缺省表示本用例不编译该步骤 */
  readonly probe?: RegistrationAttemptProbe;
}

/**
 * 执行注册用例收尾：核查与各清理步骤各自独立捕获异常，最后按「原失败 + 诊断」与
 * 「收尾汇总」两段一起抛出，任何一步都不会吞掉其它错误。
 */
export async function runRegistrationTeardown(input: RegistrationTeardownInput): Promise<void> {
  const diagnostics: string[] = [];

  if (input.uiFailure !== null) {
    diagnostics.push(`原 UI 断言失败：${describeError(input.uiFailure)}`);
  }

  const diagnosis = describeCaptureDiagnosis(input.capture, { loginEmail: input.loginEmail });
  if (diagnosis !== null) {
    diagnostics.push(diagnosis);
  }

  const orderedSteps: TeardownStep[] = [
    ...(input.probe === undefined ? [] : [input.probe.step]),
    ...input.steps,
  ];

  const teardownError = await runTeardownSteps(orderedSteps);

  // 核查结果无论成功/失败都进报告：成功后是只读线索，失败后是「未完成」，
  // 绝不写成一个数字（否则等于把未核查当成零残留）。
  const probeState = input.probe?.state();
  if (probeState !== undefined && probeState.status === 'completed') {
    diagnostics.push(`待确认提交只读核查（只读，不含删除）：${probeState.detail}`);
  } else if (probeState !== undefined && probeState.status === 'incomplete') {
    diagnostics.push(`待确认提交只读核查未完成（不得计为零残留）：${probeState.detail}`);
  }

  const diagnosticsError =
    diagnostics.length === 0
      ? null
      : new Error(`收尾诊断 ${diagnostics.length} 项：${diagnostics.join('；')}`);

  throwPrimaryAndTeardown(diagnosticsError, teardownError);
}
