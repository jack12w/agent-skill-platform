import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { createHash, randomUUID } from 'crypto';
import { resolvePluginSubscription } from '../plugins/plugin-entitlement-resolve';
import { isTeamTier } from '../plugins/plugin-auth.util';

/** 设备令牌绝对有效期（与 plugins-auth.service.ts 的 TOKEN_MAX_AGE_MS 保持一致：90 天） */
const TOKEN_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** 商品 slug：可用 env 覆盖，默认 CES业务中台 的 slug */
export function cesSlug(): string {
  return (process.env.CES_PLUGIN_SLUG || 'ces-business-hub').trim();
}

/** 中国时区口径的「本月/今日」起点（timestamptz），月/日汇总与明细按同一时区 */
const MONTH_START = `(date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`;
const DAY_START = `(date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function iso(v: unknown): string | null {
  if (!v) return null;
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function maskEmail(email: string | null | undefined): string {
  const e = String(email || '').trim();
  const at = e.indexOf('@');
  if (at <= 0) return e ? '***' : '';
  const name = e.slice(0, at);
  const head = name.slice(0, Math.min(2, name.length));
  return `${head}***${e.slice(at)}`;
}

/**
 * 设备鉴权结果。用单一结构（ok + 可选失败字段）而不是可辨识联合：
 * 本仓库 tsconfig 的 strictNullChecks=false 下 `if (!auth.ok)` 不会缩窄联合类型。
 */
export type DeviceAuthResult = {
  ok: boolean;
  /** 仅 ok=true 时存在 */
  userId?: string;
  deviceId?: string;
  pluginId?: string;
  plugin?: { slug: string; name: string };
  subscription?: any;
  expiresAt?: string | null;
  ownerEmail?: string | null;
  ownerName?: string | null;
  /** 仅 ok=false 时存在 */
  httpStatus?: number;
  code?: 'REAUTH' | 'SUBSCRIPTION_EXPIRED' | 'WRONG_PLUGIN';
  message?: string;
  extra?: Record<string, any>;
};

export type PriceRow = {
  model: string;
  kind: 'chat' | 'embedding';
  provider: string;
  upstream_model: string | null;
  input_price_per_1m: number;
  output_price_per_1m: number;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
};

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * CES 业务中台平台侧服务（独立模块，只读复用插件/订阅判定，不改 plugins 模块任何逻辑）。
 *
 * - 设备鉴权：复用 resolvePluginSubscription + 与 PluginsAuthService.entitlement 相同的判定口径
 *   （令牌哈希、device_id 匹配、90 天令牌有效期、设备绑定那一档的订阅在期）。
 * - 模型单价 CRUD：ces_ai_prices（后台 /hub/ces-ai 管理）。
 * - 用量汇总：ces_ai_usage（客户列表、单客户按日/按模型明细）。
 */
@Injectable()
export class CesService {
  private readonly logger = new Logger('CesService');

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  // ───────────────────────── 设备鉴权 ─────────────────────────

  /**
   * 校验设备令牌。所有 /api/ces/* 共用。
   * 失败不区分「令牌不存在/不匹配/已吊销」（统一 REAUTH，防探测）；订阅到期单独返回
   * SUBSCRIPTION_EXPIRED（与既有 entitlement 语义一致）。
   */
  async authenticate(deviceTokenRaw: unknown, deviceIdRaw: unknown): Promise<DeviceAuthResult> {
    const token = String(deviceTokenRaw || '').trim();
    const did = String(deviceIdRaw || '').trim();
    if (!token || !did) {
      return { ok: false, httpStatus: 401, code: 'REAUTH', message: '缺少设备令牌或设备 ID' };
    }

    const rows: any[] = await this.dataSource.query(
      `SELECT d.id, d.user_id, d.plugin_id, d.device_id, d.subscription_id,
              d.revoked_at, d.token_issued_at,
              p.slug AS plugin_slug, p.name AS plugin_name
         FROM plugin_devices d
         JOIN plugins p ON p.id = d.plugin_id
        WHERE d.token_hash = $1
        LIMIT 1`,
      [createHash('sha256').update(token).digest('hex')],
    );
    const d = rows[0];
    if (!d || d.revoked_at || d.device_id !== did) {
      return { ok: false, httpStatus: 401, code: 'REAUTH', message: '设备未授权或令牌已失效，请重新激活' };
    }
    if (d.token_issued_at) {
      const issuedAt = new Date(d.token_issued_at).getTime();
      if (Number.isFinite(issuedAt) && Date.now() - issuedAt > TOKEN_MAX_AGE_MS) {
        return { ok: false, httpStatus: 401, code: 'REAUTH', message: '设备令牌已超过 90 天，请重新激活' };
      }
    }
    if (String(d.plugin_slug) !== cesSlug()) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'WRONG_PLUGIN',
        message: '该设备令牌不属于 CES业务中台',
      };
    }

    const resolved = await resolvePluginSubscription(
      this.dataSource.manager,
      d.user_id,
      d.plugin_id,
      { pinSubscriptionId: d.subscription_id },
    );
    const sub: any = resolved?.sub ?? null;
    if (!resolved || !resolved.entitled) {
      // 与 entitlement 同口径的补充信息：本机这一档失效 / 账号是否还有其它有效档
      const accountFallback =
        resolved?.pin_applied
          ? await resolvePluginSubscription(this.dataSource.manager, d.user_id, d.plugin_id)
          : resolved;
      return {
        ok: false,
        httpStatus: 402,
        code: 'SUBSCRIPTION_EXPIRED',
        message: 'CES业务中台订阅已到期，请续费后在控制台重新校验',
        extra: {
          status: sub?.status ?? null,
          expires_at: iso(sub?.expires_at),
          device_plan: resolved?.pin_applied ? 'inactive' : 'missing',
          account_entitled: !!accountFallback?.entitled,
          owner_user_id: d.user_id,
        },
      };
    }

    const owner: any[] = await this.dataSource.query(
      `SELECT email, name FROM users WHERE id = $1 LIMIT 1`,
      [d.user_id],
    );
    this.dataSource
      .query(`UPDATE plugin_devices SET last_seen_at = now() WHERE id = $1`, [d.id])
      .catch(() => {});

    return {
      ok: true,
      userId: d.user_id,
      deviceId: d.device_id,
      pluginId: d.plugin_id,
      plugin: { slug: d.plugin_slug, name: d.plugin_name },
      subscription: sub,
      expiresAt: iso(sub?.expires_at),
      ownerEmail: owner[0]?.email ?? null,
      ownerName: owner[0]?.name ?? null,
    };
  }

  // ───────────────────────── 价格表 ─────────────────────────

  private mapPrice(r: any): PriceRow {
    return {
      model: r.model,
      kind: r.kind,
      provider: r.provider,
      upstream_model: r.upstream_model ?? null,
      input_price_per_1m: num(r.input_price_per_1m),
      output_price_per_1m: num(r.output_price_per_1m),
      enabled: !!r.enabled,
      created_at: iso(r.created_at) || undefined,
      updated_at: iso(r.updated_at) || undefined,
    };
  }

  async listPrices(onlyEnabled = false): Promise<PriceRow[]> {
    const rows: any[] = await this.dataSource.query(
      `SELECT model, kind, provider, upstream_model,
              input_price_per_1m, output_price_per_1m, enabled, created_at, updated_at
         FROM ces_ai_prices
        ${onlyEnabled ? 'WHERE enabled = true' : ''}
        ORDER BY kind ASC, model ASC`,
    );
    return rows.map((r) => this.mapPrice(r));
  }

  async getPrice(model: string): Promise<PriceRow | null> {
    const rows: any[] = await this.dataSource.query(
      `SELECT model, kind, provider, upstream_model,
              input_price_per_1m, output_price_per_1m, enabled, created_at, updated_at
         FROM ces_ai_prices WHERE model = $1 LIMIT 1`,
      [String(model || '')],
    );
    return rows[0] ? this.mapPrice(rows[0]) : null;
  }

  private validatePriceFields(body: any, partial: boolean): Record<string, any> {
    const out: Record<string, any> = {};
    const has = (k: string) => body && Object.prototype.hasOwnProperty.call(body, k);

    if (!partial || has('model')) {
      const model = String(body?.model ?? '').trim();
      if (!MODEL_RE.test(model)) {
        throw new BadRequestException({ code: 'INVALID_MODEL', message: '模型名只能包含字母/数字/._-:/，长度 1-64' });
      }
      out.model = model;
    }
    if (!partial || has('kind')) {
      const kind = String(body?.kind ?? '').trim();
      if (kind !== 'chat' && kind !== 'embedding') {
        throw new BadRequestException({ code: 'INVALID_KIND', message: '类型只能是 chat 或 embedding' });
      }
      out.kind = kind;
    }
    if (!partial || has('provider')) {
      const provider = String(body?.provider ?? '').trim().toLowerCase();
      if (!PROVIDER_RE.test(provider)) {
        throw new BadRequestException({ code: 'INVALID_PROVIDER', message: '上游通道格式不合法' });
      }
      out.provider = provider;
    }
    if (has('upstream_model')) {
      const v = body.upstream_model;
      if (v === null || v === undefined || String(v).trim() === '') {
        out.upstream_model = null;
      } else {
        const s = String(v).trim();
        if (s.length > 128 || !MODEL_RE.test(s)) {
          throw new BadRequestException({ code: 'INVALID_UPSTREAM_MODEL', message: '上游模型名不合法' });
        }
        out.upstream_model = s;
      }
    }
    for (const k of ['input_price_per_1m', 'output_price_per_1m'] as const) {
      if (!partial || has(k)) {
        const raw = body?.[k];
        const n = raw === '' || raw === null || raw === undefined ? 0 : Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
          throw new BadRequestException({ code: 'INVALID_PRICE', message: '单价格式不合法（需为 0–1000000 的数字）' });
        }
        out[k] = round4(n);
      }
    }
    if (has('enabled')) {
      out.enabled = !!body.enabled;
    }
    return out;
  }

  async createPrice(body: any): Promise<PriceRow> {
    const v = this.validatePriceFields(body || {}, false);
    const exist: any[] = await this.dataSource.query(
      `SELECT 1 FROM ces_ai_prices WHERE model = $1 LIMIT 1`,
      [v.model],
    );
    if (exist.length) throw new ConflictException({ code: 'MODEL_EXISTS', message: '该模型已存在' });
    await this.dataSource.query(
      `INSERT INTO ces_ai_prices
         (model, kind, provider, upstream_model, input_price_per_1m, output_price_per_1m, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        v.model,
        v.kind,
        v.provider,
        v.upstream_model ?? null,
        v.input_price_per_1m ?? 0,
        v.output_price_per_1m ?? 0,
        v.enabled === undefined ? true : v.enabled,
      ],
    );
    return (await this.getPrice(v.model)) as PriceRow;
  }

  async updatePrice(model: string, body: any): Promise<PriceRow> {
    const old = await this.getPrice(model);
    if (!old) throw new NotFoundException({ code: 'MODEL_NOT_FOUND', message: '模型不存在' });
    const v = this.validatePriceFields(body || {}, true);
    const sets: string[] = [];
    const vals: any[] = [];
    let idx = 1;
    for (const k of ['kind', 'provider', 'upstream_model', 'input_price_per_1m', 'output_price_per_1m', 'enabled']) {
      if (Object.prototype.hasOwnProperty.call(v, k)) {
        sets.push(`${k} = $${idx++}`);
        vals.push(v[k]);
      }
    }
    if (!sets.length) return old;
    vals.push(model);
    await this.dataSource.query(
      `UPDATE ces_ai_prices SET ${sets.join(', ')}, updated_at = now()
        WHERE model = $${idx}`,
      vals,
    );
    return (await this.getPrice(model)) as PriceRow;
  }

  /** 有历史用量 → 只停用（历史账单不可断）；无历史 → 物理删除 */
  async deletePrice(model: string): Promise<{ deleted: boolean; disabled: boolean; model: string; message: string }> {
    const old = await this.getPrice(model);
    if (!old) throw new NotFoundException({ code: 'MODEL_NOT_FOUND', message: '模型不存在' });
    const used: any[] = await this.dataSource.query(
      `SELECT 1 FROM ces_ai_usage WHERE model = $1 LIMIT 1`,
      [model],
    );
    if (used.length) {
      await this.dataSource.query(
        `UPDATE ces_ai_prices SET enabled = false, updated_at = now() WHERE model = $1`,
        [model],
      );
      return {
        deleted: false,
        disabled: true,
        model,
        message: '该模型已有用量记录，已改为停用（历史账单保留，新调用将拒绝）',
      };
    }
    await this.dataSource.query(`DELETE FROM ces_ai_prices WHERE model = $1`, [model]);
    return { deleted: true, disabled: false, model, message: '已删除' };
  }

  // ───────────────────────── 用量汇总 ─────────────────────────

  /** 单客户用量摘要（device/check 心跳 & ai/me 共用） */
  async overviewForUser(userId: string): Promise<{
    month_tokens: number;
    month_prompt_tokens: number;
    month_completion_tokens: number;
    month_calls: number;
    month_cost_cny: number;
    today_tokens: number;
    today_cost_cny: number;
    by_model: Array<{ model: string; kind: string; tokens: number; cost_cny: number }>;
  }> {
    const rows: any[] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_tokens,
         COALESCE(SUM(prompt_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_prompt_tokens,
         COALESCE(SUM(completion_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_completion_tokens,
         COUNT(*) FILTER (WHERE created_at >= ${MONTH_START})::int AS month_calls,
         COALESCE(SUM(cost_cny) FILTER (WHERE created_at >= ${MONTH_START}), 0) AS month_cost_cny,
         COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= ${DAY_START}), 0)::bigint AS today_tokens,
         COALESCE(SUM(cost_cny) FILTER (WHERE created_at >= ${DAY_START}), 0) AS today_cost_cny
       FROM ces_ai_usage
       WHERE user_id = $1 AND status = 'ok'`,
      [userId],
    );
    const r = rows[0] || {};
    const byModel: any[] = await this.dataSource.query(
      `SELECT model, kind,
              COALESCE(SUM(total_tokens), 0)::bigint AS tokens,
              COALESCE(SUM(cost_cny), 0) AS cost_cny
         FROM ces_ai_usage
        WHERE user_id = $1 AND status = 'ok' AND created_at >= ${MONTH_START}
        GROUP BY model, kind
        ORDER BY cost_cny DESC, model ASC`,
      [userId],
    );
    return {
      month_tokens: num(r.month_tokens),
      month_prompt_tokens: num(r.month_prompt_tokens),
      month_completion_tokens: num(r.month_completion_tokens),
      month_calls: num(r.month_calls),
      month_cost_cny: round4(num(r.month_cost_cny)),
      today_tokens: num(r.today_tokens),
      today_cost_cny: round4(num(r.today_cost_cny)),
      by_model: byModel.map((m) => ({
        model: m.model,
        kind: m.kind,
        tokens: num(m.tokens),
        cost_cny: round4(num(m.cost_cny)),
      })),
    };
  }

  /** GET /api/ces/device/check —— 任意情况 2xx 返回，结果看 body（CES 客户端契约） */
  async deviceCheck(body: any): Promise<Record<string, any>> {
    const auth = await this.authenticate(body?.device_token, body?.device_id);
    if (!auth.ok) {
      if (auth.code === 'SUBSCRIPTION_EXPIRED') {
        return {
          valid: false,
          code: auth.code,
          message: auth.message,
          ...(auth.extra || {}),
        };
      }
      if (auth.code === 'WRONG_PLUGIN') {
        return { valid: false, code: auth.code, message: auth.message };
      }
      return { valid: false, code: 'REAUTH', message: auth.message };
    }
    const [ai, prices] = await Promise.all([
      this.overviewForUser(auth.userId),
      this.listPrices(true),
    ]);
    return {
      valid: true,
      status: auth.subscription?.status ?? 'active',
      plan: auth.subscription?.plan ?? null,
      tier: isTeamTier(auth.subscription) ? 'team' : 'personal',
      expires_at: auth.expiresAt,
      plugin: auth.plugin,
      owner_user_id: auth.userId,
      owner_email: maskEmail(auth.ownerEmail),
      ai: {
        month_tokens: ai.month_tokens,
        month_prompt_tokens: ai.month_prompt_tokens,
        month_completion_tokens: ai.month_completion_tokens,
        month_calls: ai.month_calls,
        month_cost_cny: ai.month_cost_cny,
        today_tokens: ai.today_tokens,
        today_cost_cny: ai.today_cost_cny,
        by_model: ai.by_model,
        default_model: prices.find((p) => p.kind === 'chat')?.model || null,
        prices: prices.map((p) => ({
          model: p.model,
          kind: p.kind,
          input_price_per_1m: p.input_price_per_1m,
          output_price_per_1m: p.output_price_per_1m,
        })),
      },
    };
  }

  // ───────────────────────── 管理端 ─────────────────────────

  async adminOverview(query: { q?: string; page?: string; size?: string }) {
    const size = Math.min(100, Math.max(1, Number(query.size) || 20));
    const page = Math.max(1, Number(query.page) || 1);
    const offset = (page - 1) * size;
    const q = String(query.q || '').trim();
    const like = q ? `%${q.replace(/[%_]/g, (m) => '\\' + m)}%` : '';

    const rows: any[] = await this.dataSource.query(
      `WITH ces_users AS (
         SELECT DISTINCT d.user_id
           FROM plugin_devices d
           JOIN plugins p ON p.id = d.plugin_id
          WHERE p.slug = $1 AND d.revoked_at IS NULL
         UNION
         SELECT DISTINCT user_id FROM ces_ai_usage
       ),
       agg AS (
         SELECT user_id,
           COUNT(*) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START})::int AS month_calls,
           COALESCE(SUM(prompt_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_prompt_tokens,
           COALESCE(SUM(completion_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_completion_tokens,
           COALESCE(SUM(total_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_tokens,
           COALESCE(SUM(cost_cny) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0) AS month_cost_cny,
           COALESCE(SUM(total_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${DAY_START}), 0)::bigint AS today_tokens,
           COALESCE(SUM(cost_cny) FILTER (WHERE status = 'ok' AND created_at >= ${DAY_START}), 0) AS today_cost_cny,
           MAX(created_at) AS last_call_at
         FROM ces_ai_usage
        GROUP BY user_id
       ),
       dev AS (
         SELECT d.user_id, COUNT(*)::int AS devices
           FROM plugin_devices d
           JOIN plugins p ON p.id = d.plugin_id
          WHERE p.slug = $1 AND d.revoked_at IS NULL
          GROUP BY d.user_id
       ),
       base AS (
         SELECT cu.user_id, u.email, u.name,
                COALESCE(dev.devices, 0)::int AS devices,
                COALESCE(a.month_calls, 0)::int AS month_calls,
                COALESCE(a.month_prompt_tokens, 0)::bigint AS month_prompt_tokens,
                COALESCE(a.month_completion_tokens, 0)::bigint AS month_completion_tokens,
                COALESCE(a.month_tokens, 0)::bigint AS month_tokens,
                COALESCE(a.month_cost_cny, 0) AS month_cost_cny,
                COALESCE(a.today_tokens, 0)::bigint AS today_tokens,
                COALESCE(a.today_cost_cny, 0) AS today_cost_cny,
                a.last_call_at
           FROM ces_users cu
           JOIN users u ON u.id = cu.user_id
           LEFT JOIN agg a ON a.user_id = cu.user_id
           LEFT JOIN dev ON dev.user_id = cu.user_id
          WHERE ($2 = '' OR u.email ILIKE $2 OR u.name ILIKE $2)
       )
       SELECT *, COUNT(*) OVER() AS total_count
         FROM base
        ORDER BY month_cost_cny DESC, last_call_at DESC NULLS LAST, email ASC
        LIMIT $3 OFFSET $4`,
      [cesSlug(), like, size, offset],
    );

    const total = rows.length ? num(rows[0].total_count) : 0;
    const items = rows.map((r) => ({
      user_id: r.user_id,
      email: r.email,
      name: r.name,
      devices: num(r.devices),
      month_calls: num(r.month_calls),
      month_prompt_tokens: num(r.month_prompt_tokens),
      month_completion_tokens: num(r.month_completion_tokens),
      month_tokens: num(r.month_tokens),
      month_cost_cny: round4(num(r.month_cost_cny)),
      today_tokens: num(r.today_tokens),
      today_cost_cny: round4(num(r.today_cost_cny)),
      last_call_at: iso(r.last_call_at),
    }));

    const sumRows: any[] = await this.dataSource.query(
      `SELECT
         COUNT(DISTINCT user_id)::int AS customers,
         COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_tokens,
         COALESCE(SUM(cost_cny) FILTER (WHERE created_at >= ${MONTH_START}), 0) AS month_cost_cny,
         COUNT(*) FILTER (WHERE created_at >= ${MONTH_START})::int AS month_calls,
         COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= ${DAY_START}), 0)::bigint AS today_tokens,
         COALESCE(SUM(cost_cny) FILTER (WHERE created_at >= ${DAY_START}), 0) AS today_cost_cny
       FROM ces_ai_usage
       WHERE status = 'ok'`,
    );
    const s = sumRows[0] || {};
    const priceRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled)::int AS enabled FROM ces_ai_prices`,
    );

    return {
      summary: {
        customers: num(s.customers),
        month_tokens: num(s.month_tokens),
        month_cost_cny: round4(num(s.month_cost_cny)),
        month_calls: num(s.month_calls),
        today_tokens: num(s.today_tokens),
        today_cost_cny: round4(num(s.today_cost_cny)),
        models_total: num(priceRows[0]?.total),
        models_enabled: num(priceRows[0]?.enabled),
      },
      items,
      total,
      page,
      size,
    };
  }

  async adminUsageDetail(query: { user_id?: string; from?: string; to?: string }) {
    const userId = String(query.user_id || '').trim();
    if (!UUID_RE.test(userId)) {
      throw new BadRequestException({ code: 'INVALID_USER_ID', message: 'user_id 不合法' });
    }
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = new Date();
    const defTo = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(today);
    const fromRaw = String(query.from || '').trim();
    const toRaw = String(query.to || '').trim();
    const to = dateRe.test(toRaw) ? toRaw : defTo;
    const defFromDate = new Date(new Date(`${to}T00:00:00+08:00`).getTime() - 29 * 86400000);
    const defFrom = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(defFromDate);
    const from = dateRe.test(fromRaw) ? fromRaw : defFrom;
    if (from > to) {
      throw new BadRequestException({ code: 'INVALID_RANGE', message: '开始日期不能晚于结束日期' });
    }

    const cond = `user_id = $1 AND status = 'ok'
      AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')`;

    const byDay: any[] = await this.dataSource.query(
      `SELECT to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
              model, kind,
              COUNT(*)::int AS calls,
              COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(cost_cny), 0) AS cost_cny
         FROM ces_ai_usage
        WHERE ${cond}
        GROUP BY day, model, kind
        ORDER BY day DESC, cost_cny DESC, model ASC`,
      [userId, from, to],
    );
    const byModel: any[] = await this.dataSource.query(
      `SELECT model, kind,
              COUNT(*)::int AS calls,
              COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(cost_cny), 0) AS cost_cny
         FROM ces_ai_usage
        WHERE ${cond}
        GROUP BY model, kind
        ORDER BY cost_cny DESC, model ASC`,
      [userId, from, to],
    );
    const users: any[] = await this.dataSource.query(
      `SELECT id AS user_id, email, name FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    const tot = byModel.reduce(
      (acc, r) => {
        acc.calls += num(r.calls);
        acc.prompt_tokens += num(r.prompt_tokens);
        acc.completion_tokens += num(r.completion_tokens);
        acc.total_tokens += num(r.total_tokens);
        acc.cost_cny += num(r.cost_cny);
        return acc;
      },
      { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_cny: 0 },
    );
    return {
      user: users[0]
        ? { user_id: users[0].user_id, email: users[0].email, name: users[0].name }
        : { user_id: userId, email: null, name: null },
      from,
      to,
      totals: {
        calls: tot.calls,
        prompt_tokens: tot.prompt_tokens,
        completion_tokens: tot.completion_tokens,
        total_tokens: tot.total_tokens,
        cost_cny: round4(tot.cost_cny),
      },
      by_model: byModel.map((r) => ({
        model: r.model,
        kind: r.kind,
        calls: num(r.calls),
        prompt_tokens: num(r.prompt_tokens),
        completion_tokens: num(r.completion_tokens),
        total_tokens: num(r.total_tokens),
        cost_cny: round4(num(r.cost_cny)),
      })),
      by_day: byDay.map((r) => ({
        day: r.day,
        model: r.model,
        kind: r.kind,
        calls: num(r.calls),
        prompt_tokens: num(r.prompt_tokens),
        completion_tokens: num(r.completion_tokens),
        total_tokens: num(r.total_tokens),
        cost_cny: round4(num(r.cost_cny)),
      })),
    };
  }

  // ───────────────────────── 记账（AI 网关调用） ─────────────────────────

  async recordUsage(entry: {
    userId: string;
    deviceId: string;
    kind: 'chat' | 'embedding';
    model: string;
    promptTokens: number;
    cacheHitTokens: number;
    completionTokens: number;
    totalTokens: number;
    inputPrice: number;
    outputPrice: number;
    status: 'ok' | 'error';
    errorCode?: string | null;
    requestId?: string;
  }): Promise<number> {
    const cost =
      entry.status === 'ok'
        ? round4(
            (entry.promptTokens / 1e6) * entry.inputPrice +
              (entry.completionTokens / 1e6) * entry.outputPrice,
          )
        : 0;
    try {
      await this.dataSource.query(
        `INSERT INTO ces_ai_usage
           (user_id, device_id, kind, model, prompt_tokens, cache_hit_tokens, completion_tokens,
            total_tokens, input_price_snapshot, output_price_snapshot, cost_cny, status, error_code, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          entry.userId,
          entry.deviceId,
          entry.kind,
          entry.model,
          Math.max(0, Math.floor(entry.promptTokens || 0)),
          Math.max(0, Math.floor(entry.cacheHitTokens || 0)),
          Math.max(0, Math.floor(entry.completionTokens || 0)),
          Math.max(0, Math.floor(entry.totalTokens || 0)),
          entry.inputPrice,
          entry.outputPrice,
          cost,
          entry.status,
          entry.errorCode || null,
          entry.requestId || randomUUID(),
        ],
      );
    } catch (e: any) {
      // 记账失败不阻断已成功的上游响应，但留日志便于对账
      this.logger.error(`ces_ai_usage insert failed: ${e?.message || e}`);
    }
    return cost;
  }
}
