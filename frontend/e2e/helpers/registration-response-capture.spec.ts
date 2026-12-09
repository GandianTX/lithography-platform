// e2e/helpers/registration-response-capture.spec.ts
// @vitest-environment node
// Issue #10 S1：注册响应接管的结论分派单测（纯离线：不启浏览器、不连数据库）。
// 用替身 Page 提供响应体 / 超时 / 响应体不可读三种输入，用注入的 locator 覆盖
// 「关联核验失败」，验证只有「已证实的本次未写入拒绝」才判 rejected，其余一律待确认。

import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';

import { REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE } from './registration-capture-diagnosis';
import { startRegistrationCapture } from './registration-response-capture';
import {
  createRegistrationRoundLedger,
  type RegistrationRoundLedger,
} from './registration-round-cleanup';

const EMAIL = 'e2e.capture.round@example.com';
const SELF_FILLED_NAME = 'E2E-CAPTURE-ROUND-99';
const ACCOUNT_ID = 900303;
const ORGANIZATION_ID = 4242;

type FakeResponseOptions = {
  readonly body?: unknown;
  readonly jsonError?: Error;
  readonly waitError?: Error;
};

/** 替身 Page：waitForResponse 立即给出（或拒绝）一个类 Response 对象 */
const buildFakePage = (options: FakeResponseOptions): Page =>
  ({
    waitForResponse: async () => {
      if (options.waitError !== undefined) {
        throw options.waitError;
      }

      return {
        json: async () => {
          if (options.jsonError !== undefined) {
            throw options.jsonError;
          }

          return options.body;
        },
      };
    },
  }) as unknown as Page;

/** 记录 locator 调用次数：用于断言「待确认时不得登记任何可删除资源」 */
const createLocatorTracker = (ledger: RegistrationRoundLedger, behavior: 'ok' | 'throw') => {
  const calls: unknown[] = [];

  return {
    calls,
    locateAccount: (_ledger: RegistrationRoundLedger, input: { accountId: unknown }) => {
      calls.push(input.accountId);
      if (behavior === 'throw') {
        throw new Error('资料归属不符');
      }

      return { accountId: ACCOUNT_ID, selfFilledOrganizationId: ORGANIZATION_ID };
    },
    ledger,
  };
};

const startCapture = (options: {
  readonly page: Page;
  readonly locateAccount: ReturnType<typeof createLocatorTracker>['locateAccount'];
  readonly ledger: RegistrationRoundLedger;
}) =>
  startRegistrationCapture(options.page, options.ledger, {
    expectedSelfFilledName: SELF_FILLED_NAME,
    locateAccount: options.locateAccount,
    loginEmail: EMAIL,
  });

describe('startRegistrationCapture：提交结果分派', () => {
  it('正常成功：取得账号 ID 且关联核验通过时判 captured 并保留归属', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({ body: { data: { registerWeb: { accountId: ACCOUNT_ID } } } }),
    });

    await capture.settled;

    expect(capture.error).toBeNull();
    expect(capture.outcome).toEqual({ accountId: ACCOUNT_ID, kind: 'captured' });
    expect(capture.located).toEqual({
      accountId: ACCOUNT_ID,
      selfFilledOrganizationId: ORGANIZATION_ID,
    });
    expect(tracker.calls).toEqual([ACCOUNT_ID]);
  });

  it('关联核验失败：保持未核实，带上账号 ID，且不产生可删除资源', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'throw');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({ body: { data: { registerWeb: { accountId: ACCOUNT_ID } } } }),
    });

    await capture.settled;

    expect(capture.outcome?.kind).toBe('unverified');
    expect(capture.located).toBeNull();
    expect(capture.error).toBeInstanceOf(Error);
    expect((capture.error as Error).message).toContain(String(ACCOUNT_ID));
    expect((capture.error as Error).message).toContain('资料归属不符');
    // 关联核验失败不得把账号登记为可清理资源
    expect(tracker.ledger.accounts).toHaveLength(0);
  });

  it('明确重复账号：判 rejected，措辞为「本次未新增账号」，不做关联核验', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({
        body: {
          data: { registerWeb: null },
          errors: [
            {
              extensions: {
                code: 'CONFLICT',
                errorCode: REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE,
              },
              message: '该登录名或邮箱已被注册',
            },
          ],
        },
      }),
    });

    await capture.settled;

    expect(capture.outcome?.kind).toBe('rejected');
    expect((capture.error as Error).message).toContain('本次未新增账号');
    expect((capture.error as Error).message).not.toContain('未创建账号');
    expect(tracker.calls).toHaveLength(0);
    expect(tracker.ledger.accounts).toHaveLength(0);
  });

  it('普通 GraphQL 执行错误：判待确认，不得声称未创建账号', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({
        body: {
          data: null,
          errors: [{ extensions: { code: 'INTERNAL_SERVER_ERROR' }, message: '注册失败' }],
        },
      }),
    });

    await capture.settled;

    expect(capture.outcome?.kind).toBe('unknown');
    expect((capture.error as Error).message).toContain('提交结果待确认');
    expect((capture.error as Error).message).toContain('注册失败');
    expect(tracker.calls).toHaveLength(0);
    expect(tracker.ledger.accounts).toHaveLength(0);
  });

  it('错误与账号 ID 并存：判待确认，ID 只作只读线索且不入台账', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({
        body: {
          data: { registerWeb: { accountId: ACCOUNT_ID } },
          errors: [{ extensions: { code: 'INTERNAL_SERVER_ERROR' }, message: '响应序列化失败' }],
        },
      }),
    });

    await capture.settled;

    expect(capture.outcome?.kind).toBe('unknown');
    expect(capture.located).toBeNull();
    expect((capture.error as Error).message).toContain(String(ACCOUNT_ID));
    expect(tracker.calls).toHaveLength(0);
    expect(tracker.ledger.accounts).toHaveLength(0);
  });

  it('响应丢失：判待确认并保留原始超时错误', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({
        waitError: new Error('page.waitForResponse: Timeout 5000ms exceeded'),
      }),
    });

    await capture.settled;

    expect(capture.outcome?.kind).toBe('unknown');
    expect((capture.error as Error).message).toContain('Timeout 5000ms exceeded');
    expect(tracker.calls).toHaveLength(0);
  });

  it('响应体不可读：判待确认并保留读取失败原因', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({ jsonError: new Error('Unexpected token < in JSON') }),
    });

    await capture.settled;

    expect(capture.outcome?.kind).toBe('unknown');
    expect((capture.error as Error).message).toContain('响应体不可读');
    expect(tracker.calls).toHaveLength(0);
  });

  it('settled 永不 reject：失败结论只经 outcome / error 暴露', async () => {
    const tracker = createLocatorTracker(createRegistrationRoundLedger(), 'ok');
    const capture = startCapture({
      ledger: tracker.ledger,
      locateAccount: tracker.locateAccount,
      page: buildFakePage({ waitError: new Error('browser closed') }),
    });

    await expect(capture.settled).resolves.toBeUndefined();
    expect(capture.error).toBeInstanceOf(Error);
  });
});
