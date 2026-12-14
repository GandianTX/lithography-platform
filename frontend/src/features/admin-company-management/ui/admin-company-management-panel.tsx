// src/features/admin-company-management/ui/admin-company-management-panel.tsx

/**
 * 公司档案管理面板。
 *
 * 读入口按请求期会话等级分层：一级管理员看到完整列表、详情与新增/编辑入口；
 * 二级（或等级缺失）只看到最小名称名单与检索，没有任何写入口。
 * 前端分层只决定呈现，服务端始终以请求期查库结果独立裁决。
 *
 * 新增 / 编辑两个写弹窗恒定挂载、只切换 `open` / `target`，因此弹窗归属判定集中在这一层：
 * 每个弹窗一条会话代次（`useDialogSessionSeq`），打开 / 关闭 / 切换目标时在事件处理器里
 * 同步推进，提交入口捕获代次与目标主键，成功续体回来后代次与目标都仍一致才允许关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { Button, message, Select, Space, Table, Tag } from 'antd';
import type { ColumnsType } from 'antd/es/table';

import { type MessageKey, type Translate, useI18n } from '@/shared/i18n';
import { useDialogSessionSeq } from '@/shared/ui/dialog-session';
import { EmptyState } from '@/shared/ui/empty-state';
import { ErrorState } from '@/shared/ui/error-state';
import { FilterBar } from '@/shared/ui/filter-bar';
import { LoadingState } from '@/shared/ui/loading-state';
import { TableContainer } from '@/shared/ui/table-container';
import { ToolbarButton, ToolbarSearchField } from '@/shared/ui/toolbar-controls';

import {
  ADMIN_COMPANY_BINDING_STATUS_COLORS,
  ADMIN_COMPANY_STATUS_OPTIONS,
  adminCompanyBindingStatusLabel,
  adminCompanyStatusLabel,
  resolveAdminCompanyListMode,
} from '../application/admin-company-management.policy';
import type {
  AdminCompanyCommandFailureReason,
  AdminCompanyCreateDraft,
  AdminCompanyListPage,
  AdminCompanyNameOption,
  AdminCompanyProvisionResult,
  AdminCompanyRecordResult,
  AdminCompanyRow,
  AdminCompanySessionIdentity,
  AdminCompanyUpdateDraft,
  AdminOrganizationStatus,
} from '../application/admin-company-management.types';
import {
  adoptLegacySubmissionKey,
  clearLegacySubmissionKey,
  clearSubmissionIfMatches,
  loadOrCreateSubmissionRecord,
  readLegacySubmissionKey,
  readSubmissionRecord,
  rememberSubmissionDraft,
  startNewSubmission,
} from '../application/admin-company-submission-key';
import { useAdminCompanyAdminAccountDetail } from '../application/use-admin-company-admin-account-detail';
import { useAdminCompanyAdminBindings } from '../application/use-admin-company-admin-bindings';
import { useAdminCompanyCommands } from '../application/use-admin-company-commands';
import { useAdminCompanyCredential } from '../application/use-admin-company-credential';
import { useAdminCompanyDetail } from '../application/use-admin-company-detail';
import { useAdminCompanyList } from '../application/use-admin-company-list';

import { AdminCompanyAdminAccountModal } from './admin-company-admin-account-modal';
import {
  AdminCompanyCredentialConfirmModal,
  AdminCompanyCredentialModal,
  type AdminCompanyReissueTarget,
} from './admin-company-credential-modal';
import { AdminCompanyDetailModal } from './admin-company-detail-modal';
import { AdminCompanyCreateModal, AdminCompanyEditModal } from './admin-company-form-modal';

/** 主搜索防抖节奏：与管理员用户列表保持一致 */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * 服务端已明确拒绝且**零提交**的失败原因：此时提交标识无复用价值，必须清除。
 *
 * `save-failed`（含网络不确定与 `in-flight`）不在此列：先保留标识，重试仍落在
 * 同一次提交上，避免超时重试产生第二家公司与第二个管理员。
 * `submission-conflict` 同样必须保留：服务端已有同标识的已提交记录，
 * 清标识只会让下一次提交另起一户，必须走冲突恢复或用户显式另起。
 */
const CREATE_CONFIRMED_ZERO_SUBMIT_REASONS: ReadonlySet<AdminCompanyCommandFailureReason> =
  new Set<AdminCompanyCommandFailureReason>([
    'invalid-input',
    'forbidden',
    'not-found',
    'duplicate-code',
  ]);

// antd Select 的选项值只接受字符串/数字：维修资格用 'true' / 'false' 承载，
// 在 onChange 处转回布尔，避免伪造字符串进查询模型。
function serviceProviderFilterOptions(t: Translate): { label: string; value: 'true' | 'false' }[] {
  return [
    { label: t('adminCompanies.repairServiceYes'), value: 'true' },
    { label: t('adminCompanies.repairServiceNo'), value: 'false' },
  ];
}

type AdminCompanyDialogKey = 'create' | 'edit' | 'credential-confirm';

/**
 * 新增弹窗的恢复提示：
 * - `restored`：刷新/重开时恢复上次未提交内容，沿用同一标识；
 * - `conflict`：服务端已有同标识但内容不同，恢复首次内容供同标识重放；
 * - `legacy`：只找到来源账号未知的旧标识，必须显式选择沿用或另起。
 */
type CreateRecovery = {
  notice: 'conflict' | 'legacy' | 'restored';
  draft: AdminCompanyCreateDraft | null;
};

function renderOptionalText(value: string | null): string {
  return value ?? '—';
}

/**
 * 陈旧成功的反馈措辞：写入确实发生，仍然给成功提示，
 * 但必须点名**实际提交的目标**，否则在另一个弹窗正打开时会被误读成当前目标的结果。
 */
function toTargetedSuccessMessage(name: string | null, key: MessageKey, t: Translate): string {
  return name === null ? t('adminCompanies.success.updated') : t(key, { name });
}

function toPaginationProps(page: AdminCompanyListPage, t: Translate) {
  return {
    current: page.page,
    pageSize: page.pageSize,
    showSizeChanger: false,
    showTotal: (total: number) => t('adminCompanies.total', { count: total }),
    total: page.total,
  };
}

export function AdminCompanyManagementPanel({
  adminLevel,
  organizationId,
  sampleSessionIdentity,
}: {
  adminLevel: number | null;
  organizationId?: number;
  /**
   * 提交归属用的会话身份采样（页面注入）。
   * feature 之间不允许互相依赖，因此不在这里直接 import auth-session。
   */
  sampleSessionIdentity: () => AdminCompanySessionIdentity | null;
}) {
  const { t } = useI18n();
  const mode = resolveAdminCompanyListMode(adminLevel);
  const list = useAdminCompanyList(mode, 10, organizationId);
  const commands = useAdminCompanyCommands(list.reload);
  const detail = useAdminCompanyDetail();
  const accountDetail = useAdminCompanyAdminAccountDetail();
  const dialogSession = useDialogSessionSeq<AdminCompanyDialogKey>();
  const credential = useAdminCompanyCredential();
  const [keywordDraft, setKeywordDraft] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createRecovery, setCreateRecovery] = useState<CreateRecovery | null>(null);
  const [editTarget, setEditTarget] = useState<AdminCompanyRow | null>(null);
  const [reissueTarget, setReissueTarget] = useState<AdminCompanyReissueTarget | null>(null);
  const [reissueError, setReissueError] = useState<string | null>(null);

  // 当前页公司主键：绑定状态只按可见行逐条读取，不额外拉取全量受管公司
  const pageOrganizationIds = useMemo(() => {
    const state = list.state;

    return state.status === 'ready' && state.page.kind === 'full'
      ? state.page.items.map((item) => item.organizationId)
      : [];
  }, [list.state]);

  const bindings = useAdminCompanyAdminBindings({
    enabled: mode === 'full',
    organizationIds: pageOrganizationIds,
    // 列表每次重新加载都会推进请求序号：写入成功后统一回读当前页绑定状态
    revision: list.state.requestSeq,
  });

  // 主搜索防抖：输入即时回显，防抖到期才把草稿交给下一步的应用 effect
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(keywordDraft);
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [keywordDraft]);

  // 防抖到期后应用主搜索：trim 后提交，空串回到不筛选语义；值未变化时早退
  useEffect(() => {
    const trimmed = debouncedKeyword.trim();
    const nextKeyword = trimmed === '' ? null : trimmed;

    if (list.query.keyword !== nextKeyword) {
      list.applyFilters({ keyword: nextKeyword });
    }
  }, [debouncedKeyword, list]);

  const hasActiveFilter =
    list.query.keyword !== null ||
    (mode === 'full' && (list.query.status !== null || list.query.isServiceProvider !== null));

  // 清除筛选：草稿与防抖值必须同时复位，否则防抖值里的旧关键字会被上面的应用 effect
  // 回填成一次多余请求
  const clearFilters = () => {
    setKeywordDraft('');
    setDebouncedKeyword('');
    list.applyFilters({ isServiceProvider: null, keyword: null, status: null });
  };

  /**
   * 打开新增弹窗前读取当前账号的未定案记录：
   * 有首次草稿就回填（沿用同一标识）；只有来源未知的旧全局记录时提示显式选择。
   * 这里不生成标识——用户放弃的空白弹窗不应占用一次提交。
   */
  const syncCreateEntry = () => {
    const identity = sampleSessionIdentity();

    if (identity === null) {
      setCreateRecovery(null);
      return;
    }

    const record = readSubmissionRecord(identity.accountId, window.sessionStorage);

    if (record !== null && record.draft !== null) {
      setCreateRecovery({ notice: 'restored', draft: record.draft });
      return;
    }

    const legacyKey = readLegacySubmissionKey(window.sessionStorage);
    setCreateRecovery(legacyKey === null ? null : { notice: 'legacy', draft: null });
  };

  const openCreateDialog = () => {
    // 只在 closed → open 的真实翻转上推进：弹窗侧守卫以 `open` 为会话身份，
    // 面板若在一次无效的重入上也推进，两层就会对「是否新会话」给出相反答案
    if (!createOpen) {
      dialogSession.advance('create');
      syncCreateEntry();
    }

    setCreateOpen(true);
  };

  const closeCreateDialog = () => {
    dialogSession.advance('create');
    setCreateOpen(false);
  };

  /** 用户明确另起一次新提交：换标识、清空恢复提示，并清掉来源未知的旧标识。 */
  const startNewCreateSubmission = () => {
    const identity = sampleSessionIdentity();

    if (identity === null) {
      return;
    }

    if (createRecovery?.notice === 'legacy') {
      clearLegacySubmissionKey(window.sessionStorage);
    }

    startNewSubmission(identity.accountId, Date.now(), window.sessionStorage);
    setCreateRecovery(null);
  };

  /** 用户明确沿用来源未知的旧标识：落到当前账号后才允许提交。 */
  const adoptLegacyCreateSubmission = () => {
    const identity = sampleSessionIdentity();
    const legacyKey = readLegacySubmissionKey(window.sessionStorage);

    if (identity === null || legacyKey === null) {
      return;
    }

    adoptLegacySubmissionKey(identity.accountId, legacyKey, Date.now(), window.sessionStorage);
    // 只切换标识归属，不清空用户已填写内容（草稿仍为 null，弹窗无需回填）
    setCreateRecovery(null);
  };

  const openEditDialog = (row: AdminCompanyRow) => {
    // 目标主键未变 = 同一次会话仍在继续：面板与弹窗侧都不推进，避免在途提交被误判成陈旧
    if (editTarget?.organizationId !== row.organizationId) {
      dialogSession.advance('edit');
    }

    setEditTarget(row);
  };

  const closeEditDialog = () => {
    dialogSession.advance('edit');
    setEditTarget(null);
  };

  const submitCreate = async (
    draft: AdminCompanyCreateDraft,
  ): Promise<AdminCompanyProvisionResult> => {
    const sessionSeq = dialogSession.capture('create');
    // 身份快照先于请求：标识按实际发起账号归属，无会话时不发请求
    const identity = sampleSessionIdentity();

    if (identity === null) {
      return { ok: false, reason: 'forbidden', message: t('adminCompanies.sessionExpired') };
    }

    const storage = window.sessionStorage;
    // 标识在发送前读取（缺失则生成）：双击、超时、刷新恢复都复用同一标识，不按等待时长换键
    const submissionKey = loadOrCreateSubmissionRecord(identity.accountId, Date.now(), storage).key;

    // 首次发送前的内容作为恢复草稿；重试改内容不覆盖，冲突时才能回到原内容
    rememberSubmissionDraft(identity.accountId, submissionKey, draft, storage);

    const execution = await commands.createCompany(draft, submissionKey);

    if (execution.kind === 'ok') {
      const result = execution.result;
      const isCurrentDialog = dialogSession.isCurrent('create', sessionSeq);

      if (result.ok) {
        // 成功即本次提交已定案，下一位新增必须换新标识（仅清本账号本条记录）
        clearSubmissionIfMatches(identity.accountId, submissionKey, storage);

        // 关闭弹窗与展示凭据前再取一次快照：同级换号或重新登录后不得展示旧会话的口令
        const currentIdentity = sampleSessionIdentity();
        const sameActor =
          currentIdentity !== null &&
          currentIdentity.accountId === identity.accountId &&
          currentIdentity.epoch === identity.epoch;

        if (sameActor && isCurrentDialog) {
          setCreateRecovery(null);
          setCreateOpen(false);
          dialogSession.advance('create');
          // 业务字段与凭据全部来自同一创建结果；口令只进组件 state 的短生命周期弹窗
          credential.show({
            organizationId: result.organization.organizationId,
            organizationName: result.organization.name,
            loginName: result.provisionedAdmin.loginName,
            nickname: result.provisionedAdmin.nickname || null,
            temporaryPassword: result.temporaryPassword,
            mustChangePassword: result.provisionedAdmin.mustChangePassword,
            replayed: result.submission.replayed,
          });
          message.success(t('adminCompanies.success.created'));
        } else {
          // 陈旧/换号但写入确实发生：点名实际提交的公司，且不展示已失效会话的口令
          message.success(
            t('adminCompanies.success.targetCreated', { name: result.organization.name }),
          );
        }
      } else if (result.reason === 'submission-conflict') {
        // 冲突不代表零提交：标识必须保留，回填首次内容供同标识重放或用户显式另起
        if (isCurrentDialog) {
          const stored = readSubmissionRecord(identity.accountId, storage);

          setCreateRecovery({
            notice: 'conflict',
            draft: stored !== null && stored.key === submissionKey ? stored.draft : null,
          });
        }
      } else if (CREATE_CONFIRMED_ZERO_SUBMIT_REASONS.has(result.reason)) {
        // 服务端已明确拒绝且零提交：标识无复用价值，清除避免下次新增被误判为回放
        clearSubmissionIfMatches(identity.accountId, submissionKey, storage);
      }
      // save-failed（含网络不确定）保留标识：重试仍落在同一次提交上

      return result;
    }

    if (execution.kind === 'unhandled-error') {
      return { ok: false, reason: 'save-failed', message: execution.message };
    }

    // in-flight：同类命令进行中，OK 按钮已 loading，静默忽略不叠加任何提示
    return { ok: false, reason: 'save-failed', message: '' };
  };

  const submitEdit = async (draft: AdminCompanyUpdateDraft): Promise<AdminCompanyRecordResult> => {
    const sessionSeq = dialogSession.capture('edit');
    const targetId = draft.organizationId;
    // 提交时刻的行快照：陈旧成功的反馈需要点名实际提交的目标
    const targetName = editTarget?.organizationId === targetId ? editTarget.name : null;

    const execution = await commands.updateCompany(draft);

    if (execution.kind === 'ok') {
      if (execution.result.ok) {
        if (dialogSession.isCurrent('edit', sessionSeq)) {
          setEditTarget((current) =>
            current !== null && current.organizationId === targetId ? null : current,
          );
          dialogSession.advance('edit');
          message.success(t('adminCompanies.success.updated'));
        } else {
          message.success(
            toTargetedSuccessMessage(targetName, 'adminCompanies.success.targetUpdated', t),
          );
        }
      }

      // 业务失败原样回传：是否写进弹窗错误区由弹窗侧代次守卫判定
      return execution.result;
    }

    if (execution.kind === 'unhandled-error') {
      return { ok: false, reason: 'save-failed', message: execution.message };
    }

    return { ok: false, reason: 'save-failed', message: '' };
  };

  const openAccountDialog = (organizationId: number) => {
    void accountDetail.open(organizationId);
  };

  const closeAccountDialog = () => {
    accountDetail.close();
  };

  const openReissueConfirm = (target: AdminCompanyReissueTarget) => {
    // 账号详情与确认是两个独立会话：先关账号详情，再为确认弹窗新建代次
    accountDetail.close();
    setReissueError(null);
    setReissueTarget(target);
    dialogSession.advance('credential-confirm');
  };

  const closeReissueConfirm = () => {
    dialogSession.advance('credential-confirm');
    setReissueTarget(null);
    setReissueError(null);
  };

  const confirmReissue = async () => {
    const target = reissueTarget;

    if (target === null) {
      return;
    }

    const sessionSeq = dialogSession.capture('credential-confirm');
    // 身份快照先于请求：回包必须同时匹配发起账号与会话代次
    const identity = sampleSessionIdentity();

    if (identity === null) {
      setReissueError(t('adminCompanies.sessionExpiredReissue'));
      return;
    }

    setReissueError(null);

    const execution = await commands.reissueCredential(target.organizationId);

    if (execution.kind === 'unhandled-error') {
      if (dialogSession.isCurrent('credential-confirm', sessionSeq)) {
        setReissueError(execution.message);
      }

      return;
    }

    if (execution.kind === 'in-flight') {
      return;
    }

    const result = execution.result;

    if (!result.ok) {
      if (dialogSession.isCurrent('credential-confirm', sessionSeq)) {
        setReissueError(result.message);
      }

      return;
    }

    if (!dialogSession.isCurrent('credential-confirm', sessionSeq)) {
      // 成功但确认弹窗已被关闭/重开：口令不再展示（它随本次会话失效）
      return;
    }

    const currentIdentity = sampleSessionIdentity();

    if (
      currentIdentity === null ||
      currentIdentity.accountId !== identity.accountId ||
      currentIdentity.epoch !== identity.epoch
    ) {
      // 同级换号或重新登录：口令一律丢弃，避免交给新会话
      setReissueError(t('adminCompanies.identityChanged'));
      return;
    }

    if (
      result.organizationId !== target.organizationId ||
      result.adminAccountId !== target.accountId
    ) {
      // 响应归属与确认目标不一致：口令一律丢弃，避免把 A 公司换出的口令挂在 B 名下
      setReissueError(t('adminCompanies.reissueMismatch'));
      return;
    }

    setReissueTarget(null);
    dialogSession.advance('credential-confirm');
    credential.show({
      organizationId: result.organizationId,
      organizationName: target.companyName,
      loginName: result.loginName,
      nickname: result.nickname,
      temporaryPassword: result.temporaryPassword,
      mustChangePassword: result.mustChangePassword,
      replayed: false,
    });
    message.success(t('adminCompanies.success.reissued'));
  };

  const fullColumns: ColumnsType<AdminCompanyRow> = [
    {
      dataIndex: 'name',
      ellipsis: true,
      render: (_, row) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-bold text-text">{row.name}</span>
          <span className="truncate text-text-tertiary text-xs">
            {renderOptionalText(row.shortName)} · {row.organizationCode}
          </span>
        </div>
      ),
      title: t('adminCompanies.column.company'),
    },
    {
      dataIndex: 'contactName',
      ellipsis: true,
      render: renderOptionalText,
      title: t('adminCompanies.column.contact'),
      width: 130,
    },
    {
      dataIndex: 'contactPhone',
      ellipsis: true,
      render: renderOptionalText,
      title: t('adminCompanies.column.phone'),
      width: 150,
    },
    {
      dataIndex: 'contactEmail',
      ellipsis: true,
      render: renderOptionalText,
      title: t('adminCompanies.column.email'),
    },
    {
      dataIndex: 'status',
      render: (status: AdminOrganizationStatus) => (
        <Tag color={status === 'ACTIVE' ? 'success' : 'default'}>
          {adminCompanyStatusLabel(status, t)}
        </Tag>
      ),
      title: t('adminCompanies.column.enabled'),
      width: 90,
    },
    {
      dataIndex: 'isServiceProvider',
      render: (isServiceProvider: boolean) => (
        <Tag color={isServiceProvider ? 'blue' : 'default'}>
          {isServiceProvider ? t('adminCompanies.yes') : t('adminCompanies.no')}
        </Tag>
      ),
      title: t('adminCompanies.column.repair'),
      width: 100,
    },
    {
      key: 'adminBinding',
      render: (_, row) => {
        // 未受管公司不进入绑定判定，直接说明「不适用」，避免与「未配置」混淆
        if (!row.isManagedCompany) {
          return <span className="text-text-tertiary">{t('adminCompanies.unmanaged')}</span>;
        }

        const entry = bindings.bindingOf(row.organizationId);

        if (!entry || entry.status === 'loading') {
          return <span className="text-text-tertiary">{t('adminCompanies.reading')}</span>;
        }

        if (entry.status === 'failed') {
          return (
            <Space size={4}>
              <span className="text-text-tertiary text-xs">{entry.message}</span>
              <Button size="small" type="link" onClick={bindings.retry}>
                {t('adminCompanies.retry')}
              </Button>
            </Space>
          );
        }

        const fact = entry.binding;

        return (
          <div className="flex flex-wrap items-center gap-1">
            <Tag color={ADMIN_COMPANY_BINDING_STATUS_COLORS[fact.status]}>
              {adminCompanyBindingStatusLabel(fact.status, t)}
            </Tag>
            <span className="text-text-secondary text-xs">
              {renderOptionalText(fact.boundLoginNameMasked)}
            </span>
            {fact.accountDisabled ? (
              <Tag color="default">{t('adminCompanies.accountDisabled')}</Tag>
            ) : null}
          </div>
        );
      },
      title: t('adminCompanies.column.levelTwo'),
      width: 170,
    },
    {
      render: (_, row) => (
        <Space size={[8, 8]} wrap>
          <Button autoInsertSpace={false} onClick={() => void detail.open(row.organizationId)}>
            {t('adminCompanies.action.detail')}
          </Button>
          <Button autoInsertSpace={false} onClick={() => openEditDialog(row)}>
            {t('adminCompanies.action.edit')}
          </Button>
          <Button onClick={() => openAccountDialog(row.organizationId)}>
            {t('adminCompanies.action.levelTwo')}
          </Button>
        </Space>
      ),
      title: t('adminCompanies.column.actions'),
      width: 230,
    },
  ];

  const nameColumns: ColumnsType<AdminCompanyNameOption> = [
    { dataIndex: 'name', ellipsis: true, title: t('adminCompanies.column.companyName') },
  ];

  const state = list.state;

  return (
    <>
      <TableContainer>
        <div className="admin-companies-table-wrap flex flex-col gap-4">
          <FilterBar>
            <ToolbarSearchField
              clearLabel={t('adminCompanies.clearSearch')}
              onChange={setKeywordDraft}
              placeholder={
                mode === 'full'
                  ? t('adminCompanies.searchPlaceholder')
                  : t('adminCompanies.searchPlaceholderNames')
              }
              value={keywordDraft}
            />

            {mode === 'full' ? (
              <ToolbarButton
                active={hasActiveFilter}
                aria-expanded={filterOpen}
                onClick={() => setFilterOpen((previous) => !previous)}
              >
                {t('adminCompanies.filters')}
              </ToolbarButton>
            ) : null}

            <div className="flex-1" />

            {mode === 'full' ? (
              <Button type="primary" onClick={openCreateDialog}>
                {t('adminCompanies.action.create')}
              </Button>
            ) : null}

            {mode === 'full' && filterOpen ? (
              <div className="flex w-full flex-wrap items-center gap-3">
                <div className="w-36">
                  <Select<AdminOrganizationStatus | undefined>
                    allowClear
                    placeholder={t('adminCompanies.statusFilter')}
                    style={{ width: '100%' }}
                    value={list.query.status ?? undefined}
                    onChange={(status) => list.applyFilters({ status: status ?? null })}
                    options={ADMIN_COMPANY_STATUS_OPTIONS.map((status) => ({
                      value: status,
                      label: adminCompanyStatusLabel(status, t),
                    }))}
                  />
                </div>

                <div className="w-44">
                  <Select<'true' | 'false' | undefined>
                    allowClear
                    placeholder={t('adminCompanies.repairFilter')}
                    style={{ width: '100%' }}
                    value={
                      list.query.isServiceProvider === null
                        ? undefined
                        : list.query.isServiceProvider
                          ? 'true'
                          : 'false'
                    }
                    onChange={(value) =>
                      list.applyFilters({
                        isServiceProvider: value === undefined ? null : value === 'true',
                      })
                    }
                    options={serviceProviderFilterOptions(t)}
                  />
                </div>

                <ToolbarButton onClick={clearFilters}>
                  {t('adminCompanies.clearFilters')}
                </ToolbarButton>
              </div>
            ) : null}
          </FilterBar>

          {/* 二级管理员没有写入口与精确筛选，明确说明当前可见范围，避免误以为数据缺失 */}
          {mode === 'name-only' ? (
            <p className="text-text-secondary text-sm">{t('adminCompanies.scopeHint')}</p>
          ) : null}

          {state.status === 'failed' && list.isCurrentQueryDomain ? (
            <ErrorState
              action={
                <Button size="small" onClick={list.reload}>
                  {t('adminCompanies.retry')}
                </Button>
              }
              title={state.message}
            />
          ) : null}

          {state.status === 'loading' || !list.isCurrentQueryDomain ? (
            <LoadingState label={t('adminCompanies.loading')} />
          ) : null}

          {state.status === 'ready' &&
          list.isCurrentQueryDomain &&
          state.page.items.length > 0 &&
          state.page.kind === 'full' ? (
            <Table<AdminCompanyRow>
              columns={fullColumns}
              dataSource={state.page.items}
              pagination={{
                ...toPaginationProps(state.page, t),
                onChange: list.goToPage,
              }}
              rowKey="organizationId"
              scroll={{ x: 1280 }}
              size="middle"
            />
          ) : null}

          {state.status === 'ready' &&
          list.isCurrentQueryDomain &&
          state.page.items.length > 0 &&
          state.page.kind === 'name' ? (
            <Table<AdminCompanyNameOption>
              columns={nameColumns}
              dataSource={state.page.items}
              pagination={{
                ...toPaginationProps(state.page, t),
                onChange: list.goToPage,
              }}
              rowKey="id"
              size="middle"
            />
          ) : null}

          {state.status === 'ready' &&
          list.isCurrentQueryDomain &&
          state.page.items.length === 0 ? (
            <EmptyState
              title={mode === 'full' ? t('adminCompanies.empty') : t('adminCompanies.emptyNames')}
            />
          ) : null}
        </div>
      </TableContainer>

      {mode === 'full' ? (
        <>
          <AdminCompanyCreateModal
            initialDraft={createRecovery?.draft ?? null}
            open={createOpen}
            recoveryNotice={createRecovery?.notice ?? null}
            submitting={commands.isPending('create')}
            onAdoptLegacySubmission={adoptLegacyCreateSubmission}
            onCancel={closeCreateDialog}
            onStartNewSubmission={startNewCreateSubmission}
            onSubmit={submitCreate}
          />

          <AdminCompanyEditModal
            company={editTarget}
            submitting={commands.isPending('update')}
            onCancel={closeEditDialog}
            onSubmit={submitEdit}
          />

          <AdminCompanyDetailModal
            binding={
              detail.state.status === 'ready'
                ? (bindings.bindingOf(detail.state.organization.organizationId) ?? null)
                : null
            }
            state={detail.state}
            onClose={detail.close}
            onRetry={() => {
              if (detail.state.status === 'failed') {
                void detail.open(detail.state.organizationId);
              }
            }}
          />

          <AdminCompanyAdminAccountModal
            state={accountDetail.state}
            onClose={closeAccountDialog}
            onRetry={accountDetail.retry}
            onReissue={(account) => {
              // 只有唯一合法绑定且有完整登录名时才会走到这里（策略已裁决）
              if (account.accountId === null || account.loginName === null) {
                return;
              }

              openReissueConfirm({
                accountId: account.accountId,
                companyName: account.companyName,
                loginName: account.loginName,
                organizationId: account.organizationId,
              });
            }}
          />

          <AdminCompanyCredentialConfirmModal
            errorMessage={reissueError}
            submitting={commands.isPending('reissue-credential')}
            target={reissueTarget}
            onCancel={closeReissueConfirm}
            onConfirm={() => void confirmReissue()}
          />

          <AdminCompanyCredentialModal
            credential={credential.credential}
            onClose={credential.clear}
          />
        </>
      ) : null}
    </>
  );
}
