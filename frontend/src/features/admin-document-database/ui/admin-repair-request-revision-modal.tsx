// src/features/admin-document-database/ui/admin-repair-request-revision-modal.tsx

import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Divider, Input, message, Modal, Select, Space, Typography } from 'antd';

import { type MessageKey, useI18n } from '@/shared/i18n';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { MaintenanceRecordEditor } from '@/shared/ui/maintenance-record-editor';
import {
  createMaintenanceEditorValue,
  serializeMaintenanceEditorValue,
  toMaintenancePanelPayloads,
  toMaintenanceStepPayloads,
  validateMaintenanceEditorValue,
} from '@/shared/ui/maintenance-record-editor/model';

import type {
  AdminRepairHandlingResult,
  AdminRepairRequestSummary,
  AdminRepairRevisionInput,
} from '../infrastructure/admin-document-database.types';
import { appendAdminRepairRequestRevision } from '../infrastructure/admin-document-database-adapter';

const HANDLING_RESULT_MESSAGE_KEYS: Record<AdminRepairHandlingResult, MessageKey> = {
  FIXED: 'status.handlingResult.FIXED',
  PART_PURCHASED: 'status.handlingResult.PART_PURCHASED',
  PROVIDE_PLAN_SELF_EXECUTE: 'status.handlingResult.PROVIDE_PLAN_SELF_EXECUTE',
  INTERRUPTED: 'status.handlingResult.INTERRUPTED',
  UNREPAIRABLE: 'status.handlingResult.UNREPAIRABLE',
};

const HANDLING_RESULT_VALUES = Object.keys(
  HANDLING_RESULT_MESSAGE_KEYS,
) as AdminRepairHandlingResult[];

function requiresClosureReason(result: AdminRepairHandlingResult | null): boolean {
  return result === 'INTERRUPTED' || result === 'UNREPAIRABLE';
}

type ProcessEdit = { operationText: string; testResult: string };

/**
 * 管理员工单修订弹窗。
 *
 * 只允许订正已提交的正文、处理结果、结单原因与过程文本；客户原始提交、设备、
 * 接单人、状态机事实与组织归属由服务端拒绝改写。请求携带工单与过程版本号，
 * 冲突时保留弹窗并提示刷新，不做本地自动合并；成功后由父组件重新读取详情。
 */
export function AdminRepairRequestRevisionModal({
  detail,
  open,
  onClose,
  onDownloadAttachment,
  onSaved,
}: {
  detail: AdminRepairRequestSummary;
  open: boolean;
  onClose: () => void;
  onDownloadAttachment: (fileId: string) => Promise<{ ok: boolean; message?: string }>;
  onSaved: () => void | Promise<boolean>;
}) {
  const { t } = useI18n();
  const handlingResultOptions = useMemo(
    () =>
      HANDLING_RESULT_VALUES.map((value) => ({
        label: t(HANDLING_RESULT_MESSAGE_KEYS[value]),
        value,
      })),
    [t],
  );
  const initialMaintenanceValue = useMemo(
    () =>
      createMaintenanceEditorValue({
        maintenanceDate: detail.maintenance?.maintenanceDate ?? null,
        engineerName: detail.maintenance?.engineerName ?? null,
        resetResult: detail.maintenance?.resetResult ?? null,
        supplementaryNote: detail.maintenance?.supplementaryNote ?? null,
        attachment: detail.maintenance?.attachment ?? null,
        steps: detail.maintenanceSteps ?? [],
        panels: detail.maintenanceFaultPanels ?? [],
      }),
    [detail],
  );
  const initialMaintenanceSerialized = useMemo(
    () => serializeMaintenanceEditorValue(initialMaintenanceValue),
    [initialMaintenanceValue],
  );
  const [maintenanceValue, setMaintenanceValue] = useState(initialMaintenanceValue);
  const [maintenanceDownloadError, setMaintenanceDownloadError] = useState<string | null>(null);
  const [contentMd, setContentMd] = useState(detail.contentMd);
  const [handlingResult, setHandlingResult] = useState<AdminRepairHandlingResult | null>(
    detail.handlingResult,
  );
  const [closureReason, setClosureReason] = useState(detail.closureReason ?? '');
  const [processEdits] = useState<Record<string, ProcessEdit>>(() =>
    Object.fromEntries(
      detail.processEntries.map((entry) => [
        entry.id,
        { operationText: entry.operationText, testResult: entry.testResult ?? '' },
      ]),
    ),
  );
  const [reason, setReason] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 迟到响应守卫：只认「当前弹窗实例 + 当前工单 + 最近一次提交」的响应。
  // 弹窗随工单/版本/开关重新挂载；旧实例的迟到成功不得关闭或重载新工单的弹窗，
  // 迟到失败也不得覆盖新弹窗的输入与错误。服务端提交本身不回滚、不取消。
  const mountedRef = useRef(true);
  const detailIdRef = useRef(detail.id);
  const submitSeqRef = useRef(0);

  useEffect(() => {
    detailIdRef.current = detail.id;
  }, [detail.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const revisionFields = useMemo(() => {
    const changedProcessEntries = detail.processEntries
      .filter((entry) => {
        const edit = processEdits[entry.id];
        if (!edit) {
          return false;
        }
        return (
          edit.operationText !== entry.operationText || edit.testResult !== (entry.testResult ?? '')
        );
      })
      .map((entry) => ({
        entryId: entry.id,
        expectedVersion: entry.versionNo,
        operationText: processEdits[entry.id].operationText,
        testResult:
          processEdits[entry.id].testResult.trim() === ''
            ? null
            : processEdits[entry.id].testResult,
      }));

    return {
      contentChanged: contentMd !== detail.contentMd,
      handlingChanged: (handlingResult ?? null) !== detail.handlingResult,
      closureReasonChanged: closureReason !== (detail.closureReason ?? ''),
      changedProcessEntries,
      maintenanceChanged:
        serializeMaintenanceEditorValue(maintenanceValue) !== initialMaintenanceSerialized,
    };
  }, [
    detail,
    contentMd,
    handlingResult,
    closureReason,
    processEdits,
    maintenanceValue,
    initialMaintenanceSerialized,
  ]);

  const hasChanges =
    revisionFields.contentChanged ||
    revisionFields.handlingChanged ||
    revisionFields.closureReasonChanged ||
    revisionFields.changedProcessEntries.length > 0 ||
    revisionFields.maintenanceChanged;

  const effectiveHandlingResult = handlingResult ?? detail.handlingResult;

  const submit = async () => {
    setSubmitError(null);
    if (reason.trim() === '') {
      setSubmitError(t('adminRepairRequest.revisionModal.reasonRequired'));
      return;
    }
    if (!hasChanges) {
      setSubmitError(t('adminRepairRequest.revisionModal.noChanges'));
      return;
    }
    if (requiresClosureReason(effectiveHandlingResult) && closureReason.trim() === '') {
      setSubmitError(t('adminRepairRequest.revisionModal.closureReasonRequired'));
      return;
    }

    const input: AdminRepairRevisionInput = {
      requestId: detail.id,
      expectedVersion: detail.currentRevisionNo,
      reason: reason.trim(),
    };
    if (revisionFields.contentChanged) {
      input.contentMd = contentMd;
    }
    if (revisionFields.handlingChanged && handlingResult !== null) {
      input.handlingResult = handlingResult;
    }
    if (revisionFields.closureReasonChanged) {
      input.closureReason = closureReason.trim() === '' ? null : closureReason;
    }
    if (revisionFields.changedProcessEntries.length > 0) {
      input.processEntries = revisionFields.changedProcessEntries;
    }
    if (revisionFields.maintenanceChanged) {
      const issues = validateMaintenanceEditorValue(maintenanceValue, t);
      if (issues.length > 0) {
        setSubmitError(issues.join('；'));
        return;
      }
      input.expectedMaintenanceVersion = detail.maintenanceVersionNo ?? 0;
      input.maintenance = {
        maintenanceDate:
          maintenanceValue.maintenanceDate.trim() === ''
            ? null
            : maintenanceValue.maintenanceDate.trim(),
        engineerName:
          maintenanceValue.engineerName.trim() === '' ? null : maintenanceValue.engineerName.trim(),
        resetResult: maintenanceValue.resetResult === '' ? null : maintenanceValue.resetResult,
        supplementaryNote:
          maintenanceValue.supplementaryNote.trim() === ''
            ? null
            : maintenanceValue.supplementaryNote.trim(),
        steps: toMaintenanceStepPayloads(maintenanceValue),
        panels: toMaintenancePanelPayloads(maintenanceValue),
      };
    }

    const requestId = detail.id;
    const submitSeq = submitSeqRef.current + 1;
    submitSeqRef.current = submitSeq;
    const isCurrentSubmission = (): boolean =>
      mountedRef.current && submitSeqRef.current === submitSeq && detailIdRef.current === requestId;

    setSubmitting(true);
    try {
      const outcome = await appendAdminRepairRequestRevision(input);
      if (!isCurrentSubmission()) {
        return;
      }
      if (!outcome.ok) {
        setSubmitError(outcome.message);
        return;
      }
      message.success(t('adminRepairRequest.revisionModal.saved'));
      onClose();
      // 修订已在服务端提交成功：详情刷新属于独立的后续读取。
      // 刷新失败只能提示「已保存但刷新失败」，绝不能改写为保存失败，
      // 否则会诱导用户用旧版本重复提交。
      let refreshed = true;
      try {
        refreshed = (await onSaved()) !== false;
      } catch {
        refreshed = false;
      }
      if (!refreshed) {
        message.warning(t('adminRepairRequest.revisionModal.savedRefreshFailed'));
      }
    } catch {
      if (!isCurrentSubmission()) {
        return;
      }
      setSubmitError(t('adminRepairRequest.revisionModal.saveFailed'));
    } finally {
      if (isCurrentSubmission()) {
        setSubmitting(false);
      }
    }
  };

  const handleMaintenanceDownload = async (fileId: string) => {
    setMaintenanceDownloadError(null);
    const result = await onDownloadAttachment(fileId);
    if (!result.ok) {
      setMaintenanceDownloadError(
        result.message ?? t('adminRepairRequest.versionHistory.downloadFailed'),
      );
    }
  };

  return (
    <Modal
      destroyOnHidden
      footer={
        <Space>
          <Button onClick={onClose}>{t('adminRepairRequest.revisionModal.cancel')}</Button>
          <Button
            disabled={!hasChanges}
            htmlType="button"
            loading={submitting}
            onClick={() => void submit()}
            type="primary"
          >
            {t('adminRepairRequest.revisionModal.save')}
          </Button>
        </Space>
      }
      onCancel={onClose}
      open={open}
      title={t('adminRepairRequest.revisionModal.title', {
        requestNo: detail.requestNo,
        revisionNo: detail.currentRevisionNo,
      })}
      width={960}
    >
      <div className="flex flex-col gap-4">
        <Alert showIcon title={t('adminRepairRequest.revisionModal.warning')} type="info" />

        <div>
          <p className="mb-1 font-medium">{t('adminRepairRequest.revisionModal.content')}</p>
          <Input.TextArea
            autoSize={{ minRows: 6, maxRows: 14 }}
            onChange={(event) => setContentMd(event.target.value)}
            value={contentMd}
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <p className="mb-1 font-medium">
              {t('adminRepairRequest.revisionModal.handlingResult')}
            </p>
            <Select<AdminRepairHandlingResult>
              disabled={!detail.isAccepted && detail.handlingResult === null}
              onChange={(value) => setHandlingResult(value)}
              options={handlingResultOptions}
              placeholder={
                detail.handlingResult
                  ? undefined
                  : t('adminRepairRequest.revisionModal.handlingPlaceholder')
              }
              style={{ width: '100%' }}
              value={handlingResult ?? undefined}
            />
            {!detail.isAccepted && detail.handlingResult === null ? (
              <Typography.Text type="secondary">
                {t('adminRepairRequest.revisionModal.notAcceptedHint')}
              </Typography.Text>
            ) : null}
          </div>
          <div>
            <p className="mb-1 font-medium">
              {t('adminRepairRequest.revisionModal.closureReason')}
            </p>
            <Input
              disabled={effectiveHandlingResult === null}
              maxLength={255}
              onChange={(event) => setClosureReason(event.target.value)}
              placeholder={
                requiresClosureReason(effectiveHandlingResult)
                  ? t('adminRepairRequest.revisionModal.required')
                  : t('adminRepairRequest.revisionModal.optional')
              }
              value={closureReason}
            />
          </div>
        </div>

        <Divider style={{ marginBlock: 0 }} />

        <div>
          <p className="mb-2 font-medium">{t('adminRepairRequest.revisionModal.processTitle')}</p>
          <div className="mb-2">
            <Typography.Text type="secondary">
              {t('adminRepairRequest.revisionModal.processHint')}
            </Typography.Text>
          </div>
          {detail.processEntries.length === 0 ? (
            <Typography.Text type="secondary">
              {t('adminRepairRequest.revisionModal.processEmpty')}
            </Typography.Text>
          ) : (
            <div className="flex flex-col gap-3">
              {detail.processEntries.map((entry) => {
                const edit = processEdits[entry.id] ?? {
                  operationText: entry.operationText,
                  testResult: entry.testResult ?? '',
                };
                return (
                  <div className="rounded border border-[var(--panel-border)] p-3" key={entry.id}>
                    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
                      <span>
                        {t('adminRepairRequest.revisionModal.version', {
                          versionNo: entry.versionNo,
                        })}
                      </span>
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
                    <Input.TextArea
                      autoSize={{ minRows: 2, maxRows: 8 }}
                      disabled
                      value={edit.operationText}
                    />
                    <div className="mt-2">
                      <Input
                        disabled
                        placeholder={t('adminRepairRequest.revisionModal.testResultPlaceholder')}
                        value={edit.testResult}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <Divider style={{ marginBlock: 0 }} />

        <div>
          <p className="mb-1 font-medium">{t('adminRepairRequest.revisionModal.maintenance')}</p>
          <p className="mb-2 text-xs text-text-secondary">
            {t('adminRepairRequest.revisionModal.maintenanceHint')}
          </p>
          <MaintenanceRecordEditor
            attachment={{
              onClearStaged: () => undefined,
              onDownload: (fileId) => void handleMaintenanceDownload(fileId),
              onSelectFile: () => undefined,
              readOnly: true,
              stagedFile: null,
              uploading: false,
            }}
            disabled={submitting}
            onChange={setMaintenanceValue}
            value={maintenanceValue}
          />
          {maintenanceDownloadError ? (
            <div className="mt-2">
              <Alert showIcon title={maintenanceDownloadError} type="error" />
            </div>
          ) : null}
        </div>

        <div>
          <p className="mb-1 font-medium">{t('adminRepairRequest.revisionModal.reason')}</p>
          <Input.TextArea
            autoSize={{ minRows: 2, maxRows: 5 }}
            maxLength={1000}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t('adminRepairRequest.revisionModal.reasonPlaceholder')}
            value={reason}
          />
        </div>

        {submitError ? <Alert showIcon title={submitError} type="error" /> : null}
      </div>
    </Modal>
  );
}
