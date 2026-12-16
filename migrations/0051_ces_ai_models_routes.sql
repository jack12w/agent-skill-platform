-- 0051 CES AI 模型路由化：三类模型 + 自定义接口 URL + 主备路由 + 搜索按次计费
-- 幂等：ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS / ON CONFLICT DO NOTHING
-- 说明：0049/0050 已上线；本迁移只做增量扩展，不删旧列，保证回滚与旧代码兼容。

-- 1) 模型表扩展：类型支持 search，新增协议、默认标记、按次单价
ALTER TABLE ces_ai_prices DROP CONSTRAINT IF EXISTS ces_ai_prices_kind_check;
ALTER TABLE ces_ai_prices
  ADD CONSTRAINT ces_ai_prices_kind_check CHECK (kind IN ('chat', 'embedding', 'search'));
ALTER TABLE ces_ai_prices ADD COLUMN IF NOT EXISTS protocol TEXT NOT NULL DEFAULT 'openai';
ALTER TABLE ces_ai_prices ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ces_ai_prices ADD COLUMN IF NOT EXISTS price_per_call NUMERIC(12,4) NOT NULL DEFAULT 0;
ALTER TABLE ces_ai_prices ALTER COLUMN provider SET DEFAULT 'custom';

-- 同一类型最多一个默认模型
CREATE UNIQUE INDEX IF NOT EXISTS uq_ces_ai_prices_default_kind
  ON ces_ai_prices (kind) WHERE is_default = true;

-- 旧种子模型设默认（仅在尚无默认时）
UPDATE ces_ai_prices SET is_default = true
 WHERE kind = 'chat' AND model = 'deepseek-flash'
   AND NOT EXISTS (SELECT 1 FROM ces_ai_prices WHERE kind = 'chat' AND is_default = true);
UPDATE ces_ai_prices SET is_default = true
 WHERE kind = 'embedding' AND model = 'text-embedding-v3'
   AND NOT EXISTS (SELECT 1 FROM ces_ai_prices WHERE kind = 'embedding' AND is_default = true);

-- 2) 接口路由表：一个模型多条路由，priority=0 主接口，1..N 备用接口
CREATE TABLE IF NOT EXISTS ces_ai_routes (
  id                BIGSERIAL PRIMARY KEY,
  model             TEXT NOT NULL REFERENCES ces_ai_prices(model) ON DELETE CASCADE,
  priority          INTEGER NOT NULL DEFAULT 0 CHECK (priority >= 0),
  endpoint_url      TEXT NOT NULL,
  read_endpoint_url TEXT NULL,
  upstream_model    TEXT NULL,
  api_key_enc       TEXT NULL,
  auth_type         TEXT NOT NULL DEFAULT 'bearer'
                    CHECK (auth_type IN ('bearer', 'x-api-key', 'body', 'none')),
  extra_headers     JSONB NOT NULL DEFAULT '{}'::jsonb,
  timeout_sec       INTEGER NOT NULL DEFAULT 60 CHECK (timeout_sec BETWEEN 1 AND 170),
  enabled           BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (model, priority)
);

CREATE INDEX IF NOT EXISTS idx_ces_ai_routes_model_priority
  ON ces_ai_routes (model, priority);

-- 3) 用量表扩展：按次计费字段
ALTER TABLE ces_ai_usage ADD COLUMN IF NOT EXISTS billing_unit TEXT NOT NULL DEFAULT 'token';
ALTER TABLE ces_ai_usage DROP CONSTRAINT IF EXISTS ces_ai_usage_billing_unit_check;
ALTER TABLE ces_ai_usage
  ADD CONSTRAINT ces_ai_usage_billing_unit_check CHECK (billing_unit IN ('token', 'call'));
ALTER TABLE ces_ai_usage ADD COLUMN IF NOT EXISTS calls INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ces_ai_usage ADD COLUMN IF NOT EXISTS call_price_snapshot NUMERIC(12,4) NOT NULL DEFAULT 0;
ALTER TABLE ces_ai_usage ADD COLUMN IF NOT EXISTS route_id BIGINT NULL;

-- 4) 旧模型补主路由（仅当该模型还没有任何路由）：Key 留空时网关回退旧 env 通道密钥
INSERT INTO ces_ai_routes (model, priority, endpoint_url, upstream_model, auth_type, enabled)
SELECT p.model,
       0,
       CASE p.provider
         WHEN 'deepseek' THEN 'https://api.deepseek.com'
         WHEN 'dashscope' THEN 'https://dashscope.aliyuncs.com/compatible-mode/v1'
         ELSE ''
       END,
       p.upstream_model,
       'bearer',
       true
  FROM ces_ai_prices p
 WHERE NOT EXISTS (SELECT 1 FROM ces_ai_routes r WHERE r.model = p.model)
   AND p.kind IN ('chat', 'embedding');
