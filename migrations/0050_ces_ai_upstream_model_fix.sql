-- 0050 CES AI 模型种子修复：补齐 deepseek-flash 的真实上游模型名
-- 背景：0049 初版 seed 的 upstream_model 为 NULL（原样发上游），但 deepseek-flash 不是
-- DeepSeek 官方模型 ID（现行为 deepseek-v4-flash / deepseek-v4-pro），真实调用会 404。
-- 幂等：只修「仍为 NULL」的行，不覆盖管理员在后台手动改过的值；可重复执行。
-- 若全新部署，直接执行 0049（已内置修复后的 seed）即可，本迁移为兜底/已部署库修复。

UPDATE ces_ai_prices
   SET upstream_model = 'deepseek-v4-flash', updated_at = now()
 WHERE model = 'deepseek-flash'
   AND upstream_model IS NULL;

UPDATE ces_ai_prices
   SET upstream_model = 'text-embedding-v3', updated_at = now()
 WHERE model = 'text-embedding-v3'
   AND upstream_model IS NULL;
