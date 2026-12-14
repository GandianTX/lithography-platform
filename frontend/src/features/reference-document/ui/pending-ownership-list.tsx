// src/features/reference-document/ui/pending-ownership-list.tsx

import { useEffect, useState } from 'react';
import type { TableColumnsType } from 'antd';
import { Alert, Button, Card, Empty, Pagination, Skeleton, Table } from 'antd';
import { useNavigate } from 'react-router';

import { type MessageKey, type Translate, useI18n } from '@/shared/i18n';
import { usePageEntryState, usePageViewMemory } from '@/shared/navigation';
import { formatDateTimeText } from '@/shared/ui/format-date-time';

import { usePendingOwnershipList } from '../application/use-pending-ownership-list';
import type { ReferenceDocumentListItem } from '../infrastructure/reference-document.types';

import { buildPendingOwnershipDetailPath } from './reference-document-paths';

const DOCUMENT_TYPE_MESSAGE_KEYS: Record<string, MessageKey> = {
  CHECKLIST: 'referenceDocuments.documentType.CHECKLIST',
  ERROR_CODE_MANUAL: 'referenceDocuments.documentType.ERROR_CODE_MANUAL',
  MAINTENANCE_GUIDE: 'referenceDocuments.documentType.MAINTENANCE_GUIDE',
  MAINTENANCE_RECORD: 'referenceDocuments.documentType.MAINTENANCE_RECORD',
  MAINTENANCE_REPORT: 'referenceDocuments.documentType.MAINTENANCE_REPORT',
  FAULT_CASE: 'referenceDocuments.documentType.FAULT_CASE',
  SAFETY_STANDARD: 'referenceDocuments.documentType.SAFETY_STANDARD',
};

/** 来源类型展示（与普通资料库列表同口径） */
const SOURCE_KIND_MESSAGE_KEYS: Record<string, MessageKey> = {
  INDEPENDENT_REPORT: 'referenceDocuments.sourceKind.INDEPENDENT_REPORT',
  WORK_ORDER_SUMMARY: 'referenceDocuments.sourceKind.WORK_ORDER_SUMMARY',
  MATERIAL: 'referenceDocuments.sourceKind.MATERIAL',
};

function toColumns(t: Translate): TableColumnsType<ReferenceDocumentListItem> {
  return [
    {
      dataIndex: 'title',
      key: 'title',
      ellipsis: true,
      title: t('pendingOwnership.column.title'),
      width: 260,
    },
    {
      dataIndex: 'documentType',
      key: 'documentType',
      render: (value: string) =>
        DOCUMENT_TYPE_MESSAGE_KEYS[value] ? t(DOCUMENT_TYPE_MESSAGE_KEYS[value]) : value,
      title: t('referenceDocuments.grouped.documentType'),
      width: 130,
    },
    {
      key: 'sourceKind',
      render: (_value, record) =>
        SOURCE_KIND_MESSAGE_KEYS[record.sourceKind]
          ? t(SOURCE_KIND_MESSAGE_KEYS[record.sourceKind])
          : record.sourceKind,
      title: t('referenceDocuments.grouped.source'),
      width: 120,
    },
    {
      dataIndex: 'creatorNickname',
      key: 'creatorNickname',
      title: t('pendingOwnership.column.creator'),
      width: 120,
    },
    {
      dataIndex: 'organizationName',
      key: 'organizationName',
      ellipsis: true,
      title: t('pendingOwnership.column.organization'),
      width: 180,
    },
    {
      dataIndex: 'originalFilename',
      key: 'originalFilename',
      ellipsis: true,
      render: (value: string | null) => value ?? t('referenceDocuments.grouped.plainText'),
      title: t('referenceDocuments.grouped.originalFilename'),
      width: 160,
    },
    {
      dataIndex: 'createdAt',
      key: 'createdAt',
      render: (value: string) => formatDateTimeText(value),
      title: t('referenceDocuments.grouped.createdAt'),
      width: 180,
    },
  ];
}

/**
 * 归属待核实列表面板（任务 07 R061-01，一级管理员专用入口）。
 *
 * - 与普通资料库分开：数据来自专用 pendingOwnershipReferenceDocuments 查询
 *   （仅 PENDING + 未软删的全公司条目），不混入普通列表；
 * - 现有上传者 / 所属公司为展示线索（昵称与展示名），更正时在详情提交明确核实的
 *   目标值，不预选任何示例值（页面 V6.5 §9.4）；
 * - 点击条目进入归属待核实详情，走已实现的归属更正；
 * - 组件不读取 Session、不判定角色；二级管理员 / 工程师 / 客户直调由服务端拒绝，
 *   这里按失败态展示。
 */
export function PendingOwnershipReferenceDocumentList() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const entryState = usePageEntryState();
  const { snapshot, save } = usePageViewMemory<number>('pending-document-ownership');
  const [initialPage] = useState(snapshot);
  const { state, goToPage, reload } = usePendingOwnershipList(10, initialPage);
  useEffect(() => {
    if (state.status === 'ready') save(state.page);
  }, [save, state]);
  const columns = toColumns(t);

  return (
    <Card>
      <div className="flex flex-col gap-3">
        {state.status === 'loading' ? <Skeleton active paragraph={{ rows: 6 }} /> : null}

        {state.status === 'failed' ? (
          <Alert
            action={
              <Button onClick={reload} size="small">
                {t('referenceDocuments.retry')}
              </Button>
            }
            showIcon
            title={state.message}
            type="error"
          />
        ) : null}

        {state.status === 'ready' && state.total === 0 ? (
          <Empty description={t('pendingOwnership.empty')} />
        ) : null}

        {state.status === 'ready' && state.total > 0 ? (
          <>
            {state.items.length > 0 ? (
              <Table<ReferenceDocumentListItem>
                columns={columns}
                dataSource={state.items}
                onRow={(record) => ({
                  onClick: () =>
                    navigate(buildPendingOwnershipDetailPath(record.id), { state: entryState }),
                  style: { cursor: 'pointer' },
                })}
                pagination={false}
                rowKey="id"
                scroll={{ x: 1150 }}
                size="small"
              />
            ) : (
              <Empty description={t('referenceDocuments.currentPageEmpty')} />
            )}
            <div className="flex items-center justify-between">
              <span className="text-text-secondary text-sm">
                {t('referenceDocuments.total', { count: state.total })}
              </span>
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
      </div>
    </Card>
  );
}
