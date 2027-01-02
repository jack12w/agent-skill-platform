-- 0056 CES 设备硬件指纹（变更单 CR-20270103-P1）
--
-- 背景：设备授权原来只校验 token + 客户端随机 device_id，复制状态文件到另一台机器可过。
-- 本迁移只新增 CES 专属表与一条配置种子，**不改任何插件表**（plugin_devices / plugin_auth_requests
-- 及其它插件侧表一行不动），回滚只需 DROP 两张新表 + 删除配置 key。
--
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS / ON CONFLICT DO NOTHING。
-- 部署顺序：先执行本文件，再部署新代码（新代码会查这两张表与 platform_settings 的 key）。

-- ── 1. 指纹基线与状态：一行 = 一个设备行（plugin_devices.id）────────────────────
-- 主键用 device_row_id（plugin_devices.id）而不是 device_id：
--   唯一键是 (user_id, plugin_id, device_id)，同机多账号各有独立行，按 device_id 会串号；
--   且令牌轮换 / 吊销后重新激活都复用同一行（id 不变），基线不会因重新激活丢失（同 0055 口径）。
CREATE TABLE IF NOT EXISTS ces_device_fp (
  device_row_id         uuid PRIMARY KEY REFERENCES plugin_devices(id) ON DELETE CASCADE,
  algo                  text NOT NULL DEFAULT 'ces-fp-v1',
  -- 基线四项哈希 { board, disk, cpu, install }，每项 64 位小写 sha256 hex，采集失败为 ""
  signals               jsonb NOT NULL DEFAULT '{}'::jsonb,
  bound_at              timestamptz NOT NULL DEFAULT now(),
  -- 基线最近一次变化（吸收漂移 / 换绑）时间
  baseline_updated_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at          timestamptz,
  last_score            integer,
  -- 上次评估时该设备行的 plugin_devices.token_issued_at：
  --   令牌签发时间变大 = 用户已在网页重新激活（可走换绑/恢复流程），不变 = 普通心跳（不匹配即挂起）
  last_token_issued_at  timestamptz,
  mismatch_count        integer NOT NULL DEFAULT 0,
  -- 非空 = 已挂起（该设备行所有 CES 接口拒绝，直到账号本人重新激活并通过换绑/恢复）
  suspended_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- 挂起中的设备行需要运营/客服按行排查（按 device_row_id 查已由主键覆盖）
CREATE INDEX IF NOT EXISTS idx_ces_device_fp_suspended
  ON ces_device_fp (suspended_at) WHERE suspended_at IS NOT NULL;

-- ── 2. 事件流水：绑定 / 换绑（额度账本）/ 吸收 / 不匹配 / 挂起 / 恢复 / 额度重置 ──
-- 换机额度不存可变计数列：直接按 (user_id, plugin_id) 统计滚动窗口内的 rebind 事件数，
-- 天然真滚动、无漂移；运营重置额度 = 写一条 quota_reset 事件（统计下界取最近一条）。
CREATE TABLE IF NOT EXISTS ces_device_fp_event (
  id             bigserial PRIMARY KEY,
  user_id        uuid NOT NULL,
  plugin_id      uuid NOT NULL,
  subscription_id uuid,
  -- quota_reset 是账号级事件（不针对具体设备行），其余事件必有值
  device_row_id  uuid,
  event_type     text NOT NULL,   -- bind | rebind | resume | drift_absorbed | mismatch | suspended | quota_reset
  score          integer,
  detail         jsonb,
  actor          text NOT NULL DEFAULT 'system',  -- system | admin
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- 额度统计与账号维度查询
CREATE INDEX IF NOT EXISTS idx_ces_fp_event_quota
  ON ces_device_fp_event (user_id, plugin_id, event_type, created_at);
-- 设备维度事件流水（客服排查 / 账号页最近不匹配）
CREATE INDEX IF NOT EXISTS idx_ces_fp_event_device
  ON ces_device_fp_event (device_row_id, created_at);

-- ── 3. 配置种子（platform_settings 已存在，0010 建表；不新建配置表）──────────────
-- 上线默认 off（不解析、不比对、不拦、不写事件，回执 device_fp.status="disabled"）；
-- 观测期切 observe → 客户端铺开后切 enforce。
INSERT INTO platform_settings (key, value) VALUES (
  'ces_device_fp',
  '{"mode":"off","threshold":60,"weights":{"board":50,"disk":20,"cpu":10,"install":20},"rebind_limit":5,"window_months":12,"min_signals":2}'::jsonb
)
ON CONFLICT (key) DO NOTHING;
