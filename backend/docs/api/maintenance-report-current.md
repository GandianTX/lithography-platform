<!-- docs/api/maintenance-report-current.md -->

# 维修报告：无草稿工单总结首提确认

正常首提继续调用 submitMaintenanceReport。若结果未确认，只能使用原工单 ID、原来源指纹、原 AI 评价和原 submissionRequestId 调用 confirmWorkOrderSummarySubmission；不接受 reportId、expectedVersionNo 或报告原件。

- 已冻结：返回原 reportId、versionId 与正式资料 ID，即使当前来源内容已变化。
- 没有回执且原指纹仍有效：按同一请求完成提交，无需更换标识。
- 没有回执且原指纹已失效：在工单写锁内持久封存原标识，事务成功提交后返回 retired: true、submission: null，以及原 submissionRequestId。来源后来恢复成旧内容也不能再用该标识写入。
- 权限、超时、事务失败或普通业务错误不是上述确认结果。客户端必须保留原请求；只消费与本地原标识一致的确认结果。封存后重新读来源并要求本人重新核对再提交。

部署先应用增量迁移 1775503600000。封存键只在原工单行保存，不参与业务指纹、报告内容或对外数据投影；在支持旧请求重放期间不得清除已封存标识。

## 无草稿历史报告带暂存原件的首提

传原请求调用 confirmHistoricalReportSubmission。按原提交标识先核对同一内容的正式回执。只有同账号、同公司、同上传上下文的未绑定维修报告原件在锁内确认是不可再绑定的 FAILED 状态，且不存在该提交回执时，才返回 retired: true。普通附件拒绝、缺行、事务失败和超时不得解除待确认。暂存清理保留 FAILED 行；正常重传会生成新的文件标识。

## 已有草稿

同一确认入口接受原 reportId 与 expectedVersionNo。先锁报告并核对作者、组织、来源和原回执；已有原回执优先。报告版本已推进时，沿用已有的失效裁决；版本尚未变化时：
- 历史报告仅在原暂存替换件永久不可绑定时解锁；不会改动当前原件或已填写内容。
- 工单总结在同一工单锁内比较原指纹，持久封存失效标识。内容恢复成旧值后，旧标识仍不能写入。

## 本人资料的排序版本

`myMaintenanceRecordList` 可选 `withOrderingVersion: true`，在原作者、公司及筛选范围内返回 `orderingVersion` 与 `total`。排序版本覆盖匹配记录的 ID 与更新时间；版本和当前批次使用同一一致读事务。混合列表继续读取下一批时须比较版本，变化即提示刷新；此字段不是授权凭证，也不冻结与排序无关的字段。未启用时保持原读取行为。
