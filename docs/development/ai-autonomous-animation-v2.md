# AI 自主动画协议 v2
<!-- 留存 v1：#68 与既有协议说明仍适用于 schemaVersion 1。 -->

## 契约与上线

`POST /v1/diagnose` 与服务端 Bearer 鉴权不变。业务默认 v1；AI 服务先支持双版本，再把业务 API 的 `AI_CONVERSATION_PROTOCOL_VERSION` 设为 `2`。动态播放沿用工程师动画开关。缺省动画上下文表示本轮关闭；启用时只发目录版本，不生成或发送 observation。入队即冻结信封，显式重试沿用同一快照、版本和 requestId；不自动重发或降级。v1 现有证据撤回约束继续生效。

其他技术字段、12 条历史限制、账号和工单权限不变。v2 只允许工作台和掩模板手臂；检查码限 HOME_RETURN、TRAVEL、POSITION_FEEDBACK。查件无步骤、isFault 为 null；排查 1–3 个 NORMAL，isFault 为 false；故障定位 1–3 步且至少一个 FAULT，isFault 为 true。检查码不可重复，步骤只有 checkCode/outcome/label，label 为 1–120 UTF-16 码元，不接受 UNKNOWN。stage 必须为 1–10 或 null，必须与请求上下文相同；静态图的数字阶段不能冲突。普通建议、信息不足或不支持的场景允许 animation 为 null。

顶层版本及请求 ID 必须匹配；正文必填且不超过 12,000 UTF-16 码元。非法动画不影响合法正文，也不能借静态 WARNING 亮红。v2 动画表达 AI 判断，不是实测结果；不写工单结论，不改账户或业务记录。保存正文沿用现有消息表；验证后的 v2 动画写入现有工作流输出 JSON，历史只显示语义，不自动重放。

## 完整请求及回复示例

```json
{
  "schemaVersion": 2,
  "requestId": "b40be792-0f53-4d0d-8cc4-000000000003",
  "sceneId": "LITHO_WORKFLOW_V1",
  "question": "掩模板手臂行程反复卡住，帮我定位一下异常。",
  "history": [],
  "context": { "mode": "WORK_ORDER", "equipmentModelCode": null, "stage": 2, "fault": null },
  "animationContext": { "catalogVersion": "LITHO_PARTS_V1" }
}
```

```json
{
  "schemaVersion": 2,
  "requestId": "b40be792-0f53-4d0d-8cc4-000000000003",
  "content": {
    "text": "根据描述，AI 推测掩模板手臂的行程环节存在异常，尚不能确认零件损坏。",
    "visualization": null,
    "animation": {
      "version": 2,
      "kind": "FAULT_LOCATE",
      "partId": "reticle_arm",
      "stage": 2,
      "isFault": true,
      "steps": [{ "checkCode": "TRAVEL", "outcome": "FAULT", "label": "行程异常" }]
    }
  }
}
```

## 验收和回退

隔离环境用固定 HTTP 回包，从网页经业务 API、Worker、诊断接口及持久化回到页面，另跑 v1 证据回归。模型对自然语言的选路质量由 AI 方单独验证，不能用本地固定回包代替。上线不更改数据库基线，不开启 observation 注入。双版本验证后方可配置切换；回退时先让新轮次使用 v1，保留可读取两版快照的 Worker 处理已入队的 v2 请求。
