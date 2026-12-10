import {
  CAPABILITY_ERROR,
  DomainError,
  INPUT_NORMALIZE_ERROR,
  MAINTENANCE_REPORT_ERROR,
  ORGANIZATION_ERROR,
  RECORD_PACKAGE_ERROR,
  REFERENCE_DOCUMENT_ERROR,
  REPAIR_REQUEST_ERROR,
  STORED_FILE_ERROR,
  SYNC_ERROR,
} from '@core/common/errors';
import {
  BadRequestException,
  HttpException,
  ValidationPipe,
  type ArgumentsHost,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { IsInt, Min } from 'class-validator';
import { GraphQLError } from 'graphql';
import { GqlAllExceptionsFilter } from './graphql-exception.filter';

describe(GqlAllExceptionsFilter.name, () => {
  it('maps capability availability to an internal category instead of authorization failure', () => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(
      new DomainError(CAPABILITY_ERROR.UNAVAILABLE, 'Capability unavailable'),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      errorCode: CAPABILITY_ERROR.UNAVAILABLE,
    });
  });

  it.each([
    [REPAIR_REQUEST_ERROR.EQUIPMENT_MODEL_NOT_FOUND, 'NOT_FOUND'],
    [REPAIR_REQUEST_ERROR.EQUIPMENT_MODEL_DISABLED, 'BAD_USER_INPUT'],
    [REPAIR_REQUEST_ERROR.INVALID_PARAMS, 'BAD_USER_INPUT'],
    // 结单缺项：白名单结构化 detail 允许生产外发，但错误大类保持输入类
    [REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE, 'BAD_USER_INPUT'],
    // 系统侧故障不得误报为输入错误
    [REPAIR_REQUEST_ERROR.CREATION_FAILED, 'INTERNAL_SERVER_ERROR'],
    [REPAIR_REQUEST_ERROR.REQUEST_NO_CONFLICT, 'INTERNAL_SERVER_ERROR'],
    // 读取/删除/接单：不可访问统一 NOT_FOUND，已接单互斥 CONFLICT，写入失败属系统故障
    [REPAIR_REQUEST_ERROR.NOT_FOUND, 'NOT_FOUND'],
    [REPAIR_REQUEST_ERROR.ALREADY_ACCEPTED, 'CONFLICT'],
    [REPAIR_REQUEST_ERROR.ACCEPT_FAILED, 'INTERNAL_SERVER_ERROR'],
    [REPAIR_REQUEST_ERROR.DELETION_FAILED, 'INTERNAL_SERVER_ERROR'],
    // 回复：未接单属业务状态冲突 CONFLICT，回复落库失败属系统侧故障
    [REPAIR_REQUEST_ERROR.NOT_ACCEPTED, 'CONFLICT'],
    [REPAIR_REQUEST_ERROR.RESPONSE_FAILED, 'INTERNAL_SERVER_ERROR'],
    // 编辑补传原件：已有原件时不允许替换/移除，属明确的当前状态冲突
    [REPAIR_REQUEST_ERROR.PROCESS_ORIGINAL_IMMUTABLE, 'CONFLICT'],
    // 首析重试（任务 03）：不可重试（并发/重复/非失败态）属业务状态冲突
    // CONFLICT（客户端据此隐藏「重新分析」入口）；重试落库失败属系统侧故障
    [REPAIR_REQUEST_ERROR.ANALYSIS_RETRY_UNAVAILABLE, 'CONFLICT'],
    [REPAIR_REQUEST_ERROR.ANALYSIS_RETRY_FAILED, 'INTERNAL_SERVER_ERROR'],
  ])('maps repair request error %s to GraphQL code %s', (errorCode, gqlCode) => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(new DomainError(errorCode, '维修申请错误'), host) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: gqlCode,
      errorCode,
    });
  });

  it.each([
    // 共用原件绑定经 GraphQL 写入口暴露：不存在/无权 NOT_FOUND；
    // 状态与占用冲突 CONFLICT（不得落到默认 BAD_USER_INPUT）；输入非法 BAD_USER_INPUT；
    // 存储、落库、完整性异常属系统侧故障
    [STORED_FILE_ERROR.INVALID_PARAMS, 'BAD_USER_INPUT'],
    [STORED_FILE_ERROR.PURPOSE_NOT_SUPPORTED, 'BAD_USER_INPUT'],
    [STORED_FILE_ERROR.UPLOAD_FILE_MISSING, 'BAD_USER_INPUT'],
    [STORED_FILE_ERROR.UPLOAD_FILE_TOO_LARGE, 'BAD_USER_INPUT'],
    [STORED_FILE_ERROR.UPLOAD_FILE_TYPE_NOT_ALLOWED, 'BAD_USER_INPUT'],
    [STORED_FILE_ERROR.NOT_FOUND, 'NOT_FOUND'],
    [STORED_FILE_ERROR.NOT_BINDABLE, 'CONFLICT'],
    [STORED_FILE_ERROR.ALREADY_BOUND, 'CONFLICT'],
    [STORED_FILE_ERROR.WORK_ORDER_NOT_BINDABLE, 'CONFLICT'],
    [STORED_FILE_ERROR.UPLOAD_FAILED, 'INTERNAL_SERVER_ERROR'],
    [STORED_FILE_ERROR.FILE_NOT_AVAILABLE, 'INTERNAL_SERVER_ERROR'],
    [STORED_FILE_ERROR.INTEGRITY_FAILED, 'INTERNAL_SERVER_ERROR'],
    [STORED_FILE_ERROR.BIND_FAILED, 'INTERNAL_SERVER_ERROR'],
  ])('maps stored file error %s to GraphQL code %s', (errorCode, gqlCode) => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(new DomainError(errorCode, '原件错误'), host) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: gqlCode,
      errorCode,
    });
  });

  it.each([
    // 历史维修记录库：型号不存在属目标不存在；非法输入 BAD_USER_INPUT；
    // 不存在/已软删统一 NOT_FOUND；落库失败属系统侧故障
    [REFERENCE_DOCUMENT_ERROR.EQUIPMENT_MODEL_NOT_FOUND, 'NOT_FOUND'],
    [REFERENCE_DOCUMENT_ERROR.INVALID_PARAMS, 'BAD_USER_INPUT'],
    [REFERENCE_DOCUMENT_ERROR.NOT_FOUND, 'NOT_FOUND'],
    [REFERENCE_DOCUMENT_ERROR.CREATION_FAILED, 'INTERNAL_SERVER_ERROR'],
    [REFERENCE_DOCUMENT_ERROR.UPDATE_FAILED, 'INTERNAL_SERVER_ERROR'],
    [REFERENCE_DOCUMENT_ERROR.DELETION_FAILED, 'INTERNAL_SERVER_ERROR'],
  ])('maps reference document error %s to GraphQL code %s', (errorCode, gqlCode) => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(
      new DomainError(errorCode, '历史维修记录错误'),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: gqlCode,
      errorCode,
    });
  });

  // 可信组织上下文（A-PR0 §2.1）：成员事实缺失/歧义是已认证用户的权限类拒绝，
  // 不得塌缩为 UNAUTHENTICATED（前端会误判 Session 失效）或输入错误
  it.each([
    [ORGANIZATION_ERROR.NO_ACTIVE_MEMBERSHIP, 'FORBIDDEN'],
    [ORGANIZATION_ERROR.AMBIGUOUS_MEMBERSHIP, 'FORBIDDEN'],
  ])('maps organization context error %s to GraphQL code %s', (errorCode, gqlCode) => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(new DomainError(errorCode, '组织上下文错误'), host) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: gqlCode,
      errorCode,
    });
  });

  // 生产环境错误分类关键路径：弱密码等输入类拒绝走 DomainError 路径时，其
  // BAD_USER_INPUT 分类在生产环境保持不变
  it('maps input normalize error to BAD_USER_INPUT in production via the DomainError path', () => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'changeMyPassword' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(
      new DomainError(
        INPUT_NORMALIZE_ERROR.INVALID_TEXT,
        '新密码不符合安全要求: 密码长度至少为 8 位',
      ),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      errorCode: INPUT_NORMALIZE_ERROR.INVALID_TEXT,
    });
  });

  // 校验管道（`ValidateInput` 的 ValidationPipe）抛出的 400 在生产环境必须仍是
  // BAD_USER_INPUT：只隐藏 errorCode / errorMessage 细节，不改变错误大类。
  // 若折叠为 INTERNAL_SERVER_ERROR，前端会把「参数非法」误判为服务端故障。
  it.each([
    [400, 'BAD_USER_INPUT'],
    [401, 'UNAUTHENTICATED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT'],
  ])('keeps HTTP %i classified as %s in production', (status, code) => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'reviewEngineerRegistration' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(
      new HttpException('validation failed', status),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({ code, httpStatus: status });
    // 生产环境不向外暴露响应体细节与自由文本
    expect(error.message).toBe('请求失败');
    expect(error.extensions).not.toHaveProperty('errorCode');
    expect(error.extensions).not.toHaveProperty('errorMessage');
  });

  it('classifies a validation BadRequestException as BAD_USER_INPUT in production', () => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'reviewEngineerRegistration' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    // 与 `ValidateInput` 的 exceptionFactory 同形态：BadRequestException(格式化文本)
    const error = filter.catch(
      new BadRequestException('applicationId 必须为大于 0 的整数'),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({ code: 'BAD_USER_INPUT', httpStatus: 400 });
    expect(error.message).toBe('请求失败');
  });

  // 生产输入链路回归：真实 `ValidationPipe` + 生产过滤器。
  // 复现输入形态与审核入口一致（`applicationId` 为 Int 且 >= 1）；生产环境曾把这类
  // 校验 400 折叠为 INTERNAL_SERVER_ERROR。这里从管道抛错一路走到过滤器输出，
  // 证明 `applicationId: 0` 仍是 BAD_USER_INPUT 而非系统错误。
  it('keeps a real ValidationPipe rejection classified as BAD_USER_INPUT in production', async () => {
    // 与 `ReviewEngineerRegistrationInput.applicationId` 同一约束形态（不跨层导入 DTO）
    class ReviewInputProbe {
      @IsInt()
      @Min(1)
      applicationId!: number;
    }

    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      disableErrorMessages: false,
      stopAtFirstError: false,
      validationError: { target: false, value: false },
      // 与 `ValidateInput` 的 exceptionFactory 同形态：把校验失败转为 400
      exceptionFactory: (errors) =>
        new BadRequestException(
          errors
            .map((error) => Object.values(error.constraints ?? {}).join('; '))
            .filter(Boolean)
            .join('; '),
        ),
    });

    let rejected: unknown;
    try {
      await pipe.transform({ applicationId: 0 }, { type: 'body', metatype: ReviewInputProbe });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(BadRequestException);

    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'reviewEngineerRegistration' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(rejected, host) as GraphQLError;

    expect(error.extensions).toMatchObject({ code: 'BAD_USER_INPUT', httpStatus: 400 });
    expect(error.message).toBe('请求失败');
    expect(error.extensions).not.toHaveProperty('errorCode');
  });

  it('keeps HttpException errorCode in the response body outside production', () => {
    const configService = {
      get: jest.fn().mockReturnValue('development'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(
      new HttpException({ code: 'BAD_USER_INPUT', errorCode: 'X', errorMessage: '细节' }, 400),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      errorCode: 'X',
      errorMessage: '细节',
    });
    expect(error.message).toBe('细节');
  });

  // 任务 09 的错误码此前没有登记到映射表，一律回落 BAD_USER_INPUT：
  // 「冲突不存在 / 不在授权范围内」会被当成"载荷非法"，且与"越权"无法同码。
  it.each([
    [SYNC_ERROR.INVALID_PARAMS, 'BAD_USER_INPUT'],
    [SYNC_ERROR.CONFLICT_NOT_FOUND, 'NOT_FOUND'],
    [SYNC_ERROR.CONFLICT_ALREADY_RESOLVED, 'CONFLICT'],
    [SYNC_ERROR.LOCAL_RESOLUTION_REQUIRES_ADMIN_ENTRY, 'FORBIDDEN'],
    [SYNC_ERROR.LOCAL_RESOLUTION_CONCURRENTLY_RESOLVED, 'CONFLICT'],
    [SYNC_ERROR.LOCAL_RESOLUTION_NOT_AVAILABLE, 'INTERNAL_SERVER_ERROR'],
    [SYNC_ERROR.AUTHORIZATION_NOT_FOUND, 'NOT_FOUND'],
    [SYNC_ERROR.AUTHORIZATION_RENEWAL_NOT_ALLOWED, 'FORBIDDEN'],
    [SYNC_ERROR.CLAIMS_INVALID, 'BAD_USER_INPUT'],
    [SYNC_ERROR.CLAIMS_FORBIDDEN_MATERIAL, 'BAD_USER_INPUT'],
    [RECORD_PACKAGE_ERROR.INVALID_PARAMS, 'BAD_USER_INPUT'],
    [RECORD_PACKAGE_ERROR.INVALID_MANIFEST, 'BAD_USER_INPUT'],
    [RECORD_PACKAGE_ERROR.PACKAGE_NOT_FOUND, 'NOT_FOUND'],
    [RECORD_PACKAGE_ERROR.FOREIGN_COMPANY, 'FORBIDDEN'],
    [RECORD_PACKAGE_ERROR.DUPLICATE_RECORD, 'CONFLICT'],
    [RECORD_PACKAGE_ERROR.IMPORT_NOT_AVAILABLE, 'INTERNAL_SERVER_ERROR'],
    [RECORD_PACKAGE_ERROR.IMPORT_NOT_PASSED, 'CONFLICT'],
    [RECORD_PACKAGE_ERROR.PACKAGE_ID_CONFLICT, 'CONFLICT'],
    [RECORD_PACKAGE_ERROR.IMPORT_IN_PROGRESS, 'CONFLICT'],
  ])('maps domain error %s to the declared GraphQL category %s', (errorCode, gqlCode) => {
    const configService = {
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService;
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter(configService);

    const error = filter.catch(new DomainError(errorCode, '受控文案'), host) as GraphQLError;

    expect(error.extensions).toMatchObject({ code: gqlCode, errorCode });
  });

  // 生产环境口径与 HttpException 路径一致：details 属结构化细节，生产不外发；
  // 错误大类与受控业务码不受环境差异影响。
  it('hides DomainError details in production but keeps them outside production', () => {
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'testField' }],
    } as unknown as ArgumentsHost;
    const details = { path: 'chunk-0/part-1', table: 'maintenance_report' };

    const prodFilter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService);
    const prodError = prodFilter.catch(
      new DomainError(SYNC_ERROR.CLAIMS_INVALID, '受控文案', details),
      host,
    ) as GraphQLError;

    expect(prodError.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      errorCode: SYNC_ERROR.CLAIMS_INVALID,
    });
    expect(prodError.extensions).not.toHaveProperty('details');

    const devFilter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('development'),
    } as unknown as ConfigService);
    const devError = devFilter.catch(
      new DomainError(SYNC_ERROR.CLAIMS_INVALID, '受控文案', details),
      host,
    ) as GraphQLError;

    expect(devError.extensions).toHaveProperty('details', details);
  });

  // 结单缺项登记在生产白名单：只投影 missingFields（字符串数组），
  // 同载荷里的其他键（requestId 等）与非法值一律不外发；前端不依赖 errorCode 也能取到缺项。
  it('exposes only the whitelisted missingFields for the closure completeness code in production', () => {
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'closeRepairRequest' }],
    } as unknown as ArgumentsHost;
    const prodFilter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService);

    const error = prodFilter.catch(
      new DomainError(REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE, '受控文案', {
        requestId: 42,
        missingFields: ['maintenanceDate', 'steps'],
      }),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      errorCode: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      details: { missingFields: ['maintenanceDate', 'steps'] },
    });
    // requestId 等非白名单键不随生产响应外发
    expect((error.extensions as { details?: Record<string, unknown> }).details).not.toHaveProperty(
      'requestId',
    );
  });

  it('exports only the terminal version-conflict signal in production', () => {
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'submitMaintenanceReport' }],
    } as unknown as ArgumentsHost;
    const filter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService);
    const error = filter.catch(
      new DomainError(MAINTENANCE_REPORT_ERROR.SUBMISSION_VERSION_CONFLICT, '版本已推进', {
        reportId: 9,
        expectedVersionNo: 1,
        submissionRecovery: ['STALE_VERSION_NO_RECEIPT', 'UNKNOWN'],
      }),
      host,
    ) as GraphQLError;
    expect(error.extensions.errorCode).toBe(MAINTENANCE_REPORT_ERROR.SUBMISSION_VERSION_CONFLICT);
    expect(error.extensions.details).toEqual({ submissionRecovery: ['STALE_VERSION_NO_RECEIPT'] });
  });

  // 取值也要过滤：未知字段键、自由文本、非字符串与重复项都不外发，合法的去重保序
  it('drops unknown or malformed missingFields values and keeps the allowed ones deduped in order', () => {
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'closeRepairRequest' }],
    } as unknown as ArgumentsHost;
    const prodFilter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService);

    const error = prodFilter.catch(
      new DomainError(REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE, '受控文案', {
        requestId: 42,
        missingFields: [
          'faults',
          'unknownField',
          'maintenanceDate',
          1,
          null,
          { path: 'chunk-0/part-1' },
          'maintenanceDate',
          'steps',
          'customerFactoryName',
          'handlingResult',
          'equipmentModel',
          'faults',
        ],
      }),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      errorCode: REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE,
      details: {
        missingFields: [
          'faults',
          'maintenanceDate',
          'steps',
          'customerFactoryName',
          'handlingResult',
          'equipmentModel',
        ],
      },
    });
    expect((error.extensions as { details?: Record<string, unknown> }).details).not.toHaveProperty(
      'requestId',
    );
  });

  it('drops the whitelisted detail when every value is filtered out', () => {
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'closeRepairRequest' }],
    } as unknown as ArgumentsHost;
    const prodFilter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService);

    const error = prodFilter.catch(
      new DomainError(REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE, '受控文案', {
        missingFields: [1, 2, 'unknownField'],
      }),
      host,
    ) as GraphQLError;

    expect(error.extensions).not.toHaveProperty('details');
  });

  // 其他业务错误保持原样：同一 details 结构换一个错误码就不投影
  it('keeps project-less business codes hidden in production', () => {
    const host = {
      getType: () => 'graphql',
      getArgs: () => [undefined, {}, {}, { fieldName: 'saveRepairRequestMaintenance' }],
    } as unknown as ArgumentsHost;
    const prodFilter = new GqlAllExceptionsFilter({
      get: jest.fn().mockReturnValue('production'),
    } as unknown as ConfigService);

    const error = prodFilter.catch(
      new DomainError(REPAIR_REQUEST_ERROR.INVALID_PARAMS, '受控文案', {
        missingFields: ['maintenanceDate'],
      }),
      host,
    ) as GraphQLError;

    expect(error.extensions).toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(error.extensions).not.toHaveProperty('details');
  });
});
