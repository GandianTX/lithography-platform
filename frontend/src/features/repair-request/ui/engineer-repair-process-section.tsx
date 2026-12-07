// src/features/repair-request/ui/engineer-repair-process-section.tsx

/**
 * 内部维修过程 / 原件 / 结单分区（任务 04 第一轮）。
 *
 * - 仅接单工程师本人看到本分区（processEntries 也仅对该视角返回）；
 * - 「已上传暂存」与「已保存绑定」用不同标签与文案区分，避免把暂存误认为已绑定；
 * - 编辑无原件过程时可补传一份暂存原件；已有原件的过程编辑只读展示，不提供替换/移除；
 * - 暂存原件进入编辑前显式交接或拦截，不进编辑后静默丢弃；
 * - 保存过程后走正式详情读接口回读，列表以读回结果为准；
 * - 编辑按 expectedVersion 提交，冲突不自动重试；
 * - 结单二次确认，成功后由应用层回读详情并转为只读；
 * - 结单前检查维修记录草稿门禁：确认框打开前与最终提交前各检查一次，
 *   有未保存内容或写入未落定时只提示，保留输入且不发出结单请求。
 */

import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input, Popconfirm, Select, Tag, Timeline } from 'antd';

import { type MessageKey, translateNow, useI18n } from '@/shared/i18n';
import { REPAIR_HANDLING_RESULT_OPTIONS } from '@/shared/ui/repair-request-status-labels';

import {
  type MaintenanceDraftGuardState,
  resolveMaintenanceClosureBlockReason,
} from '../application/repair-request-closure-draft-guard';
import type { RepairProcessFormInput } from '../application/use-engineer-repair-process-workbench';
import { useEngineerRepairProcessWorkbench } from '../application/use-engineer-repair-process-workbench';
import type {
  CloseRepairRequestResult,
  EngineerRepairProcessEntry,
  RepairProcessWriteResult,
  RepairRequestHandlingResult,
} from '../infrastructure/engineer-repair-request.types';

import { CLOSE_MISSING_FACT_LABEL_KEY } from './close-missing-fact-labels';
import { RepairProcessEntryView } from './repair-process-entry-view';

/** 五项处理结果文案与管理员侧共用 shared 真源，避免两套中文全称 */
const HANDLING_RESULT_OPTIONS: Array<{
  value: RepairRequestHandlingResult;
  label: MessageKey;
}> = REPAIR_HANDLING_RESULT_OPTIONS;

function requiresReason(result: RepairRequestHandlingResult | undefined): boolean {
  return result === 'INTERRUPTED' || result === 'UNREPAIRABLE';
}

/** 与后端 stored-file 上传合同保持一致的格式与大小上限（后端仍是最终裁决方） */
const PROCESS_FILE_ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.png,.jpg,.jpeg,.txt,.md,.csv';
const PROCESS_FILE_ACCEPTED_EXTENSIONS = [
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'png',
  'jpg',
  'jpeg',
  'txt',
  'md',
  'csv',
];
const PROCESS_FILE_MAX_BYTES = 20_000_000;

function validateProcessFile(file: File): string | null {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!PROCESS_FILE_ACCEPTED_EXTENSIONS.includes(extension)) {
    return translateNow('p07.process.fileUnsupported');
  }
  if (file.size === 0) {
    return translateNow('p07.process.fileEmpty');
  }
  if (file.size > PROCESS_FILE_MAX_BYTES) {
    return translateNow('p07.process.fileTooLarge');
  }
  return null;
}

type ProcessFormValues = {
  operationText: string;
  testResult?: string;
  occurredAt?: string;
};

function toIsoOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function ProcessFeedbackAlert({
  result,
  onReload,
  readbackFailed,
  readbackRetrying,
  onRetryReadback,
}: {
  result: RepairProcessWriteResult | null;
  onReload: () => void;
  readbackFailed: boolean;
  readbackRetrying: boolean;
  onRetryReadback: () => void;
}) {
  const { t } = useI18n();
  // 保存成功会按既有合同退出编辑并清空 lastProcessResult；
  // 刷新失败提示必须独立于此存活，避免“保存成功但未刷新”被静默吞掉。
  if (readbackFailed) {
    return (
      <Alert
        action={
          <Button disabled={readbackRetrying} onClick={onRetryReadback} size="small">
            {t('p07.process.retryRefresh')}
          </Button>
        }
        description={t('p07.process.readbackDesc')}
        showIcon
        title={t('p07.process.readbackTitle')}
        type="warning"
      />
    );
  }
  if (!result) return null;
  if (result.ok) {
    return <Alert showIcon title={t('p07.process.saved')} type="success" />;
  }
  if (result.reason === 'conflict') {
    return (
      <Alert
        action={
          <Button onClick={onReload} size="small">
            {t('p07.process.refreshDetail')}
          </Button>
        }
        showIcon
        title={result.message}
        type="warning"
      />
    );
  }
  return <Alert showIcon title={result.message} type="error" />;
}

function CloseReadbackUnconfirmedAlert({
  onRetryReadback,
  readbackRetrying,
}: {
  onRetryReadback: () => void;
  readbackRetrying: boolean;
}) {
  const { t } = useI18n();
  return (
    <Alert
      action={
        <Button disabled={readbackRetrying} onClick={onRetryReadback} size="small">
          {t('p07.process.retryRefresh')}
        </Button>
      }
      description={t('p07.process.closeReadbackDesc')}
      showIcon
      title={t('p07.process.closeReadbackTitle')}
      type="warning"
    />
  );
}

function CloseFeedbackAlert({
  result,
  onReload,
  readbackFailed,
  readbackRetrying,
  onRetryReadback,
}: {
  result: CloseRepairRequestResult | null;
  onReload: () => void;
  readbackFailed: boolean;
  readbackRetrying: boolean;
  onRetryReadback: () => void;
}) {
  const { t } = useI18n();
  if (!result) return null;
  if (result.ok) {
    if (readbackFailed) {
      return (
        <CloseReadbackUnconfirmedAlert
          onRetryReadback={onRetryReadback}
          readbackRetrying={readbackRetrying}
        />
      );
    }
    return <Alert showIcon title={t('p07.process.closedReadOnly')} type="success" />;
  }
  if (result.reason === 'closed') {
    return (
      <Alert
        action={
          <Button onClick={onReload} size="small">
            {t('p07.process.refreshDetail')}
          </Button>
        }
        showIcon
        title={result.message}
        type="warning"
      />
    );
  }
  // 结单缺项：按服务端白名单键逐项本地化；渲染期取词条，切换语言不残留旧文案
  if (result.missingMaintenanceFactKeys && result.missingMaintenanceFactKeys.length > 0) {
    return (
      <Alert
        description={
          <div>
            <div>{t('p07.close.missingHint')}</div>
            <ul className="mt-2 mb-0 list-disc pl-5">
              {result.missingMaintenanceFactKeys.map((key) => (
                <li key={key}>{t(CLOSE_MISSING_FACT_LABEL_KEY[key])}</li>
              ))}
            </ul>
          </div>
        }
        showIcon
        title={t('p07.close.missingTitle')}
        type="error"
      />
    );
  }
  return <Alert showIcon title={result.message} type="error" />;
}

export function EngineerRepairProcessSection({
  requestId,
  scopeKey,
  canWrite,
  readOnly,
  processEntries,
  reload,
  writeEligible,
}: {
  requestId: number;
  scopeKey?: string;
  canWrite: boolean;
  readOnly: boolean;
  processEntries: EngineerRepairProcessEntry[];
  reload: (options?: { shouldApply?: () => boolean; silent?: boolean }) => Promise<unknown>;
  writeEligible?: (requestId: number | null, scopeKey: string) => boolean;
}) {
  const {
    stagedFile,
    stagedDiscardNotice,
    uploading,
    saving,
    lastProcessResult,
    processReadbackFailed,
    processReadbackRetrying,
    uploadFile,
    clearStagedFile,
    beginEditScope,
    saveProcess,
    retryProcessReadback,
    downloadFile,
  } = useEngineerRepairProcessWorkbench(requestId, reload, {
    writeBlocked: !canWrite || readOnly,
    scopeKey,
    writeEligible,
  });
  const { t } = useI18n();

  const [form] = Form.useForm<ProcessFormValues>();
  const [editingEntry, setEditingEntry] = useState<EngineerRepairProcessEntry | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [editBlockedMessage, setEditBlockedMessage] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // 编辑上下文只随「正在编辑的过程」变化；换工单/账号由面板 key 强制重挂载清空
    if (editingEntry) {
      form.setFieldsValue({
        operationText: editingEntry.operationText,
        testResult: editingEntry.testResult ?? undefined,
        occurredAt: editingEntry.occurredAt
          ? toDateTimeLocalValue(editingEntry.occurredAt)
          : undefined,
      });
    } else {
      form.resetFields();
    }
  }, [editingEntry, form]);

  const handleUpload = async (file: File | null | undefined) => {
    if (!file || !canWrite || readOnly) return;
    setUploadError(null);
    setEditBlockedMessage(null);
    const validationError = validateProcessFile(file);
    if (validationError) {
      setUploadError(validationError);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    const result = await uploadFile(file);
    if (result && !result.ok) {
      setUploadError(result.message);
    }
  };

  /**
   * 已有原件的过程不允许通过编辑替换/移除，因此暂存原件只能用于「无原件过程」的补传；
   * 目标过程已有原件时显式拦截，绝不静默丢弃暂存文件。
   */
  const handleStartEdit = (entry: EngineerRepairProcessEntry) => {
    if (stagedFile && entry.fileId !== null) {
      setEditBlockedMessage(t('p07.process.editBlocked'));
      return;
    }
    setEditBlockedMessage(null);
    setUploadError(null);
    beginEditScope(entry.id);
    setEditingEntry(entry);
  };

  const handleCancelEdit = () => {
    setUploadError(null);
    beginEditScope('new');
    setEditingEntry(null);
  };

  const handleDownload = async (fileId: string) => {
    setDownloadError(null);
    const result = await downloadFile(fileId);
    if (!result.ok) {
      setDownloadError(result.message);
      return;
    }
    triggerBrowserDownload(result.blob, result.filename);
  };

  const handleSubmit = async (values: ProcessFormValues) => {
    const input: RepairProcessFormInput = {
      operationText: values.operationText,
      testResult: values.testResult?.trim() ? values.testResult : null,
      occurredAt: toIsoOrNull(values.occurredAt),
    };
    const result = await saveProcess(input, editingEntry);
    if (result?.ok) {
      beginEditScope('new');
      setEditingEntry(null);
      setEditBlockedMessage(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  if (!canWrite && processEntries.length === 0) {
    return null;
  }

  return (
    <section className="mt-5 border-t border-border pt-4">
      <h4 className="mb-3 font-medium text-sm">{t('p07.process.title')}</h4>
      <div className="flex flex-col gap-4">
        {processEntries.length > 0 ? (
          <Timeline
            items={processEntries.map((entry) => ({
              content: (
                <RepairProcessEntryView
                  disabled={!canWrite || readOnly}
                  entry={entry}
                  onDownload={(fileId) => void handleDownload(fileId)}
                  onEdit={handleStartEdit}
                />
              ),
              key: entry.entryUuid,
            }))}
          />
        ) : (
          <div className="text-sm text-text-secondary">{t('p07.process.empty')}</div>
        )}

        {editBlockedMessage ? <Alert showIcon title={editBlockedMessage} type="warning" /> : null}

        {stagedDiscardNotice ? <Alert showIcon title={stagedDiscardNotice} type="warning" /> : null}

        {downloadError ? <Alert showIcon title={downloadError} type="error" /> : null}

        {canWrite && !readOnly ? (
          <div className="flex flex-col gap-3">
            <div className="font-medium text-sm">
              {t(editingEntry ? 'p07.process.editTitle' : 'p07.process.addTitle')}
            </div>
            <Form form={form} layout="vertical" onFinish={(values) => void handleSubmit(values)}>
              <Form.Item
                label={t('p07.process.operationLabel')}
                name="operationText"
                rules={[
                  { message: t('p07.process.operationRequired'), required: true, whitespace: true },
                ]}
              >
                <Input.TextArea
                  disabled={saving}
                  placeholder={t('p07.process.operationPlaceholder')}
                  rows={3}
                />
              </Form.Item>
              <Form.Item label={t('p07.process.testLabel')} name="testResult">
                <Input.TextArea
                  disabled={saving}
                  placeholder={t('p07.process.testPlaceholder')}
                  rows={2}
                />
              </Form.Item>
              <Form.Item
                label={t('p07.process.occurredLabel')}
                name="occurredAt"
                extra={t('p07.process.occurredExtra')}
              >
                <Input disabled={saving} type="datetime-local" />
              </Form.Item>

              {editingEntry && editingEntry.fileId !== null ? (
                <div className="mb-4 text-text-secondary text-xs">
                  {t('p07.process.boundFileHint')}
                </div>
              ) : (
                <Form.Item
                  extra={t('p07.process.uploadExtra')}
                  label={t(
                    editingEntry ? 'p07.process.reuploadLabel' : 'p07.process.originalLabel',
                  )}
                >
                  <div className="flex flex-col gap-2">
                    {stagedFile ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-[var(--panel-border)] p-3">
                        <Tag color="orange">{t('p07.process.staged')}</Tag>
                        <span className="text-text-secondary text-xs">
                          {t('p07.process.unsaved')}
                        </span>
                        <span className="text-sm">{stagedFile.originalFilename}</span>
                        <span className="text-text-secondary text-xs">
                          {t('p07.process.byteSize', { count: stagedFile.byteSize })}
                        </span>
                        <Button
                          disabled={saving}
                          onClick={() => {
                            clearStagedFile();
                            setUploadError(null);
                            if (fileInputRef.current) fileInputRef.current.value = '';
                          }}
                          size="small"
                          type="link"
                        >
                          {t('p07.process.removeStaged')}
                        </Button>
                      </div>
                    ) : (
                      <label
                        className={`flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-[var(--panel-border)] px-4 py-6 text-center transition-colors hover:border-[var(--accent)] hover:bg-[var(--filter-bar-bg)] ${
                          saving || uploading ? 'cursor-not-allowed opacity-60' : ''
                        }`}
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => {
                          event.preventDefault();
                          if (saving || uploading) return;
                          void handleUpload(event.dataTransfer.files?.[0]);
                        }}
                      >
                        <input
                          accept={PROCESS_FILE_ACCEPT}
                          aria-label={t('p07.process.chooseFile')}
                          className="hidden"
                          disabled={saving || uploading}
                          onChange={(event) => void handleUpload(event.target.files?.[0])}
                          ref={fileInputRef}
                          type="file"
                        />
                        {uploading ? (
                          <>
                            <Tag color="processing">{t('p07.process.uploading')}</Tag>
                            <span className="text-sm">{t('p07.process.uploadingHint')}</span>
                          </>
                        ) : (
                          <>
                            <span className="text-sm font-medium">{t('p07.process.dropHint')}</span>
                            <span className="text-text-secondary text-xs">
                              {t('p07.process.supportHint')}
                            </span>
                          </>
                        )}
                      </label>
                    )}
                    {stagedFile ? (
                      <div className="text-text-secondary text-xs">
                        {t('p07.process.stagedNotBound')}
                      </div>
                    ) : null}
                  </div>
                </Form.Item>
              )}

              {uploadError ? <Alert showIcon title={uploadError} type="error" /> : null}
              <ProcessFeedbackAlert
                onReload={() => void reload()}
                onRetryReadback={() => void retryProcessReadback()}
                readbackFailed={processReadbackFailed}
                readbackRetrying={processReadbackRetrying}
                result={lastProcessResult}
              />

              <div className="flex flex-wrap gap-2">
                <Button htmlType="submit" loading={saving} type="primary">
                  {t(
                    editingEntry
                      ? stagedFile
                        ? 'p07.process.saveEditWithFile'
                        : 'p07.process.saveEdit'
                      : stagedFile
                        ? 'p07.process.saveNewWithFile'
                        : 'p07.process.saveNew',
                  )}
                </Button>
                {editingEntry ? (
                  <Button disabled={saving} onClick={handleCancelEdit}>
                    {t('p07.process.cancelEdit')}
                  </Button>
                ) : null}
              </div>
            </Form>
          </div>
        ) : null}

        {readOnly ? (
          <div className="text-sm text-text-secondary">
            {t('p07.process.closedProcessReadOnly')}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function EngineerRepairCloseSection({
  requestId,
  scopeKey,
  canWrite,
  reload,
  closedByMutation,
  maintenanceVersionNo,
  maintenanceDraft,
  onCloseSucceeded,
  onCloseReadbackSucceeded,
  writeEligible,
}: {
  requestId: number;
  scopeKey: string;
  canWrite: boolean;
  reload: (options?: { shouldApply?: () => boolean; silent?: boolean }) => Promise<unknown>;
  closedByMutation: boolean;
  /** 当前详情里的维修记录版本；null 表示版本未加载，不能发起结单 */
  maintenanceVersionNo: number | null;
  /** 维修记录草稿门禁状态：有未保存内容或写入未落定时拦截结单 */
  maintenanceDraft: MaintenanceDraftGuardState;
  onCloseSucceeded: () => void;
  onCloseReadbackSucceeded: () => void;
  writeEligible?: (requestId: number | null, scopeKey: string) => boolean;
}) {
  const { t } = useI18n();
  const {
    closing,
    lastCloseResult,
    lastInterruptResult,
    closeReadbackFailed,
    closeReadbackRetrying,
    closeRequest,
    interruptRequest,
    retryCloseReadback,
  } = useEngineerRepairProcessWorkbench(requestId, reload, {
    writeBlocked: closedByMutation,
    scopeKey,
    writeEligible,
    onCloseSucceeded,
    onCloseReadbackSucceeded,
  });
  const [form] = Form.useForm<{
    handlingResult: RepairRequestHandlingResult;
    closureReason?: string;
  }>();
  const selectedResult = Form.useWatch('handlingResult', form);
  // 用户打开结单确认那一刻看到的维修版本；提交时不得悄悄替换为最新版本。
  const capturedMaintenanceVersionRef = useRef<number | null>(null);
  const [closeVersionMissing, setCloseVersionMissing] = useState(false);
  // 结单确认的展开由本组件控制：打开前与最终提交前各检查一次草稿门禁。
  const [confirmOpen, setConfirmOpen] = useState(false);
  // 草稿门禁拦截提示：只在用户尝试结单被拦下后展示，不主动干扰编辑。
  const [blockedAttempt, setBlockedAttempt] = useState(false);

  useEffect(() => {
    form.resetFields();
    capturedMaintenanceVersionRef.current = null;
  }, [requestId, scopeKey, form]);

  // 记录中断不是结单，不建立只读屏障，因此不受维修草稿门禁约束。
  const draftBlockReason =
    selectedResult === 'INTERRUPTED'
      ? null
      : resolveMaintenanceClosureBlockReason(maintenanceDraft);

  if (!canWrite) {
    return null;
  }

  if (closedByMutation) {
    return (
      <section className="mt-5 border-t border-border pt-4">
        <h4 className="mb-3 font-medium text-sm">{t('p07.process.closeTitle')}</h4>
        <div className="flex flex-col gap-3">
          {lastCloseResult ? (
            <CloseFeedbackAlert
              onReload={() => void reload()}
              onRetryReadback={() => void retryCloseReadback()}
              readbackFailed={closeReadbackFailed}
              readbackRetrying={closeReadbackRetrying}
              result={lastCloseResult}
            />
          ) : (
            /*
             * 结单成功事实来自会话级存储（页面重挂载前已明确成功），
             * 本实例没有 mutation 结果但屏障仍在：保留“尚未确认 + 重试”，
             * 让用户仍可刷新采用服务端已结束详情，而不是静默丢失入口。
             */
            <CloseReadbackUnconfirmedAlert
              onRetryReadback={() => void retryCloseReadback()}
              readbackRetrying={closeReadbackRetrying}
            />
          )}
          <div className="text-sm text-text-secondary">{t('p07.process.closeReadOnlyText')}</div>
        </div>
      </section>
    );
  }

  return (
    <section className="mt-5 border-t border-border pt-4">
      <h4 className="mb-3 font-medium text-sm">{t('p07.process.closeTitle')}</h4>
      <Form
        form={form}
        layout="vertical"
        onFinish={(values) => {
          const reason = values.closureReason?.trim() ? values.closureReason.trim() : null;
          // 维修中断与结单分离：中断只记录原因与处理状态，不结单、不建立只读屏障。
          if (values.handlingResult === 'INTERRUPTED') {
            void interruptRequest(reason ?? '');
            return;
          }
          // 最终确认、发请求前再检查一次：确认框打开后草稿可能又被改动，
          // 有未保存内容就保留输入并停在本地，不发出结单请求。
          if (resolveMaintenanceClosureBlockReason(maintenanceDraft) !== null) {
            setBlockedAttempt(true);
            setConfirmOpen(false);
            return;
          }
          setBlockedAttempt(false);
          const capturedVersion = capturedMaintenanceVersionRef.current;
          if (capturedVersion === null) {
            setCloseVersionMissing(true);
            return;
          }
          setCloseVersionMissing(false);
          void closeRequest(values.handlingResult, reason, capturedVersion);
        }}
      >
        <Form.Item
          label={t('engineerDetail.handlingResultLabel')}
          name="handlingResult"
          rules={[{ message: t('p07.process.resultRequired'), required: true }]}
        >
          <Select
            disabled={closing}
            options={HANDLING_RESULT_OPTIONS.map((option) => ({
              ...option,
              label: t(option.label),
            }))}
            placeholder={t('p07.process.resultPlaceholder')}
          />
        </Form.Item>
        <Form.Item
          extra={
            requiresReason(selectedResult)
              ? t('p07.process.reasonRequiredHint')
              : t('p07.process.reasonOptionalHint')
          }
          label={t('engineerDetail.closureReasonLabel')}
          name="closureReason"
          rules={[
            {
              validator: (_rule, value: string | undefined) =>
                requiresReason(selectedResult) && !value?.trim()
                  ? Promise.reject(new Error(t('p07.process.reasonValidator')))
                  : Promise.resolve(),
            },
          ]}
        >
          <Input.TextArea
            disabled={closing}
            placeholder={t('p07.process.reasonPlaceholder')}
            rows={3}
          />
        </Form.Item>
        <CloseFeedbackAlert
          onReload={() => void reload()}
          onRetryReadback={() => void retryCloseReadback()}
          readbackFailed={closeReadbackFailed}
          readbackRetrying={closeReadbackRetrying}
          result={lastCloseResult}
        />
        {closeVersionMissing ? (
          <div className="mb-3">
            <Alert showIcon title={t('p07.process.versionMissing')} type="warning" />
          </div>
        ) : null}
        {lastInterruptResult ? (
          <div className="mb-3">
            <Alert
              title={
                lastInterruptResult.ok ? t('p07.process.interruptOk') : lastInterruptResult.message
              }
              showIcon
              type={lastInterruptResult.ok ? 'success' : 'error'}
            />
          </div>
        ) : null}
        {blockedAttempt && draftBlockReason !== null ? (
          <div className="mb-3">
            <Alert
              showIcon
              title={
                draftBlockReason === 'write-pending'
                  ? t('engineerDetail.closeBlockedByPendingMaintenance')
                  : t('engineerDetail.closeBlockedByUnsavedMaintenance')
              }
              type="warning"
            />
          </div>
        ) : null}
        {/*
         * 打开结单确认前检查一次：有未保存内容或写入未落定时只提示，
         * 不展开确认、不记录维修版本，也不触发任何结单请求。
         */}
        <Popconfirm
          cancelText={t('common.cancel')}
          description={
            selectedResult === 'INTERRUPTED'
              ? t('p07.process.interruptDesc')
              : t('p07.process.closeDesc')
          }
          okText={t(
            selectedResult === 'INTERRUPTED'
              ? 'p07.process.interruptAction'
              : 'p07.process.closeAction',
          )}
          onConfirm={() => form.submit()}
          onOpenChange={(open) => {
            if (!open) {
              setConfirmOpen(false);
              return;
            }
            if (draftBlockReason !== null) {
              setBlockedAttempt(true);
              setConfirmOpen(false);
              return;
            }
            setBlockedAttempt(false);
            capturedMaintenanceVersionRef.current = maintenanceVersionNo;
            setCloseVersionMissing(false);
            setConfirmOpen(true);
          }}
          open={confirmOpen}
          title={
            selectedResult === 'INTERRUPTED'
              ? t('p07.process.interruptConfirm')
              : t('p07.process.closeConfirm')
          }
        >
          <Button loading={closing} type="primary">
            {t(
              selectedResult === 'INTERRUPTED'
                ? 'p07.process.interruptAction'
                : 'p07.process.closeButton',
            )}
          </Button>
        </Popconfirm>
      </Form>
    </section>
  );
}

function toDateTimeLocalValue(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
