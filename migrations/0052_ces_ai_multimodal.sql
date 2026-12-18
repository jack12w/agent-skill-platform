-- 0052 CES AI 多模态扩展：kind 增加 asr；多模态向量按图片输入单独计价；用量表记图片 token
-- 幂等：IF NOT EXISTS / DROP CONSTRAINT IF EXISTS / 不删旧列；旧模型（文本 embedding）price_in_image 默认 0 不受影响。
-- 说明：
--   1) kind 新增 'asr'（语音转文字，按 token 计费：input_price_per_1m / output_price_per_1m）。
--   2) 多模态融合向量（qwen3-vl-embedding）上游 usage 分模态返回 image_tokens / input_tokens，
--      文本输入沿用 input_price_per_1m，图片输入单价存 price_in_image_per_1m。
--   3) 记账明细记 image_tokens 与快照 image_price_snapshot，便于分账与对账；旧记录默认 0。

ALTER TABLE ces_ai_prices DROP CONSTRAINT IF EXISTS ces_ai_prices_kind_check;
ALTER TABLE ces_ai_prices
  ADD CONSTRAINT ces_ai_prices_kind_check CHECK (kind IN ('chat', 'embedding', 'search', 'asr'));

ALTER TABLE ces_ai_prices
  ADD COLUMN IF NOT EXISTS price_in_image_per_1m NUMERIC(12,4) NOT NULL DEFAULT 0;

ALTER TABLE ces_ai_usage
  ADD COLUMN IF NOT EXISTS image_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ces_ai_usage
  ADD COLUMN IF NOT EXISTS image_price_snapshot NUMERIC(12,4) NOT NULL DEFAULT 0;

-- CES 用量表汇总（按模型明细）会读这些列：无索引需要，便于后台直接看
COMMENT ON COLUMN ces_ai_prices.price_in_image_per_1m IS '图片输入单价（元/百万 token，仅多模态向量模型使用）';
COMMENT ON COLUMN ces_ai_usage.image_tokens IS '本次调用消耗的图片输入 token（多模态向量）';
COMMENT ON COLUMN ces_ai_usage.image_price_snapshot IS '调用当时的图片输入单价快照';

-- 记账幂等：记录队列（Bull）重试投递时按 request_id 去重（ON CONFLICT DO NOTHING）。
-- 旧行 request_id 均为 randomUUID，天然唯一；空串不参与索引避免误伤。
CREATE UNIQUE INDEX IF NOT EXISTS uq_ces_ai_usage_request_id
  ON ces_ai_usage (request_id) WHERE request_id <> '';
