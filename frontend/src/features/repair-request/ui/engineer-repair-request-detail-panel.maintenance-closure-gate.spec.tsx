// src/features/repair-request/ui/engineer-repair-request-detail-panel.maintenance-closure-gate.spec.tsx
// @vitest-environment jsdom

/**
 * 真实面板回归：维修记录草稿门禁拦住结单。
 *
 * 走真实详情 hook、真实维修记录 workbench 与真实编辑器，只 mock 外部 adapter：
 * - 首次填写（v0 空白记录）有未保存内容 → 提示且结单请求为 0 次，输入保留；
 * - 编辑已有记录只改步骤文本 → 同样拦截，结单请求为 0 次；
 * - 保存成功并读回后手动重新打开确认 → 结单请求正常发出；
 * - 空白 v0 未修改 → 不拦截，可用版本 0 结单。
 */

import { type ReactElement, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTranslator, I18nContext, translate } from '@/shared/i18n';

import { resetRepairRequestClosureBarriersForTests } from '../application/repair-request-closure-barrier';
import type {
  CloseRepairRequestResult,
  EngineerRepairMaintenanceRecord,
  EngineerRepairMaintenanceStep,
  EngineerRepairRequestDetail,
  EngineerRepairRequestDetailResult,
  RepairMaintenanceWriteResult,
} from '../infrastructure/engineer-repair-request.types';
import * as engineerRepairRequestAdapter from '../infrastructure/engineer-repair-request-adapter';

import { EngineerRepairRequestDetailPanel } from './engineer-repair-request-detail-panel';

vi.mock('../infrastructure/engineer-repair-request-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof engineerRepairRequestAdapter>();

  return {
    ...actual,
    fetchEngineerRepairRequestDetail: vi.fn(),
    acceptRepairRequest: vi.fn(),
    createEngineerResponse: vi.fn(),
    uploadRepairProcessFile: vi.fn(),
    createRepairProcessEntry: vi.fn(),
    updateRepairProcessEntry: vi.fn(),
    saveRepairRequestMaintenance: vi.fn(),
    closeRepairRequest: vi.fn(),
    downloadRepairProcessFile: vi.fn(),
  };
});

const fetchMock = vi.mocked(engineerRepairRequestAdapter.fetchEngineerRepairRequestDetail);
const closeMock = vi.mocked(engineerRepairRequestAdapter.closeRepairRequest);
const saveMaintenanceMock = vi.mocked(engineerRepairRequestAdapter.saveRepairRequestMaintenance);

const UNSAVED_PROMPT = translate('zh-CN', 'engineerDetail.closeBlockedByUnsavedMaintenance');
const EDIT_MAINTENANCE = translate('zh-CN', 'engineerDetail.maintenanceEdit');
const SAVE_BUTTON = /保存维修记录/;
const STEP_PLACEHOLDER = translate('zh-CN', 'maintenance.stepActionPlaceholder');
const NOTE_PLACEHOLDER = translate('zh-CN', 'maintenance.supplementaryNotePlaceholder');

const EMPTY_MAINTENANCE: EngineerRepairMaintenanceRecord = {
  maintenanceDate: null,
  engineerName: '陈工',
  resetResult: null,
  supplementaryNote: null,
  versionNo: 0,
  attachment: null,
};

const EXISTING_MAINTENANCE: EngineerRepairMaintenanceRecord = {
  ...EMPTY_MAINTENANCE,
  maintenanceDate: '2026-11-16',
  versionNo: 1,
};

const EXISTING_STEP: EngineerRepairMaintenanceStep = {
  id: 'step-101',
  stepNo: 1,
  errorCode: null,
  partName: null,
  actionText: '服务端已有维修步骤',
  resultCode: 'RESOLVED',
};

function makeDetail(
  overrides: Partial<EngineerRepairRequestDetail> = {},
): EngineerRepairRequestDetail {
  return {
    id: 21,
    requestNo: 'RR-20261116-001',
    errorCode: 'E-0001',
    faultDescription: '光刻机对准模块异常。',
    contentMd: '',
    createdAt: '2026-11-16T01:00:00.000Z',
    isAccepted: true,
    acceptedAt: '2026-11-16T01:30:00.000Z',
    latestResolutionStatus: null,
    equipmentModel: { id: 1, modelCode: 'LITHO-100', modelName: '样例光刻机' },
    customerNickname: '林客户',
    customerCompanyName: '林氏精密制造',
    acceptanceViewStatus: 'MINE',
    acceptedEngineerNickname: '陈工',
    closureStatus: 'OPEN',
    closedAt: null,
    closureReason: null,
    handlingResult: null,
    handlingStatus: 'IN_PROGRESS',
    processEntries: [],
    responses: [],
    maintenance: EMPTY_MAINTENANCE,
    maintenanceSteps: [],
    maintenanceFaultPanels: [],
    canEditMaintenance: true,
    ...overrides,
  };
}

const EMPTY_DETAIL = makeDetail();
const EXISTING_DETAIL = makeDetail({
  maintenance: EXISTING_MAINTENANCE,
  maintenanceSteps: [EXISTING_STEP],
});

/** 首次填写保存成功后的服务端回读：版本 0 → 1，补充说明已落库 */
const SAVED_DETAIL = makeDetail({
  maintenance: {
    ...EXISTING_MAINTENANCE,
    supplementaryNote: '首次填写草稿',
  },
});

const SAVE_OK: RepairMaintenanceWriteResult = {
  ok: true,
  record: SAVED_DETAIL.maintenance as EngineerRepairMaintenanceRecord,
};

const CLOSE_OK: CloseRepairRequestResult = {
  ok: true,
  closure: {
    requestId: 21,
    closureStatus: 'CLOSED',
    closedAt: '2026-11-16T04:00:00.000Z',
    closureReason: null,
    handlingResult: 'FIXED',
    handlingStatus: 'COMPLETED',
    handlingEndedAt: '2026-11-16T03:30:00.000Z',
  },
};

function detailOk(detail: EngineerRepairRequestDetail): EngineerRepairRequestDetailResult {
  return { ok: true, detail };
}

function renderPanel() {
  return render(
    <MemoryRouter>
      <EngineerRepairRequestDetailPanel canHandleAsEngineer={true} requestId={21} />
    </MemoryRouter>,
  );
}

/** 处理结果下拉在结单区，位于维修记录分区之后，取最后一个 combobox */
async function selectHandlingResult() {
  const comboboxes = screen.getAllByRole('combobox');
  fireEvent.mouseDown(comboboxes[comboboxes.length - 1]);
  fireEvent.click(await screen.findByText('故障修复'));
}

function clickCloseButton() {
  fireEvent.click(screen.getByRole('button', { name: /^结\s*单$/ }));
}

beforeEach(() => {
  resetRepairRequestClosureBarriersForTests();
  fetchMock.mockReset();
  closeMock.mockReset();
  saveMaintenanceMock.mockReset();
});

describe('维修记录草稿门禁：首次填写', () => {
  it('有未保存内容时结单确认不展开、结单请求为 0 次，保存读回后可重新确认', async () => {
    fetchMock
      .mockResolvedValueOnce(detailOk(EMPTY_DETAIL))
      .mockResolvedValueOnce(detailOk(SAVED_DETAIL));
    saveMaintenanceMock.mockResolvedValue(SAVE_OK);
    closeMock.mockResolvedValue(CLOSE_OK);

    renderPanel();
    const noteInput = (await screen.findByPlaceholderText(NOTE_PLACEHOLDER)) as HTMLTextAreaElement;
    fireEvent.change(noteInput, { target: { value: '首次填写草稿' } });

    await selectHandlingResult();
    clickCloseButton();

    expect(await screen.findByText(UNSAVED_PROMPT)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '确认结单' })).toBeNull();
    expect(closeMock).not.toHaveBeenCalled();
    // 输入保留，不替用户自动保存
    expect(noteInput.value).toBe('首次填写草稿');
    expect(saveMaintenanceMock).not.toHaveBeenCalled();

    // 用户主动保存：成功并读回后编辑器退出，门禁解除
    fireEvent.click(screen.getByRole('button', { name: SAVE_BUTTON }));
    await waitFor(() => expect(saveMaintenanceMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByPlaceholderText(NOTE_PLACEHOLDER)).toBeNull());

    // 重新打开确认：允许提交，版本来自最新读回
    clickCloseButton();
    fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(closeMock).toHaveBeenCalledWith(
      expect.objectContaining({ maintenanceVersionNo: 1, requestId: 21 }),
    );
  }, 15_000);
});

describe('维修记录草稿门禁：编辑已有记录', () => {
  it('只改已有步骤文本即拦截结单，输入保留且不发结单请求', async () => {
    fetchMock.mockResolvedValue(detailOk(EXISTING_DETAIL));
    closeMock.mockResolvedValue(CLOSE_OK);

    renderPanel();
    expect(await screen.findByRole('button', { name: EDIT_MAINTENANCE })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: EDIT_MAINTENANCE }));
    const stepInput = (await screen.findByPlaceholderText(STEP_PLACEHOLDER)) as HTMLTextAreaElement;
    fireEvent.change(stepInput, { target: { value: '编辑后的排查动作' } });

    await selectHandlingResult();
    clickCloseButton();

    expect(await screen.findByText(UNSAVED_PROMPT)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '确认结单' })).toBeNull();
    expect(closeMock).not.toHaveBeenCalled();
    expect(stepInput.value).toBe('编辑后的排查动作');
  }, 15_000);

  it('仅打开已有记录编辑器、未修改时不拦截结单', async () => {
    fetchMock.mockResolvedValue(detailOk(EXISTING_DETAIL));
    closeMock.mockResolvedValue(CLOSE_OK);

    renderPanel();
    expect(await screen.findByRole('button', { name: EDIT_MAINTENANCE })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: EDIT_MAINTENANCE }));
    expect(await screen.findByPlaceholderText(STEP_PLACEHOLDER)).toBeTruthy();

    await selectHandlingResult();
    clickCloseButton();
    fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));

    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(closeMock).toHaveBeenCalledWith(
      expect.objectContaining({ maintenanceVersionNo: 1, requestId: 21 }),
    );
  }, 15_000);
});

describe('结单缺项提示：结构化缺项键本地化（中英文逐项可读）', () => {
  const CLOSE_SUCCESS_TEXT = translate('zh-CN', 'p07.process.closedReadOnly');
  const ZH_MISSING_TITLE = translate('zh-CN', 'p07.close.missingTitle');
  const ZH_MISSING_DATE = translate('zh-CN', 'maintenanceReport.field.maintenanceDate');
  const ZH_MISSING_STEPS = translate('zh-CN', 'p07.close.missingSteps');

  /** 同时缺日期与步骤的生产形态拒绝（只带白名单缺项键，不带调试字段） */
  const MISSING_DATE_AND_STEPS: CloseRepairRequestResult = {
    ok: false,
    reason: 'invalid-input',
    message: '维修记录缺少必填内容，请补齐并保存后再结单：维修日期、排查步骤（至少一条）',
    missingMaintenanceFactKeys: ['maintenanceDate', 'steps'],
  };

  it('中文：同时缺日期和步骤时两项逐项可见，不误报结单成功，可回原编辑器补填后结单', async () => {
    fetchMock
      .mockResolvedValueOnce(detailOk(EMPTY_DETAIL))
      .mockResolvedValueOnce(detailOk(SAVED_DETAIL))
      .mockResolvedValueOnce(
        detailOk({
          ...SAVED_DETAIL,
          closureStatus: 'CLOSED',
          closedAt: '2026-11-16T04:00:00.000Z',
        }),
      );
    saveMaintenanceMock.mockResolvedValue(SAVE_OK);
    closeMock.mockResolvedValueOnce(MISSING_DATE_AND_STEPS).mockResolvedValueOnce(CLOSE_OK);

    renderPanel();
    // v0 空白记录：编辑器直接可用（无需先点编辑）
    expect(await screen.findByPlaceholderText(NOTE_PLACEHOLDER)).toBeTruthy();

    await selectHandlingResult();
    clickCloseButton();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));
    });

    // 结单请求已发出但被服务端拒绝：缺项清单完整显示，未显示成功
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(ZH_MISSING_TITLE)).toBeTruthy();
    // 两项分别可见（排查步骤一项按实际规则描述，不虚指 INITIAL 面板）
    expect(screen.getAllByText(ZH_MISSING_DATE).length).toBeGreaterThan(0);
    expect(screen.getByText(ZH_MISSING_STEPS)).toBeTruthy();
    expect(screen.queryByText(CLOSE_SUCCESS_TEXT)).toBeNull();
    expect(closeMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ maintenanceVersionNo: 0, handlingResult: 'FIXED' }),
    );

    // 页面与编辑状态保留：仍在原编辑器，可继续补填（不弹新页面、不自动保存）
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement | null;
    expect(dateInput).not.toBeNull();
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-11-20' } });
    fireEvent.click(screen.getByRole('button', { name: '新增排查步骤' }));
    const actionInput = (await screen.findByPlaceholderText(
      STEP_PLACEHOLDER,
    )) as HTMLTextAreaElement;
    fireEvent.change(actionInput, { target: { value: '清洁载台并复位' } });
    // 新步骤结果：点开步骤结果下拉（按占位文案定位，避免与结单结果下拉混淆）
    fireEvent.mouseDown(screen.getByText('选择本步骤结果'));
    fireEvent.click(await screen.findByText('故障解决'));

    fireEvent.click(screen.getByRole('button', { name: SAVE_BUTTON }));
    await waitFor(() => expect(saveMaintenanceMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByPlaceholderText(NOTE_PLACEHOLDER)).toBeNull());

    // 保存读回后可再次确认结单，服务端接受后显示既有成功提示
    clickCloseButton();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));
    });
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(2));
    expect(closeMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ maintenanceVersionNo: 1, handlingResult: 'FIXED' }),
    );
    // 结单成功后详情回读转为只读：结单分区卸载、状态显示已结单
    await waitFor(() => expect(screen.queryByRole('button', { name: /^结\s*单$/ })).toBeNull());
    expect((await screen.findAllByText('已结单')).length).toBeGreaterThan(0);
  }, 20_000);

  it('缺初始故障：中文显示「初始故障信息」，不显示成「故障记录（至少一条）」；切换英文为 Initial fault information', async () => {
    const MISSING_FAULTS: CloseRepairRequestResult = {
      ok: false,
      reason: 'invalid-input',
      message: '维修记录缺少必填内容，请补齐并保存后再结单：初始故障信息',
      missingMaintenanceFactKeys: ['faults'],
    };
    fetchMock.mockResolvedValue(detailOk(EMPTY_DETAIL));
    closeMock.mockResolvedValueOnce(MISSING_FAULTS);

    function FaultsLanguageSwitchHarness(): ReactElement {
      const [language, setLanguage] = useState<'zh-CN' | 'en'>('zh-CN');
      return (
        <I18nContext.Provider
          value={{
            language,
            setLanguage: (next) => setLanguage(next === 'en' ? 'en' : 'zh-CN'),
            t: createTranslator(language),
          }}
        >
          <MemoryRouter>
            <EngineerRepairRequestDetailPanel canHandleAsEngineer={true} requestId={21} />
          </MemoryRouter>
          <button onClick={() => setLanguage('en')} type="button">
            switch-to-en
          </button>
        </I18nContext.Provider>
      );
    }

    render(<FaultsLanguageSwitchHarness />);

    expect(await screen.findByPlaceholderText(NOTE_PLACEHOLDER)).toBeTruthy();
    await selectHandlingResult();
    clickCloseButton();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));
    });

    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(translate('zh-CN', 'p07.close.missingFaults'))).toBeTruthy();
    expect(translate('zh-CN', 'p07.close.missingFaults')).toBe('初始故障信息');
    // 不能把「缺少初始故障」误解成任意故障记录缺失
    expect(screen.queryByText(/故障记录（至少一条）/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'switch-to-en' }));

    expect(await screen.findByText('Initial fault information')).toBeTruthy();
    expect(screen.queryByText(translate('zh-CN', 'p07.close.missingFaults'))).toBeNull();
  }, 20_000);

  it('英文：同样的缺项逐项显示英文，不回落中文文案', async () => {
    fetchMock.mockResolvedValue(detailOk(EMPTY_DETAIL));
    closeMock.mockResolvedValueOnce(MISSING_DATE_AND_STEPS);

    const t = createTranslator('en');
    render(
      <I18nContext.Provider value={{ language: 'en', setLanguage: vi.fn(), t }}>
        <MemoryRouter>
          <EngineerRepairRequestDetailPanel canHandleAsEngineer={true} requestId={21} />
        </MemoryRouter>
      </I18nContext.Provider>,
    );

    expect(
      await screen.findByPlaceholderText(t('maintenance.supplementaryNotePlaceholder')),
    ).toBeTruthy();
    // 处理结果下拉（结单区最后一个 combobox）选英文「Fault fixed」
    const comboboxes = screen.getAllByRole('combobox');
    fireEvent.mouseDown(comboboxes[comboboxes.length - 1]);
    fireEvent.click(await screen.findByText(t('status.handlingResult.FIXED')));
    fireEvent.click(screen.getByRole('button', { name: t('p07.process.closeButton') }));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: t('p07.process.closeAction') }));
    });

    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(t('p07.close.missingTitle'))).toBeTruthy();
    expect(
      screen.getAllByText(t('maintenanceReport.field.maintenanceDate')).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(t('p07.close.missingSteps'))).toBeTruthy();
    // 不残留中文标题/中文缺项
    expect(screen.queryByText(ZH_MISSING_TITLE)).toBeNull();
    expect(screen.queryByText(ZH_MISSING_STEPS)).toBeNull();
  }, 20_000);

  it('提示已显示时切换语言：缺项改按新语言展示，编辑内容不丢', async () => {
    fetchMock.mockResolvedValue(detailOk(EMPTY_DETAIL));
    closeMock.mockResolvedValueOnce(MISSING_DATE_AND_STEPS);

    function LanguageSwitchHarness(): ReactElement {
      const [language, setLanguage] = useState<'zh-CN' | 'en'>('zh-CN');
      return (
        <I18nContext.Provider
          value={{
            language,
            setLanguage: (next) => setLanguage(next === 'en' ? 'en' : 'zh-CN'),
            t: createTranslator(language),
          }}
        >
          <MemoryRouter>
            <EngineerRepairRequestDetailPanel canHandleAsEngineer={true} requestId={21} />
          </MemoryRouter>
          <button onClick={() => setLanguage('en')} type="button">
            switch-to-en
          </button>
        </I18nContext.Provider>
      );
    }

    render(<LanguageSwitchHarness />);

    expect(await screen.findByPlaceholderText(NOTE_PLACEHOLDER)).toBeTruthy();
    await selectHandlingResult();
    clickCloseButton();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));
    });

    expect(await screen.findByText(ZH_MISSING_TITLE)).toBeTruthy();

    // 补填但不保存：语言切换不得清掉编辑器状态（含未保存输入）
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement | null;
    expect(dateInput).not.toBeNull();
    fireEvent.change(dateInput as HTMLInputElement, { target: { value: '2026-11-20' } });

    fireEvent.click(screen.getByRole('button', { name: 'switch-to-en' }));

    // 缺项提示改按英文渲染，中文标题/缺项不残留
    expect(await screen.findByText(translate('en', 'p07.close.missingTitle'))).toBeTruthy();
    expect(screen.getByText(translate('en', 'p07.close.missingSteps'))).toBeTruthy();
    expect(screen.queryByText(ZH_MISSING_TITLE)).toBeNull();
    // 编辑器未保存的日期保留（页面与编辑状态不因切换语言重挂载）
    const dateInputAfter = document.querySelector('input[type="date"]') as HTMLInputElement | null;
    expect(dateInputAfter?.value).toBe('2026-11-20');
  }, 20_000);
});

describe('维修记录草稿门禁：空白 v0', () => {
  it('空白 v0 未修改：不拦截，允许以版本 0 结单', async () => {
    fetchMock
      .mockResolvedValueOnce(detailOk(EMPTY_DETAIL))
      .mockResolvedValue(detailOk({ ...EMPTY_DETAIL, closureStatus: 'CLOSED' }));
    closeMock.mockResolvedValue(CLOSE_OK);

    renderPanel();
    await screen.findByPlaceholderText(NOTE_PLACEHOLDER);

    await selectHandlingResult();
    clickCloseButton();
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: '确认结单' }));
    });

    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(closeMock).toHaveBeenCalledWith(
      expect.objectContaining({ maintenanceVersionNo: 0, requestId: 21 }),
    );
  }, 15_000);
});
