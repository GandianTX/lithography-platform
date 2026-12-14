// src/features/admin-document-database/ui/admin-repair-requests-tab.tsx

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Descriptions,
  Divider,
  Drawer,
  Input,
  Pagination,
  Select,
  Skeleton,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import dayjs from 'dayjs';

import { type MessageKey, useI18n } from '@/shared/i18n';
import { triggerBrowserDownload } from '@/shared/ui/download-blob';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { KbSearchField, KbToolbarButton } from '@/shared/ui/knowledge-base';
import { resolveRepairClosureState } from '@/shared/ui/repair-request-status-labels';
import { StatusPill } from '@/shared/ui/status-pill';

import { useAdminRepairRequestSummary } from '../application/use-admin-document-detail';
import { useAdminDocumentList } from '../application/use-admin-document-list';
import { useDebouncedValue } from '../application/use-debounced-value';
import type {
  AdminRepairRequestFilter,
  AdminRepairRequestListItem,
} from '../infrastructure/admin-document-database.types';
import {
  downloadAdminRepairProcessFile,
  fetchAdminEquipmentModelOptions,
  fetchAdminRepairRequests,
} from '../infrastructure/admin-document-database-adapter';

import { AdminCreatedAtFilter } from './admin-created-at-filter';
import { type AdminCreatedAtRangeState, toAdminCreatedAtRange } from './admin-created-at-range';
import { toEffectiveAdminFilter } from './admin-effective-filter';
import { AdminListStates } from './admin-list-states';
import { AdminRepairRequestRevisionModal } from './admin-repair-request-revision-modal';

const HANDLING_RESULT_MESSAGE_KEYS: Record<string, MessageKey> = {
  FIXED: 'status.handlingResult.FIXED',
  PART_PURCHASED: 'status.handlingResult.PART_PURCHASED',
  PROVIDE_PLAN_SELF_EXECUTE: 'status.handlingResult.PROVIDE_PLAN_SELF_EXECUTE',
  INTERRUPTED: 'status.handlingResult.INTERRUPTED',
  UNREPAIRABLE: 'status.handlingResult.UNREPAIRABLE',
};

const HANDLING_STATUS_MESSAGE_KEYS: Record<string, MessageKey> = {
  IN_PROGRESS: 'status.handlingStatus.IN_PROGRESS',
  COMPLETED: 'status.handlingStatus.COMPLETED',
  UNRESOLVED: 'status.handlingStatus.UNRESOLVED',
};

const RESOLUTION_MESSAGE_KEYS: Record<string, MessageKey> = {
  PENDING: 'status.resolution.PENDING',
  RESOLVED: 'status.resolution.RESOLVED',
};

function enumLabel(
  value: string | null | undefined,
  keys: Record<string, MessageKey>,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return value && keys[value] ? t(keys[value]) : t('adminRepairRequest.detail.notRecorded');
}

type PersistedListViewState = {
  requestNoKeyword: string;
  customerKeyword: string;
  errorCode: string;
  isAccepted: boolean | undefined;
  equipmentModelId: number | undefined;
  createdAtFrom: string | null;
  createdAtTo: string | null;
  page: number;
};

function readPersistedListViewState(key: string | undefined): PersistedListViewState | null {
  if (!key) return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as PersistedListViewState) : null;
  } catch {
    return null;
  }
}

function toPersistedRange(from: string | null, to: string | null): AdminCreatedAtRangeState {
  if (!from && !to) return null;
  return [from ? dayjs(from) : null, to ? dayjs(to) : null];
}

/**
 * 列表工单真实进度：主状态由 closureStatus 与 closedAt 联合判定（未结单不得写成已结单），
 * 处理结果/状态为辅助事实；最后回复单独标注，避免把「已解决」误读成工单已结单。
 * 显式未结单显示「未结单」；字段缺失、非法值或状态与时间矛盾按不可确认展示。
 */
function AdminWorkOrderStatusCell({ record }: { record: AdminRepairRequestListItem }) {
  const { t, language } = useI18n();
  const closureState = resolveRepairClosureState(record.closureStatus, record.closedAt);
  const closed = closureState === 'CLOSED';
  const resultLabel = enumLabel(record.handlingResult, HANDLING_RESULT_MESSAGE_KEYS, t);
  const statusLabel = enumLabel(record.handlingStatus, HANDLING_STATUS_MESSAGE_KEYS, t);
  const translatedResult =
    record.handlingResult && language === 'en'
      ? {
          FIXED: t('adminOrders.fixed'),
          PART_PURCHASED: t('adminOrders.part'),
          PROVIDE_PLAN_SELF_EXECUTE: t('adminOrders.plan'),
          INTERRUPTED: t('adminOrders.interruptedResult'),
          UNREPAIRABLE: t('adminOrders.unrepairable'),
        }[record.handlingResult]
      : resultLabel;
  const translatedStatus =
    record.handlingStatus && language === 'en'
      ? {
          IN_PROGRESS: t('adminOrders.inProgress'),
          COMPLETED: t('adminOrders.completed'),
          UNRESOLVED: t('adminOrders.unresolved'),
        }[record.handlingStatus]
      : statusLabel;
  const showResultText =
    record.handlingResult !== null && !(closed && record.handlingResult === 'INTERRUPTED');

  return (
    <div className="admin-work-order-status">
      <div className="admin-work-order-status-badge">
        {closed ? (
          <StatusPill tone="ok">
            {record.handlingResult === 'INTERRUPTED'
              ? t('adminOrders.interrupted')
              : t('adminOrders.closed')}
          </StatusPill>
        ) : closureState === 'OPEN' ? (
          <StatusPill tone="warn">{t('adminOrders.open')}</StatusPill>
        ) : (
          <StatusPill tone="neutral">{t('adminOrders.unknown')}</StatusPill>
        )}
      </div>
      <div className="admin-work-order-status-details">
        {showResultText ? <span>{translatedResult}</span> : null}
        <span>
          {closed
            ? record.closedAt
              ? t('adminOrders.closedAt', { date: formatDateTimeText(record.closedAt) })
              : t('adminOrders.closed')
            : closureState === 'UNKNOWN'
              ? t('adminOrders.unknownProcessing', {
                  status: translatedStatus ?? t('adminOrders.unrecorded'),
                })
              : t('adminOrders.processing', {
                  status: translatedStatus ?? t('adminOrders.unrecorded'),
                })}
        </span>
        {record.latestResolutionStatus ? (
          <span>
            {t('adminOrders.latestReply', {
              status: t(
                record.latestResolutionStatus === 'RESOLVED'
                  ? 'adminOrders.resolved'
                  : 'adminOrders.inProgress',
              ),
            })}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** 维修申请标签：管理员全局只读列表 + 组合筛选 + 详情入口
 *
 * PR3 R7 S5：整体迁入单张知识库卡（卡内工具区 + 主搜索 + 筛选展开区 +
 * 紧凑表格 + 卡底分页）；精确条件全部保留，仅常态入口收进「筛选」。
 *
 * 详情有两种承载方式：
 * - 传入 onOpenDetail（工单管理页）：点击详情进入独立详情页；
 * - 未传入（文档数据库内嵌标签）：保持原有侧边抽屉。
 * viewStateKey 用于从详情返回时尽量恢复筛选与分页。 */
export function AdminRepairRequestsTab({
  onOpenDetail,
  organizationId,
  viewStateKey,
}: {
  onOpenDetail?: (requestId: number) => void;
  organizationId?: number;
  viewStateKey?: string;
} = {}) {
  const { t } = useI18n();
  const [persisted] = useState(() => readPersistedListViewState(viewStateKey));
  const [requestNoKeyword, setRequestNoKeyword] = useState(persisted?.requestNoKeyword ?? '');
  const [customerKeyword, setCustomerKeyword] = useState(persisted?.customerKeyword ?? '');
  const [errorCode, setErrorCode] = useState(persisted?.errorCode ?? '');
  const [isAccepted, setIsAccepted] = useState<boolean | undefined>(persisted?.isAccepted);
  const [equipmentModelId, setEquipmentModelId] = useState<number | undefined>(
    persisted?.equipmentModelId,
  );
  const [createdAtRange, setCreatedAtRange] = useState<AdminCreatedAtRangeState>(() =>
    toPersistedRange(persisted?.createdAtFrom ?? null, persisted?.createdAtTo ?? null),
  );
  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [summaryRequestId, setSummaryRequestId] = useState<number | null>(null);
  const detailOpenerRef = useRef<HTMLElement | null>(null);
  const [revisionOpen, setRevisionOpen] = useState(false);
  // 设备型号下拉：调用本 feature 自己的 adapter（fetchAdminEquipmentModelOptions），
  // 保持 feature 之间不直接跨依赖（frontend/docs/dependency-rules.md）。
  // 注：equipmentModels 查询目前在 reference-document / repair-request / 本 feature
  //   三处各自实现，后续宜提升为 entity/shared 公开读 API 统一去重（PR3 review 建议项）。
  const [modelOptions, setModelOptions] = useState<
    { id: number; modelCode: string; modelName: string }[]
  >([]);
  const [modelsFailed, setModelsFailed] = useState(false);

  const handleDownloadAttachment = useCallback(
    async (fileId: string): Promise<{ ok: boolean; message?: string }> => {
      const result = await downloadAdminRepairProcessFile(fileId);
      if (!result.ok) return { ok: false, message: result.message };
      triggerBrowserDownload(result.blob, result.filename);
      return { ok: true };
    },
    [],
  );

  useEffect(() => {
    let disposed = false;

    fetchAdminEquipmentModelOptions()
      .then((models) => {
        if (!disposed) {
          setModelOptions(models);
        }
      })
      .catch(() => {
        if (!disposed) {
          setModelsFailed(true);
        }
      });

    return () => {
      disposed = true;
    };
  }, []);

  const debouncedRequestNo = useDebouncedValue(requestNoKeyword.trim());
  const debouncedCustomer = useDebouncedValue(customerKeyword.trim());
  const debouncedErrorCode = useDebouncedValue(errorCode.trim());
  const timeFilter = toAdminCreatedAtRange(createdAtRange);

  // R4 有效筛选单一真源：请求参数、reloadKey、hasActiveFilter 从同一份对象派生
  const effectiveFilter = useMemo(
    () =>
      toEffectiveAdminFilter<AdminRepairRequestFilter>({
        requestNo: debouncedRequestNo,
        customerKeyword: debouncedCustomer,
        errorCode: debouncedErrorCode,
        isAccepted,
        equipmentModelId,
        ...timeFilter,
      }),
    [
      debouncedRequestNo,
      debouncedCustomer,
      debouncedErrorCode,
      isAccepted,
      equipmentModelId,
      timeFilter,
    ],
  );
  // 筛选变化触发回第 1 页；请求序号竞态防护在列表 hook 内
  const reloadKey = JSON.stringify(effectiveFilter);
  const hasActiveFilter = Object.keys(effectiveFilter).length > 0;

  const resetFilters = () => {
    setRequestNoKeyword('');
    setCustomerKeyword('');
    setErrorCode('');
    setIsAccepted(undefined);
    setEquipmentModelId(undefined);
    setCreatedAtRange(null);
  };

  const fetcher = useMemo(
    () => (page: number, pageSize: number) =>
      fetchAdminRepairRequests(
        page,
        pageSize,
        organizationId === undefined ? effectiveFilter : { ...effectiveFilter, organizationId },
      ),
    [effectiveFilter, organizationId],
  );

  const { state, goToPage, reload } = useAdminDocumentList<AdminRepairRequestListItem>(
    fetcher,
    reloadKey,
    {
      failureMessage: t('adminOrders.loadFailed'),
      initialPage: persisted?.page ?? 1,
    },
  );
  const summary = useAdminRepairRequestSummary(summaryRequestId);

  // 从独立详情页返回时恢复筛选与分页（仅工单管理页启用）
  useEffect(() => {
    if (!viewStateKey) return;
    const snapshot: PersistedListViewState = {
      requestNoKeyword,
      customerKeyword,
      errorCode,
      isAccepted,
      equipmentModelId,
      createdAtFrom: createdAtRange?.[0]?.toISOString() ?? null,
      createdAtTo: createdAtRange?.[1]?.toISOString() ?? null,
      page: state.status === 'ready' ? state.page : (persisted?.page ?? 1),
    };
    try {
      window.sessionStorage.setItem(viewStateKey, JSON.stringify(snapshot));
    } catch {
      // 会话存储不可用时忽略，不阻断列表
    }
  }, [
    viewStateKey,
    requestNoKeyword,
    customerKeyword,
    errorCode,
    isAccepted,
    equipmentModelId,
    createdAtRange,
    state,
    persisted,
  ]);

  const openDetail = useCallback(
    (requestId: number) => {
      if (onOpenDetail) {
        onOpenDetail(requestId);
        return;
      }
      detailOpenerRef.current = document.activeElement as HTMLElement | null;
      setSummaryRequestId(requestId);
    },
    [onOpenDetail],
  );

  // 紧凑列宽 + ellipsis/Tooltip：scroll.x 约 1144，1366 视口即可完整可见；
  // 操作列 fixed right 作为窄视口下的可发现性保障（字段一个不删，PR3 R7 S5/视觉报告 3.5）
  const columns = useMemo<TableColumnsType<AdminRepairRequestListItem>>(
    () => [
      // 申请编号 / 客户为变长文本：与公司、设备型号同用 ellipsis + Tooltip，
      // 避免长昵称或真实 RR 编号在紧凑列宽下换行把行高撑到两行（PR3 R7 S5 表格密度）
      {
        dataIndex: 'requestNo',
        key: 'requestNo',
        ellipsis: true,
        render: (value: string) => (
          <Tooltip title={value}>
            <span>{value}</span>
          </Tooltip>
        ),
        title: t('adminOrders.number'),
        width: 136,
      },
      {
        dataIndex: 'customerNickname',
        key: 'customerNickname',
        ellipsis: true,
        render: (value: string) => (
          <Tooltip title={value}>
            <span>{value}</span>
          </Tooltip>
        ),
        title: t('adminOrders.customer'),
        width: 92,
      },
      {
        dataIndex: 'companyName',
        key: 'companyName',
        ellipsis: true,
        render: (value: string | null) => (
          <Tooltip title={value ?? '—'}>
            <span>{value ?? '—'}</span>
          </Tooltip>
        ),
        title: t('adminOrders.company'),
        width: 136,
      },
      {
        dataIndex: 'equipmentModelName',
        key: 'equipmentModelName',
        ellipsis: true,
        render: (value: string) => (
          <Tooltip title={value}>
            <span>{value}</span>
          </Tooltip>
        ),
        title: t('adminOrders.model'),
        width: 168,
      },
      {
        dataIndex: 'errorCode',
        key: 'errorCode',
        // 2026-12-06 P22：错误码为变长文本，需与其余文本列同样 ellipsis + Tooltip，
        // 否则长错误码换行会把整行撑到 300px 以上（实测长文本数据下行高 321px）。
        ellipsis: true,
        render: (value: string) => (
          <Tooltip title={value}>
            <span>{value}</span>
          </Tooltip>
        ),
        title: t('adminOrders.error'),
        width: 92,
      },
      {
        dataIndex: 'isAccepted',
        key: 'isAccepted',
        render: (value: boolean) =>
          value ? (
            <StatusPill tone="ok">{t('adminOrders.accepted')}</StatusPill>
          ) : (
            <StatusPill tone="warn">{t('adminOrders.pending')}</StatusPill>
          ),
        title: t('adminOrders.acceptance'),
        width: 92,
      },
      {
        dataIndex: 'closureStatus',
        key: 'workOrderStatus',
        render: (_value, record) => <AdminWorkOrderStatusCell record={record} />,
        title: t('adminOrders.orderStatus'),
        width: 196,
      },
      {
        dataIndex: 'createdAt',
        key: 'createdAt',
        render: (value: string) => formatDateTimeText(value),
        title: t('adminOrders.created'),
        width: 140,
      },
      {
        fixed: 'right',
        key: 'actions',
        render: (_value, record) => (
          <Button onClick={() => openDetail(record.id)}>{t('adminOrders.details')}</Button>
        ),
        title: t('adminOrders.actions'),
        width: 92,
      },
    ],
    [openDetail, t],
  );

  return (
    <div className="kb-card admin-repair-requests-table">
      {/* 卡内工具区（PR3 R7 S5）：主搜索 + 筛选入口；其余精确条件全部保留，
          只是从常态平铺收进「筛选」展开区（视觉报告 3.4 工具区差异） */}
      <div className="kb-toolbar">
        <KbSearchField
          clearLabel={t('adminOrders.clearSearch')}
          onChange={setRequestNoKeyword}
          placeholder={t('adminOrders.search')}
          value={requestNoKeyword}
        />
        <KbToolbarButton
          active={hasActiveFilter}
          aria-expanded={filterPanelOpen}
          onClick={() => setFilterPanelOpen((previous) => !previous)}
        >
          {t('adminOrders.filter')}
        </KbToolbarButton>
      </div>

      {filterPanelOpen ? (
        <div className="kb-filter-panel">
          <Input
            allowClear
            maxLength={100}
            placeholder={t('adminOrders.searchCustomer')}
            style={{ width: 200 }}
            value={customerKeyword}
            onChange={(event) => setCustomerKeyword(event.target.value)}
          />
          <Input
            allowClear
            maxLength={100}
            placeholder={t('adminOrders.searchError')}
            style={{ width: 150 }}
            value={errorCode}
            onChange={(event) => setErrorCode(event.target.value)}
          />
          <Select
            allowClear
            placeholder={t('adminOrders.acceptance')}
            style={{ width: 130 }}
            value={isAccepted}
            onChange={(value) => setIsAccepted(value)}
            options={[
              { label: t('adminOrders.accepted'), value: true },
              { label: t('adminOrders.pending'), value: false },
            ]}
          />
          <Select
            allowClear
            placeholder={t('adminOrders.model')}
            style={{ width: 220 }}
            value={equipmentModelId}
            onChange={(value) => setEquipmentModelId(value)}
            options={modelOptions.map((model) => ({
              label: `${model.modelName}（${model.modelCode}）`,
              value: model.id,
            }))}
          />
          <AdminCreatedAtFilter onChange={setCreatedAtRange} value={createdAtRange} />
          <KbToolbarButton onClick={resetFilters}>{t('adminOrders.reset')}</KbToolbarButton>
        </div>
      ) : null}

      {modelsFailed ? (
        /* 型号告警与表格同卡（PR3 R7 S5 四态同卡要求） */
        <div className="kb-card-state">
          <Alert showIcon title={t('adminOrders.modelFailed')} type="warning" />
        </div>
      ) : null}

      <AdminListStates
        emptyLabel={t('adminOrders.empty')}
        filteredEmptyLabel={t('adminOrders.filteredEmpty')}
        hasActiveFilter={hasActiveFilter}
        onRetry={reload}
        state={state}
        variant="knowledge-base"
      >
        {state.status === 'ready' && state.total > 0 ? (
          <>
            <div className="kb-table-scope">
              <Table<AdminRepairRequestListItem>
                columns={columns}
                dataSource={state.items}
                pagination={false}
                rowKey="id"
                scroll={{ x: 1144 }}
                // 2026-12-06 P22：固定列宽布局，按列定义宽度渲染并由 ellipsis 省略，
                // 避免超长字段换行把行高撑高（与工程师维修申请列表口径一致）。
                tableLayout="fixed"
              />
            </div>
            <div className="kb-card-footer">
              <span>{t('adminOrders.total', { count: state.total })}</span>
              <Pagination
                current={state.page}
                onChange={goToPage}
                pageSize={state.pageSize}
                showSizeChanger={false}
                size="small"
                total={state.total}
              />
            </div>
          </>
        ) : null}
      </AdminListStates>

      <Drawer
        destroyOnHidden
        extra={
          summary.state.status === 'ready' ? (
            <Button onClick={() => setRevisionOpen(true)} size="small" type="primary">
              {t('adminRepairRequest.drawer.revise')}
            </Button>
          ) : null
        }
        onClose={() => {
          setRevisionOpen(false);
          setSummaryRequestId(null);
          const opener = detailOpenerRef.current;
          detailOpenerRef.current = null;
          window.setTimeout(() => opener?.focus(), 350);
        }}
        open={summaryRequestId !== null}
        title={
          summary.state.status === 'ready'
            ? t('adminRepairRequest.drawer.titleWithNo', {
                requestNo: summary.state.detail.requestNo,
              })
            : t('adminRepairRequest.drawer.title')
        }
        size="large"
      >
        {summary.state.status === 'loading' ? <Skeleton active /> : null}
        {summary.state.status === 'failed' ? (
          <Alert
            action={
              <Button onClick={summary.retry} size="small">
                {t('adminRepairRequest.detail.retry')}
              </Button>
            }
            title={summary.state.message}
            showIcon
            type="error"
          />
        ) : null}
        {summary.state.status === 'ready' ? (
          <div className="flex flex-col gap-4">
            <Descriptions
              column={1}
              items={[
                {
                  key: 'customer',
                  label: t('adminRepairRequest.detail.customer'),
                  children: summary.state.detail.customerNickname,
                },
                {
                  key: 'company',
                  label: t('adminRepairRequest.detail.company'),
                  children: summary.state.detail.companyName ?? '—',
                },
                {
                  key: 'model',
                  label: t('adminRepairRequest.detail.model'),
                  children: `${summary.state.detail.equipmentModelName}（${summary.state.detail.equipmentModelCode}）`,
                },
                {
                  key: 'errorCode',
                  label: t('adminRepairRequest.detail.errorCode'),
                  children: summary.state.detail.errorCode,
                },
                {
                  key: 'fault',
                  label: t('adminRepairRequest.detail.faultDescription'),
                  children: summary.state.detail.faultDescription || '—',
                },
                {
                  key: 'accepted',
                  label: t('adminRepairRequest.detail.accepted'),
                  children: summary.state.detail.isAccepted
                    ? `${summary.state.detail.acceptedByEngineerNickname ?? '—'} · ${summary.state.detail.acceptedAt ? formatDateTimeText(summary.state.detail.acceptedAt) : '—'}`
                    : t('adminRepairRequest.detail.pendingAcceptance'),
                },
                {
                  key: 'createdAt',
                  label: t('adminRepairRequest.detail.createdAt'),
                  children: formatDateTimeText(summary.state.detail.createdAt),
                },
                {
                  key: 'revision',
                  label: t('adminRepairRequest.detail.revision'),
                  children: `v${summary.state.detail.currentRevisionNo}`,
                },
              ]}
              size="small"
            />

            <div>
              <p className="mb-2 font-medium">{t('adminRepairRequest.detail.content')}</p>
              <pre className="max-h-[420px] overflow-auto rounded border border-[var(--panel-border)] bg-[var(--filter-bar-bg)] p-3 text-xs whitespace-pre-wrap">
                {summary.state.detail.contentMd}
              </pre>
            </div>

            <Divider style={{ marginBlock: 0 }} />

            <div>
              <p className="mb-2 font-medium">{t('adminRepairRequest.drawer.resultSection')}</p>
              <Descriptions
                column={1}
                items={[
                  {
                    key: 'handlingResult',
                    label: t('adminRepairRequest.detail.handlingResult'),
                    children: enumLabel(
                      summary.state.detail.handlingResult,
                      HANDLING_RESULT_MESSAGE_KEYS,
                      t,
                    ),
                  },
                  {
                    key: 'handlingStatus',
                    label: t('adminRepairRequest.detail.handlingStatus'),
                    children: enumLabel(
                      summary.state.detail.handlingStatus,
                      HANDLING_STATUS_MESSAGE_KEYS,
                      t,
                    ),
                  },
                  {
                    key: 'latestResolutionStatus',
                    label: t('adminRepairRequest.detail.latestResolutionStatus'),
                    children: enumLabel(
                      summary.state.detail.latestResolutionStatus,
                      RESOLUTION_MESSAGE_KEYS,
                      t,
                    ),
                  },
                  {
                    key: 'closureStatus',
                    label: t('adminRepairRequest.detail.closureStatus'),
                    children: (() => {
                      const closureState = resolveRepairClosureState(
                        summary.state.detail.closureStatus,
                        summary.state.detail.closedAt,
                      );
                      return closureState === 'CLOSED'
                        ? t('adminRepairRequest.detail.closed')
                        : closureState === 'OPEN'
                          ? t('adminRepairRequest.detail.open')
                          : t('adminRepairRequest.drawer.unknownMissing');
                    })(),
                  },
                  {
                    key: 'closedAt',
                    label: t('adminRepairRequest.detail.closedAt'),
                    children: summary.state.detail.closedAt
                      ? formatDateTimeText(summary.state.detail.closedAt)
                      : '—',
                  },
                  {
                    key: 'closureReason',
                    label: t('adminRepairRequest.detail.closureReason'),
                    children: summary.state.detail.closureReason || '—',
                  },
                ]}
                size="small"
              />
            </div>

            <Divider style={{ marginBlock: 0 }} />

            <div>
              <p className="mb-2 font-medium">{t('adminRepairRequest.detail.process')}</p>
              {summary.state.detail.processEntries.length === 0 ? (
                <p className="text-text-tertiary text-sm">
                  {t('adminRepairRequest.detail.processEmpty')}
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  {summary.state.detail.processEntries.map((entry) => (
                    <div className="rounded border border-[var(--panel-border)] p-3" key={entry.id}>
                      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
                        <Tag>v{entry.versionNo}</Tag>
                        <span>{formatDateTimeText(entry.createdAt)}</span>
                        <span>
                          {t('adminRepairRequest.detail.timeSource')}{' '}
                          {entry.timeSource === 'SERVER'
                            ? t('adminRepairRequest.detail.server')
                            : t('adminRepairRequest.detail.manual')}
                        </span>
                        {entry.file ? (
                          <span>
                            {t('adminRepairRequest.revisionModal.original')}
                            {entry.file.originalFilename}（{entry.file.byteSize}{' '}
                            {t('adminRepairRequest.detail.bytes')}）
                          </span>
                        ) : null}
                      </div>
                      <p className="whitespace-pre-wrap text-sm">{entry.operationText}</p>
                      {entry.testResult ? (
                        <p className="text-text-secondary mt-1 text-xs">
                          {t('adminRepairRequest.drawer.testResult')}
                          {entry.testResult}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <Divider style={{ marginBlock: 0 }} />

            <div>
              <p className="mb-2 font-medium">{t('adminRepairRequest.detail.customerReplies')}</p>
              {summary.state.detail.responses.length === 0 ? (
                <p className="text-text-tertiary text-sm">
                  {t('adminRepairRequest.detail.repliesEmpty')}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {summary.state.detail.responses.map((response) => (
                    <div
                      className="rounded border border-[var(--panel-border)] p-3"
                      key={response.id}
                    >
                      <div className="text-text-secondary mb-1 flex flex-wrap items-center gap-x-3 text-xs">
                        <span>{response.engineerNickname}</span>
                        <span>{formatDateTimeText(response.createdAt)}</span>
                        <Tag color={response.resolutionStatus === 'RESOLVED' ? 'blue' : 'blue'}>
                          {enumLabel(response.resolutionStatus, RESOLUTION_MESSAGE_KEYS, t)}
                        </Tag>
                      </div>
                      <p className="whitespace-pre-wrap text-sm">{response.responseText}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <Divider style={{ marginBlock: 0 }} />

            <div>
              <p className="mb-2 font-medium">{t('adminRepairRequest.drawer.revisionHistory')}</p>
              {summary.state.detail.revisions.length === 0 ? (
                <p className="text-text-tertiary text-sm">
                  {t('adminRepairRequest.drawer.revisionEmpty')}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {summary.state.detail.revisions.map((revision) => (
                    <div
                      className="rounded border border-[var(--panel-border)] p-3 text-sm"
                      key={revision.revisionNo}
                    >
                      <div className="text-text-secondary mb-1 flex flex-wrap items-center gap-x-3 text-xs">
                        <Tag>
                          v{revision.previousVersion} → v{revision.revisionNo}
                        </Tag>
                        <span>{revision.actorNickname}</span>
                        <span>{formatDateTimeText(revision.createdAt)}</span>
                      </div>
                      <p className="whitespace-pre-wrap">{revision.reason}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </Drawer>

      {summary.state.status === 'ready' ? (
        <AdminRepairRequestRevisionModal
          detail={summary.state.detail}
          key={`${summary.state.detail.id}:${summary.state.detail.currentRevisionNo}:${revisionOpen}`}
          onClose={() => setRevisionOpen(false)}
          onDownloadAttachment={handleDownloadAttachment}
          onSaved={summary.reload}
          open={revisionOpen}
        />
      ) : null}
    </div>
  );
}
