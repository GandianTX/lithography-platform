# 下一包：工单总结、历史维修记录和版本原件

基线：453f7d10，S2-C 新基线实库 API 验收通过。完整性前置是已验收
的 s2-catalog、s2-repair 和合格源工单；下列仅为实施矩阵，不是验收回执。
用单独获准的可重建工作副本产生状态，保留 S2-C 已结单与重跑证据。

| 场景键 | 角色和来源 | 建议的正式入口 | 可核对结果 |
| --- | --- | --- | --- |
| SUM-XC-READY | mock_xc_eng02，MOCK-RR-S2-XC-03 | 工单总结候选/核对查询 | 已闭单且具备必要维修事实；不预先生成草稿或正式资料 |
| SUM-XC-DRAFT | mock_xc_eng02，独立工作副本的同一源工单 | createMaintenanceReportDraft(WORK_ORDER_SUMMARY)，再按本人待编辑入口读回 | 可继续核对；同公司其他工程师不可写，不能把草稿当正式资料 |
| SUM-YG-FORMAL | mock_yg_eng02，MOCK-RR-S2-YG-03 | 读取来源快照及指纹，再用 submitMaintenanceReport | 冻结版本、生成正式资料并读回；同一请求键重试不增版本 |
| HIS-XC-DRAFT | mock_xc_eng01，无工单来源 | createMaintenanceReportDraft(HISTORICAL_CASE)；同一作者读回 | 历史维修工作稿只向作者开放，不补造审批 |
| HIS-YG-FORMAL | mock_yg_eng01，无工单来源 | 正常暂存上传，绑定并正式提交历史报告 | 原件和冻结版本关联；下载校验 MIME、字节及 SHA-256 |
| HIS-RETURNED | 独立副本、具备权限的实际操作者 | 当前公开维修报告入口未找到退回操作 | 先标记覆盖缺口；投稿退回不是维修报告退回，不手写状态或审计 |
| SUM-WRONG-ACTOR | 同公司非接单工程师及跨公司工程师 | 同一来源的真实接口负例 | 拒绝后无草稿、版本、资料和附件增量 |

- 以实际使用的 resolver 调用链为准：正式入口走
  SubmitMaintenanceReportFormalUsecase。不得用仓库中另有待审语义的
  旧 Usecase，或直接插入 SUBMITTED、reference_document、附件版本及审计行代替。
- 初始包先覆盖无 AI 来源的合法总结。有 AI 评价的场景等 AI 包提供经读回
  证实的真实会话，再补；不伪造 AI 结果、提交回执或“待确认”成功记录。
- 同一来源版本变化/同请求键异内容拒绝。未知提交结果用原请求键和原来源
  指纹查正式确认入口，不换键碰运气；额外真实失败注入留作隔离验证。
- 历史稿不按标题盲目接管；锚定作者、公司、稳定场景键及已核验内容；
  原件用真实合成文件，通过正式绑定与冻结官方路径。原件缺失、哈希或
  绑定异主均失败关闭。
- 测试未执行前不得标为通过。下一步：离线固化命令合同和稳定键，再在
  独立工作副本验证真实 API、原件和 Word/PDF，不改生产逻辑，不碰旧验收库。

## 执行契约与证据

- S2-D 使用独立的验收驱动 `verify-s2-report.ts`，不注册到启动流程，不使用 SQL 写业务事实。只接受回环 43084 和专用库 `lithography_s2d_report_test`（MySQL 33310，建议 Redis 36390）。
- 新隔离库准备好后，登记精确的 API PID 与 UUID；只读 MySQL 探针允许查询专用实例自己的连接列表。驱动先匹配真实 API socket 与 MySQL 会话、目标库和 UUID，再读取两个工程师及已闭单源工单。不允许拿 S2-C 环境当 S2-D 目标。
- 在真正授权的隔离现场，用私有 `verified-target.json` 记录 `database`、`serverUuid`、`apiOrigin`、`dbPort` 和 `apiPid`；同根目录隔离保存 `probe.cnf`、`fixture.secret`、`api.env`，另建 `journal/lithography_s2d_report_test`（0700）。内容不进 Git、不打印凭据。
- 执行需要显式 `--confirm=S2D-REPORT-ACCEPTANCE`。历史原件上传使用只追加的专用日志：传输中断而缺回执时停止，不创建第二件替代原件。正式提交响应不明时仅确认同一个请求键。
- 验收证据至少要有正式回执、实际 API 报告与资料读回、原件下载 SHA、独立 SQL 查到的版本关联，以及解析 Word 正文和 PDF 文本后的标识。离线传输替身结果不得视为实库通过。
