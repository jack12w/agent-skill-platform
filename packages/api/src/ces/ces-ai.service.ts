import { HttpException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CesService, PriceRow } from './ces.service';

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

  private async resolvePriceAndUpstream(modelRaw: unknown, expectKind: 'chat' | 'embedding'): Promise<{
    price: PriceRow;
    base: string;
    key: string;
    upstreamModel: string;
  }> {
    const model = String(modelRaw || '').trim();
    if (!model) fail(400, 'NO_MODEL', '缺少 model 参数');
    const price = await this.ces.getPrice(model);
    if (!price) fail(404, 'NO_MODEL', `模型 ${model} 未在平台单价表中配置`);
    if (!price.enabled) fail(403, 'MODEL_DISABLED', `模型 ${model} 已停用`);
    if (price.kind !== expectKind) {
      fail(400, 'MODEL_KIND_MISMATCH', `模型 ${model} 类型为 ${price.kind}，不能用于 ${expectKind} 接口`);
    }
    const { base, key } = upstreamConfig(price.provider);
    if (!base || !key) {
      fail(503, 'UPSTREAM_NOT_CONFIGURED', `模型 ${model} 的上游通道 ${price.provider} 未配置平台密钥`);
    }
    return { price, base, key, upstreamModel: price.upstream_model || price.model };
  }

  private async postUpstream(
    url: string,
    key: string,
    payload: any,
  ): Promise<{ ok: boolean; status: number; data?: any; errText?: string; timeout?: boolean; network?: boolean }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), upstreamTimeoutMs());
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        return { ok: false, status: resp.status, errText: text.slice(0, 500) };
      }
      try {
        return { ok: true, status: resp.status, data: JSON.parse(text) };
      } catch {
        return { ok: false, status: resp.status, errText: 'invalid json from upstream' };
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') return { ok: false, status: 0, timeout: true };
      return { ok: false, status: 0, network: true, errText: String(e?.message || e).slice(0, 300) };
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
    const { price, base, key, upstreamModel } = await this.resolvePriceAndUpstream(b.model, 'chat');

    const payload: any = { model: upstreamModel, messages: b.messages, stream: false };
    for (const k of [
      'temperature',
      'top_p',
      'max_tokens',
      'response_format',
      'tools',
      'tool_choice',
      'stop',
      'frequency_penalty',
      'presence_penalty',
      'seed',
      'n',
      'reasoning_effort',
    ]) {
      if (b[k] !== undefined) payload[k] = b[k];
    }

    const res = await this.postUpstream(`${base}/chat/completions`, key, payload);
    if (!res.ok) {
      let errCode = 'UPSTREAM_ERROR';
      let status = 502;
      let msg = '上游模型调用失败';
      if (res.timeout) {
        errCode = 'UPSTREAM_TIMEOUT';
        status = 504;
        msg = '上游模型响应超时';
      } else if (res.network) {
        errCode = 'UPSTREAM_NETWORK';
        msg = '无法连接上游模型服务';
      } else {
        const um = this.upstreamErrorMessage(res.errText);
        if (um) msg = `上游模型返回错误（${res.status}）：${um}`;
        else msg = `上游模型返回错误（${res.status}）`;
        errCode = `UPSTREAM_HTTP_${res.status}`;
      }
      await this.ces.recordUsage({
        userId: auth.userId,
        deviceId: auth.deviceId,
        kind: 'chat',
        model: price.model,
        promptTokens: 0,
        cacheHitTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        inputPrice: price.input_price_per_1m,
        outputPrice: price.output_price_per_1m,
        status: 'error',
        errorCode: errCode.slice(0, 64),
        requestId: reqId,
      });
      this.logger.warn(`chat upstream failed model=${price.model} provider=${price.provider} code=${errCode}`);
      fail(status, errCode, msg);
    }

    const data = res.data || {};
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

    const { price, base, key, upstreamModel } = await this.resolvePriceAndUpstream(b.model, 'embedding');
    const payload: any = { model: upstreamModel, input };
    for (const k of ['dimensions', 'encoding_format']) {
      if (b[k] !== undefined) payload[k] = b[k];
    }

    const res = await this.postUpstream(`${base}/embeddings`, key, payload);
    if (!res.ok) {
      let errCode = 'UPSTREAM_ERROR';
      let status = 502;
      let msg = '上游向量模型调用失败';
      if (res.timeout) {
        errCode = 'UPSTREAM_TIMEOUT';
        status = 504;
        msg = '上游向量模型响应超时';
      } else if (res.network) {
        errCode = 'UPSTREAM_NETWORK';
        msg = '无法连接上游向量模型服务';
      } else {
        const um = this.upstreamErrorMessage(res.errText);
        msg = um ? `上游向量模型返回错误（${res.status}）：${um}` : `上游向量模型返回错误（${res.status}）`;
        errCode = `UPSTREAM_HTTP_${res.status}`;
      }
      await this.ces.recordUsage({
        userId: auth.userId,
        deviceId: auth.deviceId,
        kind: 'embedding',
        model: price.model,
        promptTokens: 0,
        cacheHitTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        inputPrice: price.input_price_per_1m,
        outputPrice: price.output_price_per_1m,
        status: 'error',
        errorCode: errCode.slice(0, 64),
        requestId: reqId,
      });
      this.logger.warn(`embeddings upstream failed model=${price.model} provider=${price.provider} code=${errCode}`);
      fail(status, errCode, msg);
    }

    const data = res.data || {};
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
      status: 'ok',
      requestId: reqId,
    });
    return data;
  }
}
