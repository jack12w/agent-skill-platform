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
import * as bcrypt from 'bcryptjs';
import { decryptSecret, encryptSecret, maskKey } from './ces-ai-crypto';
import { resolvePluginSubscription } from '../plugins/plugin-entitlement-resolve';
import { isTeamTier, subscriptionSeats } from '../plugins/plugin-auth.util';
import { CesUsageQueueService } from './ces-usage-queue.service';
import { CesWalletService, WALLET_CURRENCY } from './ces-wallet.service';
import { CesDeviceFpService, FpView } from './ces-device-fp.service';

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
  /** plugin_devices.id：设备行主键，心跳序号按它计数（见 migrations/0055） */
  deviceRowId?: string;
  pluginId?: string;
  plugin?: { slug: string; name: string };
  subscription?: any;
  expiresAt?: string | null;
  ownerEmail?: string | null;
  ownerName?: string | null;
  /** 设备指纹评估结果（off 模式下 status=disabled） */
  fp?: FpView;
  /** 仅 ok=false 时存在 */
  httpStatus?: number;
  code?: 'REAUTH' | 'SUBSCRIPTION_EXPIRED' | 'WRONG_PLUGIN' | 'DEVICE_MISMATCH' | 'REBIND_LIMIT_REACHED';
  message?: string;
  extra?: Record<string, any>;
};

export type ModelKind = 'chat' | 'embedding' | 'search' | 'asr' | 'rerank';
export type SearchProtocol = 'bocha' | 'tavily' | 'serper' | 'brave' | 'exa';

export type RouteView = {
  id: number;
  priority: number;
  endpoint_url: string;
  read_endpoint_url: string | null;
  upstream_model: string | null;
  auth_type: string;
  extra_headers: Record<string, any>;
  timeout_sec: number;
  enabled: boolean;
  has_key: boolean;
  key_mask: string;
};

export type PriceRow = {
  model: string;
  kind: ModelKind;
  provider: string;
  protocol: string;
  upstream_model: string | null;
  input_price_per_1m: number;
  output_price_per_1m: number;
  price_in_image_per_1m: number;
  price_per_call: number;
  is_default: boolean;
  enabled: boolean;
  routes?: RouteView[];
  created_at?: string;
  updated_at?: string;
};

export type GatewayRoute = {
  id: number;
  priority: number;
  endpoint_url: string;
  read_endpoint_url: string | null;
  upstream_model: string | null;
  api_key: string;
  auth_type: string;
  extra_headers: Record<string, any>;
  timeout_sec: number;
  enabled: boolean;
};

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const UPSTREAM_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SEARCH_PROTOCOLS = new Set(['bocha', 'tavily', 'serper', 'brave', 'exa']);
/** 多模态融合向量（DashScope 原生 multimodal-embedding） */
const MULTIMODAL_PROTOCOL = 'dashscope_multimodal';
/** 语音转文字（DashScope 异步录音文件识别） */
const ASR_PROTOCOL = 'dashscope_asr_async';
/** 重排（DashScope 原生 text-rerank；dashscope_vl_rerank 支持图片/视频作为文档） */
const RERANK_PROTOCOLS = new Set(['dashscope_vl_rerank', 'dashscope_rerank']);
const ALL_PROTOCOLS = new Set(['openai', MULTIMODAL_PROTOCOL, ASR_PROTOCOL, ...RERANK_PROTOCOLS, ...SEARCH_PROTOCOLS]);
const AUTH_TYPES = new Set(['bearer', 'x-api-key', 'body', 'none']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LEGACY_BASE: Record<string, string> = {
  deepseek: 'https://api.deepseek.com',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
};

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

  /** 团队登录失败计数（deviceRowId+IP 维度，只计失败；成功不计数，避免早高峰全员登录被误伤） */
  private readonly teamLoginFails = new Map<string, { count: number; resetAt: number }>();
  private static readonly TEAM_LOGIN_FAIL_LIMIT = 20;
  private static readonly TEAM_LOGIN_FAIL_WINDOW_MS = 60_000;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly usageQueue: CesUsageQueueService,
    private readonly wallet: CesWalletService,
    private readonly deviceFp: CesDeviceFpService,
  ) {}

  // ───────────────────────── 设备鉴权 ─────────────────────────

  /**
   * 校验设备令牌。所有 /api/ces/* 共用。
   * 失败不区分「令牌不存在/不匹配/已吊销」（统一 REAUTH，防探测）；订阅到期单独返回
   * SUBSCRIPTION_EXPIRED（与既有 entitlement 语义一致）。
   *
   * 2027-01 设备指纹（migrations/0056）：令牌/订阅通过后，用请求头 `X-CES-Device-Fp`
   * 统一评估（首绑 / 漂移吸收 / 换绑额度 / 不匹配挂起）——任一 CES 接口即拦，不等 6h 心跳。
   * off 模式不解析不比对，行为与旧版一致；失败码 DEVICE_MISMATCH / REBIND_LIMIT_REACHED。
   * opts.touch=true（device/check）时回带 remaining_rebinds 并刷新 last_seen_at / last_score。
   */
  async authenticate(
    deviceTokenRaw: unknown,
    deviceIdRaw: unknown,
    fpRaw?: unknown,
    opts?: { touch?: boolean },
  ): Promise<DeviceAuthResult> {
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

    // 设备硬件指纹评估（0056）：off 模式直接返回 disabled，不读写指纹表
    const fpRes = await this.deviceFp.evaluate({
      deviceRowId: d.id,
      userId: d.user_id,
      pluginId: d.plugin_id,
      subscriptionId: d.subscription_id || null,
      tokenIssuedAt: d.token_issued_at || null,
      fpRaw,
      touch: !!opts?.touch,
    });
    if (!fpRes.ok) {
      return {
        ok: false,
        httpStatus: 401,
        code: fpRes.code,
        message: fpRes.message,
        fp: fpRes.fp,
      };
    }

    this.dataSource
      .query(`UPDATE plugin_devices SET last_seen_at = now() WHERE id = $1`, [d.id])
      .catch(() => {});

    return {
      ok: true,
      userId: d.user_id,
      deviceId: d.device_id,
      deviceRowId: d.id,
      pluginId: d.plugin_id,
      plugin: { slug: d.plugin_slug, name: d.plugin_name },
      subscription: sub,
      expiresAt: iso(sub?.expires_at),
      ownerEmail: owner[0]?.email ?? null,
      ownerName: owner[0]?.name ?? null,
      fp: fpRes.fp,
    };
  }

  // ───────────────────────── 团队版（成员与席位 / 员工登录验真） ─────────────────────────

  /**
   * 团队订阅解析（/api/ces/team 与 /team/login 共用）。
   * 只用设备鉴权返回的订阅行判断团队（team_id），**不拿 auth.userId 去 teams 按 owner 查** ——
   * 会撞上 kind='skill' 的 skills 协作团（0036 隔离铁律）。
   * team_id 为空 / 非团队档（subscriptionSeats<=1）/ 团行不存在 / 非 plugin 团 → null，
   * 调用方一律按 NOT_TEAM_TIER 拒（fail-closed，不把异常数据当个人档放行）。
   */
  private async resolveTeamForSub(
    sub: any,
  ): Promise<{ id: string; name: string; owner_user_id: string } | null> {
    if (!sub || !sub.team_id || !isTeamTier(sub)) return null;
    const rows: any[] = await this.dataSource.query(
      `SELECT id, name, kind, owner_user_id FROM teams WHERE id = $1 LIMIT 1`,
      [sub.team_id],
    );
    const t = rows[0];
    if (!t || String(t.kind) !== 'plugin') return null;
    return { id: t.id, name: t.name, owner_user_id: t.owner_user_id };
  }

  /**
   * GET /api/ces/team —— 本机订阅所属团队的在册成员 + 席位（只读、无入参）。
   * 个人档不是报错：200 + { valid:false, code:'NOT_TEAM_TIER', members:[] }。
   */
  async teamInfo(auth: DeviceAuthResult): Promise<Record<string, any>> {
    const sub: any = auth?.subscription;
    const team = await this.resolveTeamForSub(sub);
    if (!team) return { valid: false, code: 'NOT_TEAM_TIER', members: [] };

    const rows: any[] = await this.dataSource.query(
      `SELECT m.user_id, u.email, u.name, m.role, m.joined_at
         FROM team_members m
         LEFT JOIN users u ON u.id = m.user_id
        WHERE m.team_id = $1
        ORDER BY m.joined_at ASC, m.user_id ASC`,
      [team.id],
    );
    const members = (rows || []).map((r) => ({
      user_id: r.user_id,
      email: r.email ?? null,
      name: r.name ?? null,
      role: String(r.role || 'viewer'),
      joined_at: iso(r.joined_at),
    }));
    let maxJoinedMs = 0;
    for (const m of members) {
      const t = m.joined_at ? new Date(m.joined_at).getTime() : 0;
      if (Number.isFinite(t) && t > maxJoinedMs) maxJoinedMs = t;
    }
    return {
      valid: true,
      team_id: team.id,
      team_name: team.name,
      tier: 'team',
      seats: subscriptionSeats(sub),
      used: members.length,
      expires_at: iso(sub.expires_at),
      // 与 CES 约定口径：字符串 "{在册人数}:{max(joined_at) 的 Unix 秒}"，客户端按字符串全等比较
      members_version: `${members.length}:${Math.floor(maxJoinedMs / 1000)}`,
      members,
    };
  }

  /**
   * POST /api/ces/team/login —— 员工用平台邮箱密码登录的验真：验密 + 实时查是否在本团在册。
   * 不发 JWT、不返回任何令牌、不写业务表（plugin_devices.last_seen_at 由 authenticate 自己更）。
   * 业务拒绝一律 200 + { ok:false, code }；只有设备鉴权失败由 controller 抛 401/402/403。
   */
  async teamMemberLogin(
    auth: DeviceAuthResult,
    emailRaw: unknown,
    passwordRaw: unknown,
    clientIp?: string,
  ): Promise<Record<string, any>> {
    const sub: any = auth?.subscription;
    const team = await this.resolveTeamForSub(sub);
    if (!team) return { ok: false, code: 'NOT_TEAM_TIER' };

    // 失败限流（只计失败）：按 设备行 + 来源 IP 1 分钟窗口，失败超过 20 次 → 429
    const failKey = `${auth?.deviceRowId || auth?.deviceId || 'unknown'}:${String(clientIp || 'unknown')}`;
    this.assertTeamLoginAllowed(failKey);

    const email = typeof emailRaw === 'string' ? emailRaw.trim() : '';
    const password = typeof passwordRaw === 'string' ? passwordRaw : '';
    if (!email || !password || email.length > 254 || password.length > 200) {
      this.bumpTeamLoginFail(failKey);
      return { ok: false, code: 'INVALID_CREDENTIALS' };
    }

    // 邮箱大小写不敏感匹配（users.email 唯一约束区分大小写，精确命中的行优先）
    const userRows: any[] = await this.dataSource.query(
      `SELECT id, name, email, password_hash, created_at
         FROM users
        WHERE lower(email) = lower($1)
        ORDER BY (email = $1) DESC, created_at ASC
        LIMIT 1`,
      [email],
    );
    const user = userRows[0];
    let passOk = false;
    if (user && typeof user.password_hash === 'string' && user.password_hash.length === 60) {
      try {
        passOk = await bcrypt.compare(password, user.password_hash);
      } catch {
        passOk = false;
      }
    }
    // 不区分「邮箱不存在 / 密码错」，同时覆盖微信注册未设密码（password_hash 为空串）的账号
    if (!user || !passOk) {
      this.bumpTeamLoginFail(failKey);
      return { ok: false, code: 'INVALID_CREDENTIALS' };
    }

    // 实时查在册（不缓存）：团长移除成员后下一次调用立即拒绝
    const memberRows: any[] = await this.dataSource.query(
      `SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
      [team.id, user.id],
    );
    const member = memberRows[0];
    if (!member) {
      this.bumpTeamLoginFail(failKey);
      return { ok: false, code: 'NOT_IN_TEAM' };
    }

    const countRows: any[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1`,
      [team.id],
    );
    return {
      ok: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: String(member.role || 'viewer'),
        is_owner: String(member.role) === 'owner' || user.id === team.owner_user_id,
      },
      team: {
        id: team.id,
        name: team.name,
        seats: subscriptionSeats(sub),
        used: Number(countRows[0]?.cnt || 0),
        expires_at: iso(sub.expires_at),
      },
    };
  }

  /** 失败次数超限 → 429（返回体与全局 RateLimitGuard 的 429 结构一致，便于 CES 统一处理） */
  private assertTeamLoginAllowed(key: string): void {
    const b = this.teamLoginFails.get(key);
    if (!b) return;
    if (Date.now() >= b.resetAt) {
      this.teamLoginFails.delete(key);
      return;
    }
    if (b.count >= CesService.TEAM_LOGIN_FAIL_LIMIT) {
      throw new HttpException(
        {
          error: { code: 'RATE_LIMITED', message: '登录尝试过于频繁，请稍后再试' },
          retryAfter: Math.ceil((b.resetAt - Date.now()) / 1000),
        },
        429,
      );
    }
  }

  private bumpTeamLoginFail(key: string): void {
    const now = Date.now();
    const b = this.teamLoginFails.get(key);
    if (!b || now >= b.resetAt) {
      if (this.teamLoginFails.size > 5000) {
        for (const [k, v] of this.teamLoginFails) if (now >= v.resetAt) this.teamLoginFails.delete(k);
      }
      this.teamLoginFails.set(key, { count: 1, resetAt: now + CesService.TEAM_LOGIN_FAIL_WINDOW_MS });
      return;
    }
    b.count += 1;
  }

  // ───────────────────────── 价格表 ─────────────────────────

  private mapRouteView(r: any): RouteView {
    const key = decryptSecret(r.api_key_enc || '');
    return {
      id: Number(r.id),
      priority: Number(r.priority) || 0,
      endpoint_url: String(r.endpoint_url || ''),
      read_endpoint_url: r.read_endpoint_url || null,
      upstream_model: r.upstream_model || null,
      auth_type: String(r.auth_type || 'bearer'),
      extra_headers: (r.extra_headers && typeof r.extra_headers === 'object') ? r.extra_headers : {},
      timeout_sec: Number(r.timeout_sec) || 60,
      enabled: !!r.enabled,
      has_key: !!key,
      key_mask: maskKey(key),
    };
  }

  private mapPrice(r: any, routes?: RouteView[]): PriceRow {
    return {
      model: r.model,
      kind: r.kind,
      provider: r.provider,
      protocol: r.protocol || (r.kind === 'search' ? 'bocha' : r.kind === 'rerank' ? 'dashscope_rerank' : 'openai'),
      upstream_model: r.upstream_model ?? null,
      input_price_per_1m: num(r.input_price_per_1m),
      output_price_per_1m: num(r.output_price_per_1m),
      price_in_image_per_1m: num(r.price_in_image_per_1m),
      price_per_call: num(r.price_per_call),
      is_default: !!r.is_default,
      enabled: !!r.enabled,
      ...(routes !== undefined ? { routes } : {}),
      created_at: iso(r.created_at) || undefined,
      updated_at: iso(r.updated_at) || undefined,
    };
  }

  private async routesForModels(models: string[], includeDisabled = true): Promise<Map<string, RouteView[]>> {
    const out = new Map<string, RouteView[]>();
    if (!models.length) return out;
    const rows: any[] = await this.dataSource.query(
      `SELECT id, model, priority, endpoint_url, read_endpoint_url, upstream_model,
              api_key_enc, auth_type, extra_headers, timeout_sec, enabled
         FROM ces_ai_routes
        WHERE model = ANY($1::text[])
          ${includeDisabled ? '' : 'AND enabled = true'}
        ORDER BY model ASC, priority ASC, id ASC`,
      [models],
    );
    for (const r of rows) {
      const arr = out.get(r.model) || [];
      arr.push(this.mapRouteView(r));
      out.set(r.model, arr);
    }
    return out;
  }

  async listPrices(onlyEnabled = false, withRoutes = true): Promise<PriceRow[]> {
    const rows: any[] = await this.dataSource.query(
      `SELECT model, kind, provider, protocol, upstream_model,
              input_price_per_1m, output_price_per_1m, price_in_image_per_1m, price_per_call, is_default,
              enabled, created_at, updated_at
         FROM ces_ai_prices
        ${onlyEnabled ? 'WHERE enabled = true' : ''}
        ORDER BY kind ASC, model ASC`,
    );
    if (!withRoutes || !rows.length) return rows.map((r) => this.mapPrice(r));
    const routeMap = await this.routesForModels(rows.map((r) => r.model), !onlyEnabled);
    return rows.map((r) => this.mapPrice(r, routeMap.get(r.model) || []));
  }

  async getPrice(model: string, withRoutes = true): Promise<PriceRow | null> {
    const rows: any[] = await this.dataSource.query(
      `SELECT model, kind, provider, protocol, upstream_model,
              input_price_per_1m, output_price_per_1m, price_in_image_per_1m, price_per_call, is_default,
              enabled, created_at, updated_at
         FROM ces_ai_prices WHERE model = $1 LIMIT 1`,
      [String(model || '')],
    );
    if (!rows[0]) return null;
    let routes: RouteView[] | undefined;
    if (withRoutes) {
      const rm = await this.routesForModels([rows[0].model], true);
      routes = rm.get(rows[0].model) || [];
    }
    return this.mapPrice(rows[0], routes);
  }

  /** 网关用：只返回 enabled 路由，api_key 已解密（无加密 Key 时为空，由网关回退旧 env 通道）。 */
  async getGatewayRoutes(model: string): Promise<GatewayRoute[]> {
    const rows: any[] = await this.dataSource.query(
      `SELECT id, priority, endpoint_url, read_endpoint_url, upstream_model,
              api_key_enc, auth_type, extra_headers, timeout_sec, enabled
         FROM ces_ai_routes
        WHERE model = $1 AND enabled = true
        ORDER BY priority ASC, id ASC`,
      [String(model || '')],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      priority: Number(r.priority) || 0,
      endpoint_url: String(r.endpoint_url || ''),
      read_endpoint_url: r.read_endpoint_url || null,
      upstream_model: r.upstream_model || null,
      api_key: decryptSecret(r.api_key_enc || ''),
      auth_type: String(r.auth_type || 'bearer'),
      extra_headers: (r.extra_headers && typeof r.extra_headers === 'object') ? r.extra_headers : {},
      timeout_sec: Number(r.timeout_sec) || 60,
      enabled: !!r.enabled,
    }));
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
      if (kind !== 'chat' && kind !== 'embedding' && kind !== 'search' && kind !== 'asr' && kind !== 'rerank') {
        throw new BadRequestException({ code: 'INVALID_KIND', message: '类型只能是 chat / embedding / search / asr / rerank' });
      }
      out.kind = kind as ModelKind;
    }
    if (!partial || has('provider')) {
      const raw = String(body?.provider ?? '').trim().toLowerCase() || 'custom';
      const provider = raw === 'custom' ? 'custom' : raw;
      if (provider !== 'custom' && !PROVIDER_RE.test(provider)) {
        throw new BadRequestException({ code: 'INVALID_PROVIDER', message: '上游通道格式不合法' });
      }
      out.provider = provider;
    }
    if (has('protocol')) {
      const protocol = String(body?.protocol ?? '').trim().toLowerCase();
      if (protocol && !ALL_PROTOCOLS.has(protocol)) {
        throw new BadRequestException({
          code: 'INVALID_PROTOCOL',
          message: '协议只支持 openai / dashscope_multimodal / dashscope_asr_async（对话/向量/语音转文字）、dashscope_vl_rerank / dashscope_rerank（重排）或 bocha/tavily/serper/brave/exa（搜索）',
        });
      }
      out.protocol = protocol || 'openai';
    }
    if (has('upstream_model')) {
      const v = body.upstream_model;
      if (v === null || v === undefined || String(v).trim() === '') {
        out.upstream_model = null;
      } else {
        const s = String(v).trim();
        if (s.length > 128 || !UPSTREAM_MODEL_RE.test(s)) {
          throw new BadRequestException({ code: 'INVALID_UPSTREAM_MODEL', message: '上游模型名不合法' });
        }
        out.upstream_model = s;
      }
    }
    for (const k of ['input_price_per_1m', 'output_price_per_1m', 'price_in_image_per_1m', 'price_per_call'] as const) {
      if (!partial || has(k)) {
        const raw = body?.[k];
        const n = raw === '' || raw === null || raw === undefined ? 0 : Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
          throw new BadRequestException({ code: 'INVALID_PRICE', message: '单价格式不合法（需为 0–1000000 的数字）' });
        }
        out[k] = round4(n);
      }
    }
    if (has('is_default')) out.is_default = !!body.is_default;
    if (has('enabled')) out.enabled = !!body.enabled;
    return out;
  }

  private normalizeProtocol(kind: ModelKind, protocolRaw: unknown): string {
    const raw = String(protocolRaw || '').trim().toLowerCase();
    if (kind === 'chat') return 'openai';
    if (kind === 'embedding') {
      if (!raw || raw === 'openai') return 'openai';
      if (raw === MULTIMODAL_PROTOCOL) return MULTIMODAL_PROTOCOL;
      throw new BadRequestException({
        code: 'INVALID_PROTOCOL',
        message: '向量模型协议只支持 openai（普通向量）或 dashscope_multimodal（多模态融合向量）',
      });
    }
    if (kind === 'rerank') {
      if (!raw) return 'dashscope_rerank';
      if (RERANK_PROTOCOLS.has(raw)) return raw;
      throw new BadRequestException({
        code: 'INVALID_PROTOCOL',
        message: '重排模型协议只支持 dashscope_vl_rerank（图文/视频）或 dashscope_rerank（纯文本）',
      });
    }
    if (kind === 'asr') return ASR_PROTOCOL;
    const p = raw || 'bocha';
    if (!SEARCH_PROTOCOLS.has(p)) {
      throw new BadRequestException({ code: 'INVALID_PROTOCOL', message: '搜索模型协议只支持 bocha / tavily / serper / brave / exa' });
    }
    return p;
  }

  private defaultAuthFor(protocol: string, kind: ModelKind): string {
    if (kind !== 'search') return 'bearer';
    if (protocol === 'bocha') return 'bearer';
    if (protocol === 'tavily') return 'body';
    return 'x-api-key';
  }

  private validateRoute(raw: any, kind: ModelKind, protocol: string, idx: number): Record<string, any> {
    const r = raw && typeof raw === 'object' ? raw : {};
    const priorityRaw = r.priority === '' || r.priority === null || r.priority === undefined ? idx : r.priority;
    const priority = Number(priorityRaw);
    if (!Number.isInteger(priority) || priority < 0 || priority > 99) {
      throw new BadRequestException({ code: 'INVALID_ROUTE_PRIORITY', message: `第 ${idx + 1} 条接口优先级需为 0–99 的整数（0=主接口，1起=备用）` });
    }
    const endpoint = String(r.endpoint_url ?? '').trim();
    if (!endpoint || endpoint.length > 1000 || !/^https?:\/\//i.test(endpoint)) {
      throw new BadRequestException({ code: 'INVALID_ROUTE_URL', message: `第 ${idx + 1} 条接口 URL 必填，且必须以 http:// 或 https:// 开头` });
    }
    const readRaw = r.read_endpoint_url === null || r.read_endpoint_url === undefined ? '' : String(r.read_endpoint_url).trim();
    if (readRaw && (readRaw.length > 1000 || !/^https?:\/\//i.test(readRaw))) {
      throw new BadRequestException({ code: 'INVALID_ROUTE_URL', message: `第 ${idx + 1} 条阅读接口 URL 格式不合法` });
    }
    const upRaw = r.upstream_model === null || r.upstream_model === undefined ? '' : String(r.upstream_model).trim();
    if (upRaw && !UPSTREAM_MODEL_RE.test(upRaw)) {
      throw new BadRequestException({ code: 'INVALID_UPSTREAM_MODEL', message: `第 ${idx + 1} 条上游模型名不合法` });
    }
    const authRaw = String(r.auth_type || '').trim() || this.defaultAuthFor(protocol, kind);
    if (!AUTH_TYPES.has(authRaw)) {
      throw new BadRequestException({ code: 'INVALID_AUTH_TYPE', message: `第 ${idx + 1} 条鉴权方式不合法` });
    }
    const timeoutRaw = r.timeout_sec === '' || r.timeout_sec === null || r.timeout_sec === undefined ? 60 : Number(r.timeout_sec);
    if (!Number.isFinite(timeoutRaw) || timeoutRaw < 1 || timeoutRaw > 170) {
      throw new BadRequestException({ code: 'INVALID_TIMEOUT', message: `第 ${idx + 1} 条超时需为 1–170 秒` });
    }
    const headersRaw = r.extra_headers;
    const headers: Record<string, string> = {};
    if (headersRaw !== undefined && headersRaw !== null) {
      if (typeof headersRaw !== 'object' || Array.isArray(headersRaw)) {
        throw new BadRequestException({ code: 'INVALID_HEADERS', message: `第 ${idx + 1} 条额外请求头需为对象` });
      }
      for (const [k, v] of Object.entries(headersRaw)) {
        const kk = String(k).trim();
        if (!kk || !/^[A-Za-z0-9-]{1,64}$/.test(kk)) continue;
        headers[kk] = String(v ?? '').slice(0, 500);
      }
    }
    return {
      id: r.id === undefined || r.id === null || r.id === '' ? null : Number(r.id),
      priority,
      endpoint_url: endpoint,
      read_endpoint_url: readRaw || null,
      upstream_model: upRaw || null,
      auth_type: authRaw,
      extra_headers: headers,
      timeout_sec: Math.floor(timeoutRaw),
      enabled: r.enabled === undefined ? true : !!r.enabled,
      api_key_raw: typeof r.api_key === 'string' ? r.api_key.trim() : '',
    };
  }

  private async saveRoutes(model: string, kind: ModelKind, protocol: string, routesInput: any[]): Promise<void> {
    if (!Array.isArray(routesInput) || routesInput.length === 0) {
      throw new BadRequestException({ code: 'ROUTES_REQUIRED', message: '至少配置一条接口（主接口 URL 必填）' });
    }
    const oldRows: any[] = await this.dataSource.query(
      `SELECT id, api_key_enc, read_endpoint_url, extra_headers FROM ces_ai_routes WHERE model = $1`,
      [model],
    );
    const oldById = new Map<number, any>();
    for (const row of oldRows) oldById.set(Number(row.id), row);
    const seen = new Set<number>();
    const rows: any[] = routesInput.map((raw, idx) => {
      const r = this.validateRoute(raw, kind, protocol, idx);
      const input = raw && typeof raw === 'object' ? raw : {};
      const old = r.id ? oldById.get(r.id) : null;
      if (seen.has(r.priority)) {
        throw new BadRequestException({ code: 'DUPLICATE_ROUTE_PRIORITY', message: `接口优先级 ${r.priority} 重复（0=主接口，1起=备用）` });
      }
      seen.add(r.priority);
      // 后台表单不提交阅读接口 URL / 额外请求头时，按路由 id 保留旧值，避免一次编辑把它们清空
      if (old && input.read_endpoint_url === undefined) {
        r.read_endpoint_url = old.read_endpoint_url || null;
      }
      if (old && input.extra_headers === undefined) {
        r.extra_headers = old.extra_headers && typeof old.extra_headers === 'object' ? old.extra_headers : {};
      }
      let enc = '';
      const rawKey = r.api_key_raw;
      if (rawKey && !rawKey.includes('****')) {
        enc = encryptSecret(rawKey);
      } else if (old) {
        enc = String(old.api_key_enc || '');
      }
      return { ...r, api_key_enc: enc };
    });
    await this.dataSource.transaction(async (mgr) => {
      await mgr.query(`DELETE FROM ces_ai_routes WHERE model = $1`, [model]);
      for (const r of rows) {
        await mgr.query(
          `INSERT INTO ces_ai_routes
             (model, priority, endpoint_url, read_endpoint_url, upstream_model, api_key_enc,
              auth_type, extra_headers, timeout_sec, enabled)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)`,
          [
            model, r.priority, r.endpoint_url, r.read_endpoint_url, r.upstream_model,
            r.api_key_enc || null, r.auth_type, JSON.stringify(r.extra_headers || {}),
            r.timeout_sec, r.enabled,
          ],
        );
      }
    });
  }

  private legacyRouteForProvider(providerRaw: string, upstreamModel: string | null): any | null {
    const provider = String(providerRaw || '').trim().toLowerCase();
    const base = DEFAULT_LEGACY_BASE[provider];
    if (!base) return null;
    return {
      priority: 0,
      endpoint_url: base,
      upstream_model: upstreamModel || null,
      auth_type: 'bearer',
      timeout_sec: 60,
      enabled: true,
      api_key: '',
    };
  }

  private async clearOtherDefaults(model: string, kind: ModelKind): Promise<void> {
    await this.dataSource.query(
      `UPDATE ces_ai_prices SET is_default = false, updated_at = now()
        WHERE kind = $1 AND model <> $2 AND is_default = true`,
      [kind, model],
    );
  }

  async createPrice(body: any): Promise<PriceRow> {
    const v = this.validatePriceFields(body || {}, false);
    const kind = v.kind as ModelKind;
    v.protocol = this.normalizeProtocol(kind, v.protocol);
    v.provider = v.provider || 'custom';
    if (kind === 'search') {
      v.input_price_per_1m = 0;
      v.output_price_per_1m = 0;
      v.price_in_image_per_1m = 0;
    } else if (kind === 'embedding') {
      v.output_price_per_1m = 0;
      v.price_per_call = 0;
      if (v.protocol !== MULTIMODAL_PROTOCOL) v.price_in_image_per_1m = 0;
    } else if (kind === 'asr') {
      v.price_per_call = 0;
      v.price_in_image_per_1m = 0;
    } else if (kind === 'rerank') {
      // 重排无生成输出、不按次计费；图片 token 单独计价（dashscope_vl_rerank），保留 price_in_image_per_1m
      v.output_price_per_1m = 0;
      v.price_per_call = 0;
    } else {
      v.price_per_call = 0;
      v.price_in_image_per_1m = 0;
    }
    const exist: any[] = await this.dataSource.query(
      `SELECT 1 FROM ces_ai_prices WHERE model = $1 LIMIT 1`,
      [v.model],
    );
    if (exist.length) throw new ConflictException({ code: 'MODEL_EXISTS', message: '该模型已存在' });
    let routesInput = body?.routes;
    if (!Array.isArray(routesInput) || routesInput.length === 0) {
      const legacy = this.legacyRouteForProvider(v.provider, v.upstream_model ?? null);
      if (legacy) routesInput = [legacy];
    }
    if (!Array.isArray(routesInput) || routesInput.length === 0) {
      throw new BadRequestException({ code: 'ROUTES_REQUIRED', message: '请至少配置一条接口（接口 URL + 模型名）' });
    }
    const defRows: any[] = await this.dataSource.query(
      `SELECT 1 FROM ces_ai_prices WHERE kind = $1 AND is_default = true LIMIT 1`,
      [kind],
    );
    const makeDefault = v.is_default === true || defRows.length === 0;
    if (makeDefault) await this.clearOtherDefaults(v.model, kind);
    await this.dataSource.query(
      `INSERT INTO ces_ai_prices
         (model, kind, provider, protocol, upstream_model, input_price_per_1m, output_price_per_1m,
          price_per_call, is_default, enabled, price_in_image_per_1m)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        v.model, kind, v.provider, v.protocol, v.upstream_model ?? null,
        v.input_price_per_1m ?? 0, v.output_price_per_1m ?? 0, v.price_per_call ?? 0,
        makeDefault, v.enabled === undefined ? true : v.enabled, v.price_in_image_per_1m ?? 0,
      ],
    );
    await this.saveRoutes(v.model, kind, v.protocol, routesInput);
    return (await this.getPrice(v.model)) as PriceRow;
  }

  async updatePrice(model: string, body: any): Promise<PriceRow> {
    const old = await this.getPrice(model);
    if (!old) throw new NotFoundException({ code: 'MODEL_NOT_FOUND', message: '模型不存在' });
    const v = this.validatePriceFields(body || {}, true);
    const kind = (v.kind || old.kind) as ModelKind;
    if (Object.prototype.hasOwnProperty.call(v, 'kind')) v.kind = kind;
    if (Object.prototype.hasOwnProperty.call(v, 'protocol') || Object.prototype.hasOwnProperty.call(v, 'kind')) {
      v.protocol = this.normalizeProtocol(kind, v.protocol ?? (kind === old.kind ? old.protocol : undefined));
    }
    // 价格字段按类型归零，避免切换类型残留错价。
    // ⚠️ 必须「无条件写 0」而不是仅在请求体带了该字段时归零：否则只改 kind/protocol 且不传
    //    price_in_image_per_1m 时旧图片单价留在库里，日后切回多模态会复活旧价参与计费。
    const effProtocol = String(v.protocol ?? (kind === old.kind ? old.protocol : '') ?? '').toLowerCase();
    if (kind === 'search') {
      if (v.input_price_per_1m !== undefined) v.input_price_per_1m = 0;
      if (v.output_price_per_1m !== undefined) v.output_price_per_1m = 0;
      v.price_in_image_per_1m = 0;
    } else if (kind === 'embedding') {
      if (v.output_price_per_1m !== undefined) v.output_price_per_1m = 0;
      v.price_per_call = 0;
      // 只有多模态融合向量才允许图片单价；切回普通向量时无条件清掉图片价
      if (effProtocol !== MULTIMODAL_PROTOCOL) v.price_in_image_per_1m = 0;
    } else if (kind === 'asr') {
      v.price_per_call = 0;
      v.price_in_image_per_1m = 0;
    } else if (kind === 'rerank') {
      // 重排无输出价/按次价；图片单价保留（与多模态向量同口径，切协议不强制清零，避免旧价残留误用）
      if (v.output_price_per_1m !== undefined) v.output_price_per_1m = 0;
      v.price_per_call = 0;
    } else {
      v.price_per_call = 0;
      v.price_in_image_per_1m = 0;
    }
    const sets: string[] = [];
    const vals: any[] = [];
    let idx = 1;
    for (const k of [
      'kind', 'provider', 'protocol', 'upstream_model', 'input_price_per_1m',
      'output_price_per_1m', 'price_in_image_per_1m', 'price_per_call', 'is_default', 'enabled',
    ]) {
      if (Object.prototype.hasOwnProperty.call(v, k)) {
        sets.push(`${k} = $${idx++}`);
        vals.push(v[k]);
      }
    }
    if (v.is_default === true) await this.clearOtherDefaults(model, kind);
    if (sets.length) {
      vals.push(model);
      await this.dataSource.query(
        `UPDATE ces_ai_prices SET ${sets.join(', ')}, updated_at = now()
          WHERE model = $${idx}`,
        vals,
      );
    }
    if (Array.isArray(body?.routes)) {
      const protocol = v.protocol || old.protocol || this.normalizeProtocol(kind, undefined);
      await this.saveRoutes(model, kind, protocol, body.routes);
    } else if (Object.prototype.hasOwnProperty.call(v, 'kind') || Object.prototype.hasOwnProperty.call(v, 'protocol')) {
      // 只改类型/协议时，把现有路由按新协议重存（校验优先级/URL 不变）
      const cur = (old.routes || []).map((r) => ({
        id: r.id,
        priority: r.priority,
        endpoint_url: r.endpoint_url,
        read_endpoint_url: r.read_endpoint_url,
        upstream_model: r.upstream_model,
        auth_type: r.auth_type,
        extra_headers: r.extra_headers,
        timeout_sec: r.timeout_sec,
        enabled: r.enabled,
        api_key: '',
      }));
      if (cur.length) await this.saveRoutes(model, kind, v.protocol || old.protocol || this.normalizeProtocol(kind, undefined), cur);
    }
    return (await this.getPrice(model)) as PriceRow;
  }

  /** 有历史用量 → 只停用（历史账单不可断）；无历史 → 物理删除（路由级联删除） */
  async deletePrice(model: string): Promise<{ deleted: boolean; disabled: boolean; model: string; message: string }> {
    const old = await this.getPrice(model);
    if (!old) throw new NotFoundException({ code: 'MODEL_NOT_FOUND', message: '模型不存在' });
    const used: any[] = await this.dataSource.query(
      `SELECT 1 FROM ces_ai_usage WHERE model = $1 LIMIT 1`,
      [model],
    );
    if (used.length) {
      await this.dataSource.query(
        `UPDATE ces_ai_prices SET enabled = false, is_default = false, updated_at = now() WHERE model = $1`,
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
    month_image_tokens: number;
    month_calls: number;
    month_cost_cny: number;
    today_tokens: number;
    today_cost_cny: number;
    by_model: Array<{ model: string; kind: string; calls: number; tokens: number; image_tokens: number; cost_cny: number }>;
  }> {
    const rows: any[] = await this.dataSource.query(
      `SELECT
         COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_tokens,
         COALESCE(SUM(prompt_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_prompt_tokens,
         COALESCE(SUM(completion_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_completion_tokens,
         COALESCE(SUM(image_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_image_tokens,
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
              COUNT(*)::int AS calls,
              COALESCE(SUM(total_tokens), 0)::bigint AS tokens,
              COALESCE(SUM(image_tokens), 0)::bigint AS image_tokens,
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
      month_image_tokens: num(r.month_image_tokens),
      month_calls: num(r.month_calls),
      month_cost_cny: round4(num(r.month_cost_cny)),
      today_tokens: num(r.today_tokens),
      today_cost_cny: round4(num(r.today_cost_cny)),
      by_model: byModel.map((m) => ({
        model: m.model,
        kind: m.kind,
        calls: num(m.calls),
        tokens: num(m.tokens),
        image_tokens: num(m.image_tokens),
        cost_cny: round4(num(m.cost_cny)),
      })),
    };
  }

  /** 下发给 CES 的模型清单（不含接口 URL / Key / 路由） */
  modelCatalog(prices: PriceRow[]): Record<string, any> {
    const items = prices.map((p) => ({
      model: p.model,
      kind: p.kind,
      protocol: p.protocol,
      is_default: !!p.is_default,
      enabled: !!p.enabled,
      input_price_per_1m: p.input_price_per_1m,
      output_price_per_1m: p.output_price_per_1m,
      price_in_image_per_1m: p.price_in_image_per_1m,
      price_per_call: p.price_per_call,
    }));
    const pickDefault = (kind: ModelKind) =>
      items.find((p) => p.kind === kind && p.is_default)?.model ||
      items.find((p) => p.kind === kind)?.model || null;
    return {
      models: items,
      prices: items,
      default_chat_model: pickDefault('chat'),
      default_embedding_model: pickDefault('embedding'),
      default_search_model: pickDefault('search'),
      default_asr_model: pickDefault('asr'),
      default_rerank_model: pickDefault('rerank'),
      default_model: pickDefault('chat'),
    };
  }

  /**
   * 钱包快照（device/check 心跳 & ai/me 共用）：首次触达自动建钱包（赠 10 元，幂等）。
   * 字段名是 CES 侧契约：balance / balance_updated_at / wallet_seq / currency。
   * balance 原样 4 位小数下发（CES 按差额对齐本地余额；截成 2 位会造成每次心跳写微量 adjust）。
   */
  async walletSnapshot(userId: string): Promise<{
    balance: number;
    balance_updated_at: string | null;
    currency: string;
    wallet_seq: number;
  }> {
    const w = await this.wallet.ensureWallet(userId);
    return {
      balance: w.balance,
      balance_updated_at: w.updated_at,
      currency: WALLET_CURRENCY,
      wallet_seq: w.seq,
    };
  }

  /**
   * GET /api/ces/ai/usage —— 账号级逐笔用量（只读，B2 客户端对账）。
   * 返回本账号（auth.userId）在 since 之后的计量行：钱包是多设备共享的账号级实体，
   * 因此这里返回同账号全部设备的调用（不含消息内容/上游 key）。
   * - since：ISO8601 或 Unix 秒/毫秒；缺省/非法 → 最近 24h
   * - limit：默认 200，最大 500（超出夹紧）
   * 走索引 idx_ces_ai_usage_user_created (user_id, created_at DESC)。
   */
  async usageForUser(
    userId: string,
    opts: { since?: string; limit?: string } = {},
  ): Promise<{
    since: string;
    limit: number;
    items: Array<{
      request_id: string;
      device_id: string;
      kind: string;
      model: string;
      status: string;
      error_code: string | null;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      cost_cny: number;
      created_at: string;
    }>;
  }> {
    let limit = Math.floor(Number(opts.limit));
    if (!Number.isFinite(limit) || limit <= 0) limit = 200;
    if (limit > 500) limit = 500;
    let sinceDate: Date;
    const raw = String(opts.since || '').trim();
    if (raw) {
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) {
        sinceDate = new Date(num > 1e12 ? num : num * 1000);
      } else {
        sinceDate = new Date(raw);
      }
      if (Number.isNaN(sinceDate.getTime())) sinceDate = new Date(Date.now() - 24 * 3600 * 1000);
    } else {
      sinceDate = new Date(Date.now() - 24 * 3600 * 1000);
    }
    const rows: any[] = await this.dataSource.query(
      `SELECT request_id, device_id, kind, model, status, error_code,
              prompt_tokens, completion_tokens, total_tokens, cost_cny, created_at
         FROM ces_ai_usage
        WHERE user_id = $1 AND created_at >= $2
        ORDER BY created_at DESC
        LIMIT $3`,
      [userId, sinceDate.toISOString(), limit],
    );
    return {
      since: sinceDate.toISOString(),
      limit,
      items: (rows || []).map((r) => ({
        request_id: String(r.request_id || ''),
        device_id: String(r.device_id || ''),
        kind: String(r.kind || ''),
        model: String(r.model || ''),
        status: String(r.status || ''),
        error_code: r.error_code ?? null,
        prompt_tokens: Number(r.prompt_tokens) || 0,
        completion_tokens: Number(r.completion_tokens) || 0,
        total_tokens: Number(r.total_tokens) || 0,
        cost_cny: Number(r.cost_cny) || 0,
        created_at:
          r.created_at instanceof Date
            ? r.created_at.toISOString()
            : new Date(r.created_at).toISOString(),
      })),
    };
  }

  /** GET /api/ces/device/check —— 任意情况 2xx 返回，结果看 body（CES 客户端契约） */
  async deviceCheck(body: any, fpRaw?: unknown): Promise<Record<string, any>> {
    // touch=true：本次心跳回带 remaining_rebinds，并刷新 ces_device_fp.last_seen_at / last_score
    const auth = await this.authenticate(body?.device_token, body?.device_id, fpRaw, { touch: true });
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
      // 设备指纹不匹配 / 换机额度用完：与 REAUTH 一样是失败回执（不写心跳计数）
      if (auth.code === 'DEVICE_MISMATCH' || auth.code === 'REBIND_LIMIT_REACHED') {
        return { valid: false, code: auth.code, message: auth.message };
      }
      return { valid: false, code: 'REAUTH', message: auth.message };
    }
    const [ai, prices, wallet] = await Promise.all([
      this.overviewForUser(auth.userId),
      this.listPrices(true),
      this.walletSnapshot(auth.userId),
    ]);
    // 心跳序号 + 服务器时间锚（migrations/0055）：
    //   - 单语句原子自增，序号与时间同取 DB 时钟（多实例 / NTP 微调不会出现时间锚倒退）；
    //   - 按 plugin_devices.id 计数：同机多账号各计各的，token 轮换/软删复用同一行不重置；
    //   - 仅校验成功分支写，失败回执（REAUTH / SUBSCRIPTION_EXPIRED / WRONG_PLUGIN）不走这里；
    //   - 取不到计数行时 fail-closed 抛错，绝不回落到 0（否则客户端静默忽略，防重放形同虚设）。
    if (!auth.deviceRowId) throw new Error('device heartbeat counter unavailable: missing device row id');
    const hb: any[] = await this.dataSource.query(
      `INSERT INTO ces_device_heartbeat (device_row_id, heartbeat_seq, last_heartbeat_at)
       VALUES ($1, 1, now())
       ON CONFLICT (device_row_id) DO UPDATE
         SET heartbeat_seq = ces_device_heartbeat.heartbeat_seq + 1,
             last_heartbeat_at = now()
       RETURNING heartbeat_seq, (extract(epoch FROM now()))::bigint AS server_time_ts`,
      [auth.deviceRowId],
    );
    if (!hb[0]) throw new Error('device heartbeat counter unavailable');
    return {
      valid: true,
      // 设备指纹回执（CR-20270103-P1 v2）：off 时 status=disabled / score=null
      device_fp: auth.fp || { status: 'disabled', score: null, bound_at: null, remaining_rebinds: null },
      status: auth.subscription?.status ?? 'active',
      plan: auth.subscription?.plan ?? null,
      tier: isTeamTier(auth.subscription) ? 'team' : 'personal',
      expires_at: auth.expiresAt,
      // CES 客户端契约（license.py）：顶层字段，整数 Unix 秒 + 单调递增序号
      server_time_ts: Number(hb[0].server_time_ts),
      heartbeat_seq: Number(hb[0].heartbeat_seq),
      plugin: auth.plugin,
      owner_user_id: auth.userId,
      owner_email: maskEmail(auth.ownerEmail),
      ai: {
        month_tokens: ai.month_tokens,
        month_prompt_tokens: ai.month_prompt_tokens,
        month_completion_tokens: ai.month_completion_tokens,
        month_image_tokens: ai.month_image_tokens,
        month_calls: ai.month_calls,
        month_cost_cny: ai.month_cost_cny,
        today_tokens: ai.today_tokens,
        today_cost_cny: ai.today_cost_cny,
        by_model: ai.by_model,
        // ── 平台 AI 钱包（migrations/0053）──
        balance: wallet.balance,
        balance_updated_at: wallet.balance_updated_at,
        currency: wallet.currency,
        wallet_seq: wallet.wallet_seq,
        ...this.modelCatalog(prices),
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
         UNION
         SELECT DISTINCT user_id FROM ces_ai_wallet
       ),
       agg AS (
         SELECT user_id,
           COUNT(*) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START})::int AS month_calls,
           COALESCE(SUM(prompt_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_prompt_tokens,
           COALESCE(SUM(completion_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_completion_tokens,
           COALESCE(SUM(total_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_tokens,
           COALESCE(SUM(image_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0)::bigint AS month_image_tokens,
           COALESCE(SUM(cost_cny) FILTER (WHERE status = 'ok' AND created_at >= ${MONTH_START}), 0) AS month_cost_cny,
           COALESCE(SUM(total_tokens) FILTER (WHERE status = 'ok' AND created_at >= ${DAY_START}), 0)::bigint AS today_tokens,
           COALESCE(SUM(cost_cny) FILTER (WHERE status = 'ok' AND created_at >= ${DAY_START}), 0) AS today_cost_cny,
           MAX(created_at) FILTER (WHERE status = 'ok') AS last_call_at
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
       led AS (
         -- 累计入账/消耗由流水派生（不冗余存列，未来新增 payment/refund 口径不漂移）
         SELECT user_id,
                COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0) AS total_recharged,
                COALESCE(SUM(-amount) FILTER (WHERE amount < 0), 0) AS total_consumed
           FROM ces_ai_wallet_ledger
          GROUP BY user_id
       ),
       base AS (
         SELECT cu.user_id, u.email, u.name,
                COALESCE(dev.devices, 0)::int AS devices,
                COALESCE(a.month_calls, 0)::int AS month_calls,
                COALESCE(a.month_prompt_tokens, 0)::bigint AS month_prompt_tokens,
                COALESCE(a.month_completion_tokens, 0)::bigint AS month_completion_tokens,
                COALESCE(a.month_tokens, 0)::bigint AS month_tokens,
                COALESCE(a.month_image_tokens, 0)::bigint AS month_image_tokens,
                COALESCE(a.month_cost_cny, 0) AS month_cost_cny,
                COALESCE(a.today_tokens, 0)::bigint AS today_tokens,
                COALESCE(a.today_cost_cny, 0) AS today_cost_cny,
                a.last_call_at,
                COALESCE(w.balance, 0) AS balance,
                w.updated_at AS wallet_updated_at,
                COALESCE(led.total_recharged, 0) AS total_recharged,
                COALESCE(led.total_consumed, 0) AS total_consumed
           FROM ces_users cu
           JOIN users u ON u.id = cu.user_id
           LEFT JOIN agg a ON a.user_id = cu.user_id
           LEFT JOIN dev ON dev.user_id = cu.user_id
           LEFT JOIN ces_ai_wallet w ON w.user_id = cu.user_id
           LEFT JOIN led ON led.user_id = cu.user_id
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
      month_image_tokens: num(r.month_image_tokens),
      month_cost_cny: round4(num(r.month_cost_cny)),
      today_tokens: num(r.today_tokens),
      today_cost_cny: round4(num(r.today_cost_cny)),
      last_call_at: iso(r.last_call_at),
      // ── 钱包（migrations/0053）──
      balance: round4(num(r.balance)),
      total_recharged: round4(num(r.total_recharged)),
      total_consumed: round4(num(r.total_consumed)),
      wallet_updated_at: iso(r.wallet_updated_at),
    }));

    const sumRows: any[] = await this.dataSource.query(
      `SELECT
         COUNT(DISTINCT user_id)::int AS customers,
         COALESCE(SUM(total_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_tokens,
         COALESCE(SUM(image_tokens) FILTER (WHERE created_at >= ${MONTH_START}), 0)::bigint AS month_image_tokens,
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
        month_image_tokens: num(s.month_image_tokens),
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
              COALESCE(SUM(image_tokens), 0)::bigint AS image_tokens,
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
              COALESCE(SUM(image_tokens), 0)::bigint AS image_tokens,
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
        acc.image_tokens += num(r.image_tokens);
        acc.cost_cny += num(r.cost_cny);
        return acc;
      },
      { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, image_tokens: 0, cost_cny: 0 },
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
        image_tokens: tot.image_tokens,
        cost_cny: round4(tot.cost_cny),
      },
      by_model: byModel.map((r) => ({
        model: r.model,
        kind: r.kind,
        calls: num(r.calls),
        prompt_tokens: num(r.prompt_tokens),
        completion_tokens: num(r.completion_tokens),
        total_tokens: num(r.total_tokens),
        image_tokens: num(r.image_tokens),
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
        image_tokens: num(r.image_tokens),
        cost_cny: round4(num(r.cost_cny)),
      })),
    };
  }

  // ───────────────────────── 记账（AI 网关调用） ─────────────────────────

  async recordUsage(entry: {
    userId: string;
    deviceId: string;
    kind: 'chat' | 'embedding' | 'search' | 'asr' | 'rerank';
    model: string;
    promptTokens: number;
    cacheHitTokens: number;
    completionTokens: number;
    totalTokens: number;
    inputPrice: number;
    outputPrice: number;
    /** 多模态向量：图片输入 token 与单价（文本输入仍走 promptTokens / inputPrice） */
    imageTokens?: number;
    imagePrice?: number;
    billingUnit?: 'token' | 'call';
    calls?: number;
    callPrice?: number;
    routeId?: number | null;
    status: 'ok' | 'error';
    errorCode?: string | null;
    requestId?: string;
  }): Promise<number> {
    const billingUnit: 'token' | 'call' =
      entry.billingUnit || (entry.kind === 'search' ? 'call' : 'token');
    const calls = Math.max(1, Math.floor(entry.calls || 1));
    const callPrice = Math.max(0, Number(entry.callPrice || 0));
    const imageTokens = Math.max(0, Math.floor(entry.imageTokens || 0));
    const imagePrice = Math.max(0, Number(entry.imagePrice || 0));
    const cost =
      entry.status === 'ok'
        ? billingUnit === 'call'
          ? round4(calls * callPrice)
          : round4(
              (entry.promptTokens / 1e6) * entry.inputPrice +
                (imageTokens / 1e6) * imagePrice +
                (entry.completionTokens / 1e6) * entry.outputPrice,
            )
        : 0;
    // 经持久队列（Bull + Redis）落库：DB 抖动自动重试、Redis 不可用降级同步直写（带重试）。
    // record() 永不抛出 —— 记账失败不能把已成功的上游响应变成 5xx；最终失败会打含 request_id/cost 的 error 日志。
    await this.usageQueue.record({
      userId: entry.userId,
      deviceId: entry.deviceId,
      kind: entry.kind,
      model: entry.model,
      promptTokens: entry.promptTokens,
      cacheHitTokens: entry.cacheHitTokens,
      completionTokens: entry.completionTokens,
      totalTokens: entry.totalTokens,
      inputPrice: entry.inputPrice,
      outputPrice: entry.outputPrice,
      costCny: cost,
      status: entry.status,
      errorCode: entry.errorCode || null,
      requestId: entry.requestId || randomUUID(),
      billingUnit,
      calls,
      callPrice,
      routeId: entry.routeId ?? null,
      imageTokens,
      imagePrice,
    });
    return cost;
  }
}
