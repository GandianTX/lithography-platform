// src/infrastructure/graphql/filters/graphql-exception.filter.ts
import { ExceptionPayload } from '@app-types/errors/exception-payload.types';
import {
  ACCOUNT_ERROR,
  ADMIN_DOCUMENT_DATABASE_ERROR,
  ADMIN_USER_ERROR,
  AI_CONVERSATION_ERROR,
  AUTH_ERROR,
  CAPABILITY_ERROR,
  CONTENT_SUBMISSION_ERROR,
  DomainError,
  ENGINEER_REGISTRATION_ERROR,
  isDomainError,
  JWT_ERROR,
  LOCAL_RUNTIME_ERROR,
  MAINTENANCE_REPORT_ERROR,
  MANAGEMENT_AUDIT_ERROR,
  MY_ACCOUNT_ERROR,
  ORGANIZATION_ERROR,
  ORGANIZATION_MANAGEMENT_ERROR,
  PAGINATION_ERROR,
  PERMISSION_ERROR,
  RECORD_PACKAGE_ERROR,
  REFERENCE_DOCUMENT_ERROR,
  REPAIR_REQUEST_ERROR,
  STORED_FILE_ERROR,
  SYNC_ERROR,
  THIRDPARTY_ERROR,
} from '@core/common/errors';
import { MAINTENANCE_FACT_FIELD } from '@core/repair-request/policy/repair-maintenance-facts-completeness.policy';
import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BaseExceptionFilter } from '@nestjs/core';
import { GqlArgumentsHost } from '@nestjs/graphql';
import type { Response } from 'express';
import { GraphQLError, GraphQLResolveInfo } from 'graphql';
import { resolveRestStatus } from '@core/common/errors/rest-error-status';

/** 将 HTTP 状态码映射为 GraphQL 标准错误类别代码（extensions.code）
 *  注意：这是 GraphQL/Apollo 通用的大类，不是业务 errorCode（业务码放在 extensions.errorCode）
 */
function mapHttpToGqlCode(status: number): string {
  switch (status) {
    case 400:
    case 422:
      return 'BAD_USER_INPUT';
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    default:
      return 'INTERNAL_SERVER_ERROR';
  }
}

/** 从异常响应中提取错误信息 */
function extractPayload(resp: string | ExceptionPayload): {
  code?: string;
  errorCode?: string;
  errorMessage?: string;
  fallbackMsg?: string;
} {
  if (typeof resp === 'string') {
    return { errorMessage: resp };
  }
  const code = typeof resp.code === 'string' ? resp.code : undefined;
  const errorCode = typeof resp.errorCode === 'string' ? resp.errorCode : undefined;
  const explicitMsg = typeof resp.errorMessage === 'string' ? resp.errorMessage : undefined;

  let fallbackMsg: string | undefined;
  const msg = resp.message;
  if (Array.isArray(msg)) fallbackMsg = msg.join(', ');
  else if (typeof msg === 'string') fallbackMsg = msg;

  return { code, errorCode, errorMessage: explicitMsg, fallbackMsg };
}

/** 获取 GraphQL 字段路径 */
function getGqlPath(host: ArgumentsHost): string[] | undefined {
  const gqlHost = GqlArgumentsHost.create(host);
  const info = gqlHost.getInfo<GraphQLResolveInfo>();
  const field = info?.fieldName;
  return field ? [field] : undefined;
}

/** 根据 HttpException 构建 GraphQL 错误对象
 * - extensions.code：GraphQL 错误大类（默认由 HTTP 状态码映射；也可在异常响应体里传 code 覆盖）。
 *   生产环境**同样**保留该分类：校验管道抛出的 400（`BadRequestException`）必须映射
 *   `BAD_USER_INPUT`，不能被折叠为 `INTERNAL_SERVER_ERROR`（`graphql-error-contract-current.md`
 *   要求 input/validation/conflict/not-found/business-state 不因环境改变大类）。
 * - extensions.errorCode：业务细分错误码（来自异常响应体，生产环境不向外暴露）
 * - extensions.errorMessage：业务错误描述（来自异常响应体，生产环境不向外暴露）
 * - 生产环境只隐藏响应体的细节字段与自由文本（message 固定为「请求失败」），
 *   不改变错误大类。
 */
function buildGraphQLErrorFromHttpException(
  exception: HttpException,
  host: ArgumentsHost,
  isProdEnv: boolean,
): GraphQLError {
  const status = exception.getStatus();
  const resp = exception.getResponse() as string | ExceptionPayload; // ← 统一用公共类型
  const { code, errorCode, errorMessage, fallbackMsg } = extractPayload(resp);
  const passthroughMessage =
    errorMessage ??
    fallbackMsg ??
    (typeof exception.message === 'string' ? exception.message : 'Request failed');
  const finalMessage = isProdEnv ? '请求失败' : passthroughMessage;
  // 错误大类不随环境变化：生产环境只隐藏细节（errorCode / errorMessage / 自由文本），
  // 校验 400 必须仍是 BAD_USER_INPUT，否则前端会把输入错误当成系统故障
  const gqlCode = code ?? mapHttpToGqlCode(status);

  return new GraphQLError(finalMessage, {
    path: getGqlPath(host),
    extensions: {
      code: gqlCode,
      httpStatus: status,
      ...(isProdEnv ? {} : errorCode ? { errorCode } : {}),
      ...(isProdEnv ? {} : errorMessage ? { errorMessage } : {}),
    },
  });
}

/** 从未知异常构建 GraphQL 错误 */
function buildGraphQLErrorFromUnknown(
  exception: unknown,
  host: ArgumentsHost,
  isProdEnv: boolean,
): GraphQLError {
  const passthroughMessage =
    typeof (exception as { message?: unknown }).message === 'string'
      ? (exception as { message: string }).message
      : 'Internal server error';
  const msg = isProdEnv ? '系统繁忙，请稍后重试' : passthroughMessage;

  return new GraphQLError(msg, {
    path: getGqlPath(host),
    extensions: {
      code: 'INTERNAL_SERVER_ERROR',
      httpStatus: 500,
      ...(isProdEnv ? {} : { errorCode: 'INTERNAL_ERROR' }),
    },
  });
}

/**
 * 错误码到 GraphQL 错误类别的映射表（DomainError.code → extensions.code，
 * 未登记错误码回退 BAD_USER_INPUT）。提为模块级常量以控制函数长度；
 * 各组类目口径注释随映射保留在原位。
 */
const DOMAIN_ERROR_GQL_CODE_MAP: Record<string, string> = {
  // 认证相关错误
  [AUTH_ERROR.ACCOUNT_NOT_FOUND]: 'UNAUTHENTICATED',
  [AUTH_ERROR.INVALID_PASSWORD]: 'UNAUTHENTICATED',
  [AUTH_ERROR.ACCOUNT_INACTIVE]: 'FORBIDDEN',
  [AUTH_ERROR.ACCOUNT_BANNED]: 'FORBIDDEN',
  [AUTH_ERROR.INVALID_AUDIENCE]: 'BAD_USER_INPUT',

  // JWT 相关错误
  [JWT_ERROR.TOKEN_EXPIRED]: 'UNAUTHENTICATED',
  [JWT_ERROR.TOKEN_INVALID]: 'UNAUTHENTICATED',
  [JWT_ERROR.TOKEN_NOT_BEFORE]: 'UNAUTHENTICATED',
  [JWT_ERROR.TOKEN_VERIFICATION_FAILED]: 'UNAUTHENTICATED',
  [JWT_ERROR.AUTHENTICATION_FAILED]: 'UNAUTHENTICATED',
  [JWT_ERROR.TOKEN_GENERATION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [JWT_ERROR.ACCESS_TOKEN_GENERATION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [JWT_ERROR.REFRESH_TOKEN_GENERATION_FAILED]: 'INTERNAL_SERVER_ERROR',

  // 权限相关错误
  [PERMISSION_ERROR.INSUFFICIENT_PERMISSIONS]: 'FORBIDDEN',
  [PERMISSION_ERROR.ACCESS_DENIED]: 'FORBIDDEN',
  [PERMISSION_ERROR.ROLE_REQUIRED]: 'FORBIDDEN',

  // 账户相关错误
  [ACCOUNT_ERROR.NICKNAME_TAKEN]: 'CONFLICT',
  [ACCOUNT_ERROR.EMAIL_TAKEN]: 'CONFLICT',
  // 旧 `register` 入口的重复账号事实维持基线大类 BAD_USER_INPUT（兼容既有客户端）；
  // Web `registerWeb` 入口的重复账号用独立错误码映射 CONFLICT，两个入口都能只凭
  // `extensions.code` 识别，不依赖生产环境被隐藏的 `extensions.errorCode`
  [ACCOUNT_ERROR.ACCOUNT_ALREADY_EXISTS]: 'BAD_USER_INPUT',
  [ACCOUNT_ERROR.REGISTRATION_ACCOUNT_EXISTS]: 'CONFLICT',
  [ACCOUNT_ERROR.USER_INFO_NOT_FOUND]: 'NOT_FOUND',
  // 自助注册所选组织不存在/已停用：客户端可修正的输入问题，显式登记避免契约漂移
  [ACCOUNT_ERROR.ORGANIZATION_NOT_AVAILABLE]: 'BAD_USER_INPUT',

  // 第三方认证相关错误（与登录错误类别保持一致）
  [THIRDPARTY_ERROR.CREDENTIAL_INVALID]: 'UNAUTHENTICATED',
  [THIRDPARTY_ERROR.ACCOUNT_NOT_BOUND]: 'UNAUTHENTICATED',
  [THIRDPARTY_ERROR.LOGIN_FAILED]: 'INTERNAL_SERVER_ERROR',
  [THIRDPARTY_ERROR.BIND_FAILED]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.UNBIND_FAILED]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.PROVIDER_NOT_SUPPORTED]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.ACCOUNT_ALREADY_BOUND]: 'CONFLICT',
  [THIRDPARTY_ERROR.REGISTRATION_FAILED]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.INVALID_AUDIENCE]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.INVALID_USER_INFO]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.NICKNAME_INVALID]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [THIRDPARTY_ERROR.USER_NOT_FOUND]: 'NOT_FOUND',
  [THIRDPARTY_ERROR.PROVIDER_API_ERROR]: 'INTERNAL_SERVER_ERROR',
  [THIRDPARTY_ERROR.UNKNOWN_ERROR]: 'INTERNAL_SERVER_ERROR',

  // 分页相关错误
  [PAGINATION_ERROR.INVALID_PAGE_SIZE]: 'BAD_USER_INPUT',
  [PAGINATION_ERROR.INVALID_CURSOR]: 'BAD_USER_INPUT',
  [PAGINATION_ERROR.SORT_FIELD_NOT_ALLOWED]: 'BAD_USER_INPUT',
  [PAGINATION_ERROR.DB_QUERY_FAILED]: 'INTERNAL_SERVER_ERROR',

  // 维修申请相关错误（设备型号不存在属于目标不存在；停用与非法输入属于输入非法；
  // 落库失败与编号冲突属系统侧故障，不得误报为输入错误；
  // 软删除：不存在/非本人统一 NOT_FOUND，已接单拒绝 CONFLICT，落库失败属系统侧故障；
  // 回复：未接单属业务状态冲突 CONFLICT，回复落库失败属系统侧故障）
  [REPAIR_REQUEST_ERROR.EQUIPMENT_MODEL_NOT_FOUND]: 'NOT_FOUND',
  [REPAIR_REQUEST_ERROR.EQUIPMENT_MODEL_DISABLED]: 'BAD_USER_INPUT',
  [REPAIR_REQUEST_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  // 结单前维修事实缺项：与通用输入非法同属客户端可补齐后重试的输入类；
  // 保持 BAD_USER_INPUT 大类不漂移，前端既有 CLOSE_FAILURE_REASON 映射零改动
  [REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE]: 'BAD_USER_INPUT',
  [REPAIR_REQUEST_ERROR.CREATION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REPAIR_REQUEST_ERROR.REQUEST_NO_CONFLICT]: 'INTERNAL_SERVER_ERROR',
  [REPAIR_REQUEST_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [REPAIR_REQUEST_ERROR.ALREADY_ACCEPTED]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.ACCEPT_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REPAIR_REQUEST_ERROR.DELETION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REPAIR_REQUEST_ERROR.NOT_ACCEPTED]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.RESPONSE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REPAIR_REQUEST_ERROR.HANDLING_NOT_AVAILABLE]: 'CONFLICT',
  // 终结事实不可改写属明确的当前状态冲突，既不泄露数据细节也不是输入错误
  [REPAIR_REQUEST_ERROR.HANDLING_STATE_CONFLICT]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.HANDLING_UPDATE_FAILED]: 'INTERNAL_SERVER_ERROR',
  // 内部维修过程：目标不存在按资源不存在；版本不一致是明确的并发冲突；
  // 结单/终结后的写入是当前状态冲突；落库失败属系统侧故障
  [REPAIR_REQUEST_ERROR.PROCESS_NOT_FOUND]: 'NOT_FOUND',
  [REPAIR_REQUEST_ERROR.PROCESS_VERSION_CONFLICT]: 'CONFLICT',
  // 已有原件时编辑不能替换/移除，属明确的当前状态冲突
  [REPAIR_REQUEST_ERROR.PROCESS_ORIGINAL_IMMUTABLE]: 'CONFLICT',
  // 旧过程只读是明确的当前状态冲突，不是输入错误，也不应误报为系统故障
  [REPAIR_REQUEST_ERROR.PROCESS_READONLY]: 'CONFLICT',
  // 接单账号可信姓名缺失：客户端无法自行修正，但也不属于系统写入故障；
  // 用 BAD_USER_INPUT 让前端展示后端可读提示，而不是误判会话失效或结单状态
  [REPAIR_REQUEST_ERROR.ENGINEER_PROFILE_INCOMPLETE]: 'BAD_USER_INPUT',
  [REPAIR_REQUEST_ERROR.PROCESS_WRITE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REPAIR_REQUEST_ERROR.CLOSED_STATE_CONFLICT]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.CLOSE_FAILED]: 'INTERNAL_SERVER_ERROR',
  // 首析重试（任务 03）：不可重试（并发/重复/非失败态/账本不可信）是明确的
  // 业务状态冲突 CONFLICT（客户端据此隐藏「重新分析」入口）；重试落库失败
  // 属系统侧故障 INTERNAL_SERVER_ERROR，与 repair-request-current.md 错误契约一致
  [REPAIR_REQUEST_ERROR.ANALYSIS_RETRY_UNAVAILABLE]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.ANALYSIS_RETRY_FAILED]: 'INTERNAL_SERVER_ERROR',

  // 共用原件：任务 04 把原件绑定引入 GraphQL 写入口，必须显式登记分类，
  // 否则会落默认 BAD_USER_INPUT，把状态冲突误报为输入错误。
  // 不存在/无权统一 NOT_FOUND；状态或占用冲突 CONFLICT；上传输入 BAD_USER_INPUT；
  // 存储/落库/完整性异常属系统侧故障
  [STORED_FILE_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [STORED_FILE_ERROR.PURPOSE_NOT_SUPPORTED]: 'BAD_USER_INPUT',
  [STORED_FILE_ERROR.UPLOAD_FILE_MISSING]: 'BAD_USER_INPUT',
  [STORED_FILE_ERROR.UPLOAD_FILE_TOO_LARGE]: 'BAD_USER_INPUT',
  [STORED_FILE_ERROR.UPLOAD_FILE_TYPE_NOT_ALLOWED]: 'BAD_USER_INPUT',
  [STORED_FILE_ERROR.UPLOAD_FAILED]: 'INTERNAL_SERVER_ERROR',
  [STORED_FILE_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [STORED_FILE_ERROR.FILE_NOT_AVAILABLE]: 'INTERNAL_SERVER_ERROR',
  [STORED_FILE_ERROR.NOT_BINDABLE]: 'CONFLICT',
  [STORED_FILE_ERROR.ALREADY_BOUND]: 'CONFLICT',
  [STORED_FILE_ERROR.WORK_ORDER_NOT_BINDABLE]: 'CONFLICT',
  [STORED_FILE_ERROR.INTEGRITY_FAILED]: 'INTERNAL_SERVER_ERROR',
  [STORED_FILE_ERROR.BIND_FAILED]: 'INTERNAL_SERVER_ERROR',
  // 客户创建申请的可信归属门禁（任务 02.4）：已认证客户的资格缺失，按权限类拒绝；
  // 不得映射 BAD_USER_INPUT（前端会当成表单输入错误）或 UNAUTHENTICATED（误判会话失效）
  [REPAIR_REQUEST_ERROR.CUSTOMER_COMPANY_REQUIRED]: 'FORBIDDEN',
  [REPAIR_REQUEST_ERROR.CUSTOMER_COMPANY_UNAVAILABLE]: 'FORBIDDEN',
  // 任务 03 提交即出单：标识/机型输入非法属客户端可修正问题 BAD_USER_INPUT；
  // 同一标识内容不一致或并发重放冲突属当前状态冲突 CONFLICT（客户端可安全重试同一标识）；
  // 厂家资格不可用按输入类拒绝（客户端可改选，不得误报为会话失效或系统故障）
  [REPAIR_REQUEST_ERROR.SUBMISSION_KEY_INVALID]: 'BAD_USER_INPUT',
  [REPAIR_REQUEST_ERROR.SUBMISSION_CONFLICT]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.SUBMISSION_DUPLICATE]: 'CONFLICT',
  // 同标识重放遇到已删除原申请（PR #27 复审）：重放不能返回创建成功，也不能恢复旧工单；
  // 属明确的当前状态冲突 CONFLICT，客户端据此引导用户明确重新发起申请
  [REPAIR_REQUEST_ERROR.SUBMISSION_ORIGINAL_DELETED]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.SERVICE_ORGANIZATION_NOT_AVAILABLE]: 'BAD_USER_INPUT',
  [REPAIR_REQUEST_ERROR.EQUIPMENT_MODEL_REGISTRATION_CONFLICT]: 'CONFLICT',
  [REPAIR_REQUEST_ERROR.EQUIPMENT_MODEL_INPUT_INVALID]: 'BAD_USER_INPUT',

  // AI 对话（任务 05）：不存在/无权/非本人统一 NOT_FOUND（防探测）；
  // 公司或工单资格缺失按 FORBIDDEN（不等同表单输入错误，也不误判会话失效）；
  // 同 UUID 异内容与轮次超限是明确的业务状态冲突；落库失败属系统侧故障。
  [AI_CONVERSATION_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [AI_CONVERSATION_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [AI_CONVERSATION_ERROR.COMPANY_REQUIRED]: 'FORBIDDEN',
  [AI_CONVERSATION_ERROR.COMPANY_UNAVAILABLE]: 'FORBIDDEN',
  [AI_CONVERSATION_ERROR.WORK_ORDER_NOT_ASSOCIABLE]: 'FORBIDDEN',
  [AI_CONVERSATION_ERROR.QUESTION_CONFLICT]: 'CONFLICT',
  [AI_CONVERSATION_ERROR.TURN_LIMIT_REACHED]: 'CONFLICT',
  [AI_CONVERSATION_ERROR.CONVERSATION_NOT_ACTIVE]: 'CONFLICT',
  [AI_CONVERSATION_ERROR.CREATE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [AI_CONVERSATION_ERROR.SUBMIT_FAILED]: 'INTERNAL_SERVER_ERROR',
  [AI_CONVERSATION_ERROR.DISPATCH_FAILED]: 'INTERNAL_SERVER_ERROR',
  [AI_CONVERSATION_ERROR.RETRY_NOT_ALLOWED]: 'CONFLICT',
  [AI_CONVERSATION_ERROR.REPLY_UNAVAILABLE]: 'INTERNAL_SERVER_ERROR',
  [AI_CONVERSATION_ERROR.MODEL_CALL_FAILED]: 'INTERNAL_SERVER_ERROR',
  [AI_CONVERSATION_ERROR.EXPORT_FAILED]: 'INTERNAL_SERVER_ERROR',
  [AI_CONVERSATION_ERROR.EXPORT_NOT_ALLOWED]: 'FORBIDDEN',

  // 维修报告与总结：目标不存在 NOT_FOUND；输入与状态前置冲突按业务大类；
  // 分析结果不存在/未成功/跨组织/工单不匹配均为可诊断的业务拒绝；
  // 正式读取服务未接入属系统侧不可用，不得伪造成功
  [MAINTENANCE_REPORT_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [MAINTENANCE_REPORT_ERROR.CREATION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [MAINTENANCE_REPORT_ERROR.UPDATE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [MAINTENANCE_REPORT_ERROR.SUBMIT_FAILED]: 'INTERNAL_SERVER_ERROR',
  [MAINTENANCE_REPORT_ERROR.REVIEW_FAILED]: 'INTERNAL_SERVER_ERROR',
  [MAINTENANCE_REPORT_ERROR.STATE_NOT_EDITABLE]: 'CONFLICT',
  [MAINTENANCE_REPORT_ERROR.STATE_NOT_REVIEWABLE]: 'CONFLICT',
  [MAINTENANCE_REPORT_ERROR.WORK_ORDER_NOT_ACCEPTED]: 'CONFLICT',
  // 未结单与未接单同属前置状态不满足：业务冲突，不塌缩成输入错误
  [MAINTENANCE_REPORT_ERROR.WORK_ORDER_NOT_CLOSED]: 'CONFLICT',
  // 他人工单/跨组织统一按目标不存在处理，与读取、接单入口口径一致，不泄露存在性
  [MAINTENANCE_REPORT_ERROR.WORK_ORDER_OWNER_MISMATCH]: 'NOT_FOUND',
  [MAINTENANCE_REPORT_ERROR.WORK_ORDER_ALREADY_SUMMARIZED]: 'CONFLICT',
  [MAINTENANCE_REPORT_ERROR.ATTACHMENT_LIMIT_EXCEEDED]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.ATTACHMENT_TOTAL_SIZE_EXCEEDED]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.ATTACHMENT_TOO_LARGE]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.ATTACHMENT_NOT_FOUND]: 'NOT_FOUND',
  // 挂接后复核发现附件文件缺失/完整性不符/归属不一致：明确的当前状态冲突，
  // 提示用户移除后重新上传；不塌缩为输入错误或系统故障
  [MAINTENANCE_REPORT_ERROR.ATTACHMENT_UNAVAILABLE]: 'CONFLICT',
  [MAINTENANCE_REPORT_ERROR.AI_EVALUATION_NOT_APPLICABLE]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.AI_EVALUATION_INVALID]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_REFERENCE_REQUIRED]: 'BAD_USER_INPUT',
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_NOT_FOUND]: 'NOT_FOUND',
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_NOT_SUCCESSFUL]: 'CONFLICT',
  // 分析结果跨组织/关联工单不符：按目标不存在处理，避免探测他人分析结果是否存在
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_OWNER_MISMATCH]: 'NOT_FOUND',
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_REQUEST_MISMATCH]: 'NOT_FOUND',
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_UNAVAILABLE]: 'INTERNAL_SERVER_ERROR',
  // 并发改动分析结果引用：请求本身合法，重试即可，不塌缩成输入错误或权限错误
  [MAINTENANCE_REPORT_ERROR.ANALYSIS_OUTPUT_REFERENCE_CHANGED]: 'CONFLICT',
  // 读取到违反既有不变量的数据，属系统侧问题
  [MAINTENANCE_REPORT_ERROR.DATA_INCONSISTENT]: 'INTERNAL_SERVER_ERROR',
  [LOCAL_RUNTIME_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [LOCAL_RUNTIME_ERROR.INSTALLATION_NOT_FOUND]: 'NOT_FOUND',
  [LOCAL_RUNTIME_ERROR.UPDATE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [LOCAL_RUNTIME_ERROR.UPLOAD_TASK_CONFLICT]: 'CONFLICT',
  [LOCAL_RUNTIME_ERROR.UPLOAD_TASK_NOT_FOUND]: 'NOT_FOUND',
  [LOCAL_RUNTIME_ERROR.UPLOAD_TASK_FAILED]: 'INTERNAL_SERVER_ERROR',
  [LOCAL_RUNTIME_ERROR.BACKUP_ALREADY_RUNNING]: 'CONFLICT',
  [LOCAL_RUNTIME_ERROR.BACKUP_RUN_NOT_FOUND]: 'NOT_FOUND',
  [LOCAL_RUNTIME_ERROR.BACKUP_STATE_CONFLICT]: 'CONFLICT',
  [LOCAL_RUNTIME_ERROR.BACKUP_FAILED]: 'INTERNAL_SERVER_ERROR',

  // 任务 09 同步状态与冲突裁决：
  // - CONFLICT_NOT_FOUND 归 NOT_FOUND：与"越权"同码，避免通过错误类别探测冲突是否存在；
  // - CONFLICT_ALREADY_RESOLVED 归 CONFLICT：当前状态冲突（并发已裁决），不是输入错误；
  // - LOCAL_RESOLUTION_REQUIRES_ADMIN_ENTRY 归 FORBIDDEN：该动作要求管理员入口，
  //   当前角色无权执行，与"输入非法"区分开；
  // - LOCAL_RESOLUTION_NOT_AVAILABLE / IMPORT_NOT_AVAILABLE 归 INTERNAL_SERVER_ERROR：
  //   属能力未接入（同 CAPABILITY_ERROR.UNAVAILABLE 口径），不是调用方可修正的输入；
  // - AUTHORIZATION_RENEWAL_NOT_ALLOWED 归 FORBIDDEN：授权策略不允许续期；
  // - CLAIMS_* 归 BAD_USER_INPUT：提交的声明载荷非法或含禁止材料。
  [SYNC_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [SYNC_ERROR.CONFLICT_NOT_FOUND]: 'NOT_FOUND',
  [SYNC_ERROR.CONFLICT_ALREADY_RESOLVED]: 'CONFLICT',
  [SYNC_ERROR.LOCAL_RESOLUTION_NOT_AVAILABLE]: 'INTERNAL_SERVER_ERROR',
  [SYNC_ERROR.LOCAL_RESOLUTION_RESOURCE_UNSUPPORTED]: 'BAD_USER_INPUT',
  [SYNC_ERROR.LOCAL_RESOLUTION_VERSION_UNAVAILABLE]: 'CONFLICT',
  [SYNC_ERROR.LOCAL_RESOLUTION_SNAPSHOT_INVALID]: 'CONFLICT',
  [SYNC_ERROR.LOCAL_RESOLUTION_REQUIRES_ADMIN_ENTRY]: 'FORBIDDEN',
  [SYNC_ERROR.LOCAL_RESOLUTION_CONCURRENTLY_RESOLVED]: 'CONFLICT',
  [SYNC_ERROR.AUTHORIZATION_NOT_FOUND]: 'NOT_FOUND',
  [SYNC_ERROR.AUTHORIZATION_RENEWAL_NOT_ALLOWED]: 'FORBIDDEN',
  // 恢复期冻结：写入与同步被拒（当前设备状态冲突，非参数问题）
  [SYNC_ERROR.WRITE_HELD]: 'CONFLICT',
  [SYNC_ERROR.CLAIMS_INVALID]: 'BAD_USER_INPUT',
  [SYNC_ERROR.CLAIMS_FORBIDDEN_MATERIAL]: 'BAD_USER_INPUT',

  // 任务 09 记录包（U盘导出包）：
  // - PACKAGE_NOT_FOUND / FILE_MISSING 归 NOT_FOUND：目标不存在（含无权限同码）；
  // - FOREIGN_COMPANY 归 FORBIDDEN：跨公司数据区请求；
  // - DUPLICATE_RECORD / IMPORT_NOT_PASSED 归 CONFLICT：当前状态冲突（重复记录 / 预检未通过）；
  // - INVALID_MANIFEST / PATH_ESCAPED / FILE_CHECKSUM_MISMATCH 归 BAD_USER_INPUT：
  //   提交或读取到的包内容不满足契约；
  // - IMPORT_NOT_AVAILABLE 归 INTERNAL_SERVER_ERROR：导入能力未接入（同上）。
  // - PACKAGE_ID_CONFLICT 归 CONFLICT：记录包编号已被占用（当前状态冲突；
  //   不归 FORBIDDEN：调用方对本公司本有权，冲突在"编号占用"上）；
  // - IMPORT_IN_PROGRESS 归 CONFLICT：导入执行中，暂不能换包重检。
  [RECORD_PACKAGE_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [RECORD_PACKAGE_ERROR.PACKAGE_NOT_FOUND]: 'NOT_FOUND',
  [RECORD_PACKAGE_ERROR.INVALID_MANIFEST]: 'BAD_USER_INPUT',
  [RECORD_PACKAGE_ERROR.PATH_ESCAPED]: 'BAD_USER_INPUT',
  [RECORD_PACKAGE_ERROR.FILE_MISSING]: 'NOT_FOUND',
  [RECORD_PACKAGE_ERROR.FILE_CHECKSUM_MISMATCH]: 'BAD_USER_INPUT',
  [RECORD_PACKAGE_ERROR.FOREIGN_COMPANY]: 'FORBIDDEN',
  [RECORD_PACKAGE_ERROR.DUPLICATE_RECORD]: 'CONFLICT',
  [RECORD_PACKAGE_ERROR.IMPORT_NOT_AVAILABLE]: 'INTERNAL_SERVER_ERROR',
  [RECORD_PACKAGE_ERROR.IMPORT_NOT_PASSED]: 'CONFLICT',
  [RECORD_PACKAGE_ERROR.NOT_AUTHORIZED]: 'FORBIDDEN',
  [RECORD_PACKAGE_ERROR.PACKAGE_ID_CONFLICT]: 'CONFLICT',
  [RECORD_PACKAGE_ERROR.IMPORT_IN_PROGRESS]: 'CONFLICT',
  // - IMPORT_VERSION_CHANGED 归 CONFLICT：本次确认的批次版本已失效（换包重检已提交新版本），
  //   属当前状态冲突；受控拒绝不暴露新版本的摘要/状态/明细。
  [RECORD_PACKAGE_ERROR.IMPORT_VERSION_CHANGED]: 'CONFLICT',

  // 历史维修记录库（0907.docx 任务二）：型号不存在属目标不存在；非法输入 BAD_USER_INPUT；
  // 不存在/已软删统一 NOT_FOUND；落库失败属系统侧故障
  [REFERENCE_DOCUMENT_ERROR.EQUIPMENT_MODEL_NOT_FOUND]: 'NOT_FOUND',
  [REFERENCE_DOCUMENT_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [REFERENCE_DOCUMENT_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [REFERENCE_DOCUMENT_ERROR.CREATION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REFERENCE_DOCUMENT_ERROR.UPDATE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REFERENCE_DOCUMENT_ERROR.DELETION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [REFERENCE_DOCUMENT_ERROR.UPLOAD_FILE_MISSING]: 'BAD_USER_INPUT',
  [REFERENCE_DOCUMENT_ERROR.UPLOAD_FILE_TOO_LARGE]: 'BAD_USER_INPUT',
  [REFERENCE_DOCUMENT_ERROR.UPLOAD_FILE_TYPE_NOT_ALLOWED]: 'BAD_USER_INPUT',
  [REFERENCE_DOCUMENT_ERROR.CONTENT_SOURCE_EMPTY]: 'BAD_USER_INPUT',
  // 任务 07 管理操作 expected_version 过期：资料已被并发操作推进，重新核对后重试
  [REFERENCE_DOCUMENT_ERROR.VERSION_CONFLICT]: 'CONFLICT',
  // 存储对象缺失/不可读：统一按资源不存在归大类，不泄漏存储侧细节
  [REFERENCE_DOCUMENT_ERROR.FILE_NOT_AVAILABLE]: 'NOT_FOUND',
  // 管理员用户管理相关错误（独立场景码，不复用会让前端误判 Session 失效的 AUTH/JWT 码）：
  // 登录凭据命中数据库唯一索引属业务冲突；三源角色数据不能收敛、以及系统侧读写失败
  // 均属服务端故障，不得误报为输入错误；
  // 管理员目标不存在的统一场景码由 P0-4 写用例引入，映射 NOT_FOUND：
  // lockByIdForUpdate() 原有的 ACCOUNT_NOT_FOUND 与 AUTH 同码值会塌缩为 UNAUTHENTICATED，
  // 违反错误契约，故写目标不存在的场景不得复用它
  [ADMIN_USER_ERROR.TARGET_NOT_FOUND]: 'NOT_FOUND',
  [ADMIN_USER_ERROR.CREDENTIAL_CONFLICT]: 'CONFLICT',
  // CONFLICT 而非 BAD_USER_INPUT：请求的目标状态本身合法；而非 FORBIDDEN：
  // 管理员权限无问题；而非 INTERNAL_SERVER_ERROR：这是明确的当前状态冲突
  [ADMIN_USER_ERROR.STATUS_TRANSITION_NOT_ALLOWED]: 'CONFLICT',
  // 密码重置（P0-6 / R11-2）：目标账号当前双字段状态不允许重置（仅双字段一致的
  // ACTIVE / INACTIVE 普通账号可重置）。CONFLICT 口径与 STATUS_TRANSITION_NOT_ALLOWED 同源
  [ADMIN_USER_ERROR.PASSWORD_RESET_TARGET_STATUS_NOT_ALLOWED]: 'CONFLICT',
  // 默认密码重置（任务 08.4）：部署侧未配置 / 配置值不合策略属服务端配置问题，
  // 不是调用方可修正的输入，也不得映射为 UNAUTHENTICATED 或 FORBIDDEN
  [ADMIN_USER_ERROR.DEFAULT_PASSWORD_NOT_CONFIGURED]: 'INTERNAL_SERVER_ERROR',
  [ADMIN_USER_ERROR.READ_FAILED]: 'INTERNAL_SERVER_ERROR',
  [ADMIN_USER_ERROR.WRITE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [ADMIN_USER_ERROR.ROLE_DATA_INCONSISTENT]: 'INTERNAL_SERVER_ERROR',

  // 当前用户账号设置（自助场景 P2/P3）：双空登录凭据与当前密码不正确均为客户端输入类
  // （BAD_USER_INPUT）且不得塌缩为 UNAUTHENTICATED（当前密码不正确若映射
  // UNAUTHENTICATED 会被前端误判为会话失效并清理 Session）；凭据占用是明确的业务冲突
  // （同 ADMIN_USER_ERROR.CREDENTIAL_CONFLICT 的 CONFLICT 口径）
  [MY_ACCOUNT_ERROR.LOGIN_CREDENTIAL_BOTH_EMPTY]: 'BAD_USER_INPUT',
  [MY_ACCOUNT_ERROR.CREDENTIAL_CONFLICT]: 'CONFLICT',
  [MY_ACCOUNT_ERROR.CURRENT_PASSWORD_MISMATCH]: 'BAD_USER_INPUT',
  // 强制改密提交同值密码属客户端输入类拒绝：映射 UNAUTHENTICATED 会让前端误判会话失效
  [MY_ACCOUNT_ERROR.NEW_PASSWORD_UNCHANGED]: 'BAD_USER_INPUT',
  // 任务 02.2：本人改密提交不被允许的新密码属客户端输入类拒绝；显式登记避免依赖
  // 未命中默认分支，也不得映射 UNAUTHENTICATED
  [MY_ACCOUNT_ERROR.NEW_PASSWORD_NOT_ALLOWED]: 'BAD_USER_INPUT',
  // 缺归属客户补录（任务 02.4）：已归属/关系冲突是明确的当前状态冲突（CONFLICT）；
  // 二选一或名称非法属输入类（BAD_USER_INPUT）
  [MY_ACCOUNT_ERROR.CUSTOMER_COMPANY_ALREADY_BOUND]: 'CONFLICT',
  [MY_ACCOUNT_ERROR.CUSTOMER_COMPANY_MEMBERSHIP_INCONSISTENT]: 'CONFLICT',
  [MY_ACCOUNT_ERROR.CUSTOMER_COMPANY_INPUT_INVALID]: 'BAD_USER_INPUT',

  // 管理员文档数据库聚合读（PR3 只读）：目标不存在/已软删统一 NOT_FOUND；
  // 输入问题（含关键字命中账号超限、非法 ID / 时间范围）显式登记 BAD_USER_INPUT，
  // 避免依赖默认值导致契约漂移。
  [ADMIN_DOCUMENT_DATABASE_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [ADMIN_DOCUMENT_DATABASE_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',

  // 关键操作记录只读查询（任务 10）：入参问题显式登记 BAD_USER_INPUT；
  // 存储事实越出三类白名单属系统侧异常，不得伪装成输入错误。
  [MANAGEMENT_AUDIT_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [MANAGEMENT_AUDIT_ERROR.READ_FAILED]: 'INTERNAL_SERVER_ERROR',
  // 提供方（07／09）调用共享写入方法时的契约违例属于服务端缺陷，不能归咎调用者
  [MANAGEMENT_AUDIT_ERROR.INVALID_WRITE_PARAMS]: 'INTERNAL_SERVER_ERROR',

  // 可信组织上下文（A-PR0 §2.1）：已认证账号的组织成员事实缺失/歧义均属权限类拒绝——
  // 不是会话问题（不得 UNAUTHENTICATED）、不是输入问题（不得 BAD_USER_INPUT）、
  // 也不是资源状态冲突（不用 CONFLICT），统一 FORBIDDEN；
  // details 为空，不向客户端泄露成员关系数量与组织标识
  [ORGANIZATION_ERROR.NO_ACTIVE_MEMBERSHIP]: 'FORBIDDEN',
  [ORGANIZATION_ERROR.AMBIGUOUS_MEMBERSHIP]: 'FORBIDDEN',

  // 管理员公司档案（任务 08.2）：目标不存在 NOT_FOUND；服务端编号冲突 CONFLICT；
  // 系统侧读写失败 INTERNAL_SERVER_ERROR。输入类走 INPUT_NORMALIZE_ERROR（默认
  // BAD_USER_INPUT），权限类走 PERMISSION_ERROR（FORBIDDEN）。
  [ORGANIZATION_MANAGEMENT_ERROR.TARGET_NOT_FOUND]: 'NOT_FOUND',
  [ORGANIZATION_MANAGEMENT_ERROR.CODE_CONFLICT]: 'CONFLICT',
  [ORGANIZATION_MANAGEMENT_ERROR.READ_FAILED]: 'INTERNAL_SERVER_ERROR',
  [ORGANIZATION_MANAGEMENT_ERROR.WRITE_FAILED]: 'INTERNAL_SERVER_ERROR',
  // 同事务开通与提交标识（S2）：标识缺失/非 UUID 属客户端可修正的输入问题
  // BAD_USER_INPUT；同标识改内容、以及账号绑定冲突属明确的当前状态冲突 CONFLICT
  // （前端据此提示「内容已变更」而非误判会话失效或系统故障）
  [ORGANIZATION_MANAGEMENT_ERROR.SUBMISSION_KEY_INVALID]: 'BAD_USER_INPUT',
  [ORGANIZATION_MANAGEMENT_ERROR.SUBMISSION_CONFLICT]: 'CONFLICT',
  [ORGANIZATION_MANAGEMENT_ERROR.ADMIN_BINDING_CONFLICT]: 'CONFLICT',
  // 凭据补发/重置（S3）：目标当前状态不允许或不存在合法绑定，均属当前状态冲突，
  // 前端据此提示「目标状态已变化」，不得误判会话失效或系统故障
  [ORGANIZATION_MANAGEMENT_ERROR.CREDENTIAL_REISSUE_NOT_ALLOWED]: 'CONFLICT',
  [ORGANIZATION_MANAGEMENT_ERROR.ADMIN_BINDING_REQUIRED]: 'CONFLICT',

  // 内容投稿（A-PR0 §2.2/§2.3）：输入类保持 BAD_USER_INPUT；他人/跨组织/不存在
  // 统一 NOT_FOUND（不泄露存在性）；状态不允许编辑属当前状态冲突 CONFLICT
  // （请求动作本身合法、权限无问题）；系统侧读写失败 INTERNAL_SERVER_ERROR
  [CONTENT_SUBMISSION_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [CONTENT_SUBMISSION_ERROR.DRAFT_EMPTY]: 'BAD_USER_INPUT',
  [CONTENT_SUBMISSION_ERROR.EQUIPMENT_MODEL_NOT_FOUND]: 'NOT_FOUND',
  [CONTENT_SUBMISSION_ERROR.NOT_FOUND]: 'NOT_FOUND',
  [CONTENT_SUBMISSION_ERROR.STATE_NOT_EDITABLE]: 'CONFLICT',
  // 附件链路（A-PR0 §4.2）：上传输入类 BAD_USER_INPUT（与历史维修记录上传同口径）；
  // 存储对象缺失按资源不存在归大类，不泄露存储侧细节
  [CONTENT_SUBMISSION_ERROR.UPLOAD_FILE_MISSING]: 'BAD_USER_INPUT',
  [CONTENT_SUBMISSION_ERROR.UPLOAD_FILE_TOO_LARGE]: 'BAD_USER_INPUT',
  [CONTENT_SUBMISSION_ERROR.UPLOAD_FILE_TYPE_NOT_ALLOWED]: 'BAD_USER_INPUT',
  [CONTENT_SUBMISSION_ERROR.FILE_NOT_AVAILABLE]: 'NOT_FOUND',
  [CONTENT_SUBMISSION_ERROR.CREATION_FAILED]: 'INTERNAL_SERVER_ERROR',
  [CONTENT_SUBMISSION_ERROR.UPDATE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [CONTENT_SUBMISSION_ERROR.READ_FAILED]: 'INTERNAL_SERVER_ERROR',

  // 工程师自助注册与组织审核：凭据证明失败与登录失败同口径（UNAUTHENTICATED，
  // 不区分账号不存在与密码错误）；业务状态冲突（含并发第二次决策）CONFLICT；
  // 不存在/他人/跨组织统一 NOT_FOUND 不泄露存在性；输入与组织失效 BAD_USER_INPUT；
  // 系统侧读写失败 INTERNAL_SERVER_ERROR
  [ENGINEER_REGISTRATION_ERROR.INVALID_PARAMS]: 'BAD_USER_INPUT',
  [ENGINEER_REGISTRATION_ERROR.CREDENTIAL_MISMATCH]: 'UNAUTHENTICATED',
  [ENGINEER_REGISTRATION_ERROR.ACCOUNT_NOT_PENDING]: 'CONFLICT',
  [ENGINEER_REGISTRATION_ERROR.PENDING_APPLICATION_EXISTS]: 'CONFLICT',
  [ENGINEER_REGISTRATION_ERROR.APPLICATION_NOT_FOUND]: 'NOT_FOUND',
  [ENGINEER_REGISTRATION_ERROR.RESUBMIT_NOT_ALLOWED]: 'CONFLICT',
  [ENGINEER_REGISTRATION_ERROR.APPLICATION_STATE_CONFLICT]: 'CONFLICT',
  [ENGINEER_REGISTRATION_ERROR.REVIEW_NOT_ALLOWED]: 'CONFLICT',
  [ENGINEER_REGISTRATION_ERROR.WRITE_FAILED]: 'INTERNAL_SERVER_ERROR',
  [ENGINEER_REGISTRATION_ERROR.READ_FAILED]: 'INTERNAL_SERVER_ERROR',

  [CAPABILITY_ERROR.UNAVAILABLE]: 'INTERNAL_SERVER_ERROR',
};

/** 将 DomainError 错误码映射为 GraphQL 错误类别 */
function mapDomainErrorToGqlCode(errorCode: string): string {
  return DOMAIN_ERROR_GQL_CODE_MAP[errorCode] || 'BAD_USER_INPUT';
}

/**
 * 生产环境可外发的结构化 details 投影表（按 DomainError.code 精确登记）。
 *
 * 通用口径仍是「生产不返回 details」：details 可能含包内相对路径、表名等内部事实。
 * 仅当某业务拒绝的 details 是客户端本地化展示所必需、且键名与取值集合都固定时才在
 * 此登记：键名与每个键允许的取值都必须在表内，其余键（如 requestId）与表外取值
 * （未知字段、自由文本、非字符串）一律不外发。
 */
const PRODUCTION_DETAIL_PROJECTION: Record<string, Readonly<Record<string, readonly string[]>>> = {
  // 结单维修事实缺项：只透出缺项键，取值集合与 core 完整性规则同源，供前端本地化
  [REPAIR_REQUEST_ERROR.MAINTENANCE_FACTS_INCOMPLETE]: {
    missingFields: Object.values(MAINTENANCE_FACT_FIELD),
  },
  [MAINTENANCE_REPORT_ERROR.SUBMISSION_VERSION_CONFLICT]: {
    submissionRecovery: ['STALE_VERSION_NO_RECEIPT'],
  },
};

/**
 * 生产环境投影 details：按登记表过滤键与取值，去重保序后拷贝。
 *
 * 无登记、非对象、无合法值时返回 null（整个 details 不外发）。
 */
function projectProductionDetails(
  errorCode: string,
  details: unknown,
): Record<string, unknown> | null {
  const spec = PRODUCTION_DETAIL_PROJECTION[errorCode];
  if (!spec || details === null || typeof details !== 'object' || Array.isArray(details)) {
    return null;
  }
  const source = details as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const [key, allowedValues] of Object.entries(spec)) {
    const value = source[key];
    if (!Array.isArray(value)) continue;
    const filtered: string[] = [];
    for (const item of value) {
      // 未知字符串、非字符串与重复项都不外发；保留原始出现顺序
      if (typeof item === 'string' && allowedValues.includes(item) && !filtered.includes(item)) {
        filtered.push(item);
      }
    }
    if (filtered.length > 0) projected[key] = filtered;
  }
  return Object.keys(projected).length > 0 ? projected : null;
}

/** 从 DomainError 构建 GraphQL 错误对象
 *
 * 生产环境口径：`details` 属结构化细节（可能含包内相对路径、表名等内部事实），
 * 与 HttpException 路径"生产隐藏细节"保持一致 → 生产默认不返回 details；
 * 只有登记在 `PRODUCTION_DETAIL_KEY_ALLOWLIST` 的业务码按白名单键投影后外发。
 * `code`（错误大类）、`errorCode`（受控业务码）与 `errorMessage`（受控文案）保留，
 * 前端据此区分"无权限 / 不存在 / 状态冲突"，不得因环境差异改变错误类别。
 */
function buildGraphQLErrorFromDomainError(
  exception: DomainError,
  host: ArgumentsHost,
  isProdEnv: boolean,
): GraphQLError {
  const detailPayload = isProdEnv
    ? projectProductionDetails(exception.code, exception.details)
    : (exception.details ?? null);

  return new GraphQLError(exception.message, {
    path: getGqlPath(host),
    extensions: {
      code: mapDomainErrorToGqlCode(exception.code),
      errorCode: exception.code,
      errorMessage: exception.message,
      ...(detailPayload ? { details: detailPayload } : {}),
    },
  });
}

@Catch()
export class GqlAllExceptionsFilter extends BaseExceptionFilter {
  constructor(private readonly configService: ConfigService) {
    super();
  }

  override catch(exception: unknown, host: ArgumentsHost) {
    const isProdEnv = this.configService.get<string>('NODE_ENV') === 'production';

    // HTTP（REST）请求：DomainError 按统一 REST 错误体渲染（状态码 + code + message），
    // 其余保持默认处理；防止守卫/REST 端点抛出的业务错误兜底成 500 丢失语义
    if (host.getType() === 'http') {
      if (isDomainError(exception)) {
        const response = host.switchToHttp().getResponse<Response>();
        const status = resolveRestStatus(exception.code);
        response.status(status).json({
          statusCode: status,
          code: exception.code,
          message: exception.message,
        });
        return;
      }

      return super.catch(exception, host);
    }

    // 专门处理 DomainError
    if (isDomainError(exception)) {
      return buildGraphQLErrorFromDomainError(exception, host, isProdEnv);
    }

    if (exception instanceof HttpException) {
      return buildGraphQLErrorFromHttpException(exception, host, isProdEnv);
    }

    return buildGraphQLErrorFromUnknown(exception, host, isProdEnv);
  }
}
