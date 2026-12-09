// e2e/helpers/registration-teardown.spec.ts
// @vitest-environment node
// Issue #10 S2：注册用例收尾编排的离线单测（不启浏览器、不连库、不写任何数据）。
// 这里验证「步骤独立、互不短路、报告互不覆盖」，以及核查失败不等于零残留。

import { describe, expect, it } from 'vitest';

import { type TeardownStep } from './real-backend';
import { createRegistrationRoundLedger } from './registration-round-cleanup';
import {
  createRegistrationAttemptProbe,
  REGISTRATION_PROBE_FAULT_ENV,
  type RegistrationProbeState,
  resolvePendingAccountCount,
  resolveRegistrationProbeQuery,
  runRegistrationTeardown,
  shouldProbeRegistrationAttempt,
} from './registration-teardown';

const EMAIL = 'e2e.teardown.round@example.com';
const PROBE_OUTPUT = `account\t900303\t${EMAIL}`;

type Recorder = {
  readonly calls: string[];
  readonly step: (label: string, action?: () => void) => TeardownStep;
};

const createRecorder = (): Recorder => {
  const calls: string[] = [];

  return {
    calls,
    step: (label, action) => ({
      label,
      run: () => {
        calls.push(label);
        action?.();
      },
    }),
  };
};

/** 四个标准收尾步骤：清理 → 哨兵核验 → 独立回收 → 残留核对 */
const buildSteps = (recorder: Recorder): TeardownStep[] => [
  recorder.step('按台账清理本轮登记数据'),
  recorder.step('核验外部哨兵未被改动'),
  recorder.step('按独立台账回收本轮哨兵'),
  recorder.step('残留核对'),
];

const probeStateOf = (overrides: Partial<RegistrationProbeState> = {}): RegistrationProbeState => ({
  accountIds: [],
  detail: '该登录邮箱未查到账号行',
  status: 'completed',
  ...overrides,
});

const captureError = async (promise: Promise<void>): Promise<Error | null> =>
  promise.then(
    () => null,
    (caught: unknown) => (caught instanceof Error ? caught : new Error(String(caught))),
  );

describe('runRegistrationTeardown：步骤独立执行', () => {
  it('正常路径：无待确认提交时按顺序执行，且不抛错', async () => {
    const recorder = createRecorder();
    const probe = createRegistrationAttemptProbe({
      enabled: false,
      loginEmail: EMAIL,
      runQuery: () => {
        throw new Error('不应被调用');
      },
    });

    await runRegistrationTeardown({
      capture: { outcome: { accountId: 900303, kind: 'captured' } },
      loginEmail: EMAIL,
      probe,
      steps: buildSteps(recorder),
      uiFailure: null,
    });

    expect(recorder.calls).toEqual([
      '按台账清理本轮登记数据',
      '核验外部哨兵未被改动',
      '按独立台账回收本轮哨兵',
      '残留核对',
    ]);
    expect(probe.state().status).toBe('not-run');
  });

  it('待确认提交：核查排在最前，四个清理步骤仍按顺序执行，最后抛出诊断', async () => {
    const recorder = createRecorder();
    let probeRanBeforeFirstStep = false;
    const probe = createRegistrationAttemptProbe({
      enabled: true,
      loginEmail: EMAIL,
      runQuery: () => {
        probeRanBeforeFirstStep = recorder.calls.length === 0;
        return PROBE_OUTPUT;
      },
    });

    const error = await captureError(
      runRegistrationTeardown({
        capture: { outcome: { detail: 'page.waitForResponse: Timeout', kind: 'unknown' } },
        loginEmail: EMAIL,
        probe,
        steps: buildSteps(recorder),
        uiFailure: null,
      }),
    );

    expect(probeRanBeforeFirstStep).toBe(true);
    expect(recorder.calls).toHaveLength(4);
    expect(probe.state()).toMatchObject({ accountIds: [900303], status: 'completed' });
    expect(error?.message).toContain('提交结果待确认');
    expect(error?.message).toContain('待确认提交只读核查（只读，不含删除）');
    expect(error?.message).toContain(String(900303));
  });

  it('只读核查抛错：台账清理、哨兵核验、独立回收、残留核对仍全部执行', async () => {
    const recorder = createRecorder();
    const probe = createRegistrationAttemptProbe({
      enabled: true,
      loginEmail: EMAIL,
      runQuery: () => {
        throw new Error('mysql 不可用');
      },
    });

    const error = await captureError(
      runRegistrationTeardown({
        capture: { outcome: { detail: '响应丢失', kind: 'unknown' } },
        loginEmail: EMAIL,
        probe,
        steps: buildSteps(recorder),
        uiFailure: null,
      }),
    );

    expect(recorder.calls).toEqual([
      '按台账清理本轮登记数据',
      '核验外部哨兵未被改动',
      '按独立台账回收本轮哨兵',
      '残留核对',
    ]);
    expect(probe.state().status).toBe('incomplete');
    expect(error?.message).toContain('mysql 不可用');
    // 未完成必须明确写进报告，且不得出现「未查到账号行」这类零残留结论
    expect(error?.message).toContain('未完成（不得计为零残留）');
    expect(error?.message).not.toContain('该登录邮箱未查到账号行');
  });

  it('清理 / 哨兵核验 / 残留核对都失败：后续步骤仍执行，报告保留原 UI 失败与前序异常', async () => {
    const recorder = createRecorder();
    const error = await captureError(
      runRegistrationTeardown({
        capture: { outcome: { accountId: 900303, kind: 'captured' } },
        loginEmail: EMAIL,
        steps: [
          recorder.step('按台账清理本轮登记数据', () => {
            throw new Error('清理失败-1');
          }),
          recorder.step('核验外部哨兵未被改动', () => {
            throw new Error('哨兵核验失败-2');
          }),
          recorder.step('按独立台账回收本轮哨兵'),
          recorder.step('残留核对', () => {
            throw new Error('残留核对失败-3');
          }),
        ],
        uiFailure: new Error('原 UI 断言失败-0'),
      }),
    );

    // 第 3 步没有抛错，说明前两步失败后未被短路
    expect(recorder.calls).toEqual([
      '按台账清理本轮登记数据',
      '核验外部哨兵未被改动',
      '按独立台账回收本轮哨兵',
      '残留核对',
    ]);
    expect(error?.message).toContain('原 UI 断言失败-0');
    expect(error?.message).toContain('清理失败-1');
    expect(error?.message).toContain('哨兵核验失败-2');
    expect(error?.message).toContain('残留核对失败-3');
    // 收尾汇总仍保留分步标签，便于定位
    expect(error?.message).toContain('按台账清理本轮登记数据：清理失败-1');
  });

  it('只有原 UI 失败、收尾全部成功时，报告仍带上原失败', async () => {
    const recorder = createRecorder();
    const error = await captureError(
      runRegistrationTeardown({
        capture: { outcome: { accountId: 900303, kind: 'captured' } },
        loginEmail: EMAIL,
        steps: buildSteps(recorder),
        uiFailure: new Error('按钮不可见'),
      }),
    );

    expect(recorder.calls).toHaveLength(4);
    expect(error?.message).toContain('原 UI 断言失败：按钮不可见');
  });
});

describe('resolvePendingAccountCount：核查未完成不产生数值', () => {
  it('completed 给出可比较数量（含 0）', () => {
    expect(resolvePendingAccountCount(probeStateOf())).toEqual({ count: 0, status: 'resolved' });
    expect(resolvePendingAccountCount(probeStateOf({ accountIds: [900303] }))).toEqual({
      count: 1,
      status: 'resolved',
    });
  });

  it('not-run 视为本轮无待确认提交，可比较值为 0', () => {
    expect(
      resolvePendingAccountCount({
        accountIds: [],
        detail: '本轮提交结论不需要待确认核查',
        status: 'not-run',
      }),
    ).toEqual({ count: 0, status: 'resolved' });
  });

  it('incomplete 只返回未完成，不退化成一个数字', () => {
    const result = resolvePendingAccountCount(
      probeStateOf({ detail: 'mysql 不可用', status: 'incomplete' }),
    );

    expect(result).toEqual({ detail: 'mysql 不可用', status: 'incomplete' });
    expect(result).not.toHaveProperty('count');
  });
});

describe('待确认账号的处置边界', () => {
  it('核查命中的账号只进报告，不进入删除台账', async () => {
    const ledger = createRegistrationRoundLedger();
    const probe = createRegistrationAttemptProbe({
      enabled: true,
      loginEmail: EMAIL,
      runQuery: () => PROBE_OUTPUT,
    });

    await captureError(
      runRegistrationTeardown({
        capture: { outcome: { detail: '响应丢失', kind: 'unknown' } },
        loginEmail: EMAIL,
        // 只执行核查：确认它不产生任何可删除资源
        steps: [],
        probe,
        uiFailure: null,
      }),
    );

    expect(probe.state().accountIds).toEqual([900303]);
    expect(ledger.accounts).toHaveLength(0);
    expect(ledger.organizations).toHaveLength(0);
  });

  it('核查结果首行不是账号行：记为未完成，不解析出任何账号 ID', async () => {
    const probe = createRegistrationAttemptProbe({
      enabled: true,
      loginEmail: EMAIL,
      runQuery: () => 'user_info\t777\tx',
    });

    await captureError(
      runRegistrationTeardown({
        capture: { outcome: { detail: '响应丢失', kind: 'unknown' } },
        loginEmail: EMAIL,
        steps: [],
        probe,
        uiFailure: null,
      }),
    );

    expect(probe.state()).toMatchObject({ accountIds: [], status: 'incomplete' });
  });
});

describe('S4 窄注入点', () => {
  it('默认不注入：返回 undefined，走真实只读查询', () => {
    const previous = process.env[REGISTRATION_PROBE_FAULT_ENV];
    delete process.env[REGISTRATION_PROBE_FAULT_ENV];

    try {
      expect(resolveRegistrationProbeQuery()).toBeUndefined();
    } finally {
      if (previous !== undefined) {
        process.env[REGISTRATION_PROBE_FAULT_ENV] = previous;
      }
    }
  });

  it('显式开启后只让核查抛错，清理等步骤仍照常执行', async () => {
    const previous = process.env[REGISTRATION_PROBE_FAULT_ENV];
    process.env[REGISTRATION_PROBE_FAULT_ENV] = '1';

    try {
      const recorder = createRecorder();
      const probe = createRegistrationAttemptProbe({
        enabled: true,
        loginEmail: EMAIL,
        runQuery: resolveRegistrationProbeQuery(),
      });

      const error = await captureError(
        runRegistrationTeardown({
          capture: { outcome: { detail: '响应丢失', kind: 'unknown' } },
          loginEmail: EMAIL,
          probe,
          steps: buildSteps(recorder),
          uiFailure: null,
        }),
      );

      expect(recorder.calls).toHaveLength(4);
      expect(probe.state().status).toBe('incomplete');
      expect(error?.message).toContain('注入：待确认只读核查失败');
    } finally {
      if (previous === undefined) {
        delete process.env[REGISTRATION_PROBE_FAULT_ENV];
      } else {
        process.env[REGISTRATION_PROBE_FAULT_ENV] = previous;
      }
    }
  });
});

describe('shouldProbeRegistrationAttempt', () => {
  it('只对「待确认 / 未核实」触发核查', () => {
    expect(shouldProbeRegistrationAttempt(null)).toBe(false);
    expect(shouldProbeRegistrationAttempt({ accountId: 1, kind: 'captured' })).toBe(false);
    expect(shouldProbeRegistrationAttempt({ detail: '重复账号', kind: 'rejected' })).toBe(false);
    expect(shouldProbeRegistrationAttempt({ detail: '超时', kind: 'unknown' })).toBe(true);
    expect(
      shouldProbeRegistrationAttempt({ accountId: 1, detail: '归属不符', kind: 'unverified' }),
    ).toBe(true);
  });
});
