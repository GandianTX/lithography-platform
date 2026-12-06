// src/features/repair-request/ui/repair-process-entry-view.tsx

/**
 * 内部维修过程条目的只读展示（当前过程列表与旧维修历史共用）。
 *
 * - 只负责展示操作、测试事实、时间、版本与已绑定原件，以及下载回调；
 * - 是否提供编辑入口由调用方通过 onEdit 与 disabled 决定：
 *   旧维修历史不传 onEdit，因此永远不出现编辑入口；
 * - 不承担任何写操作，也不解析服务端权限。
 */

import { Button, Tag } from 'antd';

import { useI18n } from '@/shared/i18n';
import { formatDateTimeText } from '@/shared/ui/format-date-time';

import type { EngineerRepairProcessEntry } from '../infrastructure/engineer-repair-request.types';

export function RepairProcessEntryView({
  entry,
  onDownload,
  onEdit,
  disabled = false,
}: {
  entry: EngineerRepairProcessEntry;
  onDownload: (fileId: string) => void;
  onEdit?: (entry: EngineerRepairProcessEntry) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-sm">
          {entry.occurredAt
            ? formatDateTimeText(entry.occurredAt)
            : t('p07.processEntry.serverTime')}
        </span>
        <Tag color={entry.timeSource === 'MANUAL' ? 'blue' : 'default'}>
          {t(
            entry.timeSource === 'MANUAL'
              ? 'p07.processEntry.manualTime'
              : 'p07.processEntry.systemTime',
          )}
        </Tag>
        <span className="text-text-secondary text-xs">
          {t('p07.processEntry.version', { version: entry.versionNo })}
        </span>
        {!disabled && onEdit ? (
          <Button onClick={() => onEdit(entry)} size="small" type="link">
            {t('p07.processEntry.edit')}
          </Button>
        ) : null}
      </div>
      <div className="text-sm whitespace-pre-wrap">{entry.operationText}</div>
      {entry.testResult ? (
        <div className="text-sm text-text-secondary whitespace-pre-wrap">
          {t('p07.processEntry.testPrefix', { text: entry.testResult })}
        </div>
      ) : null}
      {entry.file ? (
        <div className="flex flex-wrap items-center gap-2">
          <Tag color="blue">{t('p07.processEntry.bound')}</Tag>
          <span className="text-sm">{entry.file.originalFilename}</span>
          <span className="text-text-secondary text-xs">
            {t('p07.process.byteSize', { count: entry.file.byteSize })} · SHA-256{' '}
            {entry.file.checksumSha256.slice(0, 12)}…
          </span>
          <Button onClick={() => onDownload(entry.file!.fileId)} size="small">
            {t('p07.processEntry.download')}
          </Button>
        </div>
      ) : null}
      <div className="text-text-secondary text-xs">
        {t('p07.processEntry.recordedAt', { time: formatDateTimeText(entry.createdAt) })}
      </div>
    </div>
  );
}
