// src/features/local-backup/ui/local-backup-panel.spec.tsx
// @vitest-environment jsdom

/**
 * 备份与恢复面板 UI 单测（任务 09 S3／S4）。
 *
 * 走真实组件与真实 antd 渲染，数据访问层以受控替身注入：
 * 验证加载→就绪→失败三态、手动备份的真实阶段结果、恢复执行能力不可用时的如实呈现，
 * 以及恢复预检结果与发现项的展示。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GraphQLIngressError } from '@/shared/graphql';

import type {
  LocalBackupCleanupResult,
  LocalBackupRecord,
  LocalBackupSetting,
  LocalRestoreCapability,
} from '../infrastructure/local-backup.types';

const adapters = vi.hoisted(() => ({
  fetchLocalBackupRecords: vi.fn(),
  fetchLocalBackupRecord: vi.fn(),
  fetchLocalBackupSettings: vi.fn(),
  startManualLocalBackup: vi.fn(),
  cleanupLocalBackupPackages: vi.fn(),
  precheckLocalRestore: vi.fn(),
  acceptLocalRestore: vi.fn(),
  cancelLocalRestorePrecheck: vi.fn(),
  fetchLocalRestoreCapability: vi.fn(),
  fetchLocalRestoreTasks: vi.fn(),
  fetchLocalBackupCloudPackages: vi.fn(),
  executeLocalRestore: vi.fn(),
  downloadLocalBackupCloudPackage: vi.fn(),
}));

const saveBlobAsFile = vi.hoisted(() => vi.fn());

// 下载动作会真的把字节交给浏览器保存：单测里替身掉，避免真的落盘
vi.mock('@/shared/download', () => ({
  saveBlobAsFile,
}));

vi.mock('../infrastructure/local-backup-graphql-adapter', () => adapters);

import { LocalBackupPanel } from './local-backup-panel';

const RECORD: LocalBackupRecord = {
  backupId: '11111111-2222-4333-8444-555555555555',
  organizationId: 4,
  runId: 10,
  installationId: 'inst-1',
  triggerType: 'MANUAL',
  runStatus: 'SUCCEEDED',
  startedAt: '2026-11-21T00:00:00.000Z',
  finishedAt: '2026-11-21T00:05:00.000Z',
  createdAt: '2026-11-21T00:00:00.000Z',
  byteSize: 2048,
  localStatus: 'PENDING',
  localPackageRetained: true,
  cloudStatus: 'PENDING',
  cloudReceiptPresent: false,
  manifestChecksum: 'a'.repeat(64),
  verifiedAt: null,
  retentionUntil: null,
  failureReason: null,
  localCleanupError: null,
  attemptCount: 0,
  lastAttemptAt: null,
  deletedAt: null,
};

const SETTING: LocalBackupSetting = {
  organizationId: 4,
  installationId: 'inst-1',
  backupEnabled: true,
  backupIntervalHours: 72,
  nextBackupAt: '2026-11-24T00:00:00.000Z',
  lastAutoSuccessAt: '2026-11-18T00:00:00.000Z',
  lastAutoFailureAt: null,
  failureReason: null,
  autoUploadEnabled: false,
  planIntervalHours: 72,
  retentionDays: 30,
  lastRunStatus: 'SUCCEEDED',
  lastRunStartedAt: '2026-11-21T00:00:00.000Z',
  lastRunFinishedAt: '2026-11-21T00:05:00.000Z',
  lastAssetCloudStatus: 'PENDING',
  lastAssetLocalStatus: 'PENDING',
};

const CAPABILITY: LocalRestoreCapability = {
  executionAvailable: false,
  // 后端只回受控原因码，前端按码映射文案
  reason: 'RESTORE_WRITE_GATE_UNAVAILABLE',
};

beforeEach(() => {
  adapters.fetchLocalBackupRecords.mockResolvedValue({
    items: [RECORD],
    total: 1,
    page: 1,
    pageSize: 20,
  });
  adapters.fetchLocalBackupSettings.mockResolvedValue([SETTING]);
  adapters.fetchLocalRestoreCapability.mockResolvedValue(CAPABILITY);
  adapters.fetchLocalBackupCloudPackages.mockResolvedValue({ organizationId: 4, packages: [] });
  adapters.fetchLocalRestoreTasks.mockResolvedValue({ items: [], hasMore: false });
  adapters.executeLocalRestore.mockResolvedValue({
    restoreId: 'restore-1',
    status: 'SUCCEEDED',
    released: true,
    holdRetained: false,
    restoredRecords: 3,
    restoredOriginals: 1,
    restoredQueue: 0,
    reasonCode: null,
    reason: null,
  });
  adapters.downloadLocalBackupCloudPackage.mockResolvedValue({
    ok: false,
    blob: null,
    filename: null,
    reason: 'not-found',
  });
  adapters.startManualLocalBackup.mockResolvedValue({
    runId: 11,
    organizationId: 4,
    status: 'SUCCEEDED',
    backupId: 'backup-2',
    manifestChecksum: 'b'.repeat(64),
    byteSize: 1024,
    errorCode: null,
    errorMessage: null,
    uploadStatus: 'PENDING',
    cleanupStatus: 'PENDING',
  });
  adapters.cleanupLocalBackupPackages.mockResolvedValue({
    mode: 'MANUAL',
    organizationId: 4,
    available: false,
    reason: 'CLOUD_RECEIPT_MISSING',
    targetCount: 0,
    cleaned: 0,
    retained: 0,
    items: [],
  });
  adapters.acceptLocalRestore.mockResolvedValue({
    restoreId: 'restore-1',
    accepted: true,
    backupId: RECORD.backupId,
    protectionBackupId: 'protection-1',
    organizationId: 4,
    acceptedAt: '2026-11-23T00:00:00.000Z',
  });
  adapters.precheckLocalRestore.mockResolvedValue({
    restoreId: 'restore-1',
    outcome: 'FAILED',
    checkedAt: '2026-11-21T00:10:00.000Z',
    targetBackupId: RECORD.backupId,
    targetOrganizationId: 4,
    targetInstallationId: 'inst-1',
    manifestChecksum: null,
    packageReadable: true,
    fileCount: 1,
    originalCount: 0,
    verifiedFileCount: 1,
    protectionBackupId: 'protection-1',
    protectionCreated: true,
    findings: [
      {
        code: 'LOCAL_PACKAGE_MISSING',
        message: 'LOCAL_RESTORE_LOCAL_PACKAGE_MISSING',
      },
    ],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('备份与恢复面板', () => {
  it('就绪后呈现自动备份设置、备份记录与恢复能力状态', async () => {
    render(<LocalBackupPanel canPrecheck={false} />);

    await waitFor(() => {
      expect(screen.getByText('自动备份设置')).toBeTruthy();
    });
    expect(screen.getByText('备份记录')).toBeTruthy();
    expect(screen.getByText('11111111-2222-4333-8444-555555555555')).toBeTruthy();
    // 后端只回受控原因码：前端按码映射文案，不回显后端自由文本
    expect(screen.getByText(/未落地恢复期的写入\/同步闸门/)).toBeTruthy();
    expect(screen.getByText('当前环境暂不具备恢复执行能力')).toBeTruthy();
  });

  it('云端包清单呈现真实条目，下载动作把字节交给浏览器保存', async () => {
    adapters.fetchLocalBackupCloudPackages.mockResolvedValue({
      organizationId: 4,
      packages: [
        {
          packageId: 'pkg-1',
          organizationId: 4,
          backupId: 'backup-1',
          createdAt: '2026-11-23T00:00:00.000Z',
          byteSize: 2048,
          checksumSha256: 'a'.repeat(64),
        },
      ],
    });
    const blob = new Blob(['bytes']);
    adapters.downloadLocalBackupCloudPackage.mockResolvedValue({
      ok: true,
      blob,
      filename: 'backup-pkg-1.bin',
      reason: null,
    });

    render(<LocalBackupPanel canPrecheck={false} />);

    // antd 会在两个汉字之间插入空格（可访问名形如"下 载"）
    const download = await screen.findByRole('button', { name: /下\s*载/ });
    fireEvent.click(download);

    await waitFor(() => {
      expect(adapters.downloadLocalBackupCloudPackage).toHaveBeenCalledWith(
        expect.objectContaining({ packageId: 'pkg-1' }),
      );
    });
    // 下载必须真的落盘（否则就是"点了没反应"的假成功）
    await waitFor(() => {
      expect(saveBlobAsFile).toHaveBeenCalledWith(blob, 'backup-pkg-1.bin');
    });
  });

  it.each([true, false])(
    '恢复执行失败时按服务端标记显示冻结状态（保留冻结=%s）',
    async (holdRetained) => {
      adapters.fetchLocalRestoreCapability.mockResolvedValue({
        executionAvailable: true,
        reason: 'RESTORE_EXECUTION_AVAILABLE',
      });
      adapters.precheckLocalRestore.mockResolvedValue({
        restoreId: 'restore-1',
        outcome: 'PASSED',
        checkedAt: '2026-11-23T00:10:00.000Z',
        targetBackupId: RECORD.backupId,
        targetOrganizationId: 4,
        targetInstallationId: 'inst-1',
        manifestChecksum: 'a'.repeat(64),
        packageReadable: true,
        fileCount: 1,
        originalCount: 0,
        verifiedFileCount: 1,
        protectionBackupId: 'protection-1',
        protectionCreated: true,
        findings: [],
      });
      adapters.executeLocalRestore.mockResolvedValue({
        restoreId: 'restore-1',
        status: 'FAILED',
        released: false,
        holdRetained,
        restoredRecords: null,
        restoredOriginals: null,
        restoredQueue: null,
        reasonCode: 'RESTORE_EXECUTION_FAILED',
        reason: '恢复写入前被拒绝',
      });

      render(<LocalBackupPanel canPrecheck />);

      const precheckAction = await screen.findByRole('button', { name: '恢复预检' });
      fireEvent.click(precheckAction);

      const accept = await screen.findByRole('button', { name: '确认受理本次恢复' });
      fireEvent.click(accept);

      const execute = await screen.findByRole('button', { name: '执行本次恢复' });
      await waitFor(() => expect((execute as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(execute);
      fireEvent.click(await screen.findByRole('button', { name: '确认并开始恢复' }));

      await waitFor(() => {
        expect(adapters.executeLocalRestore).toHaveBeenCalledWith('restore-1');
      });
      // 失败且保持冻结 ⇒ 必须显示"仍停写停传"，不得出现"已恢复/已解除冻结"
      await waitFor(() => {
        expect(screen.getByText('恢复写入前被拒绝')).toBeVisible();
        expect(screen.queryAllByText(/仍处于停写停传/).length > 0).toBe(holdRetained);
      });
      expect(screen.queryByText(/已恢复完成|已解除冻结/)).toBeNull();
    },
  );

  it('手动备份展示真实阶段结果：上云与清理未被伪造为已完成', async () => {
    render(<LocalBackupPanel canPrecheck={false} />);

    const trigger = await screen.findByRole('button', { name: '手动备份并清理本地备份包' });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(adapters.startManualLocalBackup).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByText('backup-2')).toBeTruthy();
    });
    // 上云与清理两个阶段按实际结果显示 PENDING，不显示为已成功。
    expect(screen.getAllByText('PENDING').length).toBeGreaterThanOrEqual(2);
  });

  it('包生成后刷新首页，清理仍在途也立即显示新包，清理回执后再刷新', async () => {
    const newRecord = { ...RECORD, backupId: 'committed-backup', runId: 11 };
    let finishCleanup!: (result: LocalBackupCleanupResult) => void;
    adapters.cleanupLocalBackupPackages.mockImplementationOnce(
      () =>
        new Promise<LocalBackupCleanupResult>((resolve) => {
          finishCleanup = resolve;
        }),
    );
    render(<LocalBackupPanel canPrecheck={false} />);
    await screen.findByRole('row', { name: new RegExp(RECORD.backupId) });

    adapters.fetchLocalBackupRecords.mockResolvedValue({
      items: [newRecord, RECORD],
      total: 2,
      page: 1,
      pageSize: 20,
    });
    fireEvent.click(screen.getByRole('button', { name: '手动备份并清理本地备份包' }));

    expect(await screen.findByRole('row', { name: /committed-backup/ })).toBeTruthy();
    expect(adapters.fetchLocalBackupRecords).toHaveBeenCalledTimes(2);

    finishCleanup({
      mode: 'MANUAL',
      organizationId: 4,
      available: false,
      reason: 'CLOUD_RECEIPT_MISSING',
      targetCount: 0,
      cleaned: 0,
      retained: 0,
      items: [],
    });
    await waitFor(() => expect(adapters.fetchLocalBackupRecords).toHaveBeenCalledTimes(3));
    expect(adapters.fetchLocalBackupRecords).toHaveBeenLastCalledWith(1, 20);
  });

  it('没有完整云端回执时清理如实不可用，不谎报已清理', async () => {
    render(<LocalBackupPanel canPrecheck={false} />);

    const trigger = await screen.findByRole('button', { name: '手动备份并清理本地备份包' });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(adapters.cleanupLocalBackupPackages).toHaveBeenCalledWith('MANUAL', 4, 11);
    });
    await waitFor(() => {
      expect(screen.getByText(/未取得完整云端回执/)).toBeTruthy();
    });
    expect(screen.queryByText(/已清理 \d+ 个本地备份包/)).toBeNull();
  });

  it('部分清理失败时分别显示已清理与仍保留项', async () => {
    adapters.cleanupLocalBackupPackages.mockResolvedValue({
      mode: 'MANUAL',
      organizationId: 4,
      available: true,
      reason: null,
      targetCount: 2,
      cleaned: 1,
      retained: 1,
      items: [
        { backupId: 'backup-a', outcome: 'CLEANED', reason: null },
        // 后端对外只给受控原因码：原始异常只进服务端日志
        { backupId: 'backup-b', outcome: 'RETAINED', reason: 'LOCAL_PACKAGE_DELETE_FAILED' },
      ],
    });

    render(<LocalBackupPanel canPrecheck={false} />);

    const trigger = await screen.findByRole('button', { name: '手动备份并清理本地备份包' });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(screen.getByText(/已清理 1 个本地备份包，仍保留 1 个/)).toBeTruthy();
    });
    expect(screen.getByText('backup-a')).toBeTruthy();
    expect(screen.getByText('backup-b')).toBeTruthy();
    expect(screen.getByText('已清理')).toBeTruthy();
    expect(screen.getByText('仍保留')).toBeTruthy();
    // 受控原因码按码映射文案，不回显原始异常文本
    expect(screen.getByText('本地包删除失败，已保留')).toBeTruthy();
    expect(screen.queryByText(/EACCES/)).toBeNull();
  });

  it('恢复预检展示结论与发现项', async () => {
    render(<LocalBackupPanel canPrecheck={true} />);

    const action = await screen.findByRole('button', { name: '恢复预检' });
    fireEvent.click(action);

    await waitFor(() => {
      expect(adapters.precheckLocalRestore).toHaveBeenCalledWith(RECORD.backupId);
    });
    await waitFor(() => {
      expect(screen.getByText(/预检未通过/)).toBeTruthy();
    });
    // 发现项的 message 是受控原因码：按码映射文案
    expect(screen.getByText('本机已无该备份包，需要先从云端取得可用副本')).toBeTruthy();
    expect(screen.getByText('restore-1')).toBeTruthy();
  });

  it('恢复预检入口按角色可见：非一级管理员不展示该入口', async () => {
    render(<LocalBackupPanel canPrecheck={false} />);

    await screen.findByText('备份记录');
    expect(screen.queryByRole('button', { name: '恢复预检' })).toBeNull();
  });

  it('读取失败时给出可重试的失败态，不伪造空数据', async () => {
    adapters.fetchLocalBackupRecords.mockRejectedValue(new Error('boom'));

    render(<LocalBackupPanel canPrecheck={false} />);

    await waitFor(() => {
      expect(screen.getByText('备份记录读取失败')).toBeTruthy();
    });
    // 失败态可重试
    expect(screen.getByRole('button', { name: '重新读取' })).toBeTruthy();
  });

  it('权限不足是独立第四态：提示联系管理员且不提供重试入口', async () => {
    adapters.fetchLocalBackupRecords.mockRejectedValue(
      new GraphQLIngressError({
        type: 'graphql',
        message: 'FORBIDDEN',
        graphqlErrors: [{ message: 'FORBIDDEN', extensions: { code: 'FORBIDDEN' } }],
      }),
    );

    render(<LocalBackupPanel canPrecheck={false} />);

    await waitFor(() => {
      expect(screen.getByText('当前账号没有该操作的权限，请联系管理员。')).toBeTruthy();
    });
    // 权限不足重试无用：不提供重读入口
    expect(screen.queryByRole('button', { name: '重新读取' })).toBeNull();
  });

  it('未知原因码走通用兜底文案，不把后端自由文本当契约渲染', async () => {
    adapters.fetchLocalRestoreCapability.mockResolvedValue({
      executionAvailable: false,
      reason: 'LOCAL_UNKNOWN_REASON_CODE',
    });
    adapters.cleanupLocalBackupPackages.mockResolvedValue({
      mode: 'MANUAL',
      organizationId: 4,
      available: true,
      reason: null,
      targetCount: 1,
      cleaned: 0,
      retained: 1,
      items: [{ backupId: 'backup-x', outcome: 'RETAINED', reason: 'LOCAL_UNKNOWN_REASON_CODE' }],
    });

    render(<LocalBackupPanel canPrecheck={false} />);

    const trigger = await screen.findByRole('button', { name: '手动备份并清理本地备份包' });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(screen.getAllByText('原因未登记').length).toBeGreaterThanOrEqual(1);
    });
    // 未知码不回显为原始文本
    expect(screen.queryByText('LOCAL_UNKNOWN_REASON_CODE')).toBeNull();
  });

  it('窄屏不撑破页面：备份记录表放在横向滚动容器内', async () => {
    render(<LocalBackupPanel canPrecheck={false} />);

    await waitFor(() => {
      expect(screen.getByText(RECORD.backupId)).toBeTruthy();
    });

    // antd 在 scroll.x 下把宽表放进自带横向滚动的内容容器，页面本身不被撑开
    const tableContent = document.querySelector('.ant-table-content') as HTMLElement | null;

    expect(tableContent).toBeTruthy();
    expect(tableContent?.style.overflowX).toBe('auto');
  });

  it('键盘可达：交互元素均为原生可聚焦控件且有可访问名称', async () => {
    render(<LocalBackupPanel canPrecheck={false} />);

    await waitFor(() => {
      expect(screen.getByText(RECORD.backupId)).toBeTruthy();
    });

    const interactive = Array.from(
      document.querySelectorAll('button, a[href], input, select, textarea, [role="button"]'),
    );

    expect(interactive.length).toBeGreaterThan(0);
    for (const element of interactive) {
      const node = element as HTMLElement;

      // 不允许 div 伪按钮：必须可 Tab 聚焦
      expect(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA']).toContain(node.tagName);
      // 只跳过框架自带的图标按钮（分页、表格排序）；表格内的自有按钮仍必须有可访问名称
      if (node.closest('.ant-pagination, .ant-table-column-sorter')) {
        continue;
      }
      const accessibleName = node.getAttribute('aria-label') ?? node.textContent?.trim() ?? '';

      expect(accessibleName.length).toBeGreaterThan(0);
    }
  });

  it('预检未通过时不提供受理入口', async () => {
    render(<LocalBackupPanel canPrecheck={true} />);

    const action = await screen.findByRole('button', { name: '恢复预检' });
    fireEvent.click(action);

    await waitFor(() => {
      expect(screen.getByText(/预检未通过/)).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: '确认受理本次恢复' })).toBeNull();
  });

  it('预检通过后给出受理入口；受理如实展示且不冒充恢复成功', async () => {
    adapters.precheckLocalRestore.mockResolvedValue({
      restoreId: 'restore-1',
      outcome: 'PASSED',
      checkedAt: '2026-11-23T00:00:00.000Z',
      targetBackupId: RECORD.backupId,
      targetOrganizationId: 4,
      targetInstallationId: 'inst-1',
      manifestChecksum: null,
      packageReadable: true,
      fileCount: 1,
      originalCount: 0,
      verifiedFileCount: 1,
      protectionBackupId: 'protection-1',
      protectionCreated: true,
      findings: [],
    });

    render(<LocalBackupPanel canPrecheck={true} />);

    const action = await screen.findByRole('button', { name: '恢复预检' });
    fireEvent.click(action);

    const acceptButton = await screen.findByRole('button', { name: '确认受理本次恢复' });
    fireEvent.click(acceptButton);

    await waitFor(() => {
      expect(adapters.acceptLocalRestore).toHaveBeenCalledWith('restore-1');
    });
    await waitFor(() => {
      expect(screen.getByText(/已受理/)).toBeTruthy();
    });
    // 受理 ≠ 恢复：页面必须明说，不把受理显示成恢复成功
    expect(screen.getByText(/受理不等于恢复成功/)).toBeTruthy();
  });
  it('刷新后能打开已受理任务，且不会使用另外一条任务的 ID', async () => {
    adapters.fetchLocalRestoreCapability.mockResolvedValue({
      executionAvailable: true,
      reason: 'RESTORE_EXECUTION_AVAILABLE',
    });
    adapters.fetchLocalRestoreTasks.mockResolvedValue({
      hasMore: false,
      items: [
        {
          restoreId: 'restored-from-server',
          backupId: 'backup-A',
          organizationId: 4,
          protectionBackupId: 'protection-A',
          state: 'ACCEPTED',
          checkedAt: '2026-11-23T00:00:00.000Z',
          acceptedAt: '2026-11-23T00:01:00.000Z',
          finishedAt: null,
          holdRetained: false,
          findings: [],
          reasonCode: null,
          rolledBack: false,
        },
      ],
    });
    render(<LocalBackupPanel canPrecheck />);
    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    expect(screen.queryByRole('button', { name: '确认受理本次恢复' })).toBeNull();
    expect(screen.getByText('restored-from-server')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '执行本次恢复' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认并开始恢复' }));
    await waitFor(() =>
      expect(adapters.executeLocalRestore).toHaveBeenCalledWith('restored-from-server'),
    );
  });
  const heldTask = {
    restoreId: 'interrupted-task',
    backupId: 'source-A',
    protectionBackupId: 'execution-protection-A',
    organizationId: 4,
    checkedAt: '2026-11-23T00:00:00.000Z',
    acceptedAt: '2026-11-23T00:01:00.000Z',
    finishedAt: null,
    holdRetained: true,
    findings: [],
    reasonCode: null,
    rolledBack: false,
  };
  it.each(['EXECUTING', 'MANUAL_INTERVENTION', 'RESUMABLE'] as const)(
    'only offers to resume a verified interrupted task (%s)',
    async (state) => {
      adapters.fetchLocalRestoreCapability.mockResolvedValue({ executionAvailable: true });
      adapters.fetchLocalRestoreTasks.mockResolvedValue({
        items: [{ ...heldTask, state }],
        hasMore: false,
      });
      render(<LocalBackupPanel canPrecheck organizationId={4} />);
      fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
      const button = screen.queryByRole('button', { name: '继续恢复' });
      expect(screen.queryByRole('button', { name: '取消预检' })).toBeNull();
      if (state !== 'RESUMABLE') {
        expect(button).toBeNull();
        return;
      }
      if (!button) throw new Error('missing resume action');
      fireEvent.click(button);
      fireEvent.click(await screen.findByRole('button', { name: '确认并开始恢复' }));
      await waitFor(() =>
        expect(adapters.executeLocalRestore).toHaveBeenCalledWith(heldTask.restoreId),
      );
    },
  );

  it('follows server paging past a short first page and cancels the old precheck', async () => {
    const old = { ...heldTask, restoreId: 'older-precheck', acceptedAt: null, holdRetained: false };
    const latest = Array.from({ length: 49 }, (_, i) => ({
      ...heldTask,
      restoreId: 'recent-' + i,
      state: 'SUCCEEDED',
    }));
    let cancelled = false;
    adapters.fetchLocalRestoreTasks.mockImplementation(async (_company, offset) =>
      offset === 50
        ? { items: [{ ...old, state: cancelled ? 'CANCELLED' : 'PRECHECKED' }], hasMore: false }
        : { items: latest, hasMore: true },
    );
    adapters.cancelLocalRestorePrecheck.mockImplementation(async () => {
      cancelled = true;
      return true;
    });
    render(<LocalBackupPanel canPrecheck organizationId={4} />);
    fireEvent.click(await screen.findByRole('button', { name: '更早的任务' }));
    await waitFor(() => expect(adapters.fetchLocalRestoreTasks).toHaveBeenCalledWith(4, 50));
    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    fireEvent.click(await screen.findByRole('button', { name: '取消预检' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认取消' }));
    await screen.findAllByText('预检已取消');
    expect(screen.queryByRole('button', { name: '更早的任务' })).toBeNull();
    expect(adapters.cancelLocalRestorePrecheck).toHaveBeenCalledWith('older-precheck', 4);
    expect(screen.queryByRole('button', { name: '取消预检' })).toBeNull();
  });
  it('uses the server boundary on a fully hidden page and an exactly full final page', async () => {
    const last = Array.from({ length: 50 }, (_, i) => ({
      ...heldTask,
      restoreId: `last-${i}`,
      state: 'SUCCEEDED',
    }));
    adapters.fetchLocalRestoreTasks.mockImplementation(async (_company, offset) =>
      offset === 0 ? { items: [], hasMore: true } : { items: last, hasMore: false },
    );
    render(<LocalBackupPanel canPrecheck organizationId={4} />);
    fireEvent.click(await screen.findByRole('button', { name: '更早的任务' }));
    // 等待任务行渲染，避免在满页表格中反复计算所有按钮的可访问名称。
    expect(await screen.findAllByText('查看任务')).toHaveLength(5);
    expect(adapters.fetchLocalRestoreTasks).toHaveBeenCalledWith(4, 50);
    expect(screen.queryByText('更早的任务')).toBeNull();
    expect(screen.getByText('更新的任务').closest('button')).toBeEnabled();
  });
});
