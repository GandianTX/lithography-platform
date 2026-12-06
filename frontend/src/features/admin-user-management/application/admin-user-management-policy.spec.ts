// src/features/admin-user-management/application/admin-user-management-policy.spec.ts

import { describe, expect, it } from 'vitest';

import type { Translate } from '@/shared/i18n';

import { adminUserDisplayStatus, isAdminUserStatusWritable } from './admin-user-management-policy';

describe('用户状态显示和可写范围', () => {
  const translate = ((key: string) => key) as Translate;

  it('已知只读状态使用翻译，未知状态保留原值，不扩大可写范围', () => {
    expect(adminUserDisplayStatus('PENDING', translate)).toBe('status.account.PENDING');
    expect(adminUserDisplayStatus('FUTURE_STATUS', translate)).toBe('FUTURE_STATUS');
    expect(isAdminUserStatusWritable('PENDING')).toBe(false);
    expect(isAdminUserStatusWritable('FUTURE_STATUS')).toBe(false);
    expect(isAdminUserStatusWritable('ACTIVE')).toBe(true);
  });
});
