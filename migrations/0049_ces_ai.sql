-- 0049 CES 业务中台：AI 网关 token 计费表
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS + seed ON CONFLICT DO NOTHING
-- 无破坏性变更：只新建两张表，不改任何现有表、不动插件/订阅/支付/权益相关结构。
-- 部署顺序：先执行本迁移，再部署新代码（Nest synchronize=false，不会自动建表）。
--
-- 设计口径（docs/design/在线激活与心跳_授权方案_V4_2026-12-16.md）：
--   1) 纯 token 计量 + 单价表，不做积分/钱包/余额/扣减流水。
--   2) 单价在「调用当时」快照进 ces_ai_usage（input_price_snapshot / output_price_snapshot），
--      改价只影响之后的新调用，不回改历史账单。
--   3) 价格表由平台后台（/hub/ces-ai）增/改/停/删；上游 key 只放平台 env，CES 本地不配 key。
--   4) ces_ai_usage 只插入不更新：成功与失败（status='error'）都记一行，失败行 cost_cny=0。

CREATE TABLE IF NOT EXISTS ces_ai_prices (
  model                 TEXT PRIMARY KEY,                         -- 对外模型名（调用方传的 model）
  kind                  TEXT NOT NULL CHECK (kind IN ('chat', 'embedding')),
  provider              TEXT NOT NULL DEFAULT 'deepseek',         -- 上游通道：deepseek / dashscope，env 键前缀 LLM_UPSTREAM_<PROVIDER>_BASE/_KEY
  upstream_model        TEXT NULL,                                -- 实际发给上游的模型名；NULL = 同 model
  input_price_per_1m    NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (input_price_per_1m >= 0),   -- 元 / 百万 token
  output_price_per_1m   NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (output_price_per_1m >= 0), -- 元 / 百万 token
  enabled               BOOLEAN NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 初始定价：文本模型 输入 ¥2.5 / 输出 ¥10 每百万 token（2026-12-16 确认）；
-- embedding 暂按成本价 ¥0.5 / 输出 0（后台可改）。已存在则不覆盖（重复跑迁移不重置后台改过的价）。
-- 注意 upstream_model 必须是上游真实模型 ID：
--   deepseek 现行模型为 deepseek-v4-flash / deepseek-v4-pro（deepseek-chat/reasoner 已于 2026-07-24 弃用）；
--   对外模型名 deepseek-flash 只是展示/计费档位名，上游必须映射到真实 ID，否则上游 404。
--   百炼(compatible-mode) 的 embedding 模型名即 text-embedding-v3，可原样透传。
-- 后台 /hub/ces-ai 添加/编辑模型时可点「从上游拉取模型列表」直接选（DeepSeek 支持 GET /models）。
INSERT INTO ces_ai_prices (model, kind, provider, upstream_model, input_price_per_1m, output_price_per_1m)
VALUES
  ('deepseek-flash', 'chat', 'deepseek', 'deepseek-v4-flash', 2.5, 10.0),
  ('text-embedding-v3', 'embedding', 'dashscope', 'text-embedding-v3', 0.5, 0)
ON CONFLICT (model) DO NOTHING;

CREATE TABLE IF NOT EXISTS ces_ai_usage (
  id                     BIGSERIAL PRIMARY KEY,
  user_id                UUID NOT NULL,                           -- 平台账号（设备归属人）
  device_id              TEXT NOT NULL DEFAULT '',
  kind                   TEXT NOT NULL,                           -- chat / embedding
  model                  TEXT NOT NULL,
  prompt_tokens          INTEGER NOT NULL DEFAULT 0,
  cache_hit_tokens       INTEGER NOT NULL DEFAULT 0,              -- 上游返回的缓存命中输入 token（仅记录，不单独定价）
  completion_tokens      INTEGER NOT NULL DEFAULT 0,
  total_tokens           INTEGER NOT NULL DEFAULT 0,
  input_price_snapshot   NUMERIC(12,4) NOT NULL DEFAULT 0,
  output_price_snapshot  NUMERIC(12,4) NOT NULL DEFAULT 0,
  cost_cny               NUMERIC(12,4) NOT NULL DEFAULT 0,
  status                 TEXT NOT NULL DEFAULT 'ok',              -- ok / error
  error_code             TEXT NULL,
  request_id             TEXT NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ces_ai_usage_user_created
  ON ces_ai_usage (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ces_ai_usage_device_created
  ON ces_ai_usage (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ces_ai_usage_created
  ON ces_ai_usage (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ces_ai_usage_model_created
  ON ces_ai_usage (model, created_at DESC);
