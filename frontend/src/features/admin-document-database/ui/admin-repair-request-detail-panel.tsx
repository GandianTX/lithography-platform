// src/features/admin-document-database/ui/admin-repair-request-detail-panel.tsx

import { useMemo, useState } from 'react';
import { Alert, Button, Descriptions, Skeleton, Tag } from 'antd';

import { type MessageKey, useI18n } from '@/shared/i18n';
import { DataCard } from '@/shared/ui/data-card';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { MaintenanceRecordEditor } from '@/shared/ui/maintenance-record-editor';
import { createMaintenanceEditorValue } from '@/shared/ui/maintenance-record-editor/model';
import { resolveRepairClosureState } from '@/shared/ui/repair-request-status-labels';
import { StatusPill } from '@/shared/ui/status-pill';

import { useAdminRepairRequestSummary } from '../application/use-admin-document-detail';
import { downloadAdminRepairProcessFile } from '../infrastructure/admin-document-database-adapter';

import { AdminRepairRequestRevisionModal } from './admin-repair-request-revision-modal';
import { AdminRepairRequestVersionHistory } from './admin-repair-request-version-history';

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

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * 管理员工单详情（独立详情页与旧抽屉共用）。
 *
 * 只展示既有管理员查询返回的已提交事实：基础信息、处理结果、内部过程、
 * 客户可见回复与修订历史。附件沿用既有 REST 授权下载，仅提供下载入口，
 * 不新增上传/替换/移除。权限边界完全由服务端用例负责。
 */
export function AdminRepairRequestDetailPanel({
  requestId,
  onBack,
}: {
  requestId: number;
  onBack?: () => void;
}) {
  const { t } = useI18n();
  const summary = useAdminRepairRequestSummary(requestId);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);

  const handleDownload = async (fileId: string): Promise<{ ok: boolean; message?: string }> => {
    setDownloadError(null);
    setDownloadingFileId(fileId);
    const result = await downloadAdminRepairProcessFile(fileId);
    setDownloadingFileId(null);
    if (!result.ok) {
      setDownloadError(result.message);
      return { ok: false, message: result.message };
    }
    triggerBrowserDownload(result.blob, result.filename);
    return { ok: true };
  };

  const detail = summary.state.status === 'ready' ? summary.state.detail : null;
  const closureState = detail
    ? resolveRepairClosureState(detail.closureStatus, detail.closedAt)
    : 'UNKNOWN';
  const maintenanceValue = useMemo(
    () =>
      createMaintenanceEditorValue({
        maintenanceDate: detail?.maintenance?.maintenanceDate ?? null,
        engineerName: detail?.maintenance?.engineerName ?? null,
        resetResult: detail?.maintenance?.resetResult ?? null,
        supplementaryNote: detail?.maintenance?.supplementaryNote ?? null,
        attachment: detail?.maintenance?.attachment ?? null,
        steps: detail?.maintenanceSteps ?? [],
        panels: detail?.maintenanceFaultPanels ?? [],
      }),
    [detail],
  );
  const hasMaintenance =
    Boolean(detail?.maintenance) ||
    (detail?.maintenanceSteps?.length ?? 0) > 0 ||
    (detail?.maintenanceFaultPanels?.length ?? 0) > 0;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-base font-medium">
          {detail
            ? t('adminRepairRequest.detail.titleWithNo', { requestNo: detail.requestNo })
            : t('adminRepairRequest.detail.title')}
        </h2>
        <div className="flex flex-wrap gap-2">
          {onBack ? <Button onClick={onBack}>{t('adminRepairRequest.detail.back')}</Button> : null}
          {detail ? (
            <Button onClick={() => setRevisionOpen(true)} type="primary">
              {t('adminRepairRequest.detail.revise')}
            </Button>
          ) : null}
        </div>
      </div>

      {summary.state.status === 'loading' ? <Skeleton active /> : null}

      {summary.state.status === 'failed' ? (
        <Alert
          action={
            <Button onClick={summary.retry} size="small">
              {t('adminRepairRequest.detail.retry')}
            </Button>
          }
          showIcon
          title={summary.state.message}
          type="error"
        />
      ) : null}

      {detail ? (
        <>
          <DataCard title={t('adminRepairRequest.detail.basic')}>
            <Descriptions
              column={{ lg: 2, md: 1, sm: 1, xs: 1 }}
              items={[
                {
                  key: 'requestNo',
                  label: t('adminRepairRequest.detail.requestNo'),
                  children: detail.requestNo,
                },
                {
                  key: 'customer',
                  label: t('adminRepairRequest.detail.customer'),
                  children: detail.customerNickname,
                },
                {
                  key: 'company',
                  label: t('adminRepairRequest.detail.company'),
                  children: detail.companyName ?? '—',
                },
                {
                  key: 'model',
                  label: t('adminRepairRequest.detail.model'),
                  children: `${detail.equipmentModelName}（${detail.equipmentModelCode}）`,
                },
                {
                  key: 'errorCode',
                  label: t('adminRepairRequest.detail.errorCode'),
                  children: detail.errorCode,
                },
                {
                  key: 'createdAt',
                  label: t('adminRepairRequest.detail.createdAt'),
                  children: formatDateTimeText(detail.createdAt),
                },
                {
                  key: 'accepted',
                  label: t('adminRepairRequest.detail.accepted'),
                  children: detail.isAccepted
                    ? `${detail.acceptedByEngineerNickname ?? '—'} · ${detail.acceptedAt ? formatDateTimeText(detail.acceptedAt) : '—'}`
                    : t('adminRepairRequest.detail.pendingAcceptance'),
                },
                {
                  key: 'revision',
                  label: t('adminRepairRequest.detail.revision'),
                  children: `v${detail.currentRevisionNo}`,
                },
              ]}
              size="small"
            />
            <div className="mt-4">
              <p className="mb-2 text-sm font-medium">
                {t('adminRepairRequest.detail.faultDescription')}
              </p>
              <p className="mb-2 text-sm whitespace-pre-wrap">{detail.faultDescription || '—'}</p>
              <p className="mb-2 text-sm font-medium">{t('adminRepairRequest.detail.content')}</p>
              <pre className="max-h-[420px] overflow-auto rounded border border-[var(--panel-border)] bg-[var(--filter-bar-bg)] p-3 text-xs whitespace-pre-wrap">
                {detail.contentMd}
              </pre>
            </div>
          </DataCard>

          <DataCard title={t('adminRepairRequest.detail.result')}>
            <Descriptions
              column={{ lg: 2, md: 1, sm: 1, xs: 1 }}
              items={[
                {
                  key: 'closureStatus',
                  label: t('adminRepairRequest.detail.closureStatus'),
                  children:
                    closureState === 'CLOSED' ? (
                      <StatusPill tone="ok">
                        {detail.handlingResult === 'INTERRUPTED'
                          ? t('adminRepairRequest.detail.closedInterrupted')
                          : t('adminRepairRequest.detail.closed')}
                      </StatusPill>
                    ) : closureState === 'OPEN' ? (
                      <StatusPill tone="warn">{t('adminRepairRequest.detail.open')}</StatusPill>
                    ) : (
                      <StatusPill tone="neutral">
                        {t('adminRepairRequest.detail.unknown')}
                      </StatusPill>
                    ),
                },
                {
                  key: 'closedAt',
                  label: t('adminRepairRequest.detail.closedAt'),
                  children: detail.closedAt ? formatDateTimeText(detail.closedAt) : '—',
                },
                {
                  key: 'handlingResult',
                  label: t('adminRepairRequest.detail.handlingResult'),
                  children: enumLabel(detail.handlingResult, HANDLING_RESULT_MESSAGE_KEYS, t),
                },
                {
                  key: 'handlingStatus',
                  label: t('adminRepairRequest.detail.handlingStatus'),
                  children: enumLabel(detail.handlingStatus, HANDLING_STATUS_MESSAGE_KEYS, t),
                },
                {
                  key: 'latestResolutionStatus',
                  label: t('adminRepairRequest.detail.latestResolutionStatus'),
                  children: enumLabel(detail.latestResolutionStatus, RESOLUTION_MESSAGE_KEYS, t),
                },
                {
                  key: 'closureReason',
                  label: t('adminRepairRequest.detail.closureReason'),
                  children: detail.closureReason || '—',
                },
              ]}
              size="small"
            />
          </DataCard>

          <DataCard
            extra={
              hasMaintenance && detail.maintenanceVersionNo !== undefined ? (
                <Tag>v{detail.maintenanceVersionNo}</Tag>
              ) : null
            }
            title={t('adminRepairRequest.maintenanceCard')}
          >
            {!hasMaintenance ? (
              <p className="text-sm text-text-tertiary">
                {t('adminRepairRequest.maintenanceEmpty')}
              </p>
            ) : (
              <MaintenanceRecordEditor
                attachment={{
                  onClearStaged: () => undefined,
                  onDownload: (fileId) => void handleDownload(fileId),
                  onSelectFile: () => undefined,
                  readOnly: true,
                  stagedFile: null,
                  uploading: false,
                }}
                onChange={() => undefined}
                readOnly
                value={maintenanceValue}
              />
            )}
          </DataCard>

          <DataCard title={t('adminRepairRequest.detail.process')}>
            {detail.processEntries.length === 0 ? (
              <p className="text-sm text-text-tertiary">
                {t('adminRepairRequest.detail.processEmpty')}
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                {detail.processEntries.map((entry) => (
                  <div className="rounded border border-[var(--panel-border)] p-3" key={entry.id}>
                    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
                      <Tag>v{entry.versionNo}</Tag>
                      <span>{formatDateTimeText(entry.occurredAt ?? entry.createdAt)}</span>
                      <span>
                        {t('adminRepairRequest.detail.timeSource')}{' '}
                        {entry.timeSource === 'SERVER'
                          ? t('adminRepairRequest.detail.server')
                          : t('adminRepairRequest.detail.manual')}
                      </span>
                    </div>
                    <p className="text-sm whitespace-pre-wrap">{entry.operationText}</p>
                    {entry.testResult ? (
                      <p className="mt-1 text-xs text-text-secondary">
                        {t('adminRepairRequest.detail.testFact')}
                        {entry.testResult}
                      </p>
                    ) : null}
                    {entry.file ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <Tag color="blue">{t('adminRepairRequest.detail.bound')}</Tag>
                        <span className="text-sm">{entry.file.originalFilename}</span>
                        <span className="text-xs text-text-secondary">
                          {entry.file.byteSize} {t('adminRepairRequest.detail.bytes')}
                        </span>
                        <Button
                          loading={downloadingFileId === entry.file.fileId}
                          onClick={() => void handleDownload(entry.file!.fileId)}
                          size="small"
                        >
                          {t('adminRepairRequest.detail.downloadOriginal')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
            {downloadError ? (
              <div className="mt-3">
                <Alert showIcon title={downloadError} type="error" />
              </div>
            ) : null}
            <p className="mt-3 text-xs text-text-tertiary">
              {t('adminRepairRequest.detail.attachmentHint')}
            </p>
          </DataCard>

          <DataCard title={t('adminRepairRequest.detail.customerReplies')}>
            {detail.responses.length === 0 ? (
              <p className="text-sm text-text-tertiary">
                {t('adminRepairRequest.detail.repliesEmpty')}
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {detail.responses.map((response) => (
                  <div
                    className="rounded border border-[var(--panel-border)] p-3"
                    key={response.id}
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-x-3 text-xs text-[var(--text-secondary)]">
                      <span>{response.engineerNickname}</span>
                      <span>{formatDateTimeText(response.createdAt)}</span>
                      <Tag color={response.resolutionStatus === 'RESOLVED' ? 'blue' : 'blue'}>
                        {enumLabel(response.resolutionStatus, RESOLUTION_MESSAGE_KEYS, t)}
                      </Tag>
                    </div>
                    <p className="text-sm whitespace-pre-wrap">{response.responseText}</p>
                  </div>
                ))}
              </div>
            )}
          </DataCard>

          <AdminRepairRequestVersionHistory
            onDownloadAttachment={handleDownload}
            requestId={detail.id}
            revisions={detail.revisions}
          />

          <AdminRepairRequestRevisionModal
            detail={detail}
            key={`${detail.id}:${detail.currentRevisionNo}:${revisionOpen}`}
            onClose={() => setRevisionOpen(false)}
            onDownloadAttachment={handleDownload}
            onSaved={summary.reload}
            open={revisionOpen}
          />
        </>
      ) : null}
    </div>
  );
}
