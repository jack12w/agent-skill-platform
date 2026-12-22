-- 0054 CES AI 重排模型：kind 枚举增加 rerank
-- 幂等：DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT；不改旧列、不删数据、可重复执行。
-- 说明：
--   1) 仅放宽 ces_ai_prices.kind 约束，允许后台创建 kind='rerank' 的重排模型（qwen3-vl-rerank 等）。
--   2) 不种子模型/路由：上游为工作空间级地址 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/...，
--      WorkspaceId 与 API Key 只能由管理员在 /hub/ces-ai 后台填写（provider=custom 不走 env 回退）。
--   3) ces_ai_usage 的 kind 无 CHECK、billing_unit 已允许 token、image_tokens 列已存在 → 无需改表。
-- 部署顺序：先执行本迁移，再部署新代码。

ALTER TABLE ces_ai_prices DROP CONSTRAINT IF EXISTS ces_ai_prices_kind_check;
ALTER TABLE ces_ai_prices
  ADD CONSTRAINT ces_ai_prices_kind_check
  CHECK (kind IN ('chat', 'embedding', 'search', 'asr', 'rerank'));
