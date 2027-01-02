/**
 * CES 设备硬件指纹 —— 纯逻辑（无 Nest / TypeORM 依赖，可脱离数据库单测）。
 *
 * 契约见 docs/变更单-CR-20270103-P1（平台侧 v2）与 C1（客户端 v3）：
 *  - 载体：请求头 `X-CES-Device-Fp` = base64url(无填充 UTF-8 JSON)
 *      {"algo":"ces-fp-v1","signals":{"board":"…","disk":"…","cpu":"…","install":"…"}}
 *    每项 = sha256("ces-fp-v1|" + 信号名 + "|" + 归一化原始值) 的小写 64 位 hex；缺失传 ""。
 *  - 权重 / 阈值 / 计次全部在服务端；客户端不发送分数。
 *  - 空值永不计分、永不参与「相同」：基线里是空串或本次是空串都不给分。
 *  - 通过（score ≥ 阈值）时把「本次非空且与基线不等」的信号吸收为新基线；空值不覆盖基线。
 */

export type FpSignalName = 'board' | 'disk' | 'cpu' | 'install';
export type FpSignals = Record<FpSignalName, string>;
export type FpMode = 'off' | 'observe' | 'enforce';

export type FpConfig = {
  mode: FpMode;
  threshold: number;
  weights: Record<FpSignalName, number>;
  /** 滚动窗口（月）内允许的换机次数 */
  rebind_limit: number;
  window_months: number;
  /** 建基线/参与判定所需的最少有效非空信号数 */
  min_signals: number;
};

export const FP_ALGO = 'ces-fp-v1';
export const FP_SIGNAL_NAMES: FpSignalName[] = ['board', 'disk', 'cpu', 'install'];

export const DEFAULT_FP_WEIGHTS: Record<FpSignalName, number> = {
  board: 50,
  disk: 20,
  cpu: 10,
  install: 20,
};

/** 平台侧缺省配置：上线默认 off（不解析、不比对、不拦、不写事件） */
export const DEFAULT_FP_CONFIG: FpConfig = {
  mode: 'off',
  threshold: 60,
  weights: { ...DEFAULT_FP_WEIGHTS },
  rebind_limit: 5,
  window_months: 12,
  min_signals: 2,
};

const FP_HASH_RE = /^[0-9a-f]{64}$/;
const MODES: FpMode[] = ['off', 'observe', 'enforce'];

export function emptySignals(): FpSignals {
  return { board: '', disk: '', cpu: '', install: '' };
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * 解析请求头。任何异常（缺失 / 非 base64 / 非法 JSON / algo 不认识）一律返回 null，
 * 由调用方按「空指纹」处理（契约：不报 400）。
 */
export function parseFpHeader(raw: unknown): { algo: string; signals: FpSignals } | null {
  const rawStr = Array.isArray(raw) ? raw[0] : raw;
  if (typeof rawStr !== 'string') return null;
  let text = rawStr.trim();
  if (!text) return null;
  // 兼容 base64url（- _）与标准 base64（+ /），去空白、补填充
  text = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  while (text.length % 4 !== 0) text += '=';
  let obj: any;
  try {
    obj = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (String(obj.algo || '') !== FP_ALGO) return null;
  const src = obj.signals && typeof obj.signals === 'object' ? obj.signals : {};
  const signals = emptySignals();
  for (const name of FP_SIGNAL_NAMES) {
    const v = typeof src[name] === 'string' ? src[name].trim().toLowerCase() : '';
    signals[name] = FP_HASH_RE.test(v) ? v : '';
  }
  return { algo: FP_ALGO, signals };
}

/** 配置归一化：缺字段/脏数据回落默认值并夹紧范围（platform_settings 可被运营手改） */
export function normalizeFpConfig(raw: unknown): FpConfig {
  const obj = raw && typeof raw === 'object' ? (raw as any) : {};
  const mode: FpMode = MODES.includes(obj.mode) ? obj.mode : DEFAULT_FP_CONFIG.mode;
  const w = obj.weights && typeof obj.weights === 'object' ? obj.weights : {};
  return {
    mode,
    threshold: clampInt(obj.threshold, DEFAULT_FP_CONFIG.threshold, 1, 100),
    weights: {
      board: clampInt(w.board, DEFAULT_FP_WEIGHTS.board, 0, 100),
      disk: clampInt(w.disk, DEFAULT_FP_WEIGHTS.disk, 0, 100),
      cpu: clampInt(w.cpu, DEFAULT_FP_WEIGHTS.cpu, 0, 100),
      install: clampInt(w.install, DEFAULT_FP_WEIGHTS.install, 0, 100),
    },
    rebind_limit: clampInt(obj.rebind_limit, DEFAULT_FP_CONFIG.rebind_limit, 0, 100),
    window_months: clampInt(obj.window_months, DEFAULT_FP_CONFIG.window_months, 1, 120),
    min_signals: clampInt(obj.min_signals, DEFAULT_FP_CONFIG.min_signals, 1, 4),
  };
}

/** 有效（非空且格式合法）信号数 */
export function countValidSignals(signals: FpSignals): number {
  let n = 0;
  for (const name of FP_SIGNAL_NAMES) {
    if (FP_HASH_RE.test(String(signals?.[name] || ''))) n += 1;
  }
  return n;
}

/**
 * 与基线比对计分：
 *  - matched：基线与本次都非空且相等 → 加该项权重
 *  - diff：本次非空且与基线不等（含基线该项为空）→ 不加分、可被吸收
 *  - 本次为空 / 基线为空 → 不加分也不算 diff（空值永不计分、永不覆盖基线）
 */
export function scoreFingerprint(
  baseline: FpSignals,
  current: FpSignals,
  weights: Record<FpSignalName, number>,
): { score: number; matched: FpSignalName[]; diff: FpSignalName[] } {
  const matched: FpSignalName[] = [];
  const diff: FpSignalName[] = [];
  let score = 0;
  for (const name of FP_SIGNAL_NAMES) {
    const b = String(baseline?.[name] || '');
    const c = String(current?.[name] || '');
    const bOk = FP_HASH_RE.test(b);
    const cOk = FP_HASH_RE.test(c);
    if (!cOk) continue; // 本次缺失：既不计分也不改基线
    if (bOk && b === c) {
      matched.push(name);
      score += Number(weights?.[name]) || 0;
    } else {
      diff.push(name);
    }
  }
  return { score, matched, diff };
}

/** 用本次非空且不等的信号覆盖基线对应项（空项保留旧基线） */
export function absorbSignals(baseline: FpSignals, current: FpSignals, diff: FpSignalName[]): FpSignals {
  const out: FpSignals = { ...emptySignals(), ...(baseline || {}) };
  for (const name of diff) {
    const c = String(current?.[name] || '');
    if (FP_HASH_RE.test(c)) out[name] = c;
  }
  return out;
}

export type FpDecision =
  | { type: 'disabled' }
  | { type: 'bind_new' }
  | { type: 'invalid'; hasBaseline: boolean; score: number | null; validCount: number }
  | { type: 'matched'; score: number }
  | { type: 'drifted'; score: number; diff: FpSignalName[]; nextSignals: FpSignals }
  | { type: 'rebind_candidate'; score: number; diff: FpSignalName[]; nextSignals: FpSignals }
  | { type: 'mismatch_suspend'; score: number }
  | { type: 'mismatch_observe'; score: number };

/**
 * 判定矩阵（不含「已挂起且未换新令牌」的短路——那一步由服务层在评估前处理）。
 *
 * freshToken：本次请求携带的令牌签发时间晚于上次评估记录 → 用户已在网页重新激活，
 *             指纹不匹配时走换绑（额度门禁），而不是直接挂起。
 */
export function decideFingerprint(input: {
  config: FpConfig;
  hasBaseline: boolean;
  baseline?: FpSignals | null;
  current: FpSignals;
  freshToken: boolean;
}): FpDecision {
  const { config, hasBaseline, current, freshToken } = input;
  if (config.mode === 'off') return { type: 'disabled' };

  const validCount = countValidSignals(current);

  if (!hasBaseline) {
    if (validCount < config.min_signals) {
      return { type: 'invalid', hasBaseline: false, score: null, validCount };
    }
    return { type: 'bind_new' };
  }

  const base = input.baseline || emptySignals();
  const { score, diff } = scoreFingerprint(base, current, config.weights);

  if (validCount < config.min_signals || score < config.threshold) {
    // 换绑候选要带上 nextSignals，供服务层在额度通过后直接落基线
    if (freshToken) {
      return {
        type: 'rebind_candidate',
        score,
        diff,
        nextSignals: absorbSignals(base, current, diff),
      };
    }
    return config.mode === 'enforce'
      ? { type: 'mismatch_suspend', score }
      : { type: 'mismatch_observe', score };
  }

  if (diff.length) {
    return {
      type: 'drifted',
      score,
      diff,
      nextSignals: absorbSignals(base, current, diff),
    };
  }
  return { type: 'matched', score };
}
