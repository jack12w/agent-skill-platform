-- 0055 CES 设备心跳序号（防重放 / 服务器时间锚）
-- 幂等：CREATE TABLE IF NOT EXISTS；可重复执行。
-- 说明：
--   1) 独立于插件表 plugin_devices（CES 模块只读复用插件判定，不改插件表结构）；
--      主键 device_row_id = plugin_devices.id，而不是 device_id：
--      唯一键是 (user_id, plugin_id, device_id)，同一台机器多账号各有独立行，按 device_id 会串号；
--      且 token 轮换 / 吊销后重新授权都复用同一行（id 不变），序号不会重置。
--   2) 仅设备校验成功（device/check valid:true）时自增；失败回执不递增。
--   3) 部署顺序：先执行本迁移，再部署新代码。
CREATE TABLE IF NOT EXISTS ces_device_heartbeat (
  device_row_id     uuid PRIMARY KEY REFERENCES plugin_devices(id) ON DELETE CASCADE,
  heartbeat_seq     bigint NOT NULL DEFAULT 0,
  last_heartbeat_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
