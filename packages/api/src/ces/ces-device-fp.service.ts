import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
  FpConfig,
  FpSignalName,
  FpSignals,
  FP_SIGNAL_NAMES,
  DEFAULT_FP_CONFIG,
  absorbSignals,
  countValidSignals,
  decideFingerprint,
  emptySignals,
  normalizeFpConfig,
  parseFpHeader,
} from './ces-device-fp.util';

/**
 * CES 设备硬件指纹服务（变更单 CR-20270103-P1 v2）。
 *
 * 契约：所有带设备令牌的 CES 请求通过请求头 `X-CES-Device-Fp` 上报四项信号哈希；
 * 本服务在 CesService.authenticate() 里统一评估：首绑 / 漂移吸收 / 换绑（额度门禁）/
 * 不匹配挂起；并给账号页与运营后台提供只读查询与额度重置。
 *
 * 数据表（migrations/0056_ces_device_fp.sql）：
 *  - ces_device_fp        每设备行一条基线 + 挂起状态
 *  - ces_device_fp_event  事件流水 = 换机额度账本（滚动窗口按事件时间数 rebind）
 *
 * 只读 plugin_devices / users / plugins，不写插件表、不改插件模块任何逻辑。
 */

const CES_DEFAULT_SLUG = 'ces-business-hub';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CFG_CACHE_MS = 30 * 1000;
const MISMATCH_EVENT_THROTTLE = `interval '1 hour'`;

const MSG_MISMATCH = '设备硬件信息与绑定设备不一致，请在控制台重新激活';
const MSG_REBIND_LIMIT = '本年度换机次数已用完，请联系客服处理';
const MSG_INVALID_FP = '未提供有效的设备硬件信息，请在控制台重新激活';

export type FpViewStatus = 'bound' | 'matched' | 'drifted' | 'mismatch' | 'suspended' | 'disabled';

export type FpView = {
  status: FpViewStatus;
  score: number | null;
  bound_at: string | null;
  remaining_rebinds: number | null;
};

export type FpEvaluateInput = {
  deviceRowId: string;
  userId: string;
  pluginId: string;
  subscriptionId: string | null;
  tokenIssuedAt: Date | string | null;
  fpRaw: unknown;
  /** true = 本次是 device/check（返回 remaining_rebinds 并写 last_seen_at / last_score） */
  touch: boolean;
};

export type FpEvaluateResult = {
  ok: boolean;
  code?: 'DEVICE_MISMATCH' | 'REBIND_LIMIT_REACHED';
  message?: string;
  fp: FpView;
};

type EventRow = {
  userId: string;
  pluginId: string;
  subscriptionId: string | null;
  deviceRowId: string | null;
  eventType:
    | 'bind'
    | 'rebind'
    | 'resume'
    | 'drift_absorbed'
    | 'mismatch'
    | 'suspended'
    | 'quota_reset';
  score: number | null;
  detail?: Record<string, any>;
  actor?: 'system' | 'admin';
};

function fpSlug(): string {
  return (process.env.CES_PLUGIN_SLUG || CES_DEFAULT_SLUG).trim();
}

function toMs(v: unknown): number {
  if (!v) return 0;
  const t = new Date(v as any).getTime();
  return Number.isFinite(t) ? t : 0;
}

function toIso(v: unknown): string | null {
  if (!v) return null;
  const t = toMs(v);
  return t ? new Date(t).toISOString() : null;
}

function normalizeStoredSignals(raw: any): FpSignals {
  const out = emptySignals();
  if (!raw || typeof raw !== 'object') return out;
  for (const name of FP_SIGNAL_NAMES) {
    const v = typeof raw[name] === 'string' ? raw[name] : '';
    out[name as FpSignalName] = v;
  }
  return out;
}

function escapeLike(q: string): string {
  return q.replace(/[%_]/g, (m) => '\\' + m);
}

@Injectable()
export class CesDeviceFpService {
  private readonly logger = new Logger('CesDeviceFpService');
  private cfgCache: { value: FpConfig; at: number } | null = null;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  // ───────────────────────── 配置（platform_settings.ces_device_fp） ─────────────────────────

  /**
   * 读配置：进程内缓存 30 秒（多实例同读库，改 mode 最迟 30s 全量生效）。
   * 读库失败：有旧缓存用旧缓存；无缓存按 off（fail-open，只影响拦截不影响资损）。
   */
  async getConfig(force = false): Promise<FpConfig> {
    const now = Date.now();
    if (!force && this.cfgCache && now - this.cfgCache.at < CFG_CACHE_MS) {
      return this.cfgCache.value;
    }
    try {
      const rows: any[] = await this.dataSource.query(
        `SELECT value FROM platform_settings WHERE key = 'ces_device_fp' LIMIT 1`,
      );
      const value = normalizeFpConfig(rows[0]?.value);
      this.cfgCache = { value, at: now };
      return value;
    } catch (e: any) {
      this.logger.warn(`读取 ces_device_fp 配置失败，沿用缓存/默认: ${e?.message || e}`);
      if (this.cfgCache) return this.cfgCache.value;
      return { ...DEFAULT_FP_CONFIG, weights: { ...DEFAULT_FP_CONFIG.weights } };
    }
  }

  // ───────────────────────── 基础查询 / 写入工具 ─────────────────────────

  private async remainingRebinds(
    q: { query: (sql: string, params?: any[]) => Promise<any> },
    userId: string,
    pluginId: string,
    cfg: FpConfig,
  ): Promise<number> {
    const rows: any[] = await q.query(
      `SELECT GREATEST(0, $3::int - COUNT(*))::int AS remaining
         FROM ces_device_fp_event e
        WHERE e.user_id = $1 AND e.plugin_id = $2 AND e.event_type = 'rebind'
          AND e.created_at >= now() - make_interval(months => $4::int)
          AND e.created_at > COALESCE((
                SELECT MAX(qr.created_at) FROM ces_device_fp_event qr
                 WHERE qr.user_id = $1 AND qr.plugin_id = $2 AND qr.event_type = 'quota_reset'
              ), to_timestamp(0))`,
      [userId, pluginId, cfg.rebind_limit, cfg.window_months],
    );
    const n = Number(rows[0]?.remaining);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }

  private async insertEvent(m: { query: (sql: string, params?: any[]) => Promise<any> }, ev: EventRow): Promise<void> {
    await m.query(
      `INSERT INTO ces_device_fp_event
         (user_id, plugin_id, subscription_id, device_row_id, event_type, score, detail, actor)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        ev.userId,
        ev.pluginId,
        ev.subscriptionId || null,
        ev.deviceRowId || null,
        ev.eventType,
        ev.score == null ? null : Math.round(Number(ev.score)),
        JSON.stringify(ev.detail || {}),
        ev.actor || 'system',
      ],
    );
  }

  /** 不匹配事件节流：同一设备 1 小时内只记一条（observe 模式下每笔 AI 请求都会命中不匹配，不刷表） */
  private async insertMismatchThrottled(
    m: { query: (sql: string, params?: any[]) => Promise<any> },
    ev: EventRow,
    throttleSql: string = MISMATCH_EVENT_THROTTLE,
  ): Promise<void> {
    if (ev.deviceRowId) {
      const recent: any[] = await m.query(
        `SELECT 1 FROM ces_device_fp_event
          WHERE device_row_id = $1 AND event_type = 'mismatch'
            AND created_at > now() - ${throttleSql}
          LIMIT 1`,
        [ev.deviceRowId],
      );
      if (recent.length) return;
    }
    await this.insertEvent(m, ev);
  }

  /** 按（账号 × 插件）串行化会写状态的评估，避免并发双绑 / 额度超发 */
  private withLock<T>(key: string, fn: (m: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [key]);
      return fn(m);
    });
  }

  // ───────────────────────── 核心：鉴权时评估指纹 ─────────────────────────

  async evaluate(input: FpEvaluateInput): Promise<FpEvaluateResult> {
    const cfg = await this.getConfig();
    if (cfg.mode === 'off') {
      return { ok: true, fp: { status: 'disabled', score: null, bound_at: null, remaining_rebinds: null } };
    }

    const parsed = parseFpHeader(input.fpRaw);
    const current: FpSignals = parsed ? parsed.signals : emptySignals();

    const rows: any[] = await this.dataSource.query(
      `SELECT device_row_id, signals, bound_at, last_score, last_token_issued_at, suspended_at
         FROM ces_device_fp WHERE device_row_id = $1 LIMIT 1`,
      [input.deviceRowId],
    );
    const fpRow: any = rows[0] || null;
    const suspended = !!(fpRow && fpRow.suspended_at);

    const tokenAt = toMs(input.tokenIssuedAt);
    const lastTokenAt = fpRow ? toMs(fpRow.last_token_issued_at) : 0;
    // 令牌签发时间变大 = 用户已在网页重新激活（换新令牌）；无令牌时间视为「非新令牌」（不放开换绑）
    const freshToken = !!tokenAt && (!lastTokenAt || tokenAt > lastTokenAt);

    // 挂起中且未换新令牌：直接拒绝，不重复写事件 / 不累加计数
    if (suspended && !freshToken) {
      return {
        ok: false,
        code: 'DEVICE_MISMATCH',
        message: MSG_MISMATCH,
        fp: { status: 'suspended', score: null, bound_at: toIso(fpRow.bound_at), remaining_rebinds: null },
      };
    }

    const baseline: FpSignals | null = fpRow ? normalizeStoredSignals(fpRow.signals) : null;
    const decision = decideFingerprint({
      config: cfg,
      hasBaseline: !!fpRow,
      baseline,
      current,
      freshToken,
    });

    const boundAt = fpRow ? toIso(fpRow.bound_at) : null;

    // ── off 已在前面短路；invalid：有效信号不足 ──
    if (decision.type === 'invalid') {
      if (cfg.mode === 'enforce') {
        if (fpRow && !suspended) {
          await this.suspendRow(input, cfg, null, { reason: 'insufficient_signals', valid_count: decision.validCount });
        } else {
          await this.insertMismatchThrottled(this.dataSource, this.ev(input, 'mismatch', null, {
            reason: 'insufficient_signals',
            valid_count: decision.validCount,
            no_baseline: !fpRow,
          }));
        }
        return {
          ok: false,
          code: 'DEVICE_MISMATCH',
          message: MSG_INVALID_FP,
          fp: { status: 'mismatch', score: null, bound_at: boundAt, remaining_rebinds: null },
        };
      }
      // observe：放行 + 记事件（节流）
      await this.insertMismatchThrottled(this.dataSource, this.ev(input, 'mismatch', null, {
        reason: 'insufficient_signals',
        valid_count: decision.validCount,
        no_baseline: !fpRow,
      }));
      const remaining = input.touch ? await this.remainingRebinds(this.dataSource, input.userId, input.pluginId, cfg) : null;
      await this.touchRow(input, null);
      return { ok: true, fp: { status: 'mismatch', score: null, bound_at: boundAt, remaining_rebinds: remaining } };
    }

    // ── 首绑（新设备行）──
    if (decision.type === 'bind_new') {
      const res = await this.withLock(`${input.userId}:${input.pluginId}`, async (m) => {
        const again: any[] = await m.query(
          `SELECT device_row_id FROM ces_device_fp WHERE device_row_id = $1 LIMIT 1`,
          [input.deviceRowId],
        );
        if (again.length) return { raced: true as const };

        const priorBind: any[] = await m.query(
          `SELECT 1 FROM ces_device_fp_event
            WHERE user_id = $1 AND plugin_id = $2 AND event_type = 'bind' LIMIT 1`,
          [input.userId, input.pluginId],
        );
        const hasPriorBind = priorBind.length > 0;
        const remainingBefore = await this.remainingRebinds(m, input.userId, input.pluginId, cfg);

        if (hasPriorBind && cfg.mode === 'enforce' && remainingBefore <= 0) {
          await this.insertMismatchThrottled(m, this.ev(input, 'mismatch', null, {
            reason: 'rebind_limit',
            new_device: true,
          }));
          return { blocked: true as const };
        }

        const inserted: any[] = await m.query(
          `INSERT INTO ces_device_fp
             (device_row_id, algo, signals, bound_at, baseline_updated_at, last_seen_at,
              last_score, last_token_issued_at, mismatch_count)
           VALUES ($1, 'ces-fp-v1', $2::jsonb, now(), now(), now(), 100, $3, 0)
           RETURNING bound_at`,
          [input.deviceRowId, JSON.stringify(current), tokenAt ? new Date(tokenAt).toISOString() : null],
        );
        const newBoundAt = toIso(inserted[0]?.bound_at);
        if (hasPriorBind) {
          // 该账号在本插件已有过绑定：解绑换新机 / 新增设备 → 按换机计一次
          await this.insertEvent(m, this.ev(input, 'rebind', 100, {
            first_bind_new_row: true,
            quota_before: remainingBefore,
            over_quota: remainingBefore <= 0,
          }));
        } else {
          await this.insertEvent(m, this.ev(input, 'bind', 100, { signals_count: countValidSignals(current) }));
        }
        return { bound: true as const, hasPriorBind, remainingBefore, newBoundAt };
      });
      if ('raced' in res && res.raced) {
        // 并发首绑：另一请求先建好基线，这里按最近状态返回（不重复写事件）
        const remain = input.touch
          ? await this.remainingRebinds(this.dataSource, input.userId, input.pluginId, cfg)
          : null;
        return { ok: true, fp: { status: 'matched', score: null, bound_at: boundAt, remaining_rebinds: remain } };
      }
      if ('blocked' in res && res.blocked) {
        return {
          ok: false,
          code: 'REBIND_LIMIT_REACHED',
          message: MSG_REBIND_LIMIT,
          fp: { status: 'mismatch', score: null, bound_at: null, remaining_rebinds: 0 },
        };
      }
      const remaining = input.touch
        ? await this.remainingRebinds(this.dataSource, input.userId, input.pluginId, cfg)
        : null;
      return { ok: true, fp: { status: 'bound', score: 100, bound_at: res.newBoundAt || null, remaining_rebinds: remaining } };
    }

    // ── 通过：matched / drifted（漂移吸收）──
    if (decision.type === 'matched' || decision.type === 'drifted') {
      const drifted = decision.type === 'drifted';
      const isDiff = drifted ? decision.diff : [];
      const nextSignals = drifted ? decision.nextSignals : null;
      // 稳态（无漂移、无新令牌、非心跳 touch）不写库、不进事务：AI 网关每笔请求都会走到这里
      const needsWrite =
        drifted || !!isDiff.length || !!nextSignals || (suspended && freshToken) || freshToken || (!!tokenAt && !lastTokenAt) || !!input.touch;
      if (needsWrite) {
        await this.withLock(`${input.userId}:${input.pluginId}`, async (m) => {
          const sets: string[] = [];
          const params: any[] = [input.deviceRowId];
          const push = (sql: string, v: any) => {
            params.push(v);
            sets.push(`${sql} = $${params.length}`);
          };
          if (nextSignals) {
            push('signals', JSON.stringify(nextSignals));
            sets.push('baseline_updated_at = now()');
          }
          if (suspended && freshToken) sets.push('suspended_at = NULL');
          if (isDiff.length || input.touch) push('last_score', decision.score);
          if (input.touch) sets.push('last_seen_at = now()');
          if (tokenAt && (freshToken || !lastTokenAt)) push('last_token_issued_at', new Date(tokenAt).toISOString());
          if (sets.length) {
            await m.query(
              `UPDATE ces_device_fp SET ${sets.join(', ')}, updated_at = now() WHERE device_row_id = $1`,
              params,
            );
          }
          if (isDiff.length) {
            await this.insertEvent(m, this.ev(input, 'drift_absorbed', decision.score, {
              changed: isDiff,
              fresh_token: freshToken,
            }));
          }
          if (suspended && freshToken) {
            await this.insertEvent(m, this.ev(input, 'resume', decision.score, { via: 'matched' }));
          }
        });
      }
      const remaining = input.touch
        ? await this.remainingRebinds(this.dataSource, input.userId, input.pluginId, cfg)
        : null;
      return {
        ok: true,
        fp: {
          status: drifted ? 'drifted' : 'matched',
          score: decision.score,
          bound_at: boundAt,
          remaining_rebinds: remaining,
        },
      };
    }

    // ── 不匹配：enforce 且旧令牌 → 挂起 ──
    if (decision.type === 'mismatch_suspend') {
      await this.suspendRow(input, cfg, decision.score, { score: decision.score });
      return {
        ok: false,
        code: 'DEVICE_MISMATCH',
        message: MSG_MISMATCH,
        fp: { status: 'suspended', score: decision.score, bound_at: boundAt, remaining_rebinds: null },
      };
    }

    // ── 不匹配：observe / 放行观察 ──
    if (decision.type === 'mismatch_observe') {
      await this.insertMismatchThrottled(this.dataSource, this.ev(input, 'mismatch', decision.score, {
        score: decision.score,
        mode: 'observe',
      }));
      if (input.touch) await this.touchRow(input, decision.score);
      const remaining = input.touch
        ? await this.remainingRebinds(this.dataSource, input.userId, input.pluginId, cfg)
        : null;
      return {
        ok: true,
        fp: { status: 'mismatch', score: decision.score, bound_at: boundAt, remaining_rebinds: remaining },
      };
    }

    // ── 重新激活（新令牌）但指纹低于阈值 → 换绑（额度门禁）──
    if (decision.type === 'rebind_candidate') {
      const outcome = await this.withLock(`${input.userId}:${input.pluginId}`, async (m) => {
        const remainingBefore = await this.remainingRebinds(m, input.userId, input.pluginId, cfg);
        if (cfg.mode === 'enforce' && remainingBefore <= 0) {
          await this.insertMismatchThrottled(m, this.ev(input, 'mismatch', decision.score, {
            reason: 'rebind_limit',
            score: decision.score,
          }));
          return { blocked: true as const, remainingBefore };
        }
        const nextSignals = absorbSignals(baseline || emptySignals(), current, decision.diff);
        await m.query(
          `UPDATE ces_device_fp
              SET signals = $2::jsonb,
                  baseline_updated_at = now(),
                  last_score = $3,
                  last_token_issued_at = $4,
                  suspended_at = NULL,
                  updated_at = now()
            WHERE device_row_id = $1`,
          [input.deviceRowId, JSON.stringify(nextSignals), decision.score, new Date(tokenAt).toISOString()],
        );
        await this.insertEvent(m, this.ev(input, 'rebind', decision.score, {
          changed: decision.diff,
          quota_before: remainingBefore,
          over_quota: remainingBefore <= 0,
          resumed: suspended,
        }));
        return { ok: true as const, remainingBefore };
      });

      if ('blocked' in outcome && outcome.blocked) {
        return {
          ok: false,
          code: 'REBIND_LIMIT_REACHED',
          message: MSG_REBIND_LIMIT,
          fp: { status: 'suspended', score: decision.score, bound_at: boundAt, remaining_rebinds: 0 },
        };
      }
      const remaining = input.touch
        ? await this.remainingRebinds(this.dataSource, input.userId, input.pluginId, cfg)
        : null;
      return {
        ok: true,
        fp: { status: 'drifted', score: decision.score, bound_at: boundAt, remaining_rebinds: remaining },
      };
    }

    // 理论上不可达（决策枚举已穷举），按不匹配兜底（fail-closed）
    return {
      ok: false,
      code: 'DEVICE_MISMATCH',
      message: MSG_MISMATCH,
      fp: { status: 'mismatch', score: null, bound_at: boundAt, remaining_rebinds: null },
    };
  }

  private ev(
    input: FpEvaluateInput,
    eventType: EventRow['eventType'],
    score: number | null,
    detail?: Record<string, any>,
  ): EventRow {
    return {
      userId: input.userId,
      pluginId: input.pluginId,
      subscriptionId: input.subscriptionId || null,
      deviceRowId: input.deviceRowId,
      eventType,
      score,
      detail,
    };
  }

  /** 标记挂起：首次置 suspended_at、mismatch_count+1、写 mismatch + suspended 事件 */
  private async suspendRow(
    input: FpEvaluateInput,
    cfg: FpConfig,
    score: number | null,
    detail: Record<string, any>,
  ): Promise<void> {
    await this.withLock(`${input.userId}:${input.pluginId}`, async (m) => {
      const cur: any[] = await m.query(
        `SELECT suspended_at FROM ces_device_fp WHERE device_row_id = $1 FOR UPDATE`,
        [input.deviceRowId],
      );
      if (!cur.length || cur[0].suspended_at) return;
      await m.query(
        `UPDATE ces_device_fp
            SET suspended_at = now(),
                mismatch_count = mismatch_count + 1,
                last_score = COALESCE($2, last_score),
                last_seen_at = CASE WHEN $3 THEN now() ELSE last_seen_at END,
                updated_at = now()
          WHERE device_row_id = $1`,
        [input.deviceRowId, score, !!input.touch],
      );
      await this.insertEvent(m, this.ev(input, 'mismatch', score, { ...detail, mode: cfg.mode }));
      await this.insertEvent(m, this.ev(input, 'suspended', score, { ...detail }));
    });
  }

  /** 仅刷新 last_seen_at / last_score（observe 不匹配时用） */
  private async touchRow(input: FpEvaluateInput, score: number | null): Promise<void> {
    await this.dataSource.query(
      `UPDATE ces_device_fp
          SET last_seen_at = now(), last_score = COALESCE($2, last_score), updated_at = now()
        WHERE device_row_id = $1`,
      [input.deviceRowId, score],
    );
  }

  // ───────────────────────── 账号页只读查询 ─────────────────────────

  async listForAccount(userId: string, pluginIdRaw: string) {
    const pluginId = String(pluginIdRaw || '').trim();
    if (!UUID_RE.test(pluginId)) throw new BadRequestException('pluginId 不合法');
    // 档位商品（0041）：设备行挂在插件族主插件 id 下，账号页传进来的可能是档位商品 id → 解析到主行
    const prow: any[] = await this.dataSource.query(
      `SELECT id, parent_plugin_id FROM plugins WHERE id = $1 LIMIT 1`,
      [pluginId],
    );
    if (!prow.length) throw new BadRequestException('插件不存在');
    const rootId: string = prow[0].parent_plugin_id || prow[0].id;
    const cfg = await this.getConfig();
    const rows: any[] = await this.dataSource.query(
      `SELECT d.device_id, d.device_name, d.platform, d.last_seen_at, d.created_at,
              d.subscription_id, d.token_issued_at,
              f.bound_at, f.last_score, f.suspended_at,
              (SELECT MAX(e.created_at) FROM ces_device_fp_event e
                WHERE e.device_row_id = d.id AND e.event_type = 'mismatch') AS last_mismatch_at
         FROM plugin_devices d
         LEFT JOIN ces_device_fp f ON f.device_row_id = d.id
        WHERE d.user_id = $1 AND d.plugin_id = $2 AND d.revoked_at IS NULL
        ORDER BY d.created_at ASC`,
      [userId, rootId],
    );
    const remaining =
      cfg.mode === 'off' ? null : await this.remainingRebinds(this.dataSource, userId, rootId, cfg);

    const devices = rows.map((r) => {
      let fpStatus = 'unbound';
      if (cfg.mode === 'off') {
        fpStatus = 'disabled';
      } else if (r.bound_at) {
        if (r.suspended_at) fpStatus = 'suspended';
        else if (r.last_score != null && Number(r.last_score) < cfg.threshold) fpStatus = 'mismatch';
        else fpStatus = 'matched';
      }
      return {
        device_id: r.device_id,
        device_name: r.device_name || null,
        platform: r.platform || null,
        last_seen_at: toIso(r.last_seen_at),
        created_at: toIso(r.created_at),
        subscription_id: r.subscription_id || null,
        fp_status: fpStatus,
        fp_score: r.last_score == null ? null : Number(r.last_score),
        fp_bound_at: toIso(r.bound_at),
        fp_last_mismatch_at: toIso(r.last_mismatch_at),
        fp_suspended: !!r.suspended_at,
      };
    });

    return {
      mode: cfg.mode,
      threshold: cfg.threshold,
      rebind_limit: cfg.rebind_limit,
      remaining_rebinds: remaining,
      devices,
    };
  }

  // ───────────────────────── 运营后台 ─────────────────────────

  async adminDevices(qRaw?: string) {
    const cfg = await this.getConfig();
    const q = String(qRaw || '').trim();
    const like = q ? `%${escapeLike(q)}%` : '';
    const rows: any[] = await this.dataSource.query(
      `SELECT d.id AS device_row_id, d.user_id, u.email, u.name AS user_name,
              d.device_id, d.device_name, d.platform, d.created_at, d.last_seen_at,
              d.revoked_at, d.token_issued_at, d.subscription_id,
              f.bound_at, f.baseline_updated_at, f.last_score, f.mismatch_count, f.suspended_at,
              (SELECT MAX(e.created_at) FROM ces_device_fp_event e
                WHERE e.device_row_id = d.id AND e.event_type = 'mismatch') AS last_mismatch_at,
              (SELECT COUNT(*)::int FROM ces_device_fp_event e
                WHERE e.user_id = d.user_id AND e.plugin_id = d.plugin_id AND e.event_type = 'rebind'
                  AND e.created_at >= now() - make_interval(months => $2::int)
                  AND e.created_at > COALESCE((
                        SELECT MAX(qr.created_at) FROM ces_device_fp_event qr
                         WHERE qr.user_id = d.user_id AND qr.plugin_id = d.plugin_id
                           AND qr.event_type = 'quota_reset'), to_timestamp(0))) AS rebinds_used
         FROM plugin_devices d
         JOIN plugins p ON p.id = d.plugin_id
         JOIN users u ON u.id = d.user_id
         LEFT JOIN ces_device_fp f ON f.device_row_id = d.id
        WHERE p.slug = $1
          AND ($3 = '' OR u.email ILIKE $3 OR u.name ILIKE $3 OR d.device_id ILIKE $3)
        ORDER BY d.created_at DESC
        LIMIT 100`,
      [fpSlug(), cfg.window_months, like],
    );
    return {
      mode: cfg.mode,
      threshold: cfg.threshold,
      rebind_limit: cfg.rebind_limit,
      window_months: cfg.window_months,
      items: rows.map((r) => ({
        device_row_id: r.device_row_id,
        user_id: r.user_id,
        email: r.email,
        user_name: r.user_name,
        device_id: r.device_id,
        device_name: r.device_name || null,
        platform: r.platform || null,
        created_at: toIso(r.created_at),
        last_seen_at: toIso(r.last_seen_at),
        revoked_at: toIso(r.revoked_at),
        bound_at: toIso(r.bound_at),
        baseline_updated_at: toIso(r.baseline_updated_at),
        last_score: r.last_score == null ? null : Number(r.last_score),
        mismatch_count: Number(r.mismatch_count) || 0,
        suspended_at: toIso(r.suspended_at),
        last_mismatch_at: toIso(r.last_mismatch_at),
        rebinds_used: Number(r.rebinds_used) || 0,
        remaining_rebinds: Math.max(0, cfg.rebind_limit - (Number(r.rebinds_used) || 0)),
      })),
    };
  }

  async adminEvents(opts: { deviceRowId?: string; userId?: string; limit?: string }) {
    const deviceRowId = String(opts.deviceRowId || '').trim();
    const userId = String(opts.userId || '').trim();
    if (deviceRowId && !UUID_RE.test(deviceRowId)) throw new BadRequestException('device_row_id 不合法');
    if (userId && !UUID_RE.test(userId)) throw new BadRequestException('user_id 不合法');
    const limitRaw = Math.floor(Number(opts.limit));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 100;
    const rows: any[] = await this.dataSource.query(
      `SELECT id, user_id, plugin_id, subscription_id, device_row_id, event_type, score,
              detail, actor, created_at
         FROM ces_device_fp_event
        WHERE ($1 = '' OR device_row_id = $1::uuid)
          AND ($2 = '' OR user_id = $2::uuid)
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
      [deviceRowId, userId, limit],
    );
    return {
      items: rows.map((r) => ({
        id: Number(r.id),
        user_id: r.user_id,
        plugin_id: r.plugin_id,
        subscription_id: r.subscription_id || null,
        device_row_id: r.device_row_id || null,
        event_type: r.event_type,
        score: r.score == null ? null : Number(r.score),
        detail: r.detail || {},
        actor: r.actor,
        created_at: toIso(r.created_at),
      })),
    };
  }

  /**
   * 重置换机额度：写一条 quota_reset 事件即可（后续 rebind 统计的下界取最近一条重置时间）。
   * 不删基线、不删历史事件。
   */
  async adminQuotaReset(adminUserId: string | null, body: { user_id?: string; plugin_id?: string; reason?: string }) {
    const userId = String(body?.user_id || '').trim();
    const pluginIdRaw = String(body?.plugin_id || '').trim();
    if (!UUID_RE.test(userId)) throw new BadRequestException('user_id 不合法');
    if (!UUID_RE.test(pluginIdRaw)) throw new BadRequestException('plugin_id 不合法');
    // 事件里的 plugin_id 是设备所属插件族主行 id（0041 档位商品同样归到主行）
    const prow: any[] = await this.dataSource.query(
      `SELECT id, parent_plugin_id FROM plugins WHERE id = $1 LIMIT 1`,
      [pluginIdRaw],
    );
    if (!prow.length) throw new BadRequestException('插件不存在');
    const pluginId: string = prow[0].parent_plugin_id || prow[0].id;
    const reason = String(body?.reason || '').trim().slice(0, 200);
    await this.insertEvent(this.dataSource, {
      userId,
      pluginId,
      subscriptionId: null,
      deviceRowId: null,
      eventType: 'quota_reset',
      score: null,
      detail: { reason, by: adminUserId || null },
      actor: 'admin',
    });
    const cfg = await this.getConfig();
    const remaining = await this.remainingRebinds(this.dataSource, userId, pluginId, cfg);
    return { ok: true, user_id: userId, plugin_id: pluginId, remaining_rebinds: remaining };
  }
}
