// src/features/admin-company-management/ui/admin-company-management-i18n.spec.tsx

import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { I18nContext } from '@/shared/i18n/i18n-context';
import { createTranslator } from '@/shared/i18n/translate';
import type { AppLanguage } from '@/shared/i18n/types';

import type { AdminCompanyDetailState } from '../application/use-admin-company-detail';

import { AdminCompanyDetailModal } from './admin-company-detail-modal';

const STATE = {
  status: 'ready',
  organization: {
    organizationId: 501,
    organizationCode: 'COMP-501',
    name: '甲公司',
    shortName: '甲',
    contactName: '张三',
    contactPhone: '13800000000',
    contactEmail: 'a@example.com',
    address: '上海市',
    remark: null,
    status: 'ACTIVE',
    isServiceProvider: true,
    kind: 'CLIENT',
    isManagedCompany: true,
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-02T09:00:00.000Z',
  },
} as unknown as AdminCompanyDetailState;

function LanguageHarness() {
  const [language, setLanguage] = useState<AppLanguage>('zh-CN');

  return (
    <I18nContext.Provider value={{ language, setLanguage, t: createTranslator(language) }}>
      <button onClick={() => setLanguage('en')} type="button">
        Switch to English
      </button>
      <AdminCompanyDetailModal state={STATE} onClose={vi.fn()} onRetry={vi.fn()} />
    </I18nContext.Provider>
  );
}

describe('公司档案弹窗的即时语言切换', () => {
  it('切到英文后标题、字段名和按钮无需刷新即更新', async () => {
    render(<LanguageHarness />);

    expect(screen.getByRole('dialog', { name: '公司详情：甲公司' })).toBeTruthy();
    expect(screen.getByText('公司编号')).toBeTruthy();
    expect(screen.getByRole('button', { name: /关\s*闭/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Switch to English' }));

    expect(await screen.findByRole('dialog', { name: 'Company details: 甲公司' })).toBeTruthy();
    expect(screen.getByText('Company code')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
  });
});
