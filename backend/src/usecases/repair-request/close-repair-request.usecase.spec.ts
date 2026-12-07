/// <reference types="jest" />
import type { LocalWriteHoldService } from '@src/modules/lithography/local-write-hold.service';
import type { UsecaseSession } from '@app-types/auth/session.types';
import type { PersistenceTransactionContext } from '@app-types/common/transaction.types';
import {
  RepairRequestHandlingResult,
  RepairRequestHandlingStatus,
} from '@app-types/models/repair-request.types';
import { PERMISSION_ERROR, REPAIR_REQUEST_ERROR } from '@core/common/errors/domain-error';
import type { OrganizationQueryService } from '@src/modules/lithography/queries/organization.query.service';
import type { RepairRequestMaintenanceQueryService } from '@src/modules/lithography/queries/repair-request-maintenance.query.service';
import type { TrustedOrganizationContextQueryService } from '@src/modules/lithography/queries/trusted-organization-context.query.service';
import type { RepairRequestService } from '@src/modules/lithography/repair-request.service';
import type { TransactionRunner } from '@src/usecases/common/ports/transaction-runner.contract';
import { CloseRepairRequestUsecase } from './close-repair-request.usecase';

const transactionContext = { transaction: 'mock' } as unknown as PersistenceTransactionContext;
const organizationId = 910001;
const customerOrganizationId = 930001;
const requestId = 42;

const engineerSession: UsecaseSession = {
  accountId: 900001,
  roles: ['ENGINEER'],
  activeRole: 'ENGINEER',
} as UsecaseSession;

const target = (overrides: Record<string, unknown> = {}) => ({
  id: requestId,
  ownerOrganizationId: organizationId,
  serviceOrganizationId: organizationId,
  isAccepted: true,
  acceptedByEngineerAccountId: engineerSession.accountId,
  deprecated: false,
  handlingStatus: null,
  closureStatus: null,
  maintenanceVersionNo: 3,
  ...overrides,
});

/** 工单稳定快照：结单完整性校验只取机型与客户公司归属 */
const requestSnapshot = (overrides: Record<string, unknown> = {}) => ({
  id: requestId,
  requestNo: 'RR-2026-0001',
  customerAccountId: 880001,
  equipmentModelId: 300001,
  errorCode: 'E001',
  faultDescription: '上片失败',
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
  isAccepted: true,
  deprecated: false,
  intakeId: 501,
  customerOrganizationId,
  serviceOrganizationId: organizationId,
  ownerOrganizationId: organizationId,
  ...overrides,
});

/** 已保存维修事实：默认完整（维修日期 + 一条步骤 + 初始故障面板） */
const savedRecord = (overrides: Record<string, unknown> = {}) => ({
  maintenanceDate: '2026-11-20',
  engineerName: '李工',
  resetResult: null,
  supplementaryNote: null,
  versionNo: 3,
  attachment: null,
  ...overrides,
});

const savedSteps = () => [
  {
    id: 'step-1',
    stepNo: 1,
    errorCode: null,
    partName: '载台',
    actionText: '清洁载台并复位',
    resultCode: 'RESOLVED',
  },
];

const savedPanels = () => [
  {
    id: 'panel-1',
    panelType: 'INITIAL',
    stepId: null,
    phaseCode: 'PHASE_02',
    mainError: 'E001',
    unitError: null,
    source: null,
    errorType: null,
    gpibStatus: null,
    faultStatus: null,
    description: '上片失败',
    action: null,
  },
];

type RepairRequestServiceMock = {
  findProcessWriteTargetForUpdate: jest.Mock;
  findSnapshotById: jest.Mock;
  closeRequest: jest.Mock;
};

const makeMaintenanceQueryService = () => ({
  findRecord: jest.fn().mockResolvedValue(savedRecord()),
  listSteps: jest.fn().mockResolvedValue(savedSteps()),
  listFaultPanels: jest.fn().mockResolvedValue(savedPanels()),
});

const makeUsecase = (
  overrides: {
    repairRequestService?: RepairRequestServiceMock;
    maintenanceQueryService?: ReturnType<typeof makeMaintenanceQueryService>;
    organizationQueryService?: { findOrganizationNameById: jest.Mock };
  } = {},
) => {
  const repairRequestService = overrides.repairRequestService ?? {
    findProcessWriteTargetForUpdate: jest.fn().mockResolvedValue(target()),
    findSnapshotById: jest.fn().mockResolvedValue(requestSnapshot()),
    closeRequest: jest.fn().mockResolvedValue(1),
  };
  const maintenanceQueryService =
    overrides.maintenanceQueryService ?? makeMaintenanceQueryService();
  const organizationQueryService = overrides.organizationQueryService ?? {
    findOrganizationNameById: jest.fn().mockResolvedValue('客户公司A'),
  };
  const organizationContext = {
    resolveForAccount: jest.fn().mockResolvedValue({ organizationId }),
  };
  const transactionRunner: TransactionRunner = {
    run: jest.fn(async (callback) => await callback(transactionContext)),
  };

  const usecase = new CloseRepairRequestUsecase(
    repairRequestService as unknown as RepairRequestService,
    maintenanceQueryService as unknown as RepairRequestMaintenanceQueryService,
    organizationQueryService as unknown as OrganizationQueryService,
    organizationContext as unknown as TrustedOrganizationContextQueryService,
    {
      assertBusinessWritable: () => Promise.resolve(),
      assertBusinessWritableInTransaction: () => Promise.resolve(),
      assertCompanyWritable: () => Promise.resolve(),
      assertCompanyWritableInTransaction: () => Promise.resolve(),
      assertWritable: () => Promise.resolve(),
    } as unknown as LocalWriteHoldService,
    transactionRunner,
  );

  return {
    usecase,
    repairRequestService,
    maintenanceQueryService,
    organizationQueryService,
    transactionRunner,
  };
};

const command = (overrides: Partial<Parameters<CloseRepairRequestUsecase['execute']>[0]> = {}) => ({
  session: engineerSession,
  requestId,
  handlingResult: RepairRequestHandlingResult.FIXED,
  closureReason: null,
  maintenanceVersionNo: 3,
  ...overrides,
});

describe('CloseRepairRequestUsecase（任务 04 主链）', () => {
  it('FIXED 结单：COMPLETED + 处理终结时间 + CLOSED，全部使用调用方事务', async () => {
    const { usecase, repairRequestService, transactionRunner } = makeUsecase();
    const before = Date.now();

    const result = await usecase.execute(command());

    expect(transactionRunner.run).toHaveBeenCalledTimes(1);
    expect(repairRequestService.findProcessWriteTargetForUpdate).toHaveBeenCalledWith(
      requestId,
      transactionContext,
    );
    const data = repairRequestService.closeRequest.mock.calls[0][0];
    expect(data).toMatchObject({
      requestId,
      engineerAccountId: engineerSession.accountId,
      handlingResult: RepairRequestHandlingResult.FIXED,
      handlingStatus: RepairRequestHandlingStatus.COMPLETED,
      closureReason: null,
    });
    expect(data.handlingEndedAt).toBeInstanceOf(Date);
    expect((data.closedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(result).toMatchObject({
      requestId,
      closureStatus: 'CLOSED',
      handlingResult: RepairRequestHandlingResult.FIXED,
      handlingStatus: RepairRequestHandlingStatus.COMPLETED,
    });
  });

  it.each([
    [RepairRequestHandlingResult.PART_PURCHASED, RepairRequestHandlingStatus.COMPLETED],
    [RepairRequestHandlingResult.PROVIDE_PLAN_SELF_EXECUTE, RepairRequestHandlingStatus.COMPLETED],
    [RepairRequestHandlingResult.UNREPAIRABLE, RepairRequestHandlingStatus.UNRESOLVED],
  ])('%s 映射为 %s，并写入处理终结时间', async (handlingResult, expectedStatus) => {
    const { usecase, repairRequestService } = makeUsecase();

    await usecase.execute(
      command({
        handlingResult,
        closureReason:
          handlingResult === RepairRequestHandlingResult.UNREPAIRABLE ? '主板烧毁' : null,
      }),
    );

    const data = repairRequestService.closeRequest.mock.calls[0][0];
    expect(data.handlingStatus).toBe(expectedStatus);
    expect(data.handlingEndedAt).toBeInstanceOf(Date);
  });

  it('INTERRUPTED 不通过结单写入，拒绝且不开启事务', async () => {
    const { usecase, transactionRunner, repairRequestService } = makeUsecase();

    await expect(
      usecase.execute(
        command({
          handlingResult: RepairRequestHandlingResult.INTERRUPTED,
          closureReason: '客户暂停生产',
        }),
      ),
    ).rejects.toMatchObject({ code: REPAIR_REQUEST_ERROR.INVALID_PARAMS });

    expect(transactionRunner.run).not.toHaveBeenCalled();
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('无法修复缺少原因时在开启事务前拒绝', async () => {
    const { usecase, transactionRunner, repairRequestService } = makeUsecase();

    await expect(
      usecase.execute(
        command({
          handlingResult: RepairRequestHandlingResult.UNREPAIRABLE,
          closureReason: '  ',
        }),
      ),
    ).rejects.toMatchObject({ code: REPAIR_REQUEST_ERROR.INVALID_PARAMS });
    expect(transactionRunner.run).not.toHaveBeenCalled();
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('缺少结单确认版本时拒绝，不把缺失当作 0，也不开启事务', async () => {
    const { usecase, transactionRunner, repairRequestService } = makeUsecase();

    await expect(
      usecase.execute(command({ maintenanceVersionNo: undefined as unknown as number })),
    ).rejects.toMatchObject({ code: REPAIR_REQUEST_ERROR.INVALID_PARAMS });

    expect(transactionRunner.run).not.toHaveBeenCalled();
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null])(
    '非法结单确认版本 %p 在开启事务前拒绝',
    async (maintenanceVersionNo) => {
      const { usecase, transactionRunner, repairRequestService } = makeUsecase();

      await expect(
        usecase.execute(
          command({ maintenanceVersionNo: maintenanceVersionNo as unknown as number }),
        ),
      ).rejects.toMatchObject({ code: REPAIR_REQUEST_ERROR.INVALID_PARAMS });

      expect(transactionRunner.run).not.toHaveBeenCalled();
      expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
    },
  );

  it('合法的 0 版本可正常结单', async () => {
    const { usecase, repairRequestService } = makeUsecase({
      repairRequestService: {
        findProcessWriteTargetForUpdate: jest
          .fn()
          .mockResolvedValue(target({ maintenanceVersionNo: 0 })),
        findSnapshotById: jest.fn().mockResolvedValue(requestSnapshot()),
        closeRequest: jest.fn().mockResolvedValue(1),
      },
    });

    const result = await usecase.execute(command({ maintenanceVersionNo: 0 }));

    expect(result.closureStatus).toBe('CLOSED');
    expect(repairRequestService.closeRequest).toHaveBeenCalledTimes(1);
  });

  it('确认版本落后于当前维修版本：拒绝且不写结单状态与时间', async () => {
    const { usecase, repairRequestService } = makeUsecase({
      repairRequestService: {
        findProcessWriteTargetForUpdate: jest
          .fn()
          .mockResolvedValue(target({ maintenanceVersionNo: 4 })),
        findSnapshotById: jest.fn(),
        closeRequest: jest.fn(),
      },
    });

    await expect(usecase.execute(command({ maintenanceVersionNo: 3 }))).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.PROCESS_VERSION_CONFLICT,
    });

    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('非接单人、跨公司、可信服务归属缺失、已结单、已删除均拒绝且不写结单', async () => {
    const cases = [
      {
        target: target({ acceptedByEngineerAccountId: 900002 }),
        code: REPAIR_REQUEST_ERROR.NOT_ACCEPTED,
      },
      {
        target: target({ isAccepted: false, acceptedByEngineerAccountId: null }),
        code: REPAIR_REQUEST_ERROR.NOT_ACCEPTED,
      },
      {
        target: target({ serviceOrganizationId: 920002 }),
        code: REPAIR_REQUEST_ERROR.NOT_FOUND,
      },
      {
        target: target({ serviceOrganizationId: null }),
        code: REPAIR_REQUEST_ERROR.NOT_FOUND,
      },
      { target: null, code: REPAIR_REQUEST_ERROR.NOT_FOUND },
      { target: target({ deprecated: true }), code: REPAIR_REQUEST_ERROR.NOT_FOUND },
      {
        target: target({ closureStatus: 'CLOSED' }),
        code: REPAIR_REQUEST_ERROR.CLOSED_STATE_CONFLICT,
      },
      {
        target: target({ handlingStatus: 'COMPLETED' }),
        code: REPAIR_REQUEST_ERROR.CLOSED_STATE_CONFLICT,
      },
    ];

    for (const testCase of cases) {
      const repairRequestService: RepairRequestServiceMock = {
        findProcessWriteTargetForUpdate: jest.fn().mockResolvedValue(testCase.target),
        findSnapshotById: jest.fn(),
        closeRequest: jest.fn(),
      };
      const { usecase } = makeUsecase({ repairRequestService });

      await expect(usecase.execute(command())).rejects.toMatchObject({ code: testCase.code });
      expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
    }
  });

  it('结单条件更新命中 0 行（并发重复结单）按状态冲突处理', async () => {
    const repairRequestService: RepairRequestServiceMock = {
      findProcessWriteTargetForUpdate: jest.fn().mockResolvedValue(target()),
      findSnapshotById: jest.fn().mockResolvedValue(requestSnapshot()),
      closeRequest: jest.fn().mockResolvedValue(0),
    };
    const { usecase } = makeUsecase({ repairRequestService });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.CLOSED_STATE_CONFLICT,
    });
  });

  it('客户角色拒绝且不开启事务', async () => {
    const { usecase, transactionRunner, repairRequestService } = makeUsecase();
    const customerSession = {
      accountId: 900002,
      roles: ['CUSTOMER'],
      activeRole: 'CUSTOMER',
    } as UsecaseSession;

    await expect(usecase.execute(command({ session: customerSession }))).rejects.toMatchObject({
      code: PERMISSION_ERROR.INSUFFICIENT_PERMISSIONS,
    });
    expect(transactionRunner.run).not.toHaveBeenCalled();
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });
});

describe('CloseRepairRequestUsecase 结单前维修事实完整性（与正式总结同一口径）', () => {
  it('维修日期与排查步骤同时缺失：一次返回两项，且不写结单事实', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    maintenanceQueryService.findRecord.mockResolvedValue(
      savedRecord({ maintenanceDate: null, resetResult: null, supplementaryNote: null }),
    );
    maintenanceQueryService.listSteps.mockResolvedValue([]);
    const { usecase, repairRequestService } = makeUsecase({ maintenanceQueryService });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      message: '维修记录缺少必填内容，请补齐并保存后再结单：维修日期、排查步骤（至少一条）',
      details: { requestId, missingFields: ['maintenanceDate', 'steps'] },
    });

    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('缺故障记录同样拦截结单（不把缺项留到总结页）', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    maintenanceQueryService.listFaultPanels.mockResolvedValue([]);
    const { usecase, repairRequestService } = makeUsecase({ maintenanceQueryService });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      message: '维修记录缺少必填内容，请补齐并保存后再结单：初始故障信息',
      details: { missingFields: ['faults'] },
    });
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('只有步骤新故障：不能替代 INITIAL 初始故障，结单拒绝且零写入', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    maintenanceQueryService.listFaultPanels.mockResolvedValue([
      { ...savedPanels()[0], id: 'panel-step-new', panelType: 'STEP_NEW_FAULT', stepId: 'step-1' },
    ]);
    const { usecase, repairRequestService } = makeUsecase({ maintenanceQueryService });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      message: '维修记录缺少必填内容，请补齐并保存后再结单：初始故障信息',
      details: { missingFields: ['faults'] },
    });
    // 拒绝发生在写结单事实之前：不写状态、处理结果与时间
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('只有复位新故障：同样不能替代 INITIAL 初始故障，结单拒绝且零写入', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    maintenanceQueryService.listFaultPanels.mockResolvedValue([
      { ...savedPanels()[0], id: 'panel-reset-new', panelType: 'RESET_NEW_FAULT', stepId: null },
    ]);
    const { usecase, repairRequestService } = makeUsecase({ maintenanceQueryService });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      details: { missingFields: ['faults'] },
    });
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('存在有效 INITIAL 且其他必填齐全：即使另有步骤/复位新故障也结单通过', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    maintenanceQueryService.listFaultPanels.mockResolvedValue([
      { ...savedPanels()[0], id: 'panel-initial', panelType: 'INITIAL' },
      { ...savedPanels()[0], id: 'panel-step-new', panelType: 'STEP_NEW_FAULT', stepId: 'step-1' },
      {
        ...savedPanels()[0],
        id: 'panel-reset-new',
        panelType: 'RESET_NEW_FAULT',
        stepId: null,
      },
    ]);
    const { usecase, repairRequestService } = makeUsecase({ maintenanceQueryService });

    const result = await usecase.execute(command());

    expect(result).toMatchObject({ requestId, closureStatus: 'CLOSED' });
    expect(repairRequestService.closeRequest).toHaveBeenCalledTimes(1);
  });

  it('补齐必填项后结单通过；复位结果/补充说明/原件等可选项为空也不拦', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    maintenanceQueryService.findRecord.mockResolvedValue(
      savedRecord({ resetResult: null, supplementaryNote: null, attachment: null }),
    );
    const { usecase, repairRequestService, organizationQueryService } = makeUsecase({
      maintenanceQueryService,
    });

    const result = await usecase.execute(command());

    expect(result).toMatchObject({
      requestId,
      closureStatus: 'CLOSED',
      handlingResult: RepairRequestHandlingResult.FIXED,
      handlingStatus: RepairRequestHandlingStatus.COMPLETED,
    });
    expect(organizationQueryService.findOrganizationNameById).toHaveBeenCalledWith({
      organizationId: customerOrganizationId,
      transactionContext,
    });
    expect(repairRequestService.findSnapshotById).toHaveBeenCalledWith(
      requestId,
      transactionContext,
    );
    expect(repairRequestService.closeRequest).toHaveBeenCalledTimes(1);
  });

  it('客户公司名称缺失（机型仍在）时按客户厂家缺项失败关闭，不用结单时间或其他字段代填', async () => {
    const { usecase, repairRequestService } = makeUsecase({
      organizationQueryService: { findOrganizationNameById: jest.fn().mockResolvedValue(null) },
    });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      message: '维修记录缺少必填内容，请补齐并保存后再结单：客户厂家',
    });
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('权限与版本校验先于完整性读取：非接单人不读取维修事实，也不写结单', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    const { usecase, repairRequestService } = makeUsecase({
      repairRequestService: {
        findProcessWriteTargetForUpdate: jest
          .fn()
          .mockResolvedValue(target({ acceptedByEngineerAccountId: 900002 })),
        findSnapshotById: jest.fn(),
        closeRequest: jest.fn(),
      },
      maintenanceQueryService,
    });

    await expect(usecase.execute(command())).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.NOT_ACCEPTED,
    });
    expect(maintenanceQueryService.findRecord).not.toHaveBeenCalled();
    expect(maintenanceQueryService.listSteps).not.toHaveBeenCalled();
    expect(maintenanceQueryService.listFaultPanels).not.toHaveBeenCalled();
    expect(repairRequestService.findSnapshotById).not.toHaveBeenCalled();
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it('版本冲突先于完整性读取：确认版本落后时拒绝且不读取维修事实', async () => {
    const maintenanceQueryService = makeMaintenanceQueryService();
    const { usecase, repairRequestService } = makeUsecase({
      repairRequestService: {
        findProcessWriteTargetForUpdate: jest
          .fn()
          .mockResolvedValue(target({ maintenanceVersionNo: 4 })),
        findSnapshotById: jest.fn(),
        closeRequest: jest.fn(),
      },
      maintenanceQueryService,
    });

    await expect(usecase.execute(command({ maintenanceVersionNo: 3 }))).rejects.toMatchObject({
      code: REPAIR_REQUEST_ERROR.PROCESS_VERSION_CONFLICT,
    });
    expect(maintenanceQueryService.findRecord).not.toHaveBeenCalled();
    expect(repairRequestService.closeRequest).not.toHaveBeenCalled();
  });

  it.each([
    RepairRequestHandlingResult.FIXED,
    RepairRequestHandlingResult.PART_PURCHASED,
    RepairRequestHandlingResult.PROVIDE_PLAN_SELF_EXECUTE,
    RepairRequestHandlingResult.UNREPAIRABLE,
  ])('%s 可在维修事实完整时结单（四类终结结果同一必填口径）', async (handlingResult) => {
    const { usecase, repairRequestService } = makeUsecase();

    const result = await usecase.execute(
      command({
        handlingResult,
        closureReason:
          handlingResult === RepairRequestHandlingResult.UNREPAIRABLE ? '主板烧毁' : null,
      }),
    );

    expect(result.closureStatus).toBe('CLOSED');
    expect(repairRequestService.closeRequest).toHaveBeenCalledTimes(1);
  });
});
