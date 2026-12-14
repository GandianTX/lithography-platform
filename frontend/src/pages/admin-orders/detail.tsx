// src/pages/admin-orders/detail.tsx

import { Alert } from 'antd';
import { useParams } from 'react-router';

import { AdminRepairRequestDetailPanel } from '@/features/admin-document-database';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * 管理员独立维修申请详情页。
 *
 * 数据读取、权限裁决与修订均复用 admin-document-database 的既有用例；
 * 本页只负责路由参数解析与返回列表，不新增管理员附件写能力。
 */
export function AdminOrderDetailPage() {
  const { t } = useI18n();
  const back = usePageReturn(
    '/admin/company-workspace/data?section=orders',
    t('adminRepairRequest.detail.back'),
  );
  const { requestId } = useParams<{ requestId: string }>();
  const parsedId = Number(requestId);
  const validId = Number.isInteger(parsedId) && parsedId > 0;

  return (
    <div className="kb-page">
      <PageHeader
        back={back}
        description={t('adminOrders.detail.description')}
        eyebrow="Work Orders"
        title={t('adminOrders.detail.title')}
        variant="knowledge-base"
      />
      {validId ? (
        <AdminRepairRequestDetailPanel requestId={parsedId} />
      ) : (
        <Alert showIcon title={t('adminOrders.detail.invalidId')} type="error" />
      )}
    </div>
  );
}
