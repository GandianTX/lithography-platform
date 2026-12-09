// src/infrastructure/database/local-entity-sets-metadata.spec.ts
import { DataSource } from 'typeorm';
import {
  ACCOUNT_QUERY_FIXTURE_ENTITIES,
  REPAIR_REQUEST_ORG_READ_FIXTURE_ENTITIES,
} from '../../../test/utils/local-entity-sets';

interface OfflineMetadataBuilder {
  buildMetadatas(): Promise<void>;
}

type EntityClass = new (...args: never[]) => unknown;

/**
 * 用规格实际使用的同一实体集合构建离线元数据。
 *
 * - 输入直接来自 `test/utils/local-entity-sets.ts`，即被测规格 import 的同一常量，
 *   不在回归里额外手动补实体；
 * - 只调用 `buildMetadatas()`，不 `initialize()`、不连接数据库、不启动 Nest；
 * - 本回归只证明实体闭包可装配，不代替真实 Nest 启动与业务测试。
 */
const buildOfflineDataSource = async (entities: readonly EntityClass[]): Promise<DataSource> => {
  const dataSource = new DataSource({
    type: 'mysql',
    host: '127.0.0.1',
    port: 3306,
    username: 'metadata_only',
    password: 'metadata_only',
    database: 'metadata_only',
    entities: [...entities],
    synchronize: false,
  });

  await (dataSource as unknown as OfflineMetadataBuilder).buildMetadatas();
  return dataSource;
};

const expectAllForeignKeysResolvable = (dataSource: DataSource): void => {
  const entityMetadatas = dataSource.entityMetadatas;
  for (const metadata of entityMetadatas) {
    for (const foreignKey of metadata.foreignKeys) {
      expect(entityMetadatas).toContain(foreignKey.referencedEntityMetadata);
    }
  }
};

const referencedTableNamesOf = (dataSource: DataSource, tableName: string): string[] => {
  const metadata = dataSource.entityMetadatas.find((item) => item.tableName === tableName);
  expect(metadata).toBeDefined();
  return (metadata?.foreignKeys ?? []).map(
    (foreignKey) => foreignKey.referencedEntityMetadata.tableName,
  );
};

describe('规格本地实体集合元数据装配（离线，不连接数据库）', () => {
  it('分页/搜索规格集合可解析 UserInfoEntity 的 OrganizationEntity 外键目标', async () => {
    const dataSource = await buildOfflineDataSource(ACCOUNT_QUERY_FIXTURE_ENTITIES);

    expect(dataSource.entityMetadatas.map((item) => item.tableName)).toEqual(
      expect.arrayContaining(['base_user_account', 'base_user_info', 'organization']),
    );
    expectAllForeignKeysResolvable(dataSource);
    expect(referencedTableNamesOf(dataSource, 'base_user_info')).toContain('organization');
  });

  it('维修申请组织范围规格集合可解析 V13 新增外键链目标', async () => {
    const dataSource = await buildOfflineDataSource(REPAIR_REQUEST_ORG_READ_FIXTURE_ENTITIES);

    expectAllForeignKeysResolvable(dataSource);
    expect(referencedTableNamesOf(dataSource, 'repair_request')).toContain('repair_request_intake');
    expect(referencedTableNamesOf(dataSource, 'repair_request_intake')).toContain('stored_file');
  });

  it('维修申请组织范围规格集合必须覆盖 findDetail 首析尝试仓库依赖', async () => {
    const dataSource = await buildOfflineDataSource(REPAIR_REQUEST_ORG_READ_FIXTURE_ENTITIES);

    // RepairRequestQueryService 构造注入 IntakeAnalysisAttemptEntity；集合缺登记时，
    // 实库 findDetail 的客户上下文装配在读取该仓库处抛 EntityMetadataNotFoundError
    // （2026-12-09 S8 实库证据；离线替身不暴露）。此处钉住该实体必须同组登记。
    expect(dataSource.entityMetadatas.map((item) => item.tableName)).toContain(
      'intake_analysis_attempt',
    );
    // IntakeAnalysisAttemptEntity 的两条字符串外键目标都必须同组登记：
    // ai_provider_call_record 仅作元数据闭包所需（该实体自身无外键），业务查询不读取它。
    expect(referencedTableNamesOf(dataSource, 'intake_analysis_attempt')).toEqual(
      expect.arrayContaining(['repair_request_intake', 'ai_provider_call_record']),
    );
    // 既有清单成员不得静默丢失（11 项 + 新增 2 项的完整闭包）。
    expect(dataSource.entityMetadatas.map((item) => item.tableName)).toEqual(
      expect.arrayContaining([
        'repair_request',
        'engineer_response',
        'equipment_model',
        'organization',
        'base_user_account',
        'base_user_info',
        'repair_request_intake',
        'repair_request_diagnostic_step',
        'repair_request_fault_panel',
        'repair_process_entry',
        'stored_file',
      ]),
    );
    expectAllForeignKeysResolvable(dataSource);
  });
});
