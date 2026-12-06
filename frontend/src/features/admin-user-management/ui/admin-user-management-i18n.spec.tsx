// src/features/admin-user-management/ui/admin-user-management-i18n.spec.tsx

import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { I18nContext } from '@/shared/i18n/i18n-context';
import { createTranslator } from '@/shared/i18n/translate';
import type { AppLanguage } from '@/shared/i18n/types';

import type {
  AdminUserCommandResult,
  AdminUserRow,
} from '../application/admin-user-management.types';

import { AdminUserStatusModal } from './admin-user-row-command-modals';

const ROW = {
  accountId: 42,
  nickname: '用户A',
  role: 'CUSTOMER',
  status: 'ACTIVE',
} as unknown as AdminUserRow;

function LanguageHarness() {
  const [language, setLanguage] = useState<AppLanguage>('zh-CN');

  return (
    <I18nContext.Provider value={{ language, setLanguage, t: createTranslator(language) }}>
      <button onClick={() => setLanguage('en')} type="button">
        Switch to English
      </button>
      <AdminUserStatusModal
        row={ROW}
        submitting={false}
        onCancel={() => undefined}
        onSubmit={vi.fn(async (): Promise<AdminUserCommandResult> => ({ ok: true }))}
      />
    </I18nContext.Provider>
  );
}

describe('管理员用户管理弹窗的即时语言切换', () => {
  it('切到英文后标题、状态选项和确认按钮无需刷新即更新', async () => {
    render(<LanguageHarness />);

    expect(screen.getByRole('dialog', { name: '启用 / 停用：用户A' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: '停用' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /确\s*认/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Switch to English' }));

    expect(await screen.findByRole('dialog', { name: 'Change status: 用户A' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Inactive' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
  });
});
