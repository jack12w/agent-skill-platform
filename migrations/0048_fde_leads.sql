-- 0048 AI FDE 预约线索表
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS，可重复执行。
-- 无破坏性变更：只新增表，不改任何现有表、不动 orders / 团队订阅墙相关结构。
-- 部署顺序：先在数据库执行本迁移，再部署新代码。
--
-- 设计口径：
--   1) 本表只承载「预约诊断 + 跟进」，不参与任何订单/支付/权益判定 ——
--      服务类订单走对公合同，不进 orders（避免污染 0047 团队订阅门禁）。
--   2) user_id 可空：表单允许匿名提交（未登录访客也能留线索），登录用户自动回填。
--   3) status 与 invalid_reason 分离：无效线索必须留原因，用于反推哪段文案/渠道来的假线索多。
--   4) course_progress 存提交时前端记录的课程完成情况（jsonb，如 {"c1":100,"c2":0}），
--      用于判断「学完 4 课还是不行」这个转化出口的真实转化率。

CREATE TABLE IF NOT EXISTS fde_leads (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- 归属（可空：匿名提交）
  user_id         UUID NULL,

  -- 表单基础字段
  name            VARCHAR(100)  NOT NULL,
  contact         VARCHAR(200)  NOT NULL,          -- 微信 / 手机号，二者其一
  company         VARCHAR(200)  NULL,
  industry        VARCHAR(100)  NULL,
  team_size       VARCHAR(50)   NULL,              -- 1-5 / 5-15 / 15-50 / 50+
  revenue         VARCHAR(50)   NULL,               -- <1000万 / 1000-5000万 / 5000万-3亿 / 3亿+
  pain_points     TEXT          NULL,               -- 客户自己描述的卡点（原话，不改写）
  interested_tier VARCHAR(20)   NULL,               -- diagnose / l1 / l2 / l3 / unknown

  -- 来源与课程进度
  source          VARCHAR(50)   NOT NULL DEFAULT 'ai-fde',
  course_progress JSONB         NULL,

  -- 跟进状态机：new → contacted → diagnosed → quoted → won / lost；invalid 为无效线索
  status          VARCHAR(20)   NOT NULL DEFAULT 'new',
  invalid_reason  VARCHAR(200)  NULL,
  note            TEXT          NULL,               -- 跟进备注（只追加覆盖最新，历史不入本表）
  contacted_at    TIMESTAMPTZ   NULL,               -- 首次联系时间，用于「超 24h 未联系」标红

  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

-- 列表默认按创建时间倒序 + 状态筛选
CREATE INDEX IF NOT EXISTS idx_fde_leads_created_at ON fde_leads (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fde_leads_status     ON fde_leads (status);
CREATE INDEX IF NOT EXISTS idx_fde_leads_user_id    ON fde_leads (user_id);

-- 外键不加级联删除：用户注销不销毁商业线索（线索是公司资产），故只建普通索引不建 FK。
