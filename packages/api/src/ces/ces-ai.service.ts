import { HttpException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CesService, GatewayRoute, PriceRow } from './ces.service';
import { CesWalletService } from './ces-wallet.service';
import { SystemMetricsService } from '../common/system-metrics.service';

/** 单次上游调用默认超时：120s（main.ts 对 /api/ces/ai/ 的响应超时放宽到 180s，留出余量） */
function upstreamTimeoutMs(): number {
  const n = Number(process.env.CES_AI_UPSTREAM_TIMEOUT_MS || 120000);
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 170000) : 120000;
}

/** 每设备每分钟调用上限（防单个设备令牌滥用烧上游 token；不依赖 Redis） */
function deviceRatePerMin(): number {
  const n = Number(process.env.CES_AI_RATE_PER_MIN || 300);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 300;
}

/** 重排每设备每分钟上限（可失败降级，单独限流避免拖慢回复/烧上游 token） */
function rerankRatePerMin(): number {
  const n = Number(process.env.CES_RERANK_RATE_PER_MIN || 60);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60;
}

/** 重排全局每分钟上限（多客户共享；默认 5000，可用 CES_RERANK_GLOBAL_RATE_PER_MIN 调整） */
function rerankGlobalRatePerMin(): number {
  const n = Number(process.env.CES_RERANK_GLOBAL_RATE_PER_MIN || 5000);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5000;
}

function upstreamConfig(provider: string): { base: string; key: string } {
  const p = String(provider || '').trim().toLowerCase();
  const prefix = 'LLM_UPSTREAM_' + p.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const defaultBase =
    p === 'deepseek'
      ? 'https://api.deepseek.com'
      : p === 'dashscope'
        ? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
        : '';
  const base = String(process.env[`${prefix}_BASE`] || defaultBase || '').replace(/\/+$/, '');
  const key = String(
    process.env[`${prefix}_KEY`] ||
      (p === 'deepseek' ? process.env.DEEPSEEK_API_KEY : '') ||
      (p === 'dashscope' ? process.env.DASHSCOPE_API_KEY : '') ||
      '',
  ).trim();
  return { base, key };
}

const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MODELS_CACHE_TTL_MS = 300_000;

export type UpstreamModelItem = { id: string; owned_by?: string; name?: string };

/** 网关支持的模型类型（与 ces_ai_prices.kind 的 CHECK 约束一致） */
type GatewayKind = 'chat' | 'embedding' | 'search' | 'asr' | 'rerank';

/** 不支持 GET /models 或密钥不可用时的常用预设（仅给人选，不参与鉴权） */
const UPSTREAM_MODEL_PRESETS: Record<string, UpstreamModelItem[]> = {
  // 阿里云百炼 OpenAI 兼容模式不提供 GET /models（会 401/404），给常用预设，可手填其他模型名
  dashscope: [
    { id: 'text-embedding-v3' },
    { id: 'text-embedding-v4' },
    { id: 'qwen-plus' },
    { id: 'qwen-max' },
    { id: 'qwen-flash' },
  ],
};

function upstreamKeyEnvNames(provider: string): string[] {
  const prefix = 'LLM_UPSTREAM_' + provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const out = [`${prefix}_KEY`];
  if (provider === 'deepseek') out.push('DEEPSEEK_API_KEY');
  if (provider === 'dashscope') out.push('DASHSCOPE_API_KEY');
  return out;
}

function intOf(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 统一错误体（OpenAI-ish）：{ error: { code, message } } + 合适 HTTP 状态 */
function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}

/**
 * 平台 AI 网关：用平台自己的上游 key 转发 chat / embeddings，并按真实 usage 记 token 账。
 *
 * 入站只认设备头（X-CES-Device-Id / X-CES-Device-Token），鉴权复用 CesService.authenticate：
 * 设备有效 + 归属 CES业务中台 + 绑定的那一档订阅在期，否则 401 REAUTH / 402 SUBSCRIPTION_EXPIRED。
 * 钱包（2026-12-20 起）：按真实 usage 扣平台钱包余额（migrations/0053）；调用前余额 <= 0 返回
 * 402 AI_BALANCE_EXHAUSTED（独立错误码，绝不复用 SUBSCRIPTION_EXPIRED）；失败调用记一行
 * status=error（cost=0）便于排障，不扣钱包。
 */
@Injectable()
export class CesAiService {
  private readonly logger = new Logger('CesAiService');
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private readonly modelsCache = new Map<string, { at: number; models: UpstreamModelItem[] }>();

  constructor(
    private readonly ces: CesService,
    private readonly wallet: CesWalletService,
    private readonly metrics: SystemMetricsService,
  ) {}

  /**
   * 后台「从上游拉取可用模型」：管理端选模型时直接挑真实上游 ID，避免手填错名 404。
   *   - provider=deepseek：请求上游 GET {base}/models（OpenAI 风格）并缓存 5 分钟；
   *   - provider=dashscope：百炼 compatible-mode 不支持 GET /models，直接返回常用预设；
   *   - 未配置平台密钥：返回 configured=false + 缺失的 env 变量名，前端提示但不报错。
   * 只做选项发现，不参与计费/鉴权；保存单价仍走 /prices（upstream_model 可手填）。
   */
  async listUpstreamModels(providerRaw: unknown, refresh = false): Promise<Record<string, any>> {
    const provider = String(providerRaw || '').trim().toLowerCase();
    if (!provider || !PROVIDER_RE.test(provider)) {
      fail(400, 'INVALID_PROVIDER', 'provider 只能包含小写字母/数字/_/-，长度 1-32');
    }
    const { base, key } = upstreamConfig(provider);
    const envNames = upstreamKeyEnvNames(provider);
    if (!base || !key) {
      return {
        provider,
        configured: false,
        source: 'none',
        models: [],
        message: `未配置上游密钥：请在平台环境变量设置 ${envNames.join(' 或 ')}（可选 ${'LLM_UPSTREAM_' + provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BASE）`,
        fetched_at: new Date().toISOString(),
      };
    }
    const preset = UPSTREAM_MODEL_PRESETS[provider];
    if (provider === 'dashscope') {
      return {
        provider,
        configured: true,
        source: 'preset',
        models: preset || [],
        message: '百炼(compatible-mode) 不支持自动拉取模型列表，已给出常见预设；其他模型名可手填',
        fetched_at: new Date().toISOString(),
      };
    }
    if (!refresh) {
      const c = this.modelsCache.get(provider);
      if (c && Date.now() - c.at < MODELS_CACHE_TTL_MS) {
        return {
          provider,
          configured: true,
          source: 'upstream',
          cached: true,
          models: c.models,
          fetched_at: new Date(c.at).toISOString(),
        };
      }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(upstreamTimeoutMs(), 15_000));
    let resp: Response;
    let text = '';
    try {
      resp = await fetch(`${base}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
        signal: ctrl.signal,
      });
      // 读 body 也放进超时范围内：只在拿到响应头时 clearTimeout 的话，上游返回头后
      // 挂住 body 会让请求一直等到全局 30s 超时
      text = await resp.text();
    } catch (e: any) {
      if (e?.name === 'AbortError') fail(504, 'UPSTREAM_TIMEOUT', `拉取 ${provider} 上游模型列表超时`);
      fail(502, 'UPSTREAM_NETWORK', `无法连接 ${provider} 上游模型服务`);
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      const um = this.upstreamErrorMessage(text);
      if (preset && [401, 403, 404, 405].includes(resp.status)) {
        return {
          provider,
          configured: true,
          source: 'preset',
          models: preset,
          message: `上游不提供模型列表（HTTP ${resp.status}），已给出常见预设；其他模型名可手填`,
          fetched_at: new Date().toISOString(),
        };
      }
      this.logger.warn(`list upstream models failed provider=${provider} status=${resp.status}`);
      fail(
        502,
        `UPSTREAM_HTTP_${resp.status}`,
        `拉取 ${provider} 上游模型列表失败（${resp.status}）${um ? '：' + um : ''}`,
      );
    }
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      fail(502, 'UPSTREAM_BAD_RESPONSE', `${provider} 上游模型列表返回非 JSON`);
    }
    const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : null;
    if (!arr) fail(502, 'UPSTREAM_BAD_RESPONSE', `${provider} 上游模型列表格式不符合 OpenAI /models`);
    const seen = new Set<string>();
    const models: UpstreamModelItem[] = [];
    for (const x of arr) {
      const id = String(x?.id ?? x?.model ?? x?.name ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const item: UpstreamModelItem = { id };
      if (x?.owned_by) item.owned_by = String(x.owned_by).slice(0, 64);
      if (x?.name) item.name = String(x.name).slice(0, 64);
      models.push(item);
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    this.modelsCache.set(provider, { at: Date.now(), models });
    return {
      provider,
      configured: true,
      source: 'upstream',
      cached: false,
      models,
      fetched_at: new Date().toISOString(),
    };
  }

  private checkRate(deviceId: string, limitOverride?: number, bucketPrefix = ''): void {
    const now = Date.now();
    const limit = limitOverride ?? deviceRatePerMin();
    const key = bucketPrefix ? `${bucketPrefix}:${deviceId}` : deviceId;
    let b = this.buckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + 60_000 };
      this.buckets.set(key, b);
      if (this.buckets.size > 5000) {
        for (const [k, v] of this.buckets) if (now >= v.resetAt) this.buckets.delete(k);
      }
    }
    b.count += 1;
    if (b.count > limit) {
      fail(
        429,
        'RATE_LIMITED',
        bucketPrefix === 'rerank-global'
          ? `重排服务请求过于频繁（全局每分钟上限 ${limit} 次），请稍后重试`
          : `调用过于频繁（每设备每分钟上限 ${limit} 次），请稍后重试`,
      );
    }
  }

  private async authOrFail(headers: Record<string, any>) {
    const token = headers['x-ces-device-token'];
    const did = headers['x-ces-device-id'];
    const fp = headers['x-ces-device-fp'];
    const auth = await this.ces.authenticate(token, did, fp);
    if (!auth.ok) {
      if (auth.code === 'SUBSCRIPTION_EXPIRED') {
        fail(402, 'SUBSCRIPTION_EXPIRED', auth.message);
      }
      if (auth.code === 'WRONG_PLUGIN') {
        fail(403, 'WRONG_PLUGIN', auth.message);
      }
      if (auth.code === 'DEVICE_MISMATCH' || auth.code === 'REBIND_LIMIT_REACHED') {
        fail(401, auth.code, auth.message);
      }
      fail(401, 'REAUTH', auth.message);
    }
    // 钱包门禁：首次调用自动建钱包（赠 10 元，幂等）；余额 <= 0 直接拒绝，不调上游。
    // 独立错误码 AI_BALANCE_EXHAUSTED —— CES 侧据此走「余额耗尽转人工」，不能当成订阅到期。
    const wallet = await this.wallet.ensureWallet(auth.userId);
    if (wallet.balance <= 0) {
      fail(402, 'AI_BALANCE_EXHAUSTED', 'AI 余额已用完，请联系微信充值');
    }
    return auth;
  }

  private breakers = new Map<number, { fail: number; openAt: number }>();

  private breakerOpen(routeId: number): boolean {
    const b = this.breakers.get(routeId);
    if (!b || !b.openAt) return false;
    if (Date.now() - b.openAt >= 300_000) {
      // 冷却结束 → 半开：允许一次试探
      b.openAt = 0;
      b.fail = 4;
      return false;
    }
    return true;
  }

  private recordRouteFail(routeId: number): void {
    const b = this.breakers.get(routeId) || { fail: 0, openAt: 0 };
    b.fail += 1;
    if (b.fail >= 5) b.openAt = Date.now();
    this.breakers.set(routeId, b);
  }

  private recordRouteOk(routeId: number): void {
    this.breakers.delete(routeId);
  }

  private async resolveModel(modelRaw: unknown, expectKind: GatewayKind): Promise<{
    price: PriceRow;
    routes: GatewayRoute[];
  }> {
    const model = String(modelRaw || '').trim();
    if (!model) fail(400, 'NO_MODEL', '缺少 model 参数');
    const price = await this.ces.getPrice(model, false);
    if (!price) fail(404, 'NO_MODEL', `模型 ${model} 未在平台模型表中配置`);
    if (!price.enabled) fail(403, 'MODEL_DISABLED', `模型 ${model} 已停用`);
    if (price.kind !== expectKind) {
      fail(400, 'MODEL_KIND_MISMATCH', `模型 ${model} 类型为 ${price.kind}，不能用于 ${expectKind} 接口`);
    }
    let routes = await this.ces.getGatewayRoutes(model);
    const env = price.provider && price.provider !== 'custom' ? upstreamConfig(price.provider) : { base: '', key: '' };
    routes = routes
      .map((r) => ({
        ...r,
        endpoint_url: String(r.endpoint_url || env.base || '').replace(/\/+$/, ''),
        api_key: r.api_key || env.key || '',
      }))
      .filter((r) => !!r.endpoint_url);
    if (!routes.length) {
      fail(503, 'UPSTREAM_NOT_CONFIGURED', `模型 ${model} 未配置可用接口（请在平台后台添加接口 URL）`);
    }
    return { price, routes };
  }

  /**
   * 接口地址归一化 + 拼接。
   * 后台常直接粘贴「Base URL」（如 https://{workspace}.cn-beijing.maas.aliyuncs.com/api/v1），
   * 直接 POST 到 /api/v1 会被上游 404 Api not found；这里按协议自动补全真实端点：
   *   - DashScope 原生（多模态向量 / ASR）：{origin}/api/v1/services/...
   *   - 百炼 OpenAI 兼容（chat / 普通向量）：{origin}/compatible-mode/v1/{chat/completions|embeddings}
   * 已有完整路径的原样保留（兼容自定义代理地址）。
   */
  private buildUrl(route: GatewayRoute, kind: GatewayKind, protocol: string): string {
    const raw = String(route.endpoint_url || '').replace(/\/+$/, '');
    // 只有域名，或只有 /v1 | /api/v1 | /compatible-mode/v1 的 Base URL（group1 为 origin）
    const baseMatch = /^(https?:\/\/[^/]+?)(?:\/(?:api|compatible-mode)\/v1|\/v1)?$/i.exec(raw);
    const origin = baseMatch ? baseMatch[1] : '';
    const isAliyun = (() => {
      try {
        const h = new URL(raw).hostname.toLowerCase();
        return /(^|\.)aliyuncs\.com$/.test(h) && (/(^|\.)maas\.aliyuncs\.com$/.test(h) || h.includes('dashscope'));
      } catch {
        return false;
      }
    })();
    if (kind === 'chat') {
      if (origin && isAliyun) return `${origin}/compatible-mode/v1/chat/completions`;
      return /\/chat\/completions$/i.test(raw) ? raw : `${raw}/chat/completions`;
    }
    if (kind === 'embedding') {
      if (protocol === 'dashscope_multimodal') {
        // 多模态融合向量：完整端点原样使用；只填 Base URL 时补全 DashScope 原生路径
        if (/\/services\/embeddings\/multimodal-embedding$/i.test(raw)) return `${raw}/multimodal-embedding`;
        if (/\/multimodal-embedding\/multimodal-embedding$/i.test(raw)) return raw;
        if (origin) return `${origin}/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding`;
        return raw;
      }
      if (origin && isAliyun) return `${origin}/compatible-mode/v1/embeddings`;
      return /\/embeddings$/i.test(raw) ? raw : `${raw}/embeddings`;
    }
    if (kind === 'asr') {
      if (/\/services\/audio\/asr\/transcription$/i.test(raw)) return raw;
      if (origin) return `${origin}/api/v1/services/audio/asr/transcription`;
      return raw;
    }
    if (kind === 'rerank') {
      // DashScope 原生 text-rerank：完整地址原样使用；只填 Base URL 时补全原生路径
      if (/\/services\/rerank\/text-rerank\/text-rerank$/i.test(raw)) return raw;
      if (/\/api\/v1\/services\/rerank\/text-rerank$/i.test(raw)) return `${raw}/text-rerank`;
      if (/\/api\/v1\/services\/rerank$/i.test(raw)) return `${raw}/text-rerank/text-rerank`;
      if (origin) return `${origin}/api/v1/services/rerank/text-rerank/text-rerank`;
      return raw;
    }
    // 搜索：endpoint_url 原样使用（各搜索协议路径不统一）
    return raw;
  }

  private buildHeaders(
    route: GatewayRoute,
    kind: GatewayKind,
    protocol: string,
  ): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    for (const [k, v] of Object.entries(route.extra_headers || {})) {
      h[k] = String(v);
    }
    const key = route.api_key || '';
    if (!key || route.auth_type === 'none') return h;
    if (kind !== 'search') {
      if (route.auth_type === 'x-api-key') h['x-api-key'] = key;
      else if (route.auth_type !== 'body') h.Authorization = `Bearer ${key}`;
      return h;
    }
    if (protocol === 'bocha') h.Authorization = `Bearer ${key}`;
    else if (protocol === 'serper') h['X-API-KEY'] = key;
    else if (protocol === 'brave') h['X-Subscription-Token'] = key;
    else if (protocol === 'exa') h['x-api-key'] = key;
    return h;
  }

  private async attemptRoute(
    route: GatewayRoute,
    url: string,
    method: 'GET' | 'POST',
    headers: Record<string, string>,
    payload: any,
  ): Promise<{ ok: boolean; status: number; json?: any; text?: string; timeout?: boolean; network?: boolean; errMsg?: string }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(Math.max(1, route.timeout_sec || 60) * 1000, 170_000));
    try {
      const resp = await fetch(url, {
        method,
        headers,
        body: payload === undefined || payload === null ? undefined : JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        return { ok: false, status: resp.status, text, errMsg: this.upstreamErrorMessage(text) };
      }
      try {
        return { ok: true, status: resp.status, json: JSON.parse(text), text };
      } catch {
        return { ok: false, status: resp.status, errMsg: '上游返回非 JSON', text };
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') return { ok: false, status: 0, timeout: true };
      return { ok: false, status: 0, network: true, errMsg: String(e?.message || e).slice(0, 300) };
    } finally {
      clearTimeout(timer);
    }
  }

  private upstreamErrorMessage(errText?: string): string {
    const raw = String(errText || '');
    try {
      const j = JSON.parse(raw);
      const msg = j?.error?.message || j?.message || '';
      if (msg) return String(msg).slice(0, 200);
    } catch {
      /* 非 JSON 上游错误体，不直接外泄，统一文案 */
    }
    return '';
  }

  private retryableStatus(status: number): boolean {
    // 402 = 上游账号额度/余额耗尽：账号级问题，允许切换到备用路由（每条路由有自己的上游 key）
    return [401, 402, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504].includes(status);
  }

  private classifyFailure(
    res: { status: number; timeout?: boolean; network?: boolean; errMsg?: string },
    kindLabel: string,
  ): { status: number; code: string; message: string; retryable: boolean } {
    if (res.timeout) {
      return { status: 504, code: 'UPSTREAM_TIMEOUT', message: `${kindLabel}响应超时`, retryable: true };
    }
    if (res.network) {
      return { status: 502, code: 'UPSTREAM_NETWORK', message: `无法连接${kindLabel}服务`, retryable: true };
    }
    if (res.status === 0) {
      return { status: 502, code: 'UPSTREAM_NETWORK', message: `无法连接${kindLabel}服务`, retryable: true };
    }
    if (res.status === 402) {
      // 独立错误码：与平台钱包不足（AI_BALANCE_EXHAUSTED）区分开，客户端可据此提示「上游额度不足」
      return {
        status: 502,
        code: 'UPSTREAM_QUOTA_EXHAUSTED',
        message: res.errMsg
          ? `${kindLabel}额度不足（402）：${res.errMsg}`
          : `${kindLabel}额度不足（402），请检查上游账户余额`,
        retryable: true,
      };
    }
    const code = `UPSTREAM_HTTP_${res.status}`;
    const message = res.errMsg
      ? `${kindLabel}返回错误（${res.status}）：${res.errMsg}`
      : `${kindLabel}返回错误（${res.status}）`;
    return { status: 502, code, message, retryable: this.retryableStatus(res.status) };
  }

  /** 日志里的错误文案压成单行并截断，避免换行污染日志。 */
  private logMsg(msg: unknown): string {
    return String(msg || '').replace(/[\r\n\t]+/g, ' ').slice(0, 200);
  }

  /** 依次尝试主/备路由；每条路由独立熔断，单次请求最多尝试 3 条。 */
  private async callWithFailover(
    price: PriceRow,
    routes: GatewayRoute[],
    kind: GatewayKind,
    kindLabel: string,
    attempt: (route: GatewayRoute, protocol: string) => Promise<{
      ok: boolean;
      status: number;
      json?: any;
      text?: string;
      timeout?: boolean;
      network?: boolean;
      errMsg?: string;
      unsupported?: boolean;
    }>,
  ): Promise<{ data: any; route: GatewayRoute; protocol: string }> {
    const protocol = price.protocol || (kind === 'search' ? 'bocha' : 'openai');
    let last: any = null;
    let tried = 0;
    for (const route of routes) {
      if (tried >= 3) break;
      if (this.breakerOpen(route.id)) continue;
      tried += 1;
      const t0 = Date.now();
      const res = await attempt(route, protocol);
      const ms = Date.now() - t0;
      if (res.ok) {
        this.recordRouteOk(route.id);
        // 成功路径也记上游耗时（B3）：慢请求才能区分「平台慢」还是「上游慢」
        this.logger.log(
          `ai route ok model=${price.model} route=${route.id} priority=${route.priority} ms=${ms}`,
        );
        return { data: res.json, route, protocol };
      }
      if (res.unsupported) {
        last = { status: 400, code: 'READ_UNSUPPORTED', message: '当前搜索模型不支持平台阅读接口', retryable: true };
        continue;
      }
      const cls = this.classifyFailure(res, kindLabel);
      last = cls;
      if (cls.code === 'UPSTREAM_QUOTA_EXHAUSTED') {
        // 上游账号额度耗尽需要人工处理（充值/换 key）：计入监控指标供后台面板告警（A3）
        this.metrics.recordUpstreamQuotaExhausted();
      }
      if (!cls.retryable) {
        throw { final: cls, route } as any;
      }
      this.recordRouteFail(route.id);
      this.logger.warn(
        `ai route failed model=${price.model} route=${route.id} priority=${route.priority} code=${cls.code} ms=${ms} msg=${this.logMsg(cls.message)}`,
      );
    }
    if (!last) {
      last = { status: 503, code: 'ALL_ROUTES_OPEN', message: `${kindLabel}全部接口熔断中，请稍后重试` };
    }
    throw { final: last, route: routes[routes.length - 1] || null } as any;
  }

  private searchRequest(
    protocol: string,
    route: GatewayRoute,
    query: string,
    count: number,
  ): { url: string; method: 'GET' | 'POST'; payload?: any; parse: (j: any) => Array<{ title: string; url: string; snippet: string; provider: string }> } {
    const url = this.buildUrl(route, 'search', protocol);
    const norm = (title: any, u: any, snippet: any): any => ({
      title: String(title || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      url: String(u || '').trim().slice(0, 600),
      snippet: String(snippet || '').replace(/\s+/g, ' ').trim().slice(0, 800),
      provider: protocol,
    });
    if (protocol === 'tavily') {
      return {
        url, method: 'POST',
        payload: { api_key: route.api_key, query, max_results: count, search_depth: 'basic' },
        parse: (j) => (Array.isArray(j?.results) ? j.results : []).map((it: any) => norm(it?.title, it?.url, it?.content)),
      };
    }
    if (protocol === 'serper') {
      return {
        url, method: 'POST',
        payload: { q: query, num: count },
        parse: (j) => (Array.isArray(j?.organic) ? j.organic : []).map((it: any) => norm(it?.title, it?.link, it?.snippet)),
      };
    }
    if (protocol === 'brave') {
      const qp = `?q=${encodeURIComponent(query)}&count=${count}`;
      return {
        url: url.includes('?') ? `${url}&q=${encodeURIComponent(query)}&count=${count}` : `${url}${qp}`,
        method: 'GET',
        payload: undefined,
        parse: (j) => (Array.isArray(j?.web?.results) ? j.web.results : []).map((it: any) => norm(it?.title, it?.url, it?.description)),
      };
    }
    if (protocol === 'exa') {
      return {
        url, method: 'POST',
        payload: { query, numResults: count, contents: { text: { maxCharacters: 800 } } },
        parse: (j) => (Array.isArray(j?.results) ? j.results : []).map((it: any) => {
          const hl = it?.highlights;
          const sn = Array.isArray(hl) ? hl.join(' ') : (it?.text || hl);
          return norm(it?.title, it?.url, sn);
        }),
      };
    }
    // bocha（默认）
    return {
      url, method: 'POST',
      payload: { query, count, summary: true },
      parse: (j) => {
        const vals = j?.data?.webPages?.value || j?.webPages?.value || [];
        return (Array.isArray(vals) ? vals : []).map((it: any) => norm(it?.name, it?.url, it?.summary || it?.snippet));
      },
    };
  }

  private async searchUpstream(
    price: PriceRow,
    route: GatewayRoute,
    protocol: string,
    query: string,
    count: number,
  ): Promise<{ ok: boolean; status: number; json?: any; results?: any[]; timeout?: boolean; network?: boolean; errMsg?: string }> {
    const req = this.searchRequest(protocol, route, query, count);
    const headers = this.buildHeaders(route, 'search', protocol);
    const res = await this.attemptRoute(route, req.url, req.method, headers, req.payload);
    if (!res.ok) return res;
    const results = req.parse(res.json).filter((x) => x.url || x.title);
    return { ok: true, status: res.status, json: res.json, results };
  }

  private async recordFailureUsage(
    auth: { userId?: string; deviceId?: string },
    price: PriceRow,
    kind: GatewayKind,
    errorCode: string,
    reqId: string,
    routeId?: number | null,
  ): Promise<void> {
    await this.ces.recordUsage({
      userId: auth.userId,
      deviceId: auth.deviceId,
      kind,
      model: price.model,
      promptTokens: 0,
      cacheHitTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      inputPrice: price.input_price_per_1m,
      outputPrice: price.output_price_per_1m,
      billingUnit: kind === 'search' ? 'call' : 'token',
      calls: kind === 'search' ? 1 : 1,
      callPrice: price.price_per_call,
      routeId: routeId ?? null,
      status: 'error',
      errorCode: errorCode.slice(0, 64),
      requestId: reqId,
    });
  }

  /** POST /api/ces/ai/chat/completions */
  async chat(headers: Record<string, any>, body: any, reqIdIn?: string) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    // request_id 由服务端生成：controller 预生成并经 X-CES-Request-Id 回传（B1），
    // 复用时必须与入库 request_id 完全一致，绝不相信客户端自带值。
    const reqId = String(reqIdIn || '').trim() || randomUUID();
    const b = body || {};
    if (b.stream === true) {
      fail(400, 'STREAM_UNSUPPORTED', '平台 AI 网关仅支持非流式请求（stream=false）');
    }
    if (!Array.isArray(b.messages) || b.messages.length === 0) {
      fail(400, 'INVALID_REQUEST', 'messages 不能为空');
    }
    const { price, routes } = await this.resolveModel(b.model, 'chat');
    const basePayload: any = { messages: b.messages, stream: false };
    for (const k of [
      'temperature', 'top_p', 'max_tokens', 'response_format', 'tools', 'tool_choice',
      'stop', 'frequency_penalty', 'presence_penalty', 'seed', 'n', 'reasoning_effort',
    ]) {
      if (b[k] !== undefined) basePayload[k] = b[k];
    }

    let result: { data: any; route: GatewayRoute };
    try {
      result = await this.callWithFailover(price, routes, 'chat', '上游模型', async (route, protocol) => {
        const payload = {
          ...basePayload,
          model: route.upstream_model || price.upstream_model || price.model,
        };
        const url = this.buildUrl(route, 'chat', protocol);
        return this.attemptRoute(route, url, 'POST', this.buildHeaders(route, 'chat', protocol), payload);
      }) as any;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '上游模型调用失败' };
      const rid = e?.route?.id ?? null;
      await this.recordFailureUsage(auth, price, 'chat', String(f.code || 'UPSTREAM_ERROR'), reqId, rid);
      this.logger.warn(`chat failed model=${price.model} code=${f.code} msg=${this.logMsg(f.message)}`);
      fail(f.status || 502, f.code || 'UPSTREAM_ERROR', f.message || '上游模型调用失败');
    }

    const data = result.data || {};
    const u = data.usage || {};
    const prompt = intOf(u.prompt_tokens);
    const completion = intOf(u.completion_tokens);
    const total = intOf(u.total_tokens) || prompt + completion;
    const cacheHit =
      intOf(u.prompt_cache_hit_tokens) || intOf(u.prompt_tokens_details?.cached_tokens) || 0;
    await this.ces.recordUsage({
      userId: auth.userId,
      deviceId: auth.deviceId,
      kind: 'chat',
      model: price.model,
      promptTokens: prompt,
      cacheHitTokens: cacheHit,
      completionTokens: completion,
      totalTokens: total,
      inputPrice: price.input_price_per_1m,
      outputPrice: price.output_price_per_1m,
      routeId: result.route.id,
      status: 'ok',
      requestId: reqId,
    });
    return data;
  }

  /**
   * 多模态向量（dashscope_multimodal）的 parameters 构造 —— 真实调用与通信检测共用同一份逻辑。
   *
   * 阿里云百炼多模态向量各模型能力不同（官方 API 文档）：
   *   - enable_fusion 仅 qwen3-vl-embedding 支持（默认 false=每个内容各自一个向量；true=融合成一个向量）
   *   - dimension 可选，默认值因模型而异：qwen3-vl-embedding 2560、tongyi-embedding-vision-plus 1152、
   *     tongyi-embedding-vision-flash 768、multimodal-embedding-v1 固定 1024 且不接受 dimension 参数
   * 旧实现把所有模型都写死 {dimension:1024, enable_fusion:true}：除 qwen3-vl-embedding 外的多模态模型
   * 真实调用会 400，而探针不带 parameters 却能通过（假绿）。现口径：
   *   - 调用方显式传的 parameters / dimension / enable_fusion 原样优先；
   *   - 未传时只给支持的模型补默认（qwen3-vl-embedding：1024 维 + 融合；vision-plus：1024 维）；
   *   - 其余模型不带这些参数，走上游自身默认。
   */
  private buildMultimodalParams(
    upstreamModel: string,
    pInRaw: any,
    body: Record<string, any>,
  ): Record<string, any> {
    const m = String(upstreamModel || '').toLowerCase();
    const pIn: Record<string, any> = pInRaw && typeof pInRaw === 'object' ? { ...pInRaw } : {};
    const isQwen3Vl = m.includes('qwen3-vl-embedding');
    const supportsDim1024 = isQwen3Vl || m.includes('tongyi-embedding-vision-plus');
    const rawDim =
      pIn.dimension !== undefined ? Number(pIn.dimension)
      : body?.dimension !== undefined ? Number(body.dimension) : NaN;
    if (Number.isFinite(rawDim) && rawDim > 0) pIn.dimension = Math.floor(rawDim);
    else {
      delete pIn.dimension;
      if (supportsDim1024) pIn.dimension = 1024;
    }
    const rawFusion =
      pIn.enable_fusion !== undefined ? pIn.enable_fusion
      : body?.enable_fusion !== undefined ? body.enable_fusion : undefined;
    if (rawFusion !== undefined) pIn.enable_fusion = !!rawFusion;
    else {
      delete pIn.enable_fusion;
      if (isQwen3Vl) pIn.enable_fusion = true;
    }
    return pIn;
  }

  /** POST /api/ces/ai/embeddings
   *  普通协议（openai）：{model, input: "文本" | ["文本"],
   *  多模态融合向量协议（dashscope_multimodal）：{model, input:{contents:[{text}|{image}]}, parameters:{dimension, enable_fusion}}
   *  上游 usage 分模态返回 image_tokens / input_tokens，分别按 文本输入价 / 图片输入价 记账。 */
  async embeddings(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    const reqId = randomUUID();
    const b = body || {};
    const input = b.input;
    const isContentsInput =
      !!input && typeof input === 'object' && !Array.isArray(input) && Array.isArray((input as any).contents);
    const inputOk =
      isContentsInput ||
      (typeof input === 'string' && input.length > 0) ||
      (Array.isArray(input) && input.length > 0 && input.every((x: any) => typeof x === 'string'));
    if (!inputOk) {
      fail(400, 'INVALID_REQUEST', 'input 需为非空字符串、字符串数组，或 {contents:[{text}|{image}]} 多模态内容');
    }

    const { price, routes } = await this.resolveModel(b.model, 'embedding');
    const isMm = price.protocol === 'dashscope_multimodal';
    if (!isMm && isContentsInput) {
      fail(400, 'INVALID_REQUEST', '当前向量模型协议只接受文本 input；多模态内容需使用 dashscope_multimodal 协议的模型');
    }
    let result: { data: any; route: GatewayRoute; protocol: string };
    try {
      result = (await this.callWithFailover(price, routes, 'embedding', '上游向量模型', async (route, protocol) => {
        let payload: any;
        if (protocol === 'dashscope_multimodal') {
          const pIn = b.parameters && typeof b.parameters === 'object' ? b.parameters : {};
          const contents = isContentsInput
            ? (input as any).contents
            : (Array.isArray(input) ? input : [input]).map((t: any) => ({ text: String(t) }));
          const upstreamModel = route.upstream_model || price.upstream_model || price.model;
          payload = {
            model: upstreamModel,
            input: { contents },
            // dimension / enable_fusion 按模型能力给默认值：写死发给所有多模态模型会让非 qwen3-vl 模型 400
            parameters: this.buildMultimodalParams(upstreamModel, pIn, b),
          };
        } else {
          payload = {
            model: route.upstream_model || price.upstream_model || price.model,
            input,
          };
          for (const k of ['dimensions', 'encoding_format']) {
            if (b[k] !== undefined) payload[k] = b[k];
          }
        }
        const url = this.buildUrl(route, 'embedding', protocol);
        return this.attemptRoute(route, url, 'POST', this.buildHeaders(route, 'embedding', protocol), payload);
      })) as any;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '上游向量模型调用失败' };
      const rid = e?.route?.id ?? null;
      await this.recordFailureUsage(auth, price, 'embedding', String(f.code || 'UPSTREAM_ERROR'), reqId, rid);
      this.logger.warn(`embeddings failed model=${price.model} code=${f.code} msg=${this.logMsg(f.message)}`);
      fail(f.status || 502, f.code || 'UPSTREAM_ERROR', f.message || '上游向量模型调用失败');
    }

    const data = result.data || {};
    const u = data.usage || {};
    const mm = result.protocol === 'dashscope_multimodal';
    // DashScope 多模态向量 usage 各版本字段不同：
    //  - 新版本：usage.input_tokens（文本+图片合计）+ usage.input_tokens_details.{text_tokens,image_tokens}
    //  - 旧/部分版本：顶层 usage.image_tokens + usage.input_tokens（同样含图片）
    // 文本只按 text_tokens（或 input_tokens - image_tokens）计费，图片按 image_tokens 单独计费，
    // 否则图片 token 被重复按文本价算、且图片单价永远不生效。
    const details = u.input_tokens_details && typeof u.input_tokens_details === 'object' ? u.input_tokens_details : null;
    const mmInput = intOf(u.input_tokens ?? u.prompt_tokens);
    let prompt = 0;
    let imageTokens = 0;
    if (mm) {
      imageTokens = intOf(details?.image_tokens) || intOf(u.image_tokens);
      const textFromDetails = intOf(details?.text_tokens);
      prompt = textFromDetails || (imageTokens ? Math.max(0, mmInput - imageTokens) : mmInput);
    } else {
      prompt = intOf(u.prompt_tokens) || intOf(u.total_tokens);
    }
    const total = intOf(u.total_tokens) || prompt + imageTokens;
    await this.ces.recordUsage({
      userId: auth.userId,
      deviceId: auth.deviceId,
      kind: 'embedding',
      model: price.model,
      promptTokens: prompt,
      cacheHitTokens: 0,
      completionTokens: 0,
      totalTokens: total,
      inputPrice: price.input_price_per_1m,
      outputPrice: price.output_price_per_1m,
      imageTokens,
      imagePrice: price.price_in_image_per_1m,
      routeId: result.route.id,
      status: 'ok',
      requestId: reqId,
    });
    return data;
  }

  /**
   * POST /api/ces/ai/rerank —— 重排（DashScope 原生 text-rerank）
   *   - 仅允许 kind=rerank 且 enabled 的模型，其余 400 MODEL_NOT_ALLOWED；
   *   - qwen3-vl-rerank（protocol=dashscope_vl_rerank）支持图片/视频作为文档；
   *   - 按 usage.total_tokens 扣钱包（图文同价时无需拆分；上游有 image_tokens 明细则拆分记账）；
   *   - 失败不重试（主备路由切换沿用既有机制），错误返回 JSON，不挂起。
   */
  async rerank(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId, rerankRatePerMin(), 'rerank');
    // 全局兜底（单进程内存桶；默认 5000/min，多客户共享；扩容多实例前需改 Redis 计数）
    this.checkRate('__global__', rerankGlobalRatePerMin(), 'rerank-global');
    const t0 = Date.now();
    const reqId = randomUUID();
    const b = body || {};

    // 1) 模型白名单
    const model = String(b.model || '').trim();
    if (!model) fail(400, 'MODEL_NOT_ALLOWED', '缺少 model 参数');
    const price = await this.ces.getPrice(model, false);
    if (!price) fail(400, 'MODEL_NOT_ALLOWED', `模型 ${model} 未在平台模型表中配置`);
    if (price.kind !== 'rerank' || !price.enabled) {
      fail(400, 'MODEL_NOT_ALLOWED', `模型 ${model} 不是可用的重排模型`);
    }
    const { routes } = await this.resolveModel(model, 'rerank');
    const isVl = price.protocol === 'dashscope_vl_rerank';

    // 2) 参数校验 + 白名单清洗（未声明的字段不透传）
    const inp = b.input && typeof b.input === 'object' ? b.input : {};
    let cleanQuery: any = null;
    if (typeof inp.query === 'string' && inp.query.trim()) {
      cleanQuery = inp.query.trim();
    } else if (isVl && inp.query && typeof inp.query === 'object') {
      if (typeof inp.query.text === 'string' && inp.query.text.trim()) cleanQuery = { text: inp.query.text.trim() };
      else if (typeof inp.query.image === 'string' && inp.query.image.trim()) cleanQuery = { image: inp.query.image };
    }
    if (!cleanQuery) {
      fail(400, 'INVALID_ARGS', 'input.query 需为非空字符串（vl 模型可为 {text} 或 {image}）');
    }
    if (!Array.isArray(inp.documents) || inp.documents.length === 0) {
      fail(400, 'INVALID_ARGS', 'input.documents 需为非空数组');
    }
    // 文档数上限按模态分别限制（对齐百炼 qwen3-vl-rerank 规范：文本 100 / 图片 40 / 视频 4）
    let textCount = 0;
    let imageCount = 0;
    let videoCount = 0;
    const cleanDocs: any[] = [];
    for (const d of inp.documents) {
      if (typeof d === 'string') {
        if (!d.trim()) fail(400, 'INVALID_ARGS', 'documents 不能包含空字符串');
        textCount += 1;
        cleanDocs.push(d);
      } else if (d && typeof d === 'object' && typeof (d as any).text === 'string') {
        if (!(d as any).text.trim()) fail(400, 'INVALID_ARGS', 'documents 不能包含空文本');
        textCount += 1;
        cleanDocs.push({ text: (d as any).text });
      } else if (d && typeof d === 'object' && typeof (d as any).image === 'string') {
        if (!isVl) fail(400, 'INVALID_ARGS', '当前重排模型不支持图片文档（需 dashscope_vl_rerank 协议）');
        if (!(d as any).image.trim()) fail(400, 'INVALID_ARGS', 'documents 不能包含空图片');
        imageCount += 1;
        cleanDocs.push({ image: (d as any).image });
      } else if (d && typeof d === 'object' && typeof (d as any).video === 'string') {
        if (!isVl) fail(400, 'INVALID_ARGS', '当前重排模型不支持视频文档（需 dashscope_vl_rerank 协议）');
        if (!/^https?:\/\//i.test((d as any).video)) {
          fail(400, 'INVALID_ARGS', '视频文档必须是公网 http(s) URL');
        }
        videoCount += 1;
        cleanDocs.push({ video: (d as any).video });
      } else {
        fail(400, 'INVALID_ARGS', 'documents 元素只能是字符串或 {text}/{image}/{video}');
      }
    }
    if (textCount > 100) fail(400, 'INVALID_ARGS', `文本文档超限：最多 100 条（当前 ${textCount}）`);
    if (imageCount > 40) fail(400, 'INVALID_ARGS', `图片文档超限：最多 40 条（当前 ${imageCount}）`);
    if (videoCount > 4) fail(400, 'INVALID_ARGS', `视频文档超限：最多 4 条（当前 ${videoCount}）`);

    const pIn = b.parameters && typeof b.parameters === 'object' ? b.parameters : {};
    const topRaw =
      pIn.top_n === undefined || pIn.top_n === null || pIn.top_n === ''
        ? cleanDocs.length
        : Number(pIn.top_n);
    if (!Number.isInteger(topRaw) || topRaw < 1) {
      fail(400, 'INVALID_ARGS', 'parameters.top_n 需为正整数');
    }
    // 百炼规范：top_n 大于文档总数时返回全部文档，不在平台报错（这里按文档总数归一，行为一致）
    const topN = Math.min(topRaw, cleanDocs.length);
    const parameters: Record<string, any> = {
      top_n: topN,
      return_documents: pIn.return_documents === true,
    };
    if (typeof pIn.instruct === 'string' && pIn.instruct.trim()) {
      parameters.instruct = pIn.instruct.trim();
    }
    if (videoCount > 0 && pIn.fps !== undefined && pIn.fps !== null && pIn.fps !== '') {
      const fps = Number(pIn.fps);
      if (!Number.isFinite(fps) || fps <= 0 || fps > 5) {
        fail(400, 'INVALID_ARGS', 'parameters.fps 需在 (0, 5] 之间');
      }
      parameters.fps = fps;
    }

    // 3) 上游调用（同路由不重试；主备路由切换由 callWithFailover 负责）
    let result: { data: any; route: GatewayRoute; protocol: string };
    try {
      result = (await this.callWithFailover(price, routes, 'rerank', '重排模型', async (route, protocol) => {
        const payload = {
          model: route.upstream_model || price.upstream_model || price.model,
          input: { query: cleanQuery, documents: cleanDocs },
          parameters,
        };
        return this.attemptRoute(
          route,
          this.buildUrl(route, 'rerank', protocol),
          'POST',
          this.buildHeaders(route, 'rerank', protocol),
          payload,
        );
      })) as any;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '重排模型调用失败' };
      // 上游 429 → 429 RATE_LIMITED；上游 400（参数/文档超长等）→ 400 INVALID_ARGS
      // 仅本接口映射，不改共享 classifyFailure 口径
      const mapped =
        f.code === 'UPSTREAM_HTTP_429'
          ? { ...f, status: 429, code: 'RATE_LIMITED', message: '重排上游限流，请稍后重试' }
          : f.code === 'UPSTREAM_HTTP_400'
            ? { ...f, status: 400, code: 'INVALID_ARGS', message: f.message || '重排请求被上游拒绝' }
            : f;
      const rid = e?.route?.id ?? null;
      await this.recordFailureUsage(auth, price, 'rerank', String(mapped.code || 'UPSTREAM_ERROR'), reqId, rid);
      this.logger.warn(
        `rerank failed model=${price.model} code=${mapped.code} docs=${cleanDocs.length} hasImage=${imageCount > 0} msg=${this.logMsg(mapped.message)}`,
      );
      fail(mapped.status || 502, mapped.code || 'UPSTREAM_ERROR', mapped.message || '重排模型调用失败');
    }

    // 4) 响应形状校验：拿不到 results 视为上游异常，不扣费
    const data = result.data || {};
    const results = Array.isArray(data?.output?.results)
      ? data.output.results
      : Array.isArray(data?.results)
        ? data.results
        : null;
    if (!results) {
      await this.recordFailureUsage(auth, price, 'rerank', 'UPSTREAM_BAD_RESPONSE', reqId, result.route.id);
      fail(502, 'UPSTREAM_BAD_RESPONSE', '重排上游响应缺少 output.results');
    }

    // 5) 记账：total_tokens 拆图文（上游返回 image_tokens 明细则拆分；图文同价时金额一致）
    const u = data.usage && typeof data.usage === 'object' ? data.usage : {};
    const total = intOf(u.total_tokens) || intOf(u.input_tokens);
    const details =
      u.input_tokens_details && typeof u.input_tokens_details === 'object' ? u.input_tokens_details : null;
    const imageTokens = Math.min(total, intOf(details?.image_tokens) || intOf(u.image_tokens));
    const cost = await this.ces.recordUsage({
      userId: auth.userId,
      deviceId: auth.deviceId,
      kind: 'rerank',
      model: price.model,
      promptTokens: Math.max(0, total - imageTokens),
      cacheHitTokens: 0,
      completionTokens: 0,
      totalTokens: total,
      inputPrice: price.input_price_per_1m,
      outputPrice: 0,
      imageTokens,
      imagePrice: price.price_in_image_per_1m,
      routeId: result.route.id,
      status: 'ok',
      requestId: reqId,
    });
    // 日志脱敏：只记数量/耗时/token，绝不打印 query 正文与 base64
    this.logger.log(
      `rerank ok model=${price.model} docs=${cleanDocs.length} images=${imageCount} tokens=${total} cost=${cost} ms=${Date.now() - t0}`,
    );
    return data;
  }

  /** POST /api/ces/ai/asr —— 语音转文字（DashScope 异步录音文件识别）
   *  入站：{model, action:'submit'|'query', file_url? / task_id?, parameters?}
   *  submit：POST 上游 endpoint_url（原样），带 X-DashScope-Async: enable 头，body {model, input:{file_urls:[file_url]}, parameters}
   *  query：GET 查询地址；read_endpoint_url 支持 "{task_id}" 占位；未填时默认取 endpoint_url 同源 /api/v1/tasks/{task_id}
   *  返回上游 JSON 原样；按 token 记账（上游 usage 有 input_tokens/output_tokens 时记，没有则记 0）。 */
  async asr(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    const reqId = randomUUID();
    const b = body || {};
    const action = String(b.action || 'submit').trim().toLowerCase();
    if (action !== 'submit' && action !== 'query') {
      fail(400, 'INVALID_REQUEST', 'action 只能是 submit（提交任务）或 query（查询结果）');
    }
    if (action === 'submit') {
      const fileUrl = String(b.file_url || '').trim();
      if (!/^https?:\/\//i.test(fileUrl)) {
        fail(400, 'INVALID_REQUEST', 'file_url 必须是公网 http(s) 地址（语音转文字上游只接受公网 URL）');
      }
    } else if (!String(b.task_id || '').trim()) {
      fail(400, 'INVALID_REQUEST', 'task_id 不能为空');
    }
    const { price, routes } = await this.resolveModel(b.model, 'asr');
    if ((price.protocol || '') !== 'dashscope_asr_async') {
      fail(400, 'INVALID_PROTOCOL', '语音转文字模型协议必须是 dashscope_asr_async');
    }
    let result: { data: any; route: GatewayRoute; protocol: string };
    try {
      result = (await this.callWithFailover(price, routes, 'asr', '语音转文字模型', async (route, protocol) => {
        if (action === 'submit') {
          const params = b.parameters && typeof b.parameters === 'object' ? b.parameters : {};
          const payload: Record<string, any> = {
            model: route.upstream_model || price.upstream_model || price.model,
            input: { file_urls: [String(b.file_url).trim()] },
            parameters: params,
          };
          // 文档可选参数：对话上下文（上下文增强，提升专有词汇识别准确率），原样透传到 input.context
          if (Array.isArray(b.context) && b.context.length) payload.input.context = b.context;
          const hdrs = this.buildHeaders(route, 'asr', protocol);
          hdrs['X-DashScope-Async'] = 'enable';
          return this.attemptRoute(route, this.buildUrl(route, 'asr', protocol), 'POST', hdrs, payload);
        }
        const taskId = encodeURIComponent(String(b.task_id).trim());
        const readRaw = String(route.read_endpoint_url || '').trim();
        let url: string;
        if (readRaw) {
          url = readRaw.includes('{task_id}')
            ? readRaw.replace(/\{task_id\}/g, taskId)
            : `${readRaw.replace(/\/+$/, '')}/${taskId}`;
        } else {
          const u = new URL(route.endpoint_url);
          url = `${u.origin}/api/v1/tasks/${taskId}`;
        }
        return this.attemptRoute(route, url, 'GET', this.buildHeaders(route, 'asr', protocol), undefined);
      })) as any;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '语音转文字模型调用失败' };
      const rid = e?.route?.id ?? null;
      await this.recordFailureUsage(auth, price, 'asr', String(f.code || 'UPSTREAM_ERROR'), reqId, rid);
      this.logger.warn(`asr failed model=${price.model} code=${f.code} msg=${this.logMsg(f.message)}`);
      fail(f.status || 502, f.code || 'UPSTREAM_ERROR', f.message || '语音转文字模型调用失败');
    }
    const data = result.data || {};
    const u = data.usage || data.output?.usage || {};
    const prompt = intOf(u.input_tokens ?? u.prompt_tokens);
    const completion = intOf(u.output_tokens ?? u.completion_tokens);
    const total = intOf(u.total_tokens) || prompt + completion;
    // 异步转写：submit 与每次 query 轮询都是合法 2xx，但没有 usage 的调用（submit / 未完成轮询）
    // 不产生费用也不记账，避免一次转写被算成 N 次调用；真正的用量只在返回 usage 的那次 query 记一行。
    if (prompt || completion || total) {
      await this.ces.recordUsage({
        userId: auth.userId,
        deviceId: auth.deviceId,
        kind: 'asr',
        model: price.model,
        promptTokens: prompt,
        cacheHitTokens: 0,
        completionTokens: completion,
        totalTokens: total,
        inputPrice: price.input_price_per_1m,
        outputPrice: price.output_price_per_1m,
        routeId: result.route.id,
        status: 'ok',
        requestId: reqId,
      });
    }
    return data;
  }

  /** POST /api/ces/ai/search —— 搜索网关，成功响应按次计费（calls=1）。 */
  async search(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    const reqId = randomUUID();
    const b = body || {};
    const query = String(b.query || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!query) fail(400, 'INVALID_REQUEST', 'query 不能为空');
    let count = 5;
    try {
      count = Math.max(1, Math.min(intOf(b.count || b.max_results || 5), 8));
    } catch {
      count = 5;
    }
    const { price, routes } = await this.resolveModel(b.model, 'search');
    let result: { data: any; route: GatewayRoute; protocol: string; results?: any[] };
    try {
      let picked: any = null;
      const protocol = price.protocol || 'bocha';
      for (const route of routes.slice(0, 3)) {
        if (this.breakerOpen(route.id)) continue;
        const res = await this.searchUpstream(price, route, protocol, query, count);
        if (res.ok) {
          this.recordRouteOk(route.id);
          picked = { data: res.json, route, protocol, results: res.results || [] };
          break;
        }
        const cls = this.classifyFailure(res, '上游搜索模型');
        if (!cls.retryable) {
          throw { final: cls, route };
        }
        this.recordRouteFail(route.id);
        picked = { error: cls, route };
      }
      if (!picked || !picked.route || picked.error) {
        const f = picked?.error || { status: 503, code: 'ALL_ROUTES_OPEN', message: '上游搜索模型全部接口不可用' };
        throw { final: f, route: picked?.route || routes[routes.length - 1] || null };
      }
      result = picked;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '上游搜索模型调用失败' };
      const rid = e?.route?.id ?? null;
      await this.recordFailureUsage(auth, price, 'search', String(f.code || 'UPSTREAM_ERROR'), reqId, rid);
      this.logger.warn(`search failed model=${price.model} code=${f.code} msg=${this.logMsg(f.message)}`);
      fail(f.status || 502, f.code || 'UPSTREAM_ERROR', f.message || '上游搜索模型调用失败');
    }
    await this.ces.recordUsage({
      userId: auth.userId,
      deviceId: auth.deviceId,
      kind: 'search',
      model: price.model,
      promptTokens: 0,
      cacheHitTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      inputPrice: price.input_price_per_1m,
      outputPrice: price.output_price_per_1m,
      billingUnit: 'call',
      calls: 1,
      callPrice: price.price_per_call,
      routeId: result.route.id,
      status: 'ok',
      requestId: reqId,
    });
    return {
      ok: true,
      model: price.model,
      provider: result.protocol,
      results: result.results || [],
      calls: 1,
    };
  }

  /** POST /api/ces/ai/read —— 搜索模型阅读接口（Tavily extract），成功按次计费。 */
  async readUrl(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    const reqId = randomUUID();
    const b = body || {};
    const url = String(b.url || '').trim().slice(0, 1000);
    if (!/^https?:\/\//i.test(url)) fail(400, 'INVALID_REQUEST', 'url 需为 http/https 链接');
    let maxChars = 6000;
    try {
      maxChars = Math.max(500, Math.min(intOf(b.max_chars || b.maxChars || 6000), 12000));
    } catch {
      maxChars = 6000;
    }
    const { price, routes } = await this.resolveModel(b.model, 'search');
    const protocol = price.protocol || 'bocha';
    let result: { data: any; route: GatewayRoute };
    try {
      result = await this.callWithFailover(price, routes, 'search', '上游搜索阅读模型', async (route) => {
        if (protocol !== 'tavily') {
          return { ok: false, status: 400, unsupported: true } as any;
        }
        let readUrl = route.read_endpoint_url || '';
        if (!readUrl && /\/search\/?$/i.test(route.endpoint_url)) {
          readUrl = route.endpoint_url.replace(/\/search\/?$/i, '/extract');
        }
        if (!readUrl) return { ok: false, status: 400, unsupported: true } as any;
        const payload = { api_key: route.api_key, urls: [url] };
        return this.attemptRoute(route, readUrl, 'POST', this.buildHeaders(route, 'search', protocol), payload);
      }) as any;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '上游阅读接口调用失败' };
      const rid = e?.route?.id ?? null;
      if (String(f.code || '') === 'READ_UNSUPPORTED') {
        fail(400, 'READ_UNSUPPORTED', '该搜索模型不支持平台阅读接口，请使用直连网页抓取');
      }
      await this.recordFailureUsage(auth, price, 'search', String(f.code || 'UPSTREAM_ERROR'), reqId, rid);
      fail(f.status || 502, f.code || 'UPSTREAM_ERROR', f.message || '上游阅读接口调用失败');
    }
    const arr = Array.isArray(result.data?.results) ? result.data.results : [];
    const it = arr[0] || {};
    const text = String(it.raw_content || it.content || '').trim();
    if (!text) {
      await this.recordFailureUsage(auth, price, 'search', 'UPSTREAM_EMPTY', reqId, result.route.id);
      fail(502, 'UPSTREAM_EMPTY', '平台阅读接口未返回正文');
    }
    await this.ces.recordUsage({
      userId: auth.userId,
      deviceId: auth.deviceId,
      kind: 'search',
      model: price.model,
      promptTokens: 0,
      cacheHitTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      inputPrice: price.input_price_per_1m,
      outputPrice: price.output_price_per_1m,
      billingUnit: 'call',
      calls: 1,
      callPrice: price.price_per_call,
      routeId: result.route.id,
      status: 'ok',
      requestId: reqId,
    });
    return {
      ok: true,
      model: price.model,
      url,
      title: String(it.title || '').slice(0, 200),
      text: text.slice(0, maxChars),
      calls: 1,
    };
  }

  /**
   * 管理后台「通信检测」（2026-12-18）：用最小探针请求逐条探测某模型启用中的主/备用接口，
   * 返回每条路由是否可用、耗时、失败原因；不写客户用量、不动熔断状态。
   * - chat：1 条消息 + max_tokens=1，校验 choices
   * - embedding：文本 "ping"（多模态协议发 {text}），校验 data 数组
   * - search：query="ping"、count=1（会产生 1 次上游调用成本）
   * - asr：需要 opts.file_url（公网音频），提交一次异步任务校验 task_id
   */
  async probeModel(modelRaw: unknown, opts?: { file_url?: string }) {
    const model = String(modelRaw || '').trim();
    if (!model) fail(400, 'INVALID_REQUEST', '缺少 model 参数');
    const price = await this.ces.getPrice(model, false);
    if (!price) fail(404, 'NO_MODEL', `模型 ${model} 未在平台模型表中配置`);
    const kind = price.kind as GatewayKind;
    const protocol =
      kind === 'search'
        ? price.protocol || 'bocha'
        : kind === 'embedding'
          ? price.protocol || 'openai'
          : kind === 'asr'
            ? 'dashscope_asr_async'
            : kind === 'rerank'
              ? price.protocol || 'dashscope_rerank'
              : 'openai';
    const kindLabel =
      kind === 'chat'
        ? '上游模型'
        : kind === 'embedding'
          ? '上游向量模型'
          : kind === 'search'
            ? '上游搜索模型'
            : kind === 'rerank'
              ? '上游重排模型'
              : '上游语音转文字模型';
    const env = price.provider && price.provider !== 'custom' ? upstreamConfig(price.provider) : { base: '', key: '' };
    const routes: GatewayRoute[] = (await this.ces.getGatewayRoutes(model))
      .map((r) => ({
        ...r,
        endpoint_url: String(r.endpoint_url || env.base || '').replace(/\/+$/, ''),
        api_key: r.api_key || env.key || '',
      }))
      .filter((r) => !!r.endpoint_url);
    if (!routes.length) {
      fail(503, 'UPSTREAM_NOT_CONFIGURED', `模型 ${model} 没有启用中的接口配置（请先在编辑模型里添加并启用接口）`);
    }
    const fileUrl = String(opts?.file_url || '').trim();
    if (kind === 'asr' && fileUrl && !/^https?:\/\//i.test(fileUrl)) {
      fail(400, 'INVALID_REQUEST', '音频地址必须是公网 http(s) 链接');
    }
    const results: Array<Record<string, any>> = [];
    for (const route of routes) {
      const upstreamModel = route.upstream_model || price.upstream_model || price.model;
      // 探针超时封顶 20s，避免管理页一直转圈
      const probeRoute: GatewayRoute = { ...route, timeout_sec: Math.min(Number(route.timeout_sec) || 60, 20) };
      const base: Record<string, any> = {
        priority: route.priority,
        endpoint_url: route.endpoint_url,
        timeout_sec: probeRoute.timeout_sec,
      };
      if (kind === 'asr' && !fileUrl) {
        results.push({
          ...base, ok: false, supported: false, status: 0, latency_ms: 0,
          code: 'PROBE_NEEDS_FILE_URL',
          message: '语音转文字检测需要提供公网音频地址（http/https），会提交一次真实转写任务',
        });
        continue;
      }
      const t0 = Date.now();
      let res: { ok: boolean; status: number; json?: any; text?: string; timeout?: boolean; network?: boolean; errMsg?: string };
      // 实际发出的请求地址（可能由 buildUrl 从 Base URL 自动补全），随探测结果返回便于排障
      let requestUrl = '';
      try {
        if (kind === 'chat') {
          const payload = {
            model: upstreamModel,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 1,
            stream: false,
          };
          requestUrl = this.buildUrl(probeRoute, 'chat', protocol);
          res = await this.attemptRoute(
            probeRoute,
            requestUrl,
            'POST',
            this.buildHeaders(probeRoute, 'chat', protocol),
            payload,
          );
          if (res.ok && !Array.isArray(res.json?.choices)) {
            res = { ok: false, status: res.status, errMsg: '上游响应缺少 choices（可能不是对话接口）' };
          }
        } else if (kind === 'embedding') {
          const isMm = protocol === 'dashscope_multimodal';
          // 探针与真实调用共用 buildMultimodalParams（同样按模型能力带默认参数），保证检测结果可信：
          // 探针通过 = 真实请求体在同等参数下也能被上游接受（不会出现探针假绿、调用 400）。
          const payload = isMm
            ? {
                model: upstreamModel,
                input: { contents: [{ text: 'ping' }] },
                parameters: this.buildMultimodalParams(upstreamModel, {}, {}),
              }
            : { model: upstreamModel, input: 'ping' };
          requestUrl = this.buildUrl(probeRoute, 'embedding', protocol);
          res = await this.attemptRoute(
            probeRoute,
            requestUrl,
            'POST',
            this.buildHeaders(probeRoute, 'embedding', protocol),
            payload,
          );
          if (res.ok) {
            // 两种协议响应结构不同：OpenAI 兼容返回 data[]；DashScope 多模态原生返回 output.embeddings[]
            const hasVec = isMm
              ? Array.isArray(res.json?.output?.embeddings) && res.json.output.embeddings.length > 0
              : Array.isArray(res.json?.data) && res.json.data.length > 0;
            if (!hasVec) {
              res = {
                ok: false,
                status: res.status,
                errMsg: isMm
                  ? '上游响应缺少向量数据（output.embeddings 为空）'
                  : '上游响应缺少向量数据（data 为空）',
              };
            }
          }
        } else if (kind === 'search') {
          requestUrl = this.buildUrl(probeRoute, 'search', protocol);
          res = await this.searchUpstream(price, probeRoute, protocol, 'ping', 1);
        } else if (kind === 'rerank') {
          const payload = {
            model: upstreamModel,
            input: { query: 'ping', documents: ['ping'] },
            parameters: { top_n: 1, return_documents: false },
          };
          requestUrl = this.buildUrl(probeRoute, 'rerank', protocol);
          res = await this.attemptRoute(
            probeRoute,
            requestUrl,
            'POST',
            this.buildHeaders(probeRoute, 'rerank', protocol),
            payload,
          );
          if (res.ok && !Array.isArray(res.json?.output?.results)) {
            res = { ok: false, status: res.status, errMsg: '上游响应缺少 output.results（可能不是重排接口）' };
          }
        } else {
          const hdrs = this.buildHeaders(probeRoute, 'asr', protocol);
          hdrs['X-DashScope-Async'] = 'enable';
          requestUrl = this.buildUrl(probeRoute, 'asr', protocol);
          res = await this.attemptRoute(
            probeRoute,
            requestUrl,
            'POST',
            hdrs,
            { model: upstreamModel, input: { file_urls: [fileUrl] }, parameters: {} },
          );
          if (res.ok && !(res.json?.output?.task_id || res.json?.task_id)) {
            res = { ok: false, status: res.status, errMsg: '上游响应缺少任务 id（可能不是异步转写接口）' };
          }
        }
      } catch (e: any) {
        res = { ok: false, status: 0, errMsg: String(e?.message || e).slice(0, 200) };
      }
      const latency = Date.now() - t0;
      const routeInfo = { ...base, request_url: requestUrl || this.buildUrl(probeRoute, kind, protocol) };
      if (res.ok) {
        results.push({ ...routeInfo, ok: true, status: res.status || 200, latency_ms: latency });
      } else {
        const cls =
          (res.status || 0) >= 200 && res.status < 300 && res.errMsg
            ? { code: 'UPSTREAM_BAD_RESPONSE', message: res.errMsg }
            : this.classifyFailure(res, kindLabel);
        results.push({
          ...routeInfo, ok: false, status: res.status || 0, latency_ms: latency,
          code: cls.code, message: cls.message.slice(0, 300),
        });
      }
    }
    const okRoutes = results.filter((r) => r.ok);
    const firstFail = results.find((r) => !r.ok);
    const anySupported = results.some((r) => r.supported !== false);
    return {
      model,
      kind,
      enabled: !!price.enabled,
      ok: okRoutes.length > 0,
      tested_at: new Date().toISOString(),
      latency_ms: okRoutes.length ? Math.min(...okRoutes.map((r) => r.latency_ms)) : null,
      routes: results,
      message: okRoutes.length
        ? `正常：${okRoutes.length}/${results.length} 条接口可用`
        : anySupported
          ? '全部接口通信失败'
          : '未执行检测（缺少必要参数）',
      error: okRoutes.length ? '' : (firstFail?.message || ''),
      billed_to_customer: false,
      note:
        kind === 'search'
          ? '检测会发送 1 次真实搜索请求（产生 1 次上游成本），不计入任何客户用量'
          : kind === 'asr'
            ? '检测会提交 1 次真实转写任务，不计入任何客户用量'
            : '检测只发送最小探针请求，不计入任何客户用量',
    };
  }
}
