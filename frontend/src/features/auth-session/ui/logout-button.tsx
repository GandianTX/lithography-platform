// src/features/auth-session/ui/logout-button.tsx

import { useState } from 'react';
import { LogoutOutlined } from '@ant-design/icons';
import { Button, Modal, Tooltip } from 'antd';
import { useNavigate } from 'react-router';

import { useI18n } from '@/shared/i18n';
import { useMessageFeedback } from '@/shared/ui/message-feedback';

import { logoutAuthSessionWithSignOut } from '../auth-session-entry';

type LogoutButtonProps = {
  /** 圆形图标态（侧栏展开/折叠共用）：仅渲染图标，可访问名称由 aria-label/Tooltip 提供。 */
  iconOnly?: boolean;
};

/**
 * 退出登录（U07/B05：紧凑圆形图标按钮 + 中英文确认弹窗）。
 *
 * 确认语义：点击按钮先弹出确认；取消不发任何退出请求。
 * 确认后沿用既有顺序语义（浏览器会话开启时）：先请服务端清除 Cookie，成功后才清
 * 本地会话与缓存并广播退出事件。服务端清除失败时**留在原页**、保留本地会话，
 * 关闭弹窗并明确提示「退出未完成」，按钮切换成重试态——不能把「本地已清空」
 * 说成「已退出」，否则新标签页仍可能恢复登录。
 */
export function LogoutButton({ iconOnly = false }: LogoutButtonProps = {}) {
  const navigate = useNavigate();
  const { t } = useI18n();
  const notify = useMessageFeedback();
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  async function handleConfirmedLogout() {
    if (isLoggingOut) {
      return;
    }

    setIsLoggingOut(true);
    setSignOutFailed(false);

    try {
      const outcome = await logoutAuthSessionWithSignOut();

      if (outcome === 'sign-out-failed') {
        setSignOutFailed(true);
        setIsConfirmOpen(false);
        notify({ type: 'error', text: t('auth.logoutIncomplete') });

        return;
      }
    } catch {
      // 服务端清除已成功、仅缓存清理失败：会话真源已清理，仍回登录页
      // （与既有失效链路同口径），不把用户留在半退出状态。
    } finally {
      setIsLoggingOut(false);
    }

    setIsConfirmOpen(false);
    navigate('/login');
  }

  const label = signOutFailed ? t('auth.logoutRetry') : t('layout.logout');

  // 侧栏（iconOnly）使用紧凑圆形图标按钮；页面内调用点保留文字按钮。
  // 两种形态都先经确认弹窗，取消一律不发起退出请求。
  const button = (
    <Button
      aria-label={label}
      danger={signOutFailed}
      disabled={isLoggingOut}
      icon={iconOnly ? <LogoutOutlined /> : undefined}
      loading={isLoggingOut}
      shape={iconOnly ? 'circle' : undefined}
      onClick={() => setIsConfirmOpen(true)}
    >
      {iconOnly ? null : label}
    </Button>
  );

  const tooltipTitle = signOutFailed ? t('auth.logoutIncomplete') : t('layout.logout');

  return (
    <>
      <Tooltip title={tooltipTitle}>{button}</Tooltip>
      <Modal
        cancelText={t('layout.logoutConfirmCancel')}
        confirmLoading={isLoggingOut}
        destroyOnHidden
        okButtonProps={{ danger: true }}
        okText={signOutFailed ? t('auth.logoutRetry') : t('layout.logoutConfirmOk')}
        open={isConfirmOpen}
        title={t('layout.logoutConfirmTitle')}
        onCancel={() => {
          // 提交中不允许关闭，避免重复触发或半途放弃时状态不可见
          if (!isLoggingOut) {
            setIsConfirmOpen(false);
          }
        }}
        onOk={() => void handleConfirmedLogout()}
      >
        <p>{t('layout.logoutConfirmDescription')}</p>
      </Modal>
    </>
  );
}
