// src/features/reference-document/ui/reference-document-list.tsx

import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Empty, Pagination, Select, Skeleton } from 'antd';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { type MessageKey, useI18n } from '@/shared/i18n';
import { usePageEntryState, usePageViewMemory } from '@/shared/navigation';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { ToolbarButton, ToolbarSearchField } from '@/shared/ui/toolbar-controls';

import { useReferenceDocumentList } from '../application/use-reference-document-list';
import { useReferenceEquipmentModels } from '../application/use-reference-equipment-models';
import type { ReferenceDocumentListFilter } from '../infrastructure/reference-document.types';
import { REFERENCE_DOCUMENT_TYPE_LABELS } from '../infrastructure/reference-document.types';

import { buildReferenceDocumentDetailPath } from './reference-document-paths';

/** 标题搜索防抖间隔（ms） */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * 历史维修记录列表面板（2026-11-27 更名，原「参考资料列表」）。
 *
 * - 标题搜索防抖；类型下拉与型号下拉筛选（型号选项走后端 equipmentModels）；
 * - 加载中 / 空列表 / 加载失败（含重试）/ 分页交互齐全；
 * - 空态区分筛选结果为空（total = 0）与当前页为空（保留分页器可回页，不形成死路）；
 * - 点击列表项进入详情路由；
 * - 两个变体共用同一份状态机与表格/分页结构，只切换**局部作用域类名前缀**：
 *   `knowledge-base` 变体供 /admin/document-database 消费（PR3 R7）：kb-card 外壳 +
 *   主搜索 + 筛选展开区 + 紧凑表格与卡底分页，新增入口由页面右上主操作区承担；
 *   默认变体供独立 /reference-documents 页消费（PR5 S3-1；评审修复轮 P1-1 补结构、
 *   复检轮 O1 去卡头；PR5 R2 筛选区默认收起）：保留通用 AntD Card 外壳但**不渲染卡头**
 *   （列表标题由页面 PageHeader 承载），卡内「工具区—筛选区（展开时）—表格—卡底分页」
 *   连续贴合，几何对齐知识库表格；且不挂任何 `.kb-*` 壳类，故整页 kb modifier 探针
 *   （PR3 回归）在该页恒为 0。
 *
 * 两个变体均**不渲染新增入口**（PR5 S3-2）：管理员新增属页面级主操作，由页面页头动作区
 * 承担；本组件不读取 Session、不判定角色，工程师与管理员的 DOM 差异只由页面层产生。
 */
type ReferenceDocumentListProps = {
  variant?: 'default' | 'knowledge-base';
  organizationId?: number;
};

export function ReferenceDocumentList({
  variant = 'default',
  organizationId,
}: ReferenceDocumentListProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const entryState = usePageEntryState(
    useLocation().pathname === '/engineer/repair-requests' ? '#history-library' : undefined,
  );
  const { snapshot, save } = usePageViewMemory<{
    searchText: string;
    keyword: string;
    documentType?: string;
    equipmentModelId?: number;
    page: number;
  }>(`reference-list:${organizationId ?? 'default'}`);
  const [initial] = useState(snapshot);
  const [searchText, setSearchText] = useState(initial?.searchText ?? '');
  const [debouncedKeyword, setDebouncedKeyword] = useState(initial?.keyword ?? '');
  const [documentType, setDocumentType] = useState<string | undefined>(initial?.documentType);
  const [equipmentModelId, setEquipmentModelId] = useState<number | undefined>(
    initial?.equipmentModelId,
  );
  const [filterOpen, setFilterOpen] = useState(false);
  const models = useReferenceEquipmentModels();

  // 标题搜索防抖：输入即时回显，防抖后才触发列表重载
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(searchText);
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [searchText]);

  const filter = useMemo<ReferenceDocumentListFilter | undefined>(() => {
    const titleKeyword = debouncedKeyword.trim();
    const nextFilter: ReferenceDocumentListFilter = {};

    if (titleKeyword) {
      nextFilter.titleKeyword = titleKeyword;
    }

    if (documentType) {
      nextFilter.documentType = documentType;
    }

    if (equipmentModelId !== undefined) {
      nextFilter.equipmentModelId = equipmentModelId;
    }

    return Object.keys(nextFilter).length > 0 ? nextFilter : undefined;
  }, [debouncedKeyword, documentType, equipmentModelId]);

  const { state, goToPage, reload } = useReferenceDocumentList(
    filter,
    10,
    organizationId,
    initial?.page,
  );
  useEffect(() => {
    if (state.status === 'ready')
      save({
        searchText,
        keyword: debouncedKeyword,
        documentType,
        equipmentModelId,
        page: state.page,
      });
  }, [state, save, searchText, debouncedKeyword, documentType, equipmentModelId]);

  const hasActiveFilter =
    debouncedKeyword.trim().length > 0 ||
    documentType !== undefined ||
    equipmentModelId !== undefined;

  const resetFilters = () => {
    setSearchText('');
    setDocumentType(undefined);
    setEquipmentModelId(undefined);
  };

  const isKnowledgeBase = variant === 'knowledge-base';
  const documentTypeLabel = (value: string) => {
    const label = t(`referenceDocuments.documentType.${value}` as MessageKey);
    return label?.startsWith('referenceDocuments.') ? value : (label ?? value);
  };
  const sourceKindLabel = (value: string) => {
    const label = t(`referenceDocuments.sourceKind.${value}` as MessageKey);
    return label?.startsWith('referenceDocuments.') ? value : (label ?? value);
  };

  /** 局部作用域类前缀：知识库变体沿用 PR3 的 kb-*；独立资料页使用 reference-library-*。 */
  const scope = isKnowledgeBase ? 'kb' : 'reference-library';

  /**
   * 真实汇总条取值（PR5 整页视觉计划 S3）：三项全部来自本组件已取得的现有状态源，
   * 不新增第二次请求、不固定演示数字、不引入原型演示字段：
   * - 历史维修记录：列表状态机的 `state.total`（loading/failed 显示对应状态，不伪造数字）；
   * - 支持类型：后端契约枚举 `REFERENCE_DOCUMENT_TYPE_LABELS` 的真实类型集合；
   * - 适用型号：`useReferenceEquipmentModels()` 的真实型号数量（loading/failed 明确显示）。
   */
  const referenceTotalText =
    state.status === 'ready'
      ? t('referenceDocuments.total', { count: state.total })
      : state.status === 'loading'
        ? t('referenceDocuments.loading')
        : t('referenceDocuments.loadFailed');
  const documentTypesText = Object.keys(REFERENCE_DOCUMENT_TYPE_LABELS)
    .map(documentTypeLabel)
    .join(' · ');
  const equipmentModelsText =
    models.state.status === 'ready'
      ? t('referenceDocuments.models', { count: models.state.models.length })
      : models.state.status === 'loading'
        ? t('referenceDocuments.loading')
        : t('referenceDocuments.loadFailed');
  /** 两个变体同构：筛选区默认收起（不渲染、占 0px），由工具区「筛选」按钮展开（PR5 R2）。
   *  收起不清值：`filterOpen` 只控制渲染，不参与 filter 计算。 */
  const filtersExpanded = filterOpen;

  /** 各状态的卡内边距：知识库变体落 `kb-card-state`，独立资料页落 `reference-library-card-state`
   * （两者同几何 1rem），使四态与工具区 / 表格处于同一张卡内的连续结构。 */
  const inCardState = (node: ReactNode) => <div className={`${scope}-card-state`}>{node}</div>;

  const listBody = (
    <>
      <div className={`${scope}-toolbar`}>
        <ToolbarSearchField
          className={`${scope}-search`}
          clearClassName={`${scope}-search-clear`}
          clearLabel={t('referenceDocuments.search.clear')}
          onChange={setSearchText}
          placeholder={t('referenceDocuments.search.placeholder')}
          value={searchText}
        />
        <ToolbarButton
          active={hasActiveFilter}
          activeClassName={`${scope}-toolbar-button--active`}
          aria-expanded={filterOpen}
          className={`${scope}-toolbar-button`}
          onClick={() => setFilterOpen((previous) => !previous)}
        >
          {t('referenceDocuments.filter.button')}
        </ToolbarButton>
      </div>

      {filtersExpanded ? (
        <div className={`${scope}-filter-panel`}>
          <Select
            allowClear
            placeholder={t('referenceDocuments.filter.documentType')}
            style={{ width: 160 }}
            value={documentType}
            onChange={(value) => setDocumentType(value)}
            options={Object.keys(REFERENCE_DOCUMENT_TYPE_LABELS).map((value) => ({
              label: documentTypeLabel(value),
              value,
            }))}
          />
          <Select
            allowClear
            loading={models.state.status === 'loading'}
            placeholder={t('referenceDocuments.filter.equipmentModel')}
            style={{ width: 240 }}
            value={equipmentModelId}
            onChange={(value) => setEquipmentModelId(value)}
            options={
              models.state.status === 'ready'
                ? models.state.models.map((model) => ({
                    label: `${model.modelName}（${model.modelCode}）`,
                    value: model.id,
                  }))
                : []
            }
          />
          {hasActiveFilter ? (
            <ToolbarButton className={`${scope}-toolbar-button`} onClick={resetFilters}>
              {t('referenceDocuments.filter.reset')}
            </ToolbarButton>
          ) : null}
        </div>
      ) : null}

      {models.state.status === 'failed'
        ? inCardState(
            <Alert
              action={
                <Button onClick={models.reload} size="small">
                  {t('referenceDocuments.retry')}
                </Button>
              }
              title={models.state.message}
              showIcon
              type="error"
            />,
          )
        : null}

      {state.status === 'loading' ? inCardState(<Skeleton active paragraph={{ rows: 6 }} />) : null}

      {state.status === 'failed'
        ? inCardState(
            <Alert
              action={
                <Button onClick={reload} size="small">
                  {t('referenceDocuments.retry')}
                </Button>
              }
              title={state.message}
              showIcon
              type="error"
            />,
          )
        : null}

      {state.status === 'ready' && state.total === 0
        ? inCardState(
            <Empty
              description={
                hasActiveFilter
                  ? t('referenceDocuments.empty.filtered')
                  : t('referenceDocuments.empty')
              }
            />,
          )
        : null}

      {state.status === 'ready' && state.total > 0 ? (
        <>
          {state.items.length > 0 ? (
            <div className={`${scope}-table-scope reference-grouped-list`}>
              {state.items.map((item) => {
                const openDetail = () =>
                  navigate(buildReferenceDocumentDetailPath(item.id), { state: entryState });

                return (
                  <div
                    className="reference-grouped-item"
                    key={item.id}
                    onClick={openDetail}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        openDetail();
                      }
                    }}
                    role="button"
                    tabIndex={0}
                  >
                    <div className="reference-grouped-field reference-grouped-title-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.title')}
                      </span>
                      <span className="reference-grouped-title" title={item.title}>
                        {item.title}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.documentType')}
                      </span>
                      <span className="reference-grouped-value">
                        {documentTypeLabel(item.documentType)}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.source')}
                      </span>
                      <span className="reference-grouped-value">
                        {sourceKindLabel(item.sourceKind)}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.version')}
                      </span>
                      <span className="reference-grouped-value">
                        {item.effectiveRevisionNo > 0
                          ? `v${item.effectiveRevisionNo}`
                          : t('referenceDocuments.grouped.originalVersion')}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.equipmentModel')}
                      </span>
                      <span className="reference-grouped-value">
                        {item.equipmentModelId === null
                          ? t('referenceDocuments.grouped.general')
                          : item.equipmentModelName}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.description')}
                      </span>
                      <span className="reference-grouped-value" title={item.description ?? '—'}>
                        {item.description ?? '—'}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.originalFilename')}
                      </span>
                      <span
                        className="reference-grouped-value"
                        title={item.originalFilename ?? t('referenceDocuments.grouped.plainText')}
                      >
                        {item.originalFilename ?? t('referenceDocuments.grouped.plainText')}
                      </span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.creator')}
                      </span>
                      <span className="reference-grouped-value">{item.creatorNickname}</span>
                    </div>
                    <div className="reference-grouped-field">
                      <span className="reference-grouped-label">
                        {t('referenceDocuments.grouped.createdAt')}
                      </span>
                      <span className="reference-grouped-value">
                        {formatDateTimeText(item.createdAt)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            inCardState(<Empty description={t('referenceDocuments.currentPageEmpty')} />)
          )}
          <div className={`${scope}-card-footer`}>
            <span>{t('referenceDocuments.total', { count: state.total })}</span>
            <Pagination
              current={state.page}
              onChange={goToPage}
              pageSize={state.pageSize}
              showSizeChanger={false}
              size="small"
              total={state.total}
            />
          </div>
        </>
      ) : null}
    </>
  );

  if (isKnowledgeBase) {
    return <div className="kb-card">{listBody}</div>;
  }

  // 默认变体（独立 /reference-documents 页，PR5 整页视觉计划 S3-1）：在列表卡之上渲染
  // 真实汇总条（三项取值见上方注释）。knowledge-base 内嵌变体不重复渲染本汇总条
  //（知识库页有自己的四分区汇总条）。
  return (
    <>
      <div className="reference-library-summary">
        <div className="reference-library-summary-cell">
          <div className="reference-library-summary-label">
            {t('referenceDocuments.summary.records')}
          </div>
          <div className="reference-library-summary-value">{referenceTotalText}</div>
        </div>
        <div className="reference-library-summary-cell">
          <div className="reference-library-summary-label">
            {t('referenceDocuments.summary.types')}
          </div>
          <div className="reference-library-summary-value">{documentTypesText}</div>
        </div>
        <div className="reference-library-summary-cell">
          <div className="reference-library-summary-label">
            {t('referenceDocuments.summary.models')}
          </div>
          <div className="reference-library-summary-value">{equipmentModelsText}</div>
        </div>
      </div>
      <div className="reference-library-card">
        {/* 不渲染卡头：原型 .kb-card 内只有「工具区—表格—卡底」三段，列表标题由页面 PageHeader 承载
            （PR5 S3 复检轮 O1）。AntD Card 在无 title/extra 时不会生成 .ant-card-head。 */}
        <Card>
          <div className="reference-library-list-body">{listBody}</div>
        </Card>
      </div>
    </>
  );
}
