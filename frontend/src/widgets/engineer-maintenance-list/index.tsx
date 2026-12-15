// src/widgets/engineer-maintenance-list/index.tsx

import { useEffect, useMemo, useRef, useState } from 'react';
import type { TableColumnsType } from 'antd';
import { Button, Pagination, Select, Table } from 'antd';
import { Link, useNavigate } from 'react-router';

import { MAINTENANCE_RECORDS_PATH, reportStatusLabelKey } from '@/features/maintenance-report';
import { buildPublishedDocumentPath, isDraftRecordStatus } from '@/features/my-records';
import {
  ENGINEER_REPAIR_REQUEST_DETAIL_PATH,
  type EquipmentModelOption,
  fetchEquipmentModels,
  onEngineerRepairListsInvalidated,
  WorkOrderProgressCell,
} from '@/features/repair-request';

import { isGraphQLIngressError } from '@/shared/graphql';
import { useI18n } from '@/shared/i18n';
import { usePageEntryState, usePageViewMemory } from '@/shared/navigation';
import { EmptyState } from '@/shared/ui/empty-state';
import { ErrorState } from '@/shared/ui/error-state';
import { FilterBar } from '@/shared/ui/filter-bar';
import { formatDateTimeText } from '@/shared/ui/format-date-time';
import { LoadingState } from '@/shared/ui/loading-state';
import { StatusPill } from '@/shared/ui/status-pill';
import { TableContainer } from '@/shared/ui/table-container';
import { ToolbarSearchField } from '@/shared/ui/toolbar-controls';

import {
  availableStatus,
  loadMaintenancePage,
  type MaintenanceRow,
  MaintenanceSnapshotError,
  MIXED_SOURCE_LIMIT,
  PAGE_SIZE,
  type Query,
  sliceMaintenanceSnapshot,
  type Source,
  type Status,
  statusSource,
} from './load-maintenance-page';

const sources = ['ALL', 'REQUEST', 'SUPPLEMENT'] as const;
const orderStatuses = ['AVAILABLE', 'MINE', 'TAKEN_BY_OTHER'] as const;
const reportStatuses = ['DRAFT', 'FORMAL'] as const;
const rowKey = ({ kind, record }: MaintenanceRow) => `${kind}:${record.id}`;
type Page = Awaited<ReturnType<typeof loadMaintenancePage>>;
type MixedSnapshot = { key: string; stamp: number; data: Page };
type Load = { query: Query; stamp: number } & ({ data: Page } | { error: unknown });

export function EngineerMaintenanceList({
  initialSource,
  initialStatus,
  engineerName,
}: {
  initialSource: Source;
  initialStatus: Status;
  engineerName: string;
}) {
  const { t } = useI18n();
  const entryState = usePageEntryState();
  const navigate = useNavigate();
  const { snapshot, save } = usePageViewMemory<Query>('engineer-maintenance-list');
  const [query, setQuery] = useState<Query>(
    () =>
      snapshot ?? {
        source: initialSource,
        status: initialStatus,
        keyword: '',
        modelId: null,
        page: 1,
      },
  );
  const [keyword, setKeyword] = useState(query.keyword);
  const [stamp, setStamp] = useState(0);
  const [load, setLoad] = useState<Load>();
  const mixedSnapshot = useRef<MixedSnapshot>(undefined);
  const [models, setModels] = useState<EquipmentModelOption[]>();
  const [modelError, setModelError] = useState(false);

  const effectiveSource = query.source !== 'ALL' ? query.source : statusSource(query.status);
  const showModels = effectiveSource === 'REQUEST';
  const mixedKey =
    effectiveSource === 'ALL' ? JSON.stringify([query.keyword, query.modelId]) : null;
  const refresh = () => {
    setQuery((current) => (current.page === 1 ? current : { ...current, page: 1 }));
    setStamp((n) => n + 1);
  };

  useEffect(() => save(query), [query, save]);
  useEffect(
    () =>
      onEngineerRepairListsInvalidated(() => {
        setQuery((current) =>
          current.source === 'ALL' && current.status === 'ALL' && current.page !== 1
            ? { ...current, page: 1 }
            : current,
        );
        setStamp((n) => n + 1);
      }),
    [],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const value = keyword.trim();
      setQuery((current) =>
        current.keyword === value ? current : { ...current, keyword: value, page: 1 },
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);
  useEffect(() => {
    if (!showModels) return;
    let cancelled = false;
    void fetchEquipmentModels().then(
      (data) => {
        if (!cancelled) {
          setModels(data);
          setModelError(false);
        }
      },
      () => {
        if (!cancelled) setModelError(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [showModels, stamp]);

  useEffect(() => {
    let cancelled = false;
    if (
      mixedKey === null ||
      mixedSnapshot.current?.key !== mixedKey ||
      mixedSnapshot.current.stamp !== stamp
    ) {
      mixedSnapshot.current = undefined;
    }
    const result = mixedSnapshot.current
      ? Promise.resolve(mixedSnapshot.current.data)
      : loadMaintenancePage(query);
    void result.then(
      (data) => {
        if (cancelled) return;
        if (mixedKey !== null) mixedSnapshot.current = { key: mixedKey, stamp, data };
        const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
        if (query.page > lastPage) {
          setQuery((current) => (current === query ? { ...query, page: lastPage } : current));
        } else {
          setLoad({
            query,
            stamp,
            data: mixedKey === null ? data : sliceMaintenanceSnapshot(data, query.page),
          });
        }
      },
      (error: unknown) => {
        if (!cancelled) setLoad({ query, stamp, error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mixedKey, query, stamp]);

  const state = load?.query === query && load.stamp === stamp ? load : undefined;
  const statuses: Status[] = [
    'ALL',
    ...(query.source === 'SUPPLEMENT' ? [] : orderStatuses),
    ...(query.source === 'REQUEST' ? [] : reportStatuses),
  ];
  const columns = useMemo<TableColumnsType<MaintenanceRow>>(
    () => [
      {
        title: t('maintenanceList.item'),
        key: 'title',
        width: 212,
        render: (_value, row) => {
          const path =
            row.kind === 'REQUEST'
              ? ENGINEER_REPAIR_REQUEST_DETAIL_PATH + row.record.id
              : `${MAINTENANCE_RECORDS_PATH}/${row.record.id}`;
          const title =
            row.kind === 'REQUEST'
              ? row.record.requestNo
              : (row.record.title ?? t('maintenanceReport.source.HISTORICAL_CASE'));
          const time = row.kind === 'REQUEST' ? row.record.createdAt : row.record.updatedAt;
          return (
            <div className="flex min-w-0 flex-col gap-1">
              <Link
                className="wrap-break-word font-semibold text-primary text-xs"
                state={entryState}
                to={path}
              >
                {title}
              </Link>
              <span className="text-text-tertiary text-xs">{formatDateTimeText(time)}</span>
            </div>
          );
        },
      },
      {
        title: t('maintenanceList.source'),
        key: 'source',
        width: 180,
        render: (_value, row) => (
          <div className="flex min-w-0 flex-col gap-1">
            <strong className="wrap-break-word text-xs">
              {row.kind === 'REQUEST'
                ? t('maintenanceList.requestBy', { name: row.record.customerNickname })
                : t('maintenanceList.supplementBy', { name: engineerName })}
            </strong>
            <span className="wrap-break-word text-text-secondary text-xs">
              {row.kind === 'REQUEST'
                ? (row.record.customerCompanyName ?? t('maintenanceList.request'))
                : t('maintenanceList.supplement')}
            </span>
          </div>
        ),
      },
      {
        title: t('repairList.col.equipment'),
        key: 'equipment',
        width: 165,
        render: (_value, row) =>
          row.kind === 'REQUEST' ? (
            <div className="flex min-w-0 flex-col gap-1">
              <strong className="wrap-break-word text-xs">
                {row.record.equipmentModel.modelName}
                {t('p07.common.parenPair', { value: row.record.equipmentModel.modelCode })}
              </strong>
              <span className="wrap-break-word text-text-secondary text-xs">
                {row.record.errorCode}
              </span>
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-1">
              <strong className="wrap-break-word text-xs">
                {row.record.equipmentModelLabel ?? '—'}
              </strong>
              {row.record.maintenanceDate && (
                <span className="text-text-secondary text-xs">{row.record.maintenanceDate}</span>
              )}
            </div>
          ),
      },
      {
        title: t('maintenanceList.state'),
        key: 'state',
        width: 275,
        render: (_value, row) =>
          row.kind === 'REQUEST' ? (
            <WorkOrderProgressCell record={row.record} />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={isDraftRecordStatus(row.record.status) ? 'warn' : 'ok'}>
                {t(reportStatusLabelKey(row.record.status))}
              </StatusPill>
            </div>
          ),
      },
      {
        title: t('myRecords.column.actions'),
        key: 'actions',
        align: 'right',
        width: 160,
        render: (_value, row) => {
          if (row.kind !== 'SUPPLEMENT' || row.record.publishedDocumentId == null) return null;
          const path = buildPublishedDocumentPath(row.record.publishedDocumentId);
          return (
            <Button size="small" onClick={() => void navigate(path, { state: entryState })}>
              {t('maintenanceList.savedDocument')}
            </Button>
          );
        },
      },
    ],
    [t, entryState, engineerName, navigate],
  );

  return (
    <TableContainer
      title={t('maintenanceList.title')}
      extra={
        <Button
          type="primary"
          onClick={() => void navigate(`${MAINTENANCE_RECORDS_PATH}/new`, { state: entryState })}
        >
          {t('workspace.engineer.newSupplement')}
        </Button>
      }
    >
      <div className="flex min-w-0 flex-col gap-4">
        <FilterBar>
          <Select<Source>
            aria-label={t('maintenanceList.source')}
            prefix={<span aria-hidden>{t('maintenanceList.source')}:</span>}
            onChange={(source) =>
              setQuery((current) => ({
                ...current,
                source,
                status: availableStatus(source, current.status),
                modelId: source === 'REQUEST' ? current.modelId : null,
                page: 1,
              }))
            }
            options={sources.map((value) => ({
              value,
              label:
                value === 'ALL'
                  ? t('repairList.scope.ALL')
                  : value === 'REQUEST'
                    ? t('maintenanceList.request')
                    : t('maintenanceList.supplement'),
            }))}
            style={{ minWidth: 145 }}
            value={query.source}
          />
          <Select<Status>
            aria-label={t('maintenanceList.state')}
            prefix={<span aria-hidden>{t('maintenanceList.state')}:</span>}
            onChange={(status) =>
              setQuery((current) => ({
                ...current,
                status,
                page: 1,
                modelId:
                  current.source === 'REQUEST' || statusSource(status) === 'REQUEST'
                    ? current.modelId
                    : null,
              }))
            }
            options={statuses.map((value) => ({
              value,
              label:
                value === 'DRAFT'
                  ? t('maintenanceReport.status.DRAFT')
                  : value === 'FORMAL'
                    ? t('maintenanceList.formalFilter')
                    : t(`repairList.scope.${value}`),
            }))}
            style={{ minWidth: 165 }}
            value={query.status}
          />
          <div className="flex min-w-0 flex-1 max-sm:basis-full">
            <ToolbarSearchField
              clearLabel={t('repairList.searchClear')}
              onChange={setKeyword}
              placeholder={
                effectiveSource === 'REQUEST'
                  ? t('repairList.searchPlaceholder')
                  : effectiveSource === 'SUPPLEMENT'
                    ? t('maintenanceList.searchReport')
                    : t('maintenanceList.search')
              }
              value={keyword}
            />
          </div>
          {showModels && (
            <Select<number>
              allowClear
              aria-label={t('repairList.filterByModel')}
              disabled={!models || modelError}
              loading={!models && !modelError}
              onChange={(value) =>
                setQuery((current) => ({ ...current, page: 1, modelId: value ?? null }))
              }
              options={models?.map(({ id, modelName, modelCode }) => ({
                value: id,
                label: `${modelName}（${modelCode}）`,
              }))}
              placeholder={t(
                modelError ? 'repairList.modelUnavailable' : 'repairList.filterByModel',
              )}
              style={{ minWidth: 170 }}
              value={query.modelId ?? undefined}
            />
          )}
        </FilterBar>
        {showModels && modelError && (
          <ErrorState
            title={t('common.modelsLoadFailed')}
            action={<Button onClick={() => setStamp((n) => n + 1)}>{t('common.retry')}</Button>}
          />
        )}
        {state === undefined ? (
          <LoadingState label={t('repairList.loading')} />
        ) : 'error' in state ? (
          <ErrorState
            title={
              state.error instanceof MaintenanceSnapshotError
                ? state.error.reason === 'LIMIT'
                  ? t('maintenanceList.snapshotLimit', { count: MIXED_SOURCE_LIMIT })
                  : t('maintenanceList.snapshotChanged')
                : isGraphQLIngressError(state.error)
                  ? state.error.userMessage
                  : t('maintenanceList.loadFailed')
            }
            action={
              !(
                state.error instanceof MaintenanceSnapshotError && state.error.reason === 'LIMIT'
              ) &&
              (mixedKey === null ? (
                <Button onClick={() => setStamp((n) => n + 1)}>{t('common.retry')}</Button>
              ) : (
                <Button onClick={refresh}>{t('maintenanceList.refresh')}</Button>
              ))
            }
          />
        ) : state.data.total === 0 ? (
          <EmptyState title={t('maintenanceList.empty')} />
        ) : (
          <>
            <Table<MaintenanceRow>
              columns={columns}
              dataSource={state.data.items}
              pagination={false}
              rowKey={rowKey}
              scroll={{ x: 992 }}
              tableLayout="fixed"
            />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-text-secondary text-xs">
                {t('repairList.total', { count: state.data.total })}
              </span>
              <Pagination
                current={query.page}
                pageSize={PAGE_SIZE}
                total={state.data.total}
                showSizeChanger={false}
                onChange={(page) => setQuery((current) => ({ ...current, page }))}
              />
            </div>
          </>
        )}
      </div>
    </TableContainer>
  );
}
