import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTranslator, I18nContext, setRuntimeLanguage } from '@/shared/i18n';
import type { AppLanguage } from '@/shared/i18n/types';

import { findRejectCommentIssue } from '../application/admin-engineer-approval.policy';
import type { AdminEngineerRegistrationDetailState } from '../application/use-admin-engineer-registration-detail';

import { AdminEngineerRegistrationDetailModal } from './admin-engineer-registration-detail-modal';

const STATE = {
  status: 'ready',
  registration: {
    applicationId: 801,
    status: 'PENDING',
    applicationNote: '申请说明原文',
    organizationName: '测试公司',
    reviewComment: null,
    submittedAt: '2026-11-01T09:00:00.000Z',
    reviewedAt: null,
    applicant: {
      accountId: 9001,
      realName: '真实姓名原文',
      nickname: '工程师甲',
      loginName: 'engineer_a',
      loginEmail: 'engineer@example.com',
      phone: '13800000000',
      contactEmail: 'contact@example.com',
    },
  },
} as unknown as AdminEngineerRegistrationDetailState;

afterEach(() => {
  setRuntimeLanguage('zh-CN');
});

function LanguageHarness() {
  const [language, setLanguage] = useState<AppLanguage>('zh-CN');
  const switchLanguage = (nextLanguage: AppLanguage) => {
    setRuntimeLanguage(nextLanguage);
    setLanguage(nextLanguage);
  };

  return (
    <I18nContext.Provider
      value={{ language, setLanguage: switchLanguage, t: createTranslator(language) }}
    >
      <button onClick={() => switchLanguage('en')} type="button">
        Switch to English
      </button>
      <AdminEngineerRegistrationDetailModal
        approving={false}
        state={STATE}
        onApprove={vi.fn()}
        onClose={vi.fn()}
        onReject={vi.fn()}
        onRetry={vi.fn()}
      />
    </I18nContext.Provider>
  );
}

describe('工程师注册审批弹窗的即时语言切换', () => {
  it('切到英文后标题、字段、状态与校验文案无需刷新即更新', async () => {
    render(<LanguageHarness />);

    expect(screen.getByRole('dialog', { name: '注册申请详情：工程师甲' })).toBeTruthy();
    expect(screen.getByText('真实姓名')).toBeTruthy();
    expect(screen.getByText('待审核')).toBeTruthy();
    expect(findRejectCommentIssue('')).toBe('请填写拒绝原因');

    fireEvent.click(screen.getByRole('button', { name: 'Switch to English' }));

    expect(
      await screen.findByRole('dialog', { name: 'Registration details: 工程师甲' }),
    ).toBeTruthy();
    expect(screen.getByText('Full name')).toBeTruthy();
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(findRejectCommentIssue('')).toBe('Enter a rejection reason');
  });
});
