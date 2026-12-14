// src/pages/engineer-repair-request-detail/index.tsx

/**
 * 工程师维修申请详情页：只装配，不含业务请求。
 *
 * - 路由参数解析是页面层对 URL 的窄职责：非正整数 ID 归一为 null，
 *   feature 对 null 走静态统一不可访问反馈，不产生 GraphQL 请求；
 * - 接单/回复可见性由页面层基于会话单值业务角色判定后以布尔传入：
 *   读权限继承不等于写权限，仅精确 ENGINEER 展示接单与回复提交入口；
 * - key 随路由参数强制隔离：参数直接变化时重建面板实例，
 *   上一申请的接单反馈/流程状态不带到下一申请；
 * - scopeKey 取「账号 + 会话代次」的窄身份：同一工单的结单本地只读事实
 *   只在该身份/会话内复用，换账号或同账号新会话不会继承旧会话事实；
 * - 详情展示、接单流程与反馈全部来自 feature 公开 barrel；
 * - 路由由 app/router 注册并复用 protectedRouteLoader。
 */

import { useCallback, useState } from 'react';
import { useParams } from 'react-router';

import { sampleCurrentAuthSessionIdentity, useAuthSession } from '@/features/auth-session';
import { WorkOrderSummaryEntryCard } from '@/features/maintenance-report';
import { EngineerRepairRequestDetailPanel } from '@/features/repair-request';
import { SourceSyncConflictAction } from '@/features/sync-conflict';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { PageHeader } from '@/shared/ui/page-header';

function parseRequestId(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }

  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function EngineerRepairRequestDetailPage() {
  const { requestId } = useParams<{ requestId: string }>();
  const { t } = useI18n();
  const back = usePageReturn('/engineer/repair-requests', t('engineerDetail.backToList'));
  const { session, status } = useAuthSession();
  const parsedRequestId = parseRequestId(requestId);
  // 请求外的窄身份（不含凭据）：账号 + 会话代次，随 auth-session 生命周期变化。
  const sessionIdentity = sampleCurrentAuthSessionIdentity();
  const sessionScopeKey = sessionIdentity
    ? `${sessionIdentity.accountId}:${sessionIdentity.epoch}`
    : 'anonymous';

  // session.role 是后端登录角色决策产出的单值业务角色；
  // SUPER_ADMIN 继承的是读权限，不展示接单/回复提交入口（后端守卫 + usecase 双重拦截仍在）。
  // canHandleAsEngineer 表达接单与回复共用的精确 ENGINEER 写身份，同时控制两个提交入口。
  const canHandleAsEngineer = status === 'authenticated' && session.role === 'ENGINEER';

  // U08/D02：结单后总结入口的窄刷新信号。
  // 只有「结单 mutation 成功 + 详情回读确认成功」的既有链路（含回读重试成功）
  // 才推进 token；卡片依赖 token 重新查询服务端资格，不靠前端猜测。
  // token 与工单 ID、会话身份（卡片 key 含 sessionScopeKey）共同绑定：
  // 切换工单/账号/会话时卡片重挂载并重新查询，旧请求随旧实例卸载被取消，
  // 旧信号与旧资格事实不进入新上下文。
  const [summaryRefreshToken, setSummaryRefreshToken] = useState(0);
  const handleClosureReadbackConfirmed = useCallback(() => {
    setSummaryRefreshToken((previous) => previous + 1);
  }, []);

  return (
    <div className="page-stack">
      <PageHeader
        back={back}
        description={t('engineer.detailDescription')}
        extra={
          parsedRequestId !== null && canHandleAsEngineer ? (
            <SourceSyncConflictAction
              repairRequestId={parsedRequestId}
              key={`${sessionScopeKey}:${parsedRequestId}`}
            />
          ) : null
        }
        eyebrow="Repair Request Detail"
        title={t('engineer.detailTitle')}
      />
      <EngineerRepairRequestDetailPanel
        canHandleAsEngineer={canHandleAsEngineer}
        key={parsedRequestId === null ? 'invalid' : `${sessionScopeKey}:${parsedRequestId}`}
        onClosureReadbackConfirmed={handleClosureReadbackConfirmed}
        requestId={parsedRequestId}
        scopeKey={sessionScopeKey}
      />
      {parsedRequestId !== null && canHandleAsEngineer ? (
        // §3.2 入口：结单详情进入同一工单的同一份总结（资格由服务端复核，
        // 未结单/非本人接单时卡片自我隐藏）。key 同时隔离路由参数与会话身份：
        // 换账号/新会话时重建实例，旧请求与旧资格事实不带入新上下文（U08/D03）。
        <WorkOrderSummaryEntryCard
          key={`summary:${sessionScopeKey}:${parsedRequestId}`}
          refreshToken={summaryRefreshToken}
          repairRequestId={parsedRequestId}
        />
      ) : null}
    </div>
  );
}
