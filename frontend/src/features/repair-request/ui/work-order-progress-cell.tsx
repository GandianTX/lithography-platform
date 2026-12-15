// src/features/repair-request/ui/work-order-progress-cell.tsx

import { Tooltip } from 'antd';

import { useI18n } from '@/shared/i18n';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import {
  REPAIR_HANDLING_RESULT_LABELS,
  REPAIR_HANDLING_STATUS_LABELS,
  resolveRepairClosureState,
} from '@/shared/ui/repair-request-status-labels';

import type { EngineerRepairRequestListItem } from '../infrastructure/engineer-repair-request.types';

import {
  AcceptanceViewStatusTag,
  ClosureStatusTag,
  ResolutionTag,
} from './repair-request-status-tags';

export function WorkOrderProgressCell({ record }: { record: EngineerRepairRequestListItem }) {
  const { t } = useI18n();
  const closureState = resolveRepairClosureState(record.closureStatus, record.closedAt);
  const closed = closureState === 'CLOSED';
  const resultLabel = record.handlingResult
    ? t(REPAIR_HANDLING_RESULT_LABELS[record.handlingResult])
    : null;
  const statusLabel = record.handlingStatus
    ? t(REPAIR_HANDLING_STATUS_LABELS[record.handlingStatus])
    : null;
  const showResultText =
    resultLabel !== null && !(closed && record.handlingResult === 'INTERRUPTED');

  return (
    <span className="flex min-w-0 flex-col gap-1.5">
      <span className="flex flex-wrap items-center gap-1">
        <AcceptanceViewStatusTag viewStatus={record.acceptanceViewStatus} />
        <ClosureStatusTag
          closureStatus={record.closureStatus}
          closedAt={record.closedAt}
          handlingResult={record.handlingResult}
        />
      </span>
      {showResultText ? (
        <span className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="text-text-secondary">{t('engineerDetail.handlingResultLabel')}</span>
          <span className="font-medium text-text">{resultLabel}</span>
        </span>
      ) : null}
      <span className="text-text-secondary text-xs">
        {closed
          ? record.closedAt
            ? t('p07.repairList.closedAt', { time: formatDateTimeText(record.closedAt) })
            : t('engineerDetail.closureStatus.CLOSED')
          : closureState === 'UNKNOWN'
            ? t('p07.repairList.unknownWithStatus', {
                status: statusLabel ?? t('engineerDetail.notRecorded'),
              })
            : t('p07.repairList.processingWithStatus', {
                status: statusLabel ?? t('engineerDetail.notRecorded'),
              })}
      </span>
      {record.latestResolutionStatus ? (
        <span className="flex flex-wrap items-center gap-x-2 text-text-secondary text-xs">
          <span>{t('p07.repairList.lastReply')}</span>
          <ResolutionTag status={record.latestResolutionStatus} />
        </span>
      ) : null}
      {record.acceptedEngineerNickname || record.acceptedAt ? (
        <span className="flex flex-wrap items-center gap-x-1.5 text-xs">
          <span className="text-text-secondary">{t('engineerDetail.acceptedEngineer')}</span>
          <Tooltip title={record.acceptedEngineerNickname ?? '—'}>
            <span className="truncate font-medium text-text">
              {record.acceptedEngineerNickname ?? '—'}
            </span>
          </Tooltip>
          <span aria-hidden className="text-text-tertiary">
            ·
          </span>
          <span className="text-text-tertiary">
            {record.acceptedAt ? formatDateTimeText(record.acceptedAt) : '—'}
          </span>
        </span>
      ) : (
        <span className="text-text-tertiary text-xs">{t('p07.repairList.notAccepted')}</span>
      )}
    </span>
  );
}
