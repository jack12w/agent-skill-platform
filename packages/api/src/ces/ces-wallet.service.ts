import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

/**
 * CES AI 钱包（平台侧余额权威源），见 migrations/0053_ces_ai_wallet.sql。
 *
 * 设计约束（升级扫码支付前不要破坏）：
 *   1) 钱包按 user_id 归属（一个账号一个钱包，多设备共享），与 ces_ai_usage.user_id 同维度。
 *   2) 唯一入账口 applyEntry：先幂等插流水（UNIQUE(source, source_ref)），只有确实新插入才动余额。
 *      严禁在其他地方直接 UPDATE ces_ai_wallet。
 *   3) 流水 source 不限制枚举（不加 DB CHECK）：当前 grant / manual / usage，
 *      未来 payment / refund 直接复用 applyEntry；新增来源只在常量表登记，不改表结构。
 *   4) 金额元、4 位小数、带符号（正入负出）；余额允许负数（并发调用/人工冲正）。
 *   5) 累计充值/消耗不存列，由流水 SUM 派生，避免未来新 source 破坏汇总口径。
 *   6) seq 单调递增版本号：每次入账 +1；心跳 ai.wallet_seq 下发，CES 靠它判断有新到账。
 *   7) 本服务不接任何支付通道；管理员手动加钱走 adminAdjust（source='manual'）。
 */

export const WALLET_CURRENCY = 'CNY';
/** 首次建钱包赠送金额（与 CES 本地初始 10 元对齐，首次握手差额为 0） */
export const WALLET_INITIAL_GRANT = 10;

/** 流水来源常量（不加 DB CHECK；未来加 payment / refund 只在此登记） */
export const WALLET_SOURCE = {
  GRANT: 'grant',
  MANUAL: 'manual',
  USAGE: 'usage',
  PAYMENT: 'payment',
  REFUND: 'refund',
} as const;

/** 管理员单次手动调整上限（防手滑多打零） */
const MAX_ADJUST_AMOUNT = 10000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function round4(n: number): number {
  const r = Math.round(Number(n) * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

function isoOrNull(v: unknown): string | null {
  if (!v) return null;
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export type WalletEntryInput = {
  userId: string;
  /** 流水来源：grant / manual / usage / payment / refund（未来扩展直接传新值） */
  source: string;
  /** 幂等引用：同 source 下唯一 */
  sourceRef: string;
  /** 带符号金额（元）：正=入账，负=扣减；最多 4 位小数 */
  amount: number;
  note?: string | null;
  operatorUserId?: string | null;
  deviceId?: string | null;
  metadata?: Record<string, any> | null;
};

export type WalletEntryResult = {
  user_id: string;
  source: string;
  source_ref: string;
  amount: number;
  /** 本笔流水后的钱包余额 */
  balance: number;
  /** 钱包当前版本号 */
  seq: number;
  ledger_id: number | null;
  /** true = 幂等命中（该 (source, source_ref) 已入过账，本次未重复动账） */
  idempotent: boolean;
};

export type WalletSnapshot = {
  balance: number;
  seq: number;
  updated_at: string | null;
};

export type WalletLedgerItem = {
  id: number;
  user_id: string;
  source: string;
  source_ref: string;
  amount: number;
  balance_after: number;
  note: string | null;
  operator_user_id: string | null;
  device_id: string | null;
  metadata: Record<string, any>;
  created_at: string | null;
};

@Injectable()
export class CesWalletService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private assertUserId(raw: unknown): string {
    const userId = String(raw || '').trim();
    if (!UUID_RE.test(userId)) {
      throw new BadRequestException({ code: 'INVALID_USER_ID', message: 'user_id 不合法' });
    }
    return userId;
  }

  private normAmount(raw: unknown, field = 'amount'): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      throw new BadRequestException({ code: 'INVALID_AMOUNT', message: `${field} 不合法` });
    }
    return round4(n);
  }

  /**
   * 钱包快照（首次调用自动建钱包并赠送 10 元，幂等）。
   * 先走无事务快查，命中直接返回；只有首次才进事务建行 + 发赠送金。
   */
  async ensureWallet(userIdRaw: string): Promise<WalletSnapshot> {
    const userId = this.assertUserId(userIdRaw);
    const fast: any[] = await this.dataSource.query(
      `SELECT balance, seq, updated_at FROM ces_ai_wallet WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    if (fast.length) {
      return {
        balance: round4(Number(fast[0].balance || 0)),
        seq: Number(fast[0].seq || 0),
        updated_at: isoOrNull(fast[0].updated_at),
      };
    }
    return this.dataSource.transaction(async (mgr) => {
      // 并发安全：UNIQUE(user_id) 保证只有一个事务能插入成功，只有插入成功者发赠送金
      const created: any[] = await mgr.query(
        `INSERT INTO ces_ai_wallet (user_id, balance, seq)
         VALUES ($1, 0, 0)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [userId],
      );
      if (created.length) {
        await this.applyEntryWithMgr(mgr, {
          userId,
          source: WALLET_SOURCE.GRANT,
          sourceRef: `init:${userId}`,
          amount: WALLET_INITIAL_GRANT,
          note: '首次赠送',
          metadata: { kind: 'initial_grant', currency: WALLET_CURRENCY },
        });
      }
      const rows: any[] = await mgr.query(
        `SELECT balance, seq, updated_at FROM ces_ai_wallet WHERE user_id = $1 LIMIT 1`,
        [userId],
      );
      const w = rows[0] || {};
      return {
        balance: round4(Number(w.balance || 0)),
        seq: Number(w.seq || 0),
        updated_at: isoOrNull(w.updated_at),
      };
    });
  }

  /**
   * 唯一入账口：幂等、原子（余额 + seq + 流水同事务）。
   * @param mgr 传入时复用调用方事务（如用量队列）；不传则自开事务。
   */
  async applyEntry(entry: WalletEntryInput, mgr?: EntityManager): Promise<WalletEntryResult> {
    if (mgr) return this.applyEntryWithMgr(mgr, entry);
    return this.dataSource.transaction((m) => this.applyEntryWithMgr(m, entry));
  }

  private async applyEntryWithMgr(mgr: EntityManager, entry: WalletEntryInput): Promise<WalletEntryResult> {
    const userId = this.assertUserId(entry.userId);
    const source = String(entry.source || '').trim();
    const sourceRef = String(entry.sourceRef || '').trim();
    if (!source || !sourceRef) {
      throw new BadRequestException({ code: 'INVALID_ENTRY', message: 'source / source_ref 不能为空' });
    }
    if (sourceRef.length > 200) {
      throw new BadRequestException({ code: 'INVALID_ENTRY', message: 'source_ref 过长' });
    }
    const amount = this.normAmount(entry.amount);
    if (amount === 0) {
      throw new BadRequestException({ code: 'INVALID_AMOUNT', message: '金额不能为 0' });
    }
    const note = entry.note != null ? String(entry.note).slice(0, 500) : null;
    const operator = entry.operatorUserId && UUID_RE.test(String(entry.operatorUserId))
      ? String(entry.operatorUserId)
      : null;
    const deviceId = entry.deviceId != null ? String(entry.deviceId).slice(0, 200) : null;
    const metadata = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};

    // 1) 幂等插流水：仅当 (source, source_ref) 首次出现才继续动余额
    const inserted: any[] = await mgr.query(
      `INSERT INTO ces_ai_wallet_ledger
         (user_id, source, source_ref, amount, note, operator_user_id, device_id, metadata)
       VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8::jsonb)
       ON CONFLICT (source, source_ref) DO NOTHING
       RETURNING id`,
      [userId, source, sourceRef, amount.toFixed(4), note, operator, deviceId, JSON.stringify(metadata)],
    );
    if (!inserted.length) {
      // 幂等命中：返回已有流水快照，不重复动账
      const rows: any[] = await mgr.query(
        `SELECT l.id, l.user_id, l.source, l.source_ref, l.amount, l.balance_after, w.seq
           FROM ces_ai_wallet_ledger l
           LEFT JOIN ces_ai_wallet w ON w.user_id = l.user_id
          WHERE l.source = $1 AND l.source_ref = $2
          LIMIT 1`,
        [source, sourceRef],
      );
      const r = rows[0];
      if (!r) throw new Error(`ces_ai_wallet_ledger 幂等命中但读不到记录 source=${source}`);
      if (String(r.user_id) !== userId) {
        // 同一个幂等键被用到另一个账号：拒绝，避免把 A 的入账误当成 B 的结果
        throw new ConflictException({ code: 'IDEMPOTENCY_KEY_REUSED', message: '该幂等键已被其他账号使用' });
      }
      return {
        user_id: userId,
        source: r.source,
        source_ref: r.source_ref,
        amount: round4(Number(r.amount)),
        balance: round4(Number(r.balance_after)),
        seq: Number(r.seq || 0),
        ledger_id: Number(r.id),
        idempotent: true,
      };
    }

    // 2) 原子改余额 + seq（允许负余额，不加下限约束）
    // ⚠️ TypeORM 的 query() 对 UPDATE ... RETURNING 返回 [rows, rowCount]（不是纯 rows）；
    //    这里统一成 rows，否则取 upd[0].balance 得到 undefined → balance_after 写成 NaN。
    const updRaw: any = await mgr.query(
      `UPDATE ces_ai_wallet
          SET balance = balance + $2::numeric, seq = seq + 1, updated_at = now()
        WHERE user_id = $1
        RETURNING balance, seq`,
      [userId, amount.toFixed(4)],
    );
    const upd: any[] = Array.isArray(updRaw?.[0]) ? updRaw[0] : updRaw || [];
    if (!upd.length) {
      throw new Error(`ces_ai_wallet 不存在（入账前必须先 ensureWallet）user=${userId}`);
    }
    const balance = round4(Number(upd[0].balance));
    const seq = Number(upd[0].seq || 0);
    if (!Number.isFinite(balance)) {
      throw new Error(`ces_ai_wallet 入账后余额异常 user=${userId} raw=${JSON.stringify(updRaw)}`);
    }

    // 3) 回填本笔流水后的余额快照
    await mgr.query(
      `UPDATE ces_ai_wallet_ledger SET balance_after = $2::numeric WHERE id = $1`,
      [inserted[0].id, balance.toFixed(4)],
    );

    return {
      user_id: userId,
      source,
      source_ref: sourceRef,
      amount,
      balance,
      seq,
      ledger_id: Number(inserted[0].id),
      idempotent: false,
    };
  }

  /**
   * 管理员手动加/减余额（不走任何支付通道，线下收款后人工入账；负数=冲正）。
   * 幂等：前端弹窗打开时生成 idempotency_key，重复提交返回上次结果。
   */
  async adminAdjust(input: {
    userId?: unknown;
    amount?: unknown;
    note?: unknown;
    operatorUserId?: unknown;
    idempotencyKey?: unknown;
  }): Promise<WalletEntryResult> {
    const userId = this.assertUserId(input.userId);
    const operatorUserId = String(input.operatorUserId || '').trim();
    if (!UUID_RE.test(operatorUserId)) {
      throw new BadRequestException({ code: 'INVALID_OPERATOR', message: '缺少管理员身份' });
    }
    const idempotencyKey = String(input.idempotencyKey || '').trim();
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new BadRequestException({ code: 'INVALID_IDEMPOTENCY_KEY', message: '缺少或非法的幂等键' });
    }
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount === 0) {
      throw new BadRequestException({ code: 'INVALID_AMOUNT', message: '金额必须是非零数字' });
    }
    if (Math.abs(amount) > MAX_ADJUST_AMOUNT) {
      throw new BadRequestException({ code: 'AMOUNT_TOO_LARGE', message: `单次调整不能超过 ${MAX_ADJUST_AMOUNT} 元` });
    }
    // 最多两位小数（浮点容差 1e-6）
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
      throw new BadRequestException({ code: 'INVALID_AMOUNT', message: '金额最多两位小数' });
    }
    const rounded = round4(amount);
    const note = input.note != null ? String(input.note).trim().slice(0, 500) : '';
    if (rounded < 0 && !note) {
      throw new BadRequestException({ code: 'NOTE_REQUIRED', message: '减少余额（冲正）必须填写备注' });
    }

    // 先确保钱包存在（仅钱包未绑设备的客户也能预充值；新建时会发 10 元赠送金）
    await this.ensureWallet(userId);

    return this.applyEntry({
      userId,
      source: WALLET_SOURCE.MANUAL,
      sourceRef: idempotencyKey,
      amount: rounded,
      note: note || '管理员手动入账',
      operatorUserId,
      metadata: { kind: rounded < 0 ? 'manual_deduct' : 'manual_add', currency: WALLET_CURRENCY },
    });
  }

  /** 管理端分页查某客户的钱包流水（按 source 通用返回，前端按 source + metadata 渲染） */
  async listEntries(query: { userId?: unknown; page?: unknown; size?: unknown }): Promise<{
    items: WalletLedgerItem[];
    total: number;
    page: number;
    size: number;
  }> {
    const userId = this.assertUserId(query.userId);
    const size = Math.min(100, Math.max(1, Number(query.size) || 20));
    const page = Math.max(1, Number(query.page) || 1);
    const offset = (page - 1) * size;
    const rows: any[] = await this.dataSource.query(
      `SELECT id, user_id, source, source_ref, amount, balance_after, note,
              operator_user_id, device_id, metadata, created_at,
              COUNT(*) OVER() AS total_count
         FROM ces_ai_wallet_ledger
        WHERE user_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3`,
      [userId, size, offset],
    );
    const total = rows.length ? Number(rows[0].total_count) || 0 : 0;
    return {
      items: rows.map((r) => ({
        id: Number(r.id),
        user_id: r.user_id,
        source: r.source,
        source_ref: r.source_ref,
        amount: round4(Number(r.amount)),
        balance_after: round4(Number(r.balance_after)),
        note: r.note ?? null,
        operator_user_id: r.operator_user_id ?? null,
        device_id: r.device_id ?? null,
        metadata: r.metadata && typeof r.metadata === 'object' ? r.metadata : {},
        created_at: isoOrNull(r.created_at),
      })),
      total,
      page,
      size,
    };
  }
}
