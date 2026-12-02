// src/features/account-settings/ui/account-settings-panel.spec.tsx
// @vitest-environment jsdom

/**
 * 账号设置面板组合层单测。
 *
 * 主页只呈现账号信息与公司信息两张只读卡；基础资料与密码分别通过独立弹窗编辑。
 * 资料读取状态只影响账号信息卡与资料弹窗，修改密码弹窗在 loading / failed 下仍可用。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { message } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AccountSettingsProfileUpdateResult,
  AccountSettingsView,
  ChangeMyPasswordResult,
} from '../application/account-settings.types';
import type {
  AccountSettingsCommandExecution,
  AccountSettingsState,
} from '../application/use-account-settings';
import * as useAccountSettingsModule from '../application/use-account-settings';

import { AccountSettingsPanel } from './account-settings-panel';

vi.mock('../application/use-account-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof useAccountSettingsModule>();

  return { ...actual, useAccountSettings: vi.fn() };
});

const useAccountSettingsMock = vi.mocked(useAccountSettingsModule.useAccountSettings);

const SETTINGS: AccountSettingsView = {
  adminLevel: 2,
  companyName: '示例公司',
  contactEmail: 'contact@example.com',
  loginEmail: 'self@example.com',
  loginName: 'self_user',
  nickname: '陈工',
  phone: '13800000000',
  realName: '张三',
  role: 'ENGINEER',
  status: 'ACTIVE',
  trustedCompanyName: '可信公司',
  updatedAt: '2026-01-01T08:00:00.000Z',
};

type HookValue = ReturnType<typeof useAccountSettingsModule.useAccountSettings>;

function mockHook(overrides: Partial<HookValue> & { state: AccountSettingsState }) {
  useAccountSettingsMock.mockReturnValue({
    isPending: () => false,
    reload: () => {},
    supplementCompany: async () => ({ kind: 'in-flight' }),
    updatePassword: async (): Promise<AccountSettingsCommandExecution<ChangeMyPasswordResult>> => ({
      kind: 'in-flight',
    }),
    updateProfile: async (): Promise<
      AccountSettingsCommandExecution<AccountSettingsProfileUpdateResult>
    > => ({ kind: 'in-flight' }),
    ...overrides,
  });
}

function openProfileDialog() {
  fireEvent.click(screen.getByRole('button', { name: '修改基础资料' }));
  return screen.getByRole('dialog');
}

function openPasswordDialog() {
  fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
  return screen.getByRole('dialog');
}

function getProfileSaveButton(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: /保\s*存/ });
}

function getPasswordSubmitButton(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: /修\s*改\s*密\s*码/ });
}

function getClearFieldsButton(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: /清\s*空\s*输\s*入\s*内\s*容/ });
}

beforeEach(() => {
  useAccountSettingsMock.mockReset();
  vi.spyOn(message, 'success')
    .mockImplementation(() => undefined as never)
    .mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AccountSettingsPanel 双卡与弹窗入口', () => {
  it('主页提供修改基础资料与修改密码两个入口，不直接铺出完整表单', () => {
    mockHook({ state: { status: 'loading' } });
    render(<AccountSettingsPanel />);

    expect(screen.getByRole('button', { name: '修改基础资料' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '修改密码' })).toBeEnabled();
    expect(screen.queryByLabelText('昵称')).not.toBeInTheDocument();
  });

  it('loading 状态在账号信息卡展示加载态，资料弹窗不可用', () => {
    mockHook({ state: { status: 'loading' } });
    render(<AccountSettingsPanel />);

    expect(screen.getAllByText('账号设置加载中…').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '修改基础资料' })).toBeDisabled();
  });

  it('loading 状态下修改密码入口仍可打开完整表单', () => {
    mockHook({ state: { status: 'loading' } });
    render(<AccountSettingsPanel />);

    const dialog = openPasswordDialog();

    expect(within(dialog).getByLabelText('当前密码')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('新密码')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('确认新密码')).toBeInTheDocument();
  });

  it('failed 状态展示失败标题与收敛文案，点击重试触发 reload', () => {
    const reload = vi.fn();
    mockHook({ reload, state: { message: '账号设置加载失败，请稍后重试。', status: 'failed' } });
    render(<AccountSettingsPanel />);

    expect(screen.getByText('账号设置加载失败')).toBeInTheDocument();
    expect(screen.getByText('账号设置加载失败，请稍后重试。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '修改基础资料' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('failed 状态下修改密码弹窗仍可用', () => {
    mockHook({ state: { message: '账号设置加载失败，请稍后重试。', status: 'failed' } });
    render(<AccountSettingsPanel />);

    const dialog = openPasswordDialog();

    expect(within(dialog).getByLabelText('当前密码')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('新密码')).toBeInTheDocument();
  });
});

describe('AccountSettingsPanel 只读事实展示', () => {
  it('账号信息卡展示登录名、登录邮箱、公司、角色、等级、状态与最近变更时间', () => {
    mockHook({ state: { settings: SETTINGS, status: 'ready' } });
    render(<AccountSettingsPanel />);

    expect(screen.getByText('登录名')).toBeInTheDocument();
    expect(screen.getByText('self_user')).toBeInTheDocument();
    expect(screen.getByText('登录邮箱')).toBeInTheDocument();
    expect(screen.getByText('self@example.com')).toBeInTheDocument();
    expect(screen.getAllByText('公司').length).toBeGreaterThan(0);
    expect(screen.getAllByText('可信公司').length).toBeGreaterThan(0);
    expect(screen.getByText('角色')).toBeInTheDocument();
    expect(screen.getByText('工程师')).toBeInTheDocument();
    expect(screen.getByText('等级')).toBeInTheDocument();
    expect(screen.getByText('2 级')).toBeInTheDocument();
    expect(screen.getByText('状态')).toBeInTheDocument();
    expect(screen.getByText('正常')).toBeInTheDocument();
    expect(screen.getByText(/^最近变更：\d/)).toBeInTheDocument();
    expect(screen.queryByText('2026-01-01T08:00:00.000Z')).not.toBeInTheDocument();
  });

  it('公司未关联、等级未设置时展示占位符', () => {
    mockHook({
      state: {
        settings: { ...SETTINGS, adminLevel: null, trustedCompanyName: null },
        status: 'ready',
      },
    });
    render(<AccountSettingsPanel />);

    expect(screen.getAllByText('未关联').length).toBeGreaterThan(0);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('最近变更时间无法解析时展示占位符，不回显原始值', () => {
    mockHook({
      state: { settings: { ...SETTINGS, updatedAt: 'not-a-date' }, status: 'ready' },
    });
    render(<AccountSettingsPanel />);

    expect(screen.getByText('最近变更：—')).toBeInTheDocument();
    expect(screen.queryByText('not-a-date')).not.toBeInTheDocument();
  });

  it('主页上的登录凭据、公司与角色等事实均为只读', () => {
    mockHook({ state: { settings: SETTINGS, status: 'ready' } });
    render(<AccountSettingsPanel />);

    for (const label of ['登录名', '登录邮箱', '公司']) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }

    expect(screen.queryByLabelText(/角色/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/等级/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/状态/)).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('基础资料只在弹窗内可编辑，且不包含登录凭据字段', () => {
    mockHook({ state: { settings: SETTINGS, status: 'ready' } });
    render(<AccountSettingsPanel />);

    const dialog = openProfileDialog();

    for (const label of ['姓名', '昵称', '电话', '联系邮箱（非登录凭据）']) {
      expect(within(dialog).getByLabelText(label)).toBeInTheDocument();
    }

    expect(within(dialog).queryByLabelText('登录名')).toBeNull();
    expect(within(dialog).queryByLabelText('登录邮箱')).toBeNull();
  });

  it('不展示 accountId 等身份字段，视图事实只来自后端返回字段', () => {
    mockHook({ state: { settings: SETTINGS, status: 'ready' } });
    const { container } = render(<AccountSettingsPanel />);
    const text = container.textContent ?? '';

    expect(text).not.toContain('accountId');
    expect(text).not.toContain('accessGroup');
    expect(text).not.toContain('metaDigest');
    expect(text).not.toContain('identityHint');
    expect(text).not.toContain('userState');
  });
});

describe('AccountSettingsPanel 命令接线', () => {
  it('update-profile 进行中时只锁资料弹窗的保存按钮，密码入口不受影响', () => {
    mockHook({
      isPending: (key) => key === 'update-profile',
      state: { settings: SETTINGS, status: 'ready' },
    });
    render(<AccountSettingsPanel />);

    const dialog = openProfileDialog();

    expect(getProfileSaveButton(dialog)).toHaveClass('ant-btn-loading');
    expect(screen.getByRole('button', { name: '修改密码' })).not.toHaveClass('ant-btn-loading');
  });

  it('补录在途时资料保存按钮同样进入 loading', () => {
    mockHook({
      isPending: (key) => key === 'supplement-company',
      state: { settings: SETTINGS, status: 'ready' },
    });
    render(<AccountSettingsPanel />);

    const dialog = openProfileDialog();

    expect(getProfileSaveButton(dialog)).toHaveClass('ant-btn-loading');
  });

  it('change-password 进行中时只有密码弹窗进入 loading，并禁用清空', () => {
    mockHook({
      isPending: (key) => key === 'change-password',
      state: { settings: SETTINGS, status: 'ready' },
    });
    render(<AccountSettingsPanel />);

    expect(screen.getByRole('button', { name: '修改基础资料' })).toBeEnabled();

    const dialog = openPasswordDialog();

    expect(getPasswordSubmitButton(dialog)).toHaveClass('ant-btn-loading');
    expect(getClearFieldsButton(dialog)).toBeDisabled();
  });

  it('修改密码成功后把发起时采样的会话身份交给页面装配层的会话收口回调', async () => {
    const onPasswordChangeSucceeded = vi.fn();
    mockHook({
      state: { settings: SETTINGS, status: 'ready' },
      updatePassword: async () => ({
        kind: 'ok',
        result: {
          initiatedIdentity: { accountId: 900201, epoch: 1 },
          notice: '密码已更新，请使用新密码重新登录',
          ok: true,
        },
      }),
    });
    render(<AccountSettingsPanel onPasswordChangeSucceeded={onPasswordChangeSucceeded} />);

    const dialog = openPasswordDialog();

    fireEvent.change(within(dialog).getByLabelText('当前密码'), {
      target: { value: 'Old#Pass2026' },
    });
    fireEvent.change(within(dialog).getByLabelText('新密码'), {
      target: { value: 'Str0ng#Pass2026' },
    });
    fireEvent.change(within(dialog).getByLabelText('确认新密码'), {
      target: { value: 'Str0ng#Pass2026' },
    });
    fireEvent.click(getPasswordSubmitButton(dialog));

    await waitFor(() => expect(onPasswordChangeSucceeded).toHaveBeenCalledTimes(1));
    expect(onPasswordChangeSucceeded).toHaveBeenCalledWith({ accountId: 900201, epoch: 1 });
  });

  it('资料更新成功不触发会话收口回调', async () => {
    const onPasswordChangeSucceeded = vi.fn();
    mockHook({
      state: { settings: SETTINGS, status: 'ready' },
      updateProfile: async () => ({
        kind: 'ok',
        result: {
          isUpdated: true,
          ok: true,
          settings: { ...SETTINGS, nickname: '新昵称' },
        },
      }),
    });
    render(<AccountSettingsPanel onPasswordChangeSucceeded={onPasswordChangeSucceeded} />);

    const dialog = openProfileDialog();

    fireEvent.change(within(dialog).getByLabelText('昵称'), { target: { value: '新昵称' } });
    fireEvent.click(getProfileSaveButton(dialog));

    await waitFor(() => expect(message.success).toHaveBeenCalledWith('基础资料已保存。'));
    expect(onPasswordChangeSucceeded).not.toHaveBeenCalled();
  });
});
