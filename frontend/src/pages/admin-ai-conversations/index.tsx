// src/pages/admin-ai-conversations/index.tsx

import { AdminAiConversationsTab } from '@/features/admin-document-database';

import { useI18n } from '@/shared/i18n';
import { usePageReturn } from '@/shared/navigation';
import { PageHeader } from '@/shared/ui/page-header';

/**
 * AI 会话记录页（任务 05 · S4.1 · R038）
 *
 * 管理员只读入口：一级管理员跨公司、二级管理员仅本公司；只读查看问答记录，
 * 并可导出固定内容版本的 PDF（受控原始 JSON 不在此提供入口）。
 *
 * 与 `/admin/document-database` 的 AI 会话标签的区别：
 * - 文档数据库整体页为一级管理员专属（含历史维修记录写能力），本页仅承载 AI 会话只读；
 * - 因此本页对一级与二级管理员同时开放，二级的数据范围由**服务端**按本公司裁决。
 */
export function AdminAiConversationsPage() {
  const { t } = useI18n();
  const back = usePageReturn('/admin/company-workspace/data', t('workspace.company.backToData'));
  return (
    <div className="kb-page">
      <PageHeader
        back={back}
        description={t('adminPage.conversations.description')}
        eyebrow="AI Diagnostics"
        title={t('adminPage.conversations.title')}
        variant="knowledge-base"
      />
      <AdminAiConversationsTab />
    </div>
  );
}
