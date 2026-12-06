// src/features/admin-document-database/ui/admin-ai-conversations-tab.tsx

import { useCallback, useMemo, useState } from 'react';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Drawer,
  Empty,
  Input,
  Pagination,
  Select,
  Skeleton,
  Table,
  Tag,
} from 'antd';

import { base64ToBlob, saveBlobAsFile } from '@/shared/download';
import { useI18n } from '@/shared/i18n';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { KbSearchField, KbToolbarButton } from '@/shared/ui/knowledge-base';
import { StatusPill } from '@/shared/ui/status-pill';

import {
  useAdminAiConversationDetail,
  useAdminAiConversationMessages,
} from '../application/use-admin-document-detail';
import { useAdminDocumentList } from '../application/use-admin-document-list';
import { useDebouncedValue } from '../application/use-debounced-value';
import type {
  AdminAiConversationDetail,
  AdminAiConversationFilter,
  AdminAiConversationListItem,
  AdminAiMessageAnalysisStatus,
  AdminAiMessageListItem,
} from '../infrastructure/admin-document-database.types';
import {
  exportAdminAiConversationPdf,
  fetchAdminAiConversations,
} from '../infrastructure/admin-document-database-adapter';

import { AdminCreatedAtFilter } from './admin-created-at-filter';
import { type AdminCreatedAtRangeState, toAdminCreatedAtRange } from './admin-created-at-range';
import { toEffectiveAdminFilter } from './admin-effective-filter';
import { AdminListStates } from './admin-list-states';

const MESSAGE_ROLE_TAG_COLORS: Record<AdminAiMessageListItem['role'], string> = {
  USER: 'blue',
  ASSISTANT: 'blue',
  SYSTEM: 'default',
  TOOL: 'orange',
};

const ANALYSIS_STATUS_TAG_COLORS: Record<AdminAiMessageAnalysisStatus, string> = {
  PENDING: 'gold',
  RUNNING: 'blue',
  SUCCEEDED: 'blue',
  FAILED: 'red',
};

/** AI 会话标签：全局会话列表 + 消息详情 Drawer（服务端按 messageSeq ASC + id ASC 稳定排序）
 *
 * PR3 R7 S5：迁入单张知识库卡（卡内工具区 + 主搜索 + 筛选展开区 + 紧凑表格 +
 * 卡底分页）；会话状态等精确条件收进「筛选」展开区，能力不减。 */
export function AdminAiConversationsTab() {
  const { t } = useI18n();
  const conversationStatusLabels: Record<AdminAiConversationListItem['status'], string> = {
    ACTIVE: t('adminAi.active'),
    COMPLETED: t('adminAi.done'),
  };
  const messageRoleLabels: Record<AdminAiMessageListItem['role'], string> = {
    USER: t('adminAi.roleUser'),
    ASSISTANT: t('adminAi.roleAssistant'),
    SYSTEM: t('adminAi.roleSystem'),
    TOOL: t('adminAi.roleTool'),
  };
  const [requestNoKeyword, setRequestNoKeyword] = useState('');
  const [engineerKeyword, setEngineerKeyword] = useState('');
  const [status, setStatus] = useState<AdminAiConversationListItem['status'] | undefined>(
    undefined,
  );
  const [createdAtRange, setCreatedAtRange] = useState<AdminCreatedAtRangeState>(null);
  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [messagesConversationId, setMessagesConversationId] = useState<number | null>(null);
  const [messagesPage, setMessagesPage] = useState(1);
  const [qaConversationId, setQaConversationId] = useState<number | null>(null);
  const [exportingId, setExportingId] = useState<number | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const debouncedRequestNo = useDebouncedValue(requestNoKeyword.trim());
  const debouncedEngineer = useDebouncedValue(engineerKeyword.trim());
  const timeFilter = toAdminCreatedAtRange(createdAtRange);

  // R4 有效筛选单一真源：请求参数、reloadKey、hasActiveFilter 从同一份对象派生
  const effectiveFilter = useMemo(
    () =>
      toEffectiveAdminFilter<AdminAiConversationFilter>({
        requestNo: debouncedRequestNo,
        engineerKeyword: debouncedEngineer,
        status,
        ...timeFilter,
      }),
    [debouncedRequestNo, debouncedEngineer, status, timeFilter],
  );
  // 筛选变化触发回第 1 页；请求序号竞态防护在列表 hook 内
  const reloadKey = JSON.stringify(effectiveFilter);
  const hasActiveFilter = Object.keys(effectiveFilter).length > 0;

  /**
   * 导出会话 PDF（任务 05 · S4.2 · R039-01）。
   *
   * 管理员只有读取与授权导出的能力；导出按服务端固定的内容版本生成，
   * 导出期间追加的消息不混入。受控原始 JSON 不在此提供入口。
   */
  const handleExportPdf = useCallback(
    async (record: AdminAiConversationListItem) => {
      setExportingId(record.id);
      setExportError(null);
      setExportNotice(null);

      try {
        const result = await exportAdminAiConversationPdf({
          contentVersion: record.contentVersion,
          conversationId: record.id,
        });
        saveBlobAsFile(base64ToBlob(result.contentBase64, result.mimeType), result.filename);
        setExportNotice(
          t('adminAi.exportNotice', {
            filename: result.filename,
            version: result.contentVersion,
            sequence: result.lastMessageSeq,
          }),
        );
      } catch {
        setExportError(t('adminAi.exportFailed'));
      } finally {
        setExportingId(null);
      }
    },
    [t],
  );

  const resetFilters = () => {
    setRequestNoKeyword('');
    setEngineerKeyword('');
    setStatus(undefined);
    setCreatedAtRange(null);
  };

  const fetcher = useMemo(
    () => (page: number, pageSize: number) =>
      fetchAdminAiConversations(page, pageSize, effectiveFilter),
    [effectiveFilter],
  );

  const { state, goToPage, reload } = useAdminDocumentList<AdminAiConversationListItem>(
    fetcher,
    reloadKey,
    { failureMessage: t('adminAi.loadFailed') },
  );
  const messages = useAdminAiConversationMessages(messagesConversationId, messagesPage);
  const qaDetail = useAdminAiConversationDetail(qaConversationId);

  // 紧凑列宽：scroll.x 由 1180 收紧到 856，两个验收视口下无需表格内部横滚（视觉报告 3.5）
  const columns = useMemo<TableColumnsType<AdminAiConversationListItem>>(
    () => [
      {
        dataIndex: 'engineerNickname',
        key: 'engineerNickname',
        title: t('adminAi.engineer'),
        width: 92,
      },
      {
        dataIndex: 'status',
        key: 'status',
        render: (value: AdminAiConversationListItem['status']) => (
          <StatusPill tone={value === 'ACTIVE' ? 'ok' : 'neutral'}>
            {t(value === 'ACTIVE' ? 'adminAi.active' : 'adminAi.done')}
          </StatusPill>
        ),
        title: t('adminAi.status'),
        width: 92,
      },
      { dataIndex: 'requestNo', key: 'requestNo', title: t('adminAi.request'), width: 136 },
      { dataIndex: 'messageCount', key: 'messageCount', title: t('adminAi.messages'), width: 80 },
      { dataIndex: 'reportCount', key: 'reportCount', title: t('adminAi.reports'), width: 80 },
      {
        dataIndex: 'createdAt',
        key: 'createdAt',
        render: (value: string) => formatDateTimeText(value),
        title: t('adminAi.created'),
        width: 140,
      },
      {
        dataIndex: 'completedAt',
        key: 'completedAt',
        render: (value: string | null) => (value ? formatDateTimeText(value) : '—'),
        title: t('adminAi.completed'),
        width: 140,
      },
      {
        key: 'actions',
        render: (_value, record) => (
          <div className="admin-ai-conversation-actions">
            <Button
              onClick={() => {
                setMessagesPage(1);
                setMessagesConversationId(record.id);
              }}
            >
              {t('adminAi.messageDetail')}
            </Button>
            <Button
              onClick={() => {
                setQaConversationId(record.id);
              }}
            >
              {t('adminAi.viewQa')}
            </Button>
            <Button
              disabled={exportingId !== null}
              loading={exportingId === record.id}
              onClick={() => {
                void handleExportPdf(record);
              }}
            >
              {t('adminAi.export')}
            </Button>
          </div>
        ),
        title: t('adminAi.actions'),
        width: 330,
      },
    ],
    [exportingId, handleExportPdf, t],
  );

  return (
    <div className="kb-card admin-ai-conversations-table">
      {exportError !== null ? (
        <Alert
          closable
          onClose={() => setExportError(null)}
          showIcon
          title={exportError}
          type="error"
        />
      ) : null}
      {exportNotice !== null ? (
        <Alert
          closable
          onClose={() => setExportNotice(null)}
          showIcon
          title={exportNotice}
          type="success"
        />
      ) : null}
      {/* 卡内工具区（PR3 R7 S5）：主搜索 + 筛选入口；会话状态/工程师/时间收进展开区 */}
      <div className="kb-toolbar">
        <KbSearchField
          clearLabel={t('adminAi.clearSearch')}
          onChange={setRequestNoKeyword}
          placeholder={t('adminAi.searchRequest')}
          value={requestNoKeyword}
        />
        <KbToolbarButton
          active={hasActiveFilter}
          aria-expanded={filterPanelOpen}
          onClick={() => setFilterPanelOpen((previous) => !previous)}
        >
          {t('adminAi.filter')}
        </KbToolbarButton>
      </div>

      {filterPanelOpen ? (
        <div className="kb-filter-panel">
          <Input
            allowClear
            maxLength={100}
            placeholder={t('adminAi.searchEngineer')}
            style={{ width: 200 }}
            value={engineerKeyword}
            onChange={(event) => setEngineerKeyword(event.target.value)}
          />
          <Select
            allowClear
            placeholder={t('adminAi.status')}
            style={{ width: 130 }}
            value={status}
            onChange={(value) => setStatus(value)}
            options={Object.entries(conversationStatusLabels).map(([value, label]) => ({
              label,
              value,
            }))}
          />
          <AdminCreatedAtFilter onChange={setCreatedAtRange} value={createdAtRange} />
          <KbToolbarButton onClick={resetFilters}>{t('adminAi.reset')}</KbToolbarButton>
        </div>
      ) : null}

      <AdminListStates
        emptyLabel={t('adminAi.empty')}
        filteredEmptyLabel={t('adminAi.filteredEmpty')}
        hasActiveFilter={hasActiveFilter}
        onRetry={reload}
        state={state}
        variant="knowledge-base"
      >
        {state.status === 'ready' && state.total > 0 ? (
          <>
            <div className="kb-table-scope">
              <Table<AdminAiConversationListItem>
                columns={columns}
                dataSource={state.items}
                pagination={false}
                rowKey="id"
                scroll={{ x: 856 }}
              />
            </div>
            <div className="kb-card-footer">
              <span>{t('adminAi.total', { count: state.total })}</span>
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
        onClose={() => setMessagesConversationId(null)}
        open={messagesConversationId !== null}
        title={t('adminAi.messagesTitle')}
        size="large"
      >
        {messages.state.status === 'loading' ? <Skeleton active /> : null}
        {messages.state.status === 'failed' ? (
          <Alert
            action={
              <Button onClick={messages.retry} size="small">
                {t('common.retry')}
              </Button>
            }
            title={messages.state.message}
            showIcon
            type="error"
          />
        ) : null}
        {messages.state.status === 'ready' && messages.state.detail.total === 0 ? (
          <Empty description={t('adminAi.noMessages')} />
        ) : null}
        {messages.state.status === 'ready' && messages.state.detail.total > 0 ? (
          <div className="flex flex-col gap-4">
            <ol className="m-0 flex list-none flex-col gap-3 p-0">
              {messages.state.detail.items.map((message) => (
                <li
                  className="rounded border border-[var(--panel-border)] bg-[var(--filter-bar-bg)] p-3"
                  key={message.id}
                >
                  <div className="mb-2 flex items-center gap-2">
                    <Tag color={MESSAGE_ROLE_TAG_COLORS[message.role]}>
                      {messageRoleLabels[message.role]}
                    </Tag>
                    <span className="text-xs text-[var(--text-muted)]">
                      {message.turnNo !== null
                        ? `${t('adminAi.turn', { count: message.turnNo })} · `
                        : ''}
                      {t('adminAi.sequence', { count: message.messageSeq })} ·{' '}
                      {formatDateTimeText(message.createdAt)}
                    </span>
                  </div>
                  <p className="m-0 text-sm whitespace-pre-wrap">{message.contentText}</p>
                </li>
              ))}
            </ol>
            <div className="flex justify-end">
              <Pagination
                current={messages.state.detail.page}
                onChange={(page) => setMessagesPage(page)}
                pageSize={messages.state.detail.pageSize}
                showSizeChanger={false}
                showTotal={(total) => t('adminAi.total', { count: total })}
                total={messages.state.detail.total}
              />
            </div>
          </div>
        ) : null}
      </Drawer>

      <Drawer
        destroyOnHidden
        onClose={() => setQaConversationId(null)}
        open={qaConversationId !== null}
        title={t('adminAi.qaTitle')}
        size="large"
      >
        {qaDetail.state.status === 'loading' ? <Skeleton active /> : null}
        {qaDetail.state.status === 'failed' ? (
          <Alert
            action={
              <Button onClick={qaDetail.retry} size="small">
                {t('common.retry')}
              </Button>
            }
            message={qaDetail.state.message}
            showIcon
            type="error"
          />
        ) : null}
        {qaDetail.state.status === 'ready' ? (
          <AdminAiQaDetail detail={qaDetail.state.detail} />
        ) : null}
      </Drawer>
    </div>
  );
}

/**
 * 管理员只读问答视图（任务 05 · S4.1 · R038-01）。
 *
 * 只读展示：问题、回答、轮次状态与失败原因；不提供提问、重试或编辑入口。
 */
function AdminAiQaDetail({ detail }: { detail: AdminAiConversationDetail }) {
  const { t } = useI18n();
  const analysisLabels: Record<AdminAiMessageAnalysisStatus, string> = {
    PENDING: t('adminAi.pending'),
    RUNNING: t('adminAi.running'),
    SUCCEEDED: t('adminAi.done'),
    FAILED: t('adminAi.failed'),
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
        <span>
          {t('adminAi.request')}: {detail.requestNo}
        </span>
        <span>
          {t('adminAi.engineer')}: {detail.engineerNickname}
        </span>
        <span>
          {t('adminAi.version')}: v{detail.contentVersion}
        </span>
        <span>
          {t('adminAi.created')}: {formatDateTimeText(detail.createdAt)}
        </span>
      </div>
      {detail.turns.length === 0 ? (
        <Empty description={t('adminAi.noTurns')} />
      ) : (
        <ol className="m-0 flex list-none flex-col gap-3 p-0">
          {detail.turns.map((turn) => (
            <li
              className="rounded border border-[var(--panel-border)] bg-[var(--filter-bar-bg)] p-3"
              key={turn.questionUuid}
            >
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-[var(--text-muted)]">
                  {t('adminAi.turn', { count: turn.turnNo ?? '-' })}
                </span>
                {turn.analysisStatus !== null ? (
                  <Tag color={ANALYSIS_STATUS_TAG_COLORS[turn.analysisStatus]}>
                    {analysisLabels[turn.analysisStatus]}
                  </Tag>
                ) : null}
                {turn.failureReason !== null ? (
                  <span className="text-xs text-[var(--text-muted)]">{turn.failureReason}</span>
                ) : null}
              </div>
              <p className="m-0 mb-2 text-sm whitespace-pre-wrap">
                <span className="mr-2 text-xs text-[var(--text-muted)]">
                  {t('adminAi.question')}
                </span>
                {turn.question?.text ?? '—'}
              </p>
              <p className="m-0 text-sm whitespace-pre-wrap">
                <span className="mr-2 text-xs text-[var(--text-muted)]">{t('adminAi.answer')}</span>
                {turn.answer?.text ?? t('adminAi.noAnswer')}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
