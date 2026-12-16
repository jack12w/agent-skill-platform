import { HttpException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CesService, GatewayRoute, PriceRow } from './ces.service';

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
 * 不做积分/余额；失败调用也记一行（status=error, cost_cny=0）便于排障。
 */
@Injectable()
export class CesAiService {
  private readonly logger = new Logger('CesAiService');
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private readonly modelsCache = new Map<string, { at: number; models: UpstreamModelItem[] }>();

  constructor(private readonly ces: CesService) {}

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

  private checkRate(deviceId: string): void {
    const now = Date.now();
    const limit = deviceRatePerMin();
    let b = this.buckets.get(deviceId);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + 60_000 };
      this.buckets.set(deviceId, b);
      if (this.buckets.size > 5000) {
        for (const [k, v] of this.buckets) if (now >= v.resetAt) this.buckets.delete(k);
      }
    }
    b.count += 1;
    if (b.count > limit) {
      fail(429, 'RATE_LIMITED', `调用过于频繁（每设备每分钟上限 ${limit} 次），请稍后重试`);
    }
  }

  private async authOrFail(headers: Record<string, any>) {
    const token = headers['x-ces-device-token'];
    const did = headers['x-ces-device-id'];
    const auth = await this.ces.authenticate(token, did);
    if (!auth.ok) {
      if (auth.code === 'SUBSCRIPTION_EXPIRED') {
        fail(402, 'SUBSCRIPTION_EXPIRED', auth.message);
      }
      if (auth.code === 'WRONG_PLUGIN') {
        fail(403, 'WRONG_PLUGIN', auth.message);
      }
      fail(401, 'REAUTH', auth.message);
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

  private async resolveModel(modelRaw: unknown, expectKind: 'chat' | 'embedding' | 'search'): Promise<{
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

  private buildUrl(route: GatewayRoute, kind: 'chat' | 'embedding' | 'search', protocol: string): string {
    const raw = String(route.endpoint_url || '').replace(/\/+$/, '');
    if (kind === 'chat') {
      return /\/chat\/completions$/i.test(raw) ? raw : `${raw}/chat/completions`;
    }
    if (kind === 'embedding') {
      return /\/embeddings$/i.test(raw) ? raw : `${raw}/embeddings`;
    }
    return raw;
  }

  private buildHeaders(
    route: GatewayRoute,
    kind: 'chat' | 'embedding' | 'search',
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
    return [401, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504].includes(status);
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
    const code = `UPSTREAM_HTTP_${res.status}`;
    const message = res.errMsg
      ? `${kindLabel}返回错误（${res.status}）：${res.errMsg}`
      : `${kindLabel}返回错误（${res.status}）`;
    return { status: 502, code, message, retryable: this.retryableStatus(res.status) };
  }

  /** 依次尝试主/备路由；每条路由独立熔断，单次请求最多尝试 3 条。 */
  private async callWithFailover(
    price: PriceRow,
    routes: GatewayRoute[],
    kind: 'chat' | 'embedding' | 'search',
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
      const res = await attempt(route, protocol);
      if (res.ok) {
        this.recordRouteOk(route.id);
        return { data: res.json, route, protocol };
      }
      if (res.unsupported) {
        last = { status: 400, code: 'READ_UNSUPPORTED', message: '当前搜索模型不支持平台阅读接口', retryable: true };
        continue;
      }
      const cls = this.classifyFailure(res, kindLabel);
      last = cls;
      if (!cls.retryable) {
        throw { final: cls, route } as any;
      }
      this.recordRouteFail(route.id);
      this.logger.warn(
        `ai route failed model=${price.model} route=${route.id} priority=${route.priority} code=${cls.code}`,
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
    kind: 'chat' | 'embedding' | 'search',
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
  async chat(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    const reqId = randomUUID();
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
      this.logger.warn(`chat failed model=${price.model} code=${f.code}`);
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

  /** POST /api/ces/ai/embeddings */
  async embeddings(headers: Record<string, any>, body: any) {
    const auth = await this.authOrFail(headers);
    this.checkRate(auth.deviceId);
    const reqId = randomUUID();
    const b = body || {};
    const input = b.input;
    const inputOk =
      (typeof input === 'string' && input.length > 0) ||
      (Array.isArray(input) && input.length > 0 && input.every((x: any) => typeof x === 'string'));
    if (!inputOk) fail(400, 'INVALID_REQUEST', 'input 需为非空字符串或字符串数组');

    const { price, routes } = await this.resolveModel(b.model, 'embedding');
    let result: { data: any; route: GatewayRoute };
    try {
      result = await this.callWithFailover(price, routes, 'embedding', '上游向量模型', async (route, protocol) => {
        const payload: any = {
          model: route.upstream_model || price.upstream_model || price.model,
          input,
        };
        for (const k of ['dimensions', 'encoding_format']) {
          if (b[k] !== undefined) payload[k] = b[k];
        }
        const url = this.buildUrl(route, 'embedding', protocol);
        return this.attemptRoute(route, url, 'POST', this.buildHeaders(route, 'embedding', protocol), payload);
      }) as any;
    } catch (e: any) {
      const f = e?.final || { status: 502, code: 'UPSTREAM_ERROR', message: '上游向量模型调用失败' };
      const rid = e?.route?.id ?? null;
      await this.recordFailureUsage(auth, price, 'embedding', String(f.code || 'UPSTREAM_ERROR'), reqId, rid);
      this.logger.warn(`embeddings failed model=${price.model} code=${f.code}`);
      fail(f.status || 502, f.code || 'UPSTREAM_ERROR', f.message || '上游向量模型调用失败');
    }

    const data = result.data || {};
    const u = data.usage || {};
    const prompt = intOf(u.prompt_tokens) || intOf(u.total_tokens);
    const total = intOf(u.total_tokens) || prompt;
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
      routeId: result.route.id,
      status: 'ok',
      requestId: reqId,
    });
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
      this.logger.warn(`search failed model=${price.model} code=${f.code}`);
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
}
