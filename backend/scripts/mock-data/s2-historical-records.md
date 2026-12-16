# 独立历史维修补录

默认只适用于获准新建的本机隔离环境。已有演示库必须选用下面单独登记的模式。与 `s1-minimal`、`s2-catalog`、`s2-repair` 及旧 `verify-s2-report.ts` 独立。先用受支持的隔离准备流程提供目录、既有四位测试工程师和启用机型；本工具不初始化结构、不创建账号、不运行 Seed、不创建或总结客户工单。

## 首次验收矩阵

| 归属（账号）         | D1：可续填、无原件    | D2：可续填、带一份合成原件 | F1：已提交、带一份冻结合成原件 |
| -------------------- | --------------------- | -------------------------- | ------------------------------ |
| 星辰 `mock_xc_eng01` | HIS-XC-E1-D1 定位偏移 | HIS-XC-E1-D2 平台回零      | HIS-XC-E1-F1 标尺读数          |
| 星辰 `mock_xc_eng02` | HIS-XC-E2-D1 冷却流量 | HIS-XC-E2-D2 腔体温漂      | HIS-XC-E2-F1 换热复测          |
| 远光 `mock_yg_eng01` | HIS-YG-E1-D1 光源衰减 | HIS-YG-E1-D2 曝光均匀性    | HIS-YG-E1-F1 照度复测          |
| 远光 `mock_yg_eng02` | HIS-YG-E2-D1 真空波动 | HIS-YG-E2-D2 载台振动      | HIS-YG-E2-F1 密封复测          |

每份原件名为小写场景键加 `.txt`，MIME 为 `text/plain`；源内容、字节数、SHA-256 由 `historicalScenes` 明确给出。使用现有启用的 `MOCK-LX-210/320`，不录真实设备资料，不造 AI 评价。

本人从「维护需求 → 历史补录 → 草稿/正式」逐项读回（`myMaintenanceRecordList` 按 DRAFT/FORMAL 分页，再用 `myMaintenanceReport` 查 ID）。草稿状态 DRAFT、`canEdit=true`、不生成资料；成品 SUBMITTED、`canEdit=false`、一个冻结版本和一份正式资料。同公司另一工程师不能在本人列表/详情读到作者报告，能在资料库读取正式成品及冻结原件；跨公司不能读报告、正式资料及原件。另由 S2 操作者走实际编辑页保存一个草稿、通过正式入口提交另一个，再跑本工具检查无覆盖、无补造。

## 隔离验收模式：获授权后才准备和执行

- 使用新的 `lithography_hist_<标识>_test` 库和一次性专用 MySQL、API、Redis，全部绑定 IPv4 回环。不得使用已跑旧包的环境。MySQL 独立只读账号可查看目标表与本实例连接列表（需可读其他会话）；API 使用本实例唯一专用 `hist_api_<标识>` 账号。API 需以实际仓库 `backend/src/bootstraps/api/main.ts` 绝对路径启动，环境由进程继承，不能把配置仅留在进程内部加载的文件。只启动本流程需要的隔离服务；不改服务器。
- 固定私有根：`~/.local/state/lithography/mock-historical-records`。在 `targets/<database>--<uuid>/` 保留 `target.json`、`probe.cnf`、`engineers.json`（仅测试账户口令）和 `originals/`。目录 0700、文件 0600，拒绝符号链接。登记字段：`database`、小写 `serverUuid`、`apiPort`、`dbPort`、`redisPort`、`apiPid`、`apiStart`（Linux /proc/PID/stat 的第 22 字段，字符串）、`apiDbUser` 和 `cryptoSha256`（对该环境正式配置的 `JSON.stringify([FIELD_ENCRYPTION_KEY, FIELD_ENCRYPTION_IV])` 做 SHA-256，仅在私有登记中相互核对）。设置 `DB_TIMEZONE=+08:00`、`TZ=Asia/Shanghai`、`DB_SYNCHRONIZE=false` 和专用 `REFERENCE_DOCUMENT_STORAGE_DIR`。配置、哈希、口令和令牌不进 Git 或输出。
- 独立、一次性登记：确认新库和实例实际 UUID，结构初始化完成、四位工程师没有历史补录记录，保留这一步的脱敏证据；再在固定 `journal/<database>--<uuid>/` 独占创建 `enrollment.json`，内容只含实际 `database`、小写 `serverUuid`、`version: "mock-historical-records-v1"`。实际执行不自动创建/认领日志或目录。换路径、版本变化、恢复数据库、日志遗失或保留 `.running` 都不是重新登记许可。
- 工具核对实际启动代次、监听、进程 TCP 连接、专用账号的 MySQL 会话和独立 `DATABASE()/@@server_uuid`。每次发送请求前重新采样，检测库名不符、连接增减、身份不符或无法判明时停止。不得用配置/健康检查放宽门禁；验收期间不得替换运行中的 API 或转接端口，有对应进程和网络权限才能执行。应用层取样不等于内核网络隔离，S2 的专用实例、端口和进程隔离仍是必要前提。
- 授权后，从 `backend` 执行（不传口令；仅本机一次性隔离目标）：

```bash
./node_modules/.bin/ts-node -r tsconfig-paths/register scripts/mock-data/run-mock-historical-records.ts \
  --database="$HIST_DATABASE" --uuid="$HIST_SERVER_UUID" --confirm=APPLY-MOCK-HISTORICAL-RECORDS
```

如果创建或上传只留下预约，不再次发送。正式提交只有保留原请求标识及同载荷，才能按正式确认入口处理，不换键、不重新上传。独立探针看见非登记记录、缺少登记 ID、错作者／公司、原件漂移等异常时停止；不按标题认领。已核验的草稿如果由本人编辑或提交，报告变化，不复原、不补足“每人两草稿”的首装配额。

S2 报告按四位真实登录、本人逐条读回、同公司与跨公司权限、实际下载哈希、独立版本和资料计数、重跑和负例分列。离线替身不证明实库或浏览器行为。

## 已有演示库模式：授权、登记和只读预检

只在已核实为非生产并有单独授权的演示环境使用。原工具的隔离参数和日志不变；不要用 demo 模式绕过隔离约束。演示模式不开户、不重建库、不迁移、不重跑工单包。允许已有公司、机型、工单和经正式业务关系确认的工单总结原件。四位参与账号下未登记的历史补录或来源不明的报告原件，一律停下人工对账；不按标题猜测，也不认领用户资料。

1. 在运行 API 的 Linux 主机、同一用户和网络命名空间操作。要求 API 实际进程的继承环境为明确的 development 或 test，Node 直接以本 checkout 构建出的 API 入口绝对路径启动（dist/src/bootstraps/api/main.js 或 dist/bootstraps/api/main.js）。凡 production、未确认环境、代理／容器转发无法证明进程、非 IPv4 回环监听或无法匹配实际参数及 MySQL 连接的部署均拒绝。不得为放行擅自改环境标签、换入口或重启服务。目标库名须为安全的非生产 SQL 标识符；不仅依赖库名，也依赖非生产证明和独立登记。使用实际 API 专用非 root MySQL 账号，以及与它不同的非 root、只读探针账号，探针需可看见 API 会话；授权者另核查探针没有写权限。
2. 固定私有根和目标配置沿用隔离模式。演示的 target.json 另外要求 mode=demo、随机 UUID enrollmentId、规范回环 apiOrigin、现有原件目录的绝对真实路径 originals 和固定目录 journal。原件目录属于 API 运行用户且不可被组或其他用户写，拒绝符号链接及运行中目录替换；不会创建或更改其权限。日志固定于该私有根的 demo-journal/<database>--<uuid>/，与隔离模式分开。
3. 独立只读核对 12 个场景、原件、现有预约与回执。只有清楚确认首次准备，且四位账号范围没有未登记历史补录／不明原件时，获授权的操作者才可独占登记。演示日志的 enrollment.json 在隔离原字段之外，必须含 mode=demo，以及与 target.json 同值的 enrollmentId、apiOrigin、originals。保留 0700 目录和 0600 文件，把持久日志连同备份目标身份一起保管；不备份口令到业务包，不提交私有配置。库改名、换 UUID、恢复、位置改变、任何日志或回执丢失、存在运行锁时，停止，另行对账；不重新登记以绕过。已完成的预约只补未执行项，确认不明的上传或创建不能重发；正式提交沿用同一个请求键和载荷。
4. 先观察已经运行的 API 有可验证的 MySQL 会话，再从 backend 运行。预检不登录、不写预约、不发送 API 请求、不写库，只读取运行状态、独立探针和原日志。它不是后续写入许可；实际执行在固定日志独占锁下复核，并在 API 请求前重新比对身份和真实会话。禁止并发部署、恢复、更换底层配置或另一个未受同一日志锁控制的装载器；应用层取样不能替代运维隔离。

   ./node_modules/.bin/ts-node -r tsconfig-paths/register scripts/mock-data/run-mock-historical-records.ts \
   --mode=demo --database="$HIST_DATABASE" --uuid="$HIST_SERVER_UUID" \
   --api="$HIST_API_ORIGIN" --originals="$HIST_ORIGINALS" --journal="$HIST_JOURNAL" --preflight

只有在新一轮写入授权、数据库与原件独立备份和预检通过后，才可把最后一个参数替换为 --confirm=APPLY-MOCK-HISTORICAL-DEMO。预检不保证四账号能登录和下载，这些须由授权的隔离副本及最终目标各自实测。
