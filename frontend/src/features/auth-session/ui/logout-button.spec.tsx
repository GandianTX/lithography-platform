// src/features/auth-session/ui/logout-button.spec.tsx

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MessageFeedbackProvider } from '@/shared/ui/message-feedback';

import { logoutAuthSessionWithSignOut } from '../auth-session-entry';

import { LogoutButton } from './logout-button';

vi.mock('../auth-session-entry', () => ({
  logoutAuthSessionWithSignOut: vi.fn(),
}));

const mockedLogout = vi.mocked(logoutAuthSessionWithSignOut);

function renderLogoutRoute(iconOnly = false) {
  return render(
    <ConfigProvider>
      <MessageFeedbackProvider>
        <MemoryRouter initialEntries={['/engineer']}>
          <Routes>
            <Route element={<LogoutButton iconOnly={iconOnly} />} path="/engineer" />
            <Route element={<div>login-page-marker</div>} path="/login" />
          </Routes>
        </MemoryRouter>
      </MessageFeedbackProvider>
    </ConfigProvider>,
  );
}

// 确认弹窗渲染在 portal 中：以 .ant-modal 容器作用域查找弹窗内按钮，
// 避免与触发按钮（可访问名称同为「退出登录」）混淆。
function getConfirmModal(): HTMLElement {
  const modal = document.querySelector('.ant-modal');

  if (!(modal instanceof HTMLElement)) {
    throw new Error('logout confirm modal not rendered');
  }

  return modal;
}

async function openConfirmModal() {
  fireEvent.click(screen.getByRole('button', { name: /退出登录/ }));

  await waitFor(() => {
    expect(screen.getByText('确认退出登录？')).toBeInTheDocument();
  });

  return getConfirmModal();
}

describe('LogoutButton', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('点击退出先弹确认；取消不发起任何退出请求', async () => {
    renderLogoutRoute();

    const modal = await openConfirmModal();
    // AntD 会在两个汉字按钮文字间自动插入空格（「取消」渲染为「取 消」）
    fireEvent.click(within(modal).getByRole('button', { name: /^取\s*消$/ }));

    // 取消语义：不发起退出请求，也不跳转登录页。
    // （jsdom 中 Modal 关闭动画不结束，断言以退出链路语义为准。）
    await waitFor(() => {
      expect(mockedLogout).not.toHaveBeenCalled();
    });
    expect(screen.queryByText('login-page-marker')).not.toBeInTheDocument();
  });

  it('确认后服务端清除成功则清理本地会话并返回登录页', async () => {
    mockedLogout.mockResolvedValue('ok');
    renderLogoutRoute();

    const modal = await openConfirmModal();
    fireEvent.click(within(modal).getByRole('button', { name: '退出登录' }));

    await waitFor(() => {
      expect(screen.getByText('login-page-marker')).toBeInTheDocument();
    });
    expect(mockedLogout).toHaveBeenCalledTimes(1);
  });

  it('服务端清除失败时留在原页、提示退出未完成并切换为重试态', async () => {
    mockedLogout.mockResolvedValue('sign-out-failed');
    renderLogoutRoute();

    const modal = await openConfirmModal();
    fireEvent.click(within(modal).getByRole('button', { name: '退出登录' }));

    // 不跳转：新标签页仍可能恢复登录，不能假装已退出
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /重试退出/ })).toBeInTheDocument();
    });
    expect(screen.queryByText('login-page-marker')).not.toBeInTheDocument();
    expect(mockedLogout).toHaveBeenCalledTimes(1);
  });

  it('重试态再次确认会重新发起退出', async () => {
    mockedLogout.mockResolvedValueOnce('sign-out-failed').mockResolvedValueOnce('ok');
    renderLogoutRoute();

    const modal = await openConfirmModal();
    fireEvent.click(within(modal).getByRole('button', { name: '退出登录' }));
    const retryButton = await screen.findByRole('button', { name: /重试退出/ });

    fireEvent.click(retryButton);
    const retryModal = getConfirmModal();
    fireEvent.click(within(retryModal).getByRole('button', { name: /重试退出/ }));

    await waitFor(() => {
      expect(screen.getByText('login-page-marker')).toBeInTheDocument();
    });
    expect(mockedLogout).toHaveBeenCalledTimes(2);
  });

  it('缓存清理异常（会话已清理）仍返回登录页', async () => {
    mockedLogout.mockRejectedValue(new Error('clear failed'));
    renderLogoutRoute();

    const modal = await openConfirmModal();
    fireEvent.click(within(modal).getByRole('button', { name: '退出登录' }));

    await waitFor(() => {
      expect(screen.getByText('login-page-marker')).toBeInTheDocument();
    });
  });

  it('退出请求在途时屏蔽重复提交', async () => {
    let resolveLogout: (value: 'ok') => void = () => {};
    mockedLogout.mockImplementation(
      () =>
        new Promise<'ok'>((resolve) => {
          resolveLogout = resolve;
        }),
    );
    renderLogoutRoute();

    const modal = await openConfirmModal();
    const okButton = within(modal).getByRole('button', { name: '退出登录' });
    fireEvent.click(okButton);

    await waitFor(() => {
      expect(okButton).toHaveClass('ant-btn-loading');
    });
    fireEvent.click(okButton);
    expect(mockedLogout).toHaveBeenCalledTimes(1);

    resolveLogout('ok');

    await waitFor(() => {
      expect(screen.getByText('login-page-marker')).toBeInTheDocument();
    });
  });

  it('iconOnly 态：圆形图标按钮不渲染文字，可访问名称由 aria-label 提供，确认后走退出链路', async () => {
    mockedLogout.mockResolvedValue('ok');
    renderLogoutRoute(true);

    const iconButton = screen.getByRole('button', { name: '退出登录' });

    expect(iconButton).toHaveTextContent('');
    expect(iconButton).toHaveClass('ant-btn-circle');
    expect(screen.queryByText('退出登录')).not.toBeInTheDocument();

    const modal = await openConfirmModal();
    fireEvent.click(within(modal).getByRole('button', { name: '退出登录' }));

    await waitFor(() => {
      expect(screen.getByText('login-page-marker')).toBeInTheDocument();
    });
    expect(mockedLogout).toHaveBeenCalledTimes(1);
  });
});
