-- 0053 CES AI 钱包（平台侧余额权威源）
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS；只新建两张表，不改任何旧表，
-- 不动插件/订阅/支付/退款相关结构（旁路模块 ces_*，可整体回滚）。
-- 部署顺序：先执行本迁移，再部署新代码（Nest synchronize=false，不会自动建表）。
--
-- 设计口径（2026-12-20 定稿，见 docs/design 或代码 ces-wallet.service.ts）：
--   1) 钱包按 user_id（平台账号）归属，一个账号一个钱包，多设备共享；与 ces_ai_usage.user_id 同维度。
--   2) 金额单位元、NUMERIC(14,4)，允许负数（并发调用/人工冲正可能扣穿，不加 balance >= 0 约束）。
--   3) 流水只追加，不改不删；金额带符号：正=入账，负=扣减。
--      幂等键统一为 (source, source_ref) 唯一：
--        grant   + init:<user_id>       首次建钱包赠送 10 元（与 CES 本地初始 10 元对齐）
--        manual  + 前端幂等键             管理员手动加/减余额（不走任何支付通道）
--        usage   + ces_ai_usage.request_id 网关扣费（与用量行同事务写入）
--        payment + out_trade_no          预留：未来 CES 扫码支付回调
--        refund  + out_refund_no         预留：未来退款
--      source 不加 CHECK 约束（新增类型只改代码常量，避免将来 ALTER TABLE）。
--   4) 累计充值/累计消耗不冗余存列，由流水 SUM 派生（避免未来新增 payment/refund 后口径漂移）。
--   5) seq 为钱包单调递增版本号：每次入账 +1，心跳 ai.wallet_seq 下发，供 CES 判断是否有新到账。
--   6) metadata JSONB 承接未来扩展字段（模型/渠道/交易号等），当前结构不因支付接入而 ALTER。

CREATE TABLE IF NOT EXISTS ces_ai_wallet (
  user_id     UUID PRIMARY KEY,
  balance     NUMERIC(14,4) NOT NULL DEFAULT 0,
  seq         BIGINT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ces_ai_wallet_ledger (
  id                BIGSERIAL PRIMARY KEY,
  user_id           UUID NOT NULL,
  source            TEXT NOT NULL,
  source_ref        TEXT NOT NULL,
  amount            NUMERIC(14,4) NOT NULL,
  balance_after     NUMERIC(14,4) NOT NULL DEFAULT 0,
  note              TEXT NULL,
  operator_user_id  UUID NULL,
  device_id         TEXT NULL,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 幂等键：同一个 source 下 source_ref 唯一（未来 payment/refund 复用同一套）
CREATE UNIQUE INDEX IF NOT EXISTS uq_ces_ai_wallet_ledger_source_ref
  ON ces_ai_wallet_ledger (source, source_ref);
CREATE INDEX IF NOT EXISTS idx_ces_ai_wallet_ledger_user_created
  ON ces_ai_wallet_ledger (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ces_ai_wallet_ledger_created
  ON ces_ai_wallet_ledger (created_at DESC);

COMMENT ON COLUMN ces_ai_wallet.seq IS '入账版本号：每次成功入账 +1；心跳下发 ai.wallet_seq';
COMMENT ON COLUMN ces_ai_wallet_ledger.source IS 'grant / manual / usage / payment / refund（代码常量，不加 CHECK）';
COMMENT ON COLUMN ces_ai_wallet_ledger.source_ref IS '幂等引用：init:<user_id> / 幂等键 / request_id / out_trade_no / out_refund_no';
COMMENT ON COLUMN ces_ai_wallet_ledger.amount IS '带符号金额（元）：正=入账，负=扣减';
COMMENT ON COLUMN ces_ai_wallet_ledger.metadata IS '扩展字段 JSON：模型/渠道/交易号等，预留支付升级';
