# v2 隔离验收证据

真实 Chromium → 本机业务 GraphQL API → Redis 队列/Worker → 固定 HTTP 替身 → MySQL 保存 → Chromium。数据全部为合成；未调用计费模型、未使用线上数据库、未包含认证头或密钥。每种宽度四轮：查件、三步排查、故障定位、未实测只回答。重开原会话验证四轮仍在、三条 AI 判断标识在且动画不重播。

- 桌面 1440 × 900，手机 390 × 844；使用浏览器减少动态效果以捕捉动画终态。
- [请求和回复样本](wire.jsonl) 共八组，包含实际 requestId、请求 stage 及回包。按顺序每四组对应一个视口。
- [固定 HTTP 替身](../../../../frontend/e2e/fixtures/ai-autonomous-v2-provider.mjs)；[浏览器验收](../../../../frontend/e2e/fixtures/ai-autonomous-v2-browser.mjs)。使用仅监听本机的独立测试库、Redis 和 API/Worker；开启 v2 与动画开关，RAG 指向 HTTP 替身（38933），项目 API 位于 38931，前端代理在 38932。浏览器脚本要求单独提供种子密码和证据目录。
- 替身只能证明传输、校验、持久化和播放；真实模型的自然语言选路与正式切换不在本次证据内。

### PR #69 复审回归

- [桌面 1440×900](desktop-reopened-pending.png) / [手机 390×844](mobile-reopened-pending.png)：生成中重开后，固定服务返回合法故障动画及同部件静态 WARNING。页面收到 HIGHLIGHT，历史回答显示「AI 判断」，不播放动画。
- Worker 单测在回答及检查点提交后、外层结算前模拟中断；重入沿用同一回答和已提交的判断，不二次调用模型或插入回答。
