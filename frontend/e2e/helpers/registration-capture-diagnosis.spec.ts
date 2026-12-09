// e2e/helpers/registration-capture-diagnosis.spec.ts
// 第三轮 P2：响应接管结论分类与收尾诊断的纯函数单测（不启浏览器、不连数据库）。
// Issue #10 S1：只有「已证实的本次未写入拒绝」才判明确拒绝；普通执行错误、错误与账号
// ID 并存、缺业务细码、按文案/HTTP/大类推断一律按提交结果待确认。

import { describe, expect, it } from 'vitest';

import {
  buildRegistrationAttemptProbeSql,
  describeCaptureDiagnosis,
  readRegistrationAccountFromResponse,
  REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE,
  type RegistrationCaptureOutcome,
} from './registration-capture-diagnosis';

const captureWith = (outcome: RegistrationCaptureOutcome | null): { outcome: typeof outcome } => ({
  outcome,
});

/** 后端 Web 注册重复账号的 GraphQL 业务细码（DomainError.code） */
const DUPLICATE_ERROR = {
  extensions: { code: 'CONFLICT', errorCode: REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE },
  message: '该登录名或邮箱已被注册',
};

describe('readRegistrationAccountFromResponse', () => {
  it('成功响应：提取正整数账号 ID', () => {
    expect(
      readRegistrationAccountFromResponse({ data: { registerWeb: { accountId: 900303 } } }),
    ).toEqual({ accountId: 900303, kind: 'account' });
  });

  it('明确重复账号：仅凭业务细码判定「本次未新增账号」并保留原 message', () => {
    const reading = readRegistrationAccountFromResponse({
      data: { registerWeb: null },
      errors: [DUPLICATE_ERROR],
    });

    expect(reading.kind).toBe('rejected');
    expect(reading.kind === 'rejected' ? reading.detail : '').toContain('本次未新增账号');
    expect(reading.kind === 'rejected' ? reading.detail : '').toContain('该登录名或邮箱已被注册');
    // 不得把「本次没新增」写成「库里不存在这个账号」
    expect(reading.kind === 'rejected' ? reading.detail : '').not.toContain('数据库没有');
  });

  it('普通执行错误（无业务细码）：判为提交结果待确认', () => {
    const reading = readRegistrationAccountFromResponse({
      data: null,
      errors: [{ extensions: { code: 'INTERNAL_SERVER_ERROR' }, message: '注册失败' }],
    });

    expect(reading.kind).toBe('unknown');
    expect(reading.kind === 'unknown' ? reading.detail : '').toContain('注册失败');
  });

  it('只有 CONFLICT 大类、缺业务细码：不得判明确拒绝', () => {
    const reading = readRegistrationAccountFromResponse({
      data: null,
      errors: [{ extensions: { code: 'CONFLICT' }, message: '该登录名或邮箱已被注册' }],
    });

    expect(reading.kind).toBe('unknown');
  });

  it('文案与重复账号一致但没有业务细码：不得按文案推断', () => {
    const reading = readRegistrationAccountFromResponse({
      data: null,
      errors: [{ message: '该登录名或邮箱已被注册' }],
    });

    expect(reading.kind).toBe('unknown');
    expect(reading.kind === 'unknown' ? reading.detail : '').toContain('该登录名或邮箱已被注册');
  });

  it('错误与有效账号 ID 并存：判为提交结果待确认，ID 只作只读线索', () => {
    const reading = readRegistrationAccountFromResponse({
      data: { registerWeb: { accountId: 900303 } },
      errors: [{ extensions: { code: 'INTERNAL_SERVER_ERROR' }, message: '响应序列化失败' }],
    });

    expect(reading.kind).toBe('unknown');
    expect(reading.kind === 'unknown' ? reading.detail : '').toContain('900303');
  });

  it('重复账号细码与其他错误并存：判为提交结果待确认', () => {
    const reading = readRegistrationAccountFromResponse({
      data: null,
      errors: [
        DUPLICATE_ERROR,
        { extensions: { code: 'INTERNAL_SERVER_ERROR' }, message: '其他错误' },
      ],
    });

    expect(reading.kind).toBe('unknown');
  });

  it('缺少 data.registerWeb：判为可能已提交但缺可核验响应', () => {
    const reading = readRegistrationAccountFromResponse({ data: {} });
    expect(reading.kind).toBe('unknown');
    expect(reading.kind === 'unknown' ? reading.detail : '').toContain('响应缺少有效账号 ID');
  });

  it.each([0, -1, 1.5, '900303', null])('非法账号 ID %s：判为未知', (accountId) => {
    expect(readRegistrationAccountFromResponse({ data: { registerWeb: { accountId } } }).kind).toBe(
      'unknown',
    );
  });

  it('业务细码常量与后端 DomainError 取值一致', () => {
    expect(REGISTRATION_DUPLICATE_ACCOUNT_ERROR_CODE).toBe('ACCOUNT_REGISTRATION_ACCOUNT_EXISTS');
  });
});

describe('describeCaptureDiagnosis', () => {
  it('没有接管（null）或已成功入账：不产生收尾诊断', () => {
    expect(describeCaptureDiagnosis(null, { loginEmail: 'e2e@example.com' })).toBeNull();
    expect(
      describeCaptureDiagnosis(captureWith({ accountId: 12, kind: 'captured' }), {
        loginEmail: 'e2e@example.com',
      }),
    ).toBeNull();
  });

  it('明确拒绝：说明本次未新增账号、保留既有行，并带上本轮登录邮箱', () => {
    const text = describeCaptureDiagnosis(
      captureWith({ detail: '该登录名或邮箱已被注册', kind: 'rejected' }),
      {
        loginEmail: 'e2e@example.com',
      },
    );
    expect(text).toContain('明确拒绝');
    expect(text).toContain('本次未新增账号');
    expect(text).toContain('保留原有行');
    expect(text).toContain('loginEmail=e2e@example.com');
    // 旧语义「未创建账号」（可被读成库里没有该账号）不得再出现
    expect(text).not.toContain('未创建账号');
  });

  it('已取得账号 ID 但关联核验失败：带上账号 ID 与原始原因', () => {
    const text = describeCaptureDiagnosis(
      captureWith({ accountId: 900303, detail: '资料归属不符', kind: 'unverified' }),
      { loginEmail: 'e2e@example.com' },
    );
    expect(text).toContain('账号 ID 900303');
    expect(text).toContain('资料归属不符');
    expect(text).toContain('loginEmail=e2e@example.com');
  });

  it('提交结果待确认：明确不按业务名称推导删除', () => {
    const text = describeCaptureDiagnosis(
      captureWith({ detail: 'page.waitForResponse: Timeout 5000ms exceeded', kind: 'unknown' }),
      { loginEmail: 'e2e@example.com' },
    );
    expect(text).toContain('提交结果待确认');
    expect(text).toContain('Timeout 5000ms exceeded');
    expect(text).toContain('loginEmail=e2e@example.com');
    expect(text).toContain('不按业务名称推导删除');
  });
});

describe('buildRegistrationAttemptProbeSql', () => {
  it('只读：仅 SELECT，不含任何写操作', () => {
    const sql = buildRegistrationAttemptProbeSql('e2e.fault.abc.f@example.com');
    expect(sql).toContain("WHERE login_email = 'e2e.fault.abc.f@example.com'");
    expect(sql).not.toMatch(/\b(DELETE|UPDATE|INSERT|TRUNCATE)\b/i);
  });

  it('拒绝任何疑似拼接注入的输入', () => {
    expect(() => buildRegistrationAttemptProbeSql("x' OR 1=1 --@example.com")).toThrow(
      /只接受合成登录邮箱/,
    );
    expect(() => buildRegistrationAttemptProbeSql('no-at-sign')).toThrow(/只接受合成登录邮箱/);
  });
});
