'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Modal from './Modal';

/**
 * CES 业务中台 · 客户用量与模型单价（厂商后台 /hub/customers?tab=ces，与 FDE 预约同页 Tab）。
 *
 * 数据源全部是平台自己的表（ces_ai_usage / ces_ai_prices，迁移 0049），接口：
 *   GET    /api/admin/ces/ai/overview          总览 + 客户列表
 *   GET    /api/admin/ces/ai/usage             单客户按日/按模型明细
 *   GET    /api/admin/ces/ai/prices            模型单价列表
 *   POST   /api/admin/ces/ai/prices            新增模型
 *   PUT    /api/admin/ces/ai/prices            编辑模型（body.model 定位）
 *   DELETE /api/admin/ces/ai/prices?model=     删除（有历史用量 → 后端只停用）
 *
 * 注意：这是给平台管理员（厂商）看「所有客户」的页面；
 * 客户自己看本店 token 与费用的是 CES 本地控制台的「设置 → AI 用量」，两者不重复。
 */

type Summary = {
  customers: number;
  month_tokens: number;
  month_image_tokens?: number;
  month_cost_cny: number;
  month_calls: number;
  today_tokens: number;
  today_cost_cny: number;
  models_total: number;
  models_enabled: number;
};

type CustomerRow = {
  user_id: string;
  email: string | null;
  name: string | null;
  devices: number;
  month_calls: number;
  month_prompt_tokens: number;
  month_completion_tokens: number;
  month_image_tokens?: number;
  month_tokens: number;
  month_cost_cny: number;
  today_tokens: number;
  today_cost_cny: number;
  last_call_at: string | null;
  // ── 平台 AI 钱包（migrations/0053）──
  balance?: number;
  total_recharged?: number;
  total_consumed?: number;
  wallet_updated_at?: string | null;
};

type WalletLedgerItem = {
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

type ModelKind = 'chat' | 'embedding' | 'search' | 'asr' | 'rerank';

type RouteRow = {
  id?: number;
  priority: number;
  endpoint_url: string;
  read_endpoint_url?: string | null;
  upstream_model?: string | null;
  auth_type?: string;
  timeout_sec?: number;
  enabled?: boolean;
  has_key?: boolean;
  key_mask?: string;
};

type PriceRow = {
  model: string;
  kind: ModelKind;
  provider: string;
  protocol: string;
  upstream_model: string | null;
  input_price_per_1m: number;
  output_price_per_1m: number;
  price_in_image_per_1m?: number;
  price_per_call: number;
  is_default: boolean;
  enabled: boolean;
  routes?: RouteRow[];
  updated_at?: string;
};

type ProbeRouteResult = {
  priority: number;
  endpoint_url: string;
  request_url?: string;
  ok: boolean;
  supported?: boolean;
  status?: number;
  latency_ms?: number;
  code?: string;
  message?: string;
};
type ProbeResult = {
  model: string;
  kind?: string;
  ok?: boolean;
  pending?: boolean;
  latency_ms?: number | null;
  routes?: ProbeRouteResult[];
  message?: string;
  error?: string;
  note?: string;
  tested_at?: string;
};

type RouteForm = {
  id?: number;
  priority: string;
  endpoint_url: string;
  read_endpoint_url?: string;
  upstream_model: string;
  api_key: string;
  auth_type: string;
  timeout_sec: string;
  key_mask?: string;
};

type UsageDetail = {
  user: { user_id: string; email: string | null; name: string | null };
  from: string;
  to: string;
  totals: { calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; image_tokens?: number; cost_cny: number };
  by_model: Array<{ model: string; kind: string; calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; image_tokens?: number; cost_cny: number }>;
  by_day: Array<{ day: string; model: string; kind: string; calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; image_tokens?: number; cost_cny: number }>;
};

type PriceForm = {
  isNew: boolean;
  model: string;
  kind: ModelKind;
  protocol: string;
  input_price_per_1m: string;
  output_price_per_1m: string;
  price_in_image_per_1m: string;
  price_per_call: string;
  is_default: boolean;
  enabled: boolean;
  routes: RouteForm[];
};

const SEARCH_PROTOCOLS = [
  { id: 'bocha', label: '博查 Bocha' },
  { id: 'tavily', label: 'Tavily' },
  { id: 'serper', label: 'Serper' },
  { id: 'brave', label: 'Brave Search' },
  { id: 'exa', label: 'Exa' },
];
const EMBEDDING_PROTOCOLS = [
  { id: 'openai', label: 'OpenAI 兼容（普通文本向量）' },
  { id: 'dashscope_multimodal', label: 'DashScope 多模态融合向量（文本 + 图片）' },
];
const ASR_PROTOCOL = 'dashscope_asr_async';
const MULTIMODAL_PROTOCOL = 'dashscope_multimodal';
const RERANK_VL_PROTOCOL = 'dashscope_vl_rerank';
const RERANK_PROTOCOLS = [
  { id: RERANK_VL_PROTOCOL, label: '百炼 VL 重排（支持图片/视频文档）' },
  { id: 'dashscope_rerank', label: '百炼文本重排' },
];

function kindLabel(kind: string): string {
  if (kind === 'chat') return '文本对话';
  if (kind === 'embedding') return '向量';
  if (kind === 'search') return '搜索';
  if (kind === 'asr') return '语音转文字';
  if (kind === 'rerank') return '重排';
  return kind || '—';
}

function defaultAuth(protocol: string, kind: ModelKind): string {
  if (kind !== 'search') return 'bearer';
  if (protocol === 'tavily') return 'body';
  if (protocol === 'serper' || protocol === 'brave' || protocol === 'exa') return 'x-api-key';
  return 'bearer';
}

function emptyRoute(kind: ModelKind, protocol: string, priority: number): RouteForm {
  return {
    priority: String(priority),
    endpoint_url: '',
    read_endpoint_url: '',
    upstream_model: '',
    api_key: '',
    auth_type: defaultAuth(protocol, kind),
    timeout_sec: kind === 'rerank' ? '10' : '60',
  };
}

function getToken() {
  try { return localStorage.getItem('token'); } catch { return null; }
}

function fmtNum(n: number | undefined | null): string {
  return (Number(n) || 0).toLocaleString('zh-CN');
}

function fmtCost(n: number | undefined | null): string {
  return `¥${(Number(n) || 0).toFixed(2)}`;
}

function fmtTime(t: string | null | undefined): string {
  if (!t) return '—';
  try {
    return new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch {
    return t;
  }
}

function fmtFullTime(t: string | null | undefined): string {
  if (!t) return '—';
  try {
    return new Date(t).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return t;
  }
}

// ── AI 钱包展示（通用：后端新增 source 时这里没登记也能原样显示，未来支付/退款行无需改代码） ──

const WALLET_SOURCE_LABEL: Record<string, string> = {
  grant: '首次赠送',
  manual: '管理员调整',
  usage: '网关扣费',
  payment: '扫码支付',
  refund: '退款',
};

function walletSourceLabel(source: string): string {
  return WALLET_SOURCE_LABEL[source] || source || '—';
}

function fmtBalance(n: number | undefined | null): string {
  const v = Number(n) || 0;
  return `${v < 0 ? '-' : ''}¥${Math.abs(v).toFixed(2)}`;
}

function fmtEntryAmount(n: number | undefined | null): string {
  const v = Number(n) || 0;
  const abs = Math.abs(v).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `${v < 0 ? '-' : '+'}¥${abs}`;
}

function genIdempotencyKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof (crypto as any).randomUUID === 'function') {
      return (crypto as any).randomUUID();
    }
  } catch { /* fallback */ }
  return `adj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 流水附注：按 source 取 metadata 关键信息；未知 source 退回 source_ref（未来扩展自动兼容） */
function walletMetaText(it: WalletLedgerItem): string {
  const m = it.metadata || {};
  if (it.source === 'usage') {
    const parts = [m.model ? String(m.model) : '', m.kind ? kindLabel(String(m.kind)) : ''].filter(Boolean);
    if (parts.length) return parts.join(' · ');
  }
  if (it.source === 'payment' || it.source === 'refund') {
    const parts = [m.channel ? String(m.channel) : '', m.transaction_id ? String(m.transaction_id) : ''].filter(Boolean);
    if (parts.length) return parts.join(' · ');
  }
  if (m.kind === 'initial_grant') return '初始赠金';
  return it.source_ref || '—';
}

const EMPTY_FORM: PriceForm = {
  isNew: true,
  model: '',
  kind: 'chat',
  protocol: 'openai',
  input_price_per_1m: '0',
  output_price_per_1m: '0',
  price_in_image_per_1m: '0',
  price_per_call: '0',
  is_default: false,
  enabled: true,
  routes: [emptyRoute('chat', 'openai', 0)],
};

/** 新类型/协议下的默认协议 */
function defaultProtocolFor(kind: ModelKind): string {
  if (kind === 'search') return 'bocha';
  if (kind === 'asr') return ASR_PROTOCOL;
  if (kind === 'rerank') return RERANK_VL_PROTOCOL;
  return 'openai';
}

/** 通信检测悬浮说明：列出每条路由结果与检测时间 */
function probeTitle(pr: ProbeResult): string {
  const lines: string[] = [];
  if (pr.note) lines.push(pr.note);
  for (const r of pr.routes || []) {
    const label = r.priority === 0 ? '主接口' : `备用接口 ${r.priority}`;
    lines.push(`${label}：${r.ok ? `正常 ${Math.round(r.latency_ms || 0)}ms` : (r.message || '失败')}`);
  }
  if (pr.tested_at) lines.push(`检测时间：${new Date(pr.tested_at).toLocaleString()}`);
  return lines.join('\n');
}

function probeDetailText(pr: ProbeResult): string {
  const lines: string[] = [];
  lines.push(`模型：${pr.model}${pr.kind ? `（${kindLabel(String(pr.kind))}）` : ''}`);
  if (pr.tested_at) lines.push(`检测时间：${new Date(pr.tested_at).toLocaleString()}`);
  if (pr.error) lines.push(`错误：${pr.error}`);
  else if (pr.message) lines.push(`结果：${pr.message}`);
  for (const r of pr.routes || []) {
    const label = r.priority === 0 ? '主接口' : `备用接口 ${r.priority}`;
    lines.push('');
    lines.push(`[${label}] ${r.ok ? '正常' : '失败'}${r.latency_ms != null ? ` · ${Math.round(r.latency_ms)}ms` : ''}`);
    lines.push(`  URL：${r.endpoint_url || '—'}`);
    if (r.request_url && r.request_url !== r.endpoint_url) lines.push(`  实际请求：${r.request_url}`);
    if (r.status) lines.push(`  HTTP：${r.status}`);
    if (r.code) lines.push(`  错误码：${r.code}`);
    if (r.message) lines.push(`  信息：${r.message}`);
  }
  if (pr.note) lines.push('', pr.note);
  return lines.join('\n');
}

/** 复制文本：优先 Clipboard API，非安全上下文回退 execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export default function CesAiPanel() {
  const [tab, setTab] = useState<'usage' | 'prices'>('usage');

  // ── 客户用量 ──
  const [summary, setSummary] = useState<Summary | null>(null);
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const reqSeq = useRef(0);
  const size = 20;

  // ── 客户明细弹窗 ──
  const [detailUser, setDetailUser] = useState<CustomerRow | null>(null);
  const [detail, setDetail] = useState<UsageDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailErr, setDetailErr] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // ── AI 钱包（加余额 + 流水 + 到账提示；不走支付通道，仅管理员手动入账）──
  const [walletNotice, setWalletNotice] = useState('');
  const [adjustUser, setAdjustUser] = useState<CustomerRow | null>(null);
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustNote, setAdjustNote] = useState('');
  const [adjustKey, setAdjustKey] = useState('');
  const [adjustErr, setAdjustErr] = useState('');
  const [adjustSaving, setAdjustSaving] = useState(false);
  const [ledgerUser, setLedgerUser] = useState<CustomerRow | null>(null);
  const [ledgerItems, setLedgerItems] = useState<WalletLedgerItem[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerErr, setLedgerErr] = useState('');

  // ── 模型单价 ──
  const [prices, setPrices] = useState<PriceRow[]>([]);
  const [pricesLoading, setPricesLoading] = useState(false);
  const [pricesErr, setPricesErr] = useState('');
  const [priceNotice, setPriceNotice] = useState('');
  const [form, setForm] = useState<PriceForm | null>(null);
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  // 通信检测结果（key = model）：每次点击异步更新，不影响列表其它操作
  const [probeMap, setProbeMap] = useState<Record<string, ProbeResult>>({});
  // 通信检测失败详情弹窗（居中显示完整报错，支持复制）
  const [probeErr, setProbeErr] = useState<ProbeResult | null>(null);
  const [probeCopied, setProbeCopied] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setPage(1);
    }, 400);
    return () => clearTimeout(t);
  }, [qInput]);

  const loadOverview = useCallback(async () => {
    const token = getToken();
    if (!token) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    setErr('');
    try {
      const qs = new URLSearchParams({ page: String(page), size: String(size) });
      if (q) qs.set('q', q);
      const r = await fetch(`/api/admin/ces/ai/overview?${qs.toString()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (seq !== reqSeq.current) return;
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || `加载失败（${r.status}）`);
      setSummary(d.summary || null);
      setCustomers(d.items || []);
      setTotal(Number(d.total) || 0);
    } catch (e: any) {
      if (seq !== reqSeq.current) return;
      setErr(e?.message || '加载失败');
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [page, q]);

  const loadPrices = useCallback(async () => {
    const token = getToken();
    if (!token) return;
    setPricesLoading(true);
    setPricesErr('');
    try {
      const r = await fetch('/api/admin/ces/ai/prices', {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || `加载失败（${r.status}）`);
      setPrices(d.items || []);
    } catch (e: any) {
      setPricesErr(e?.message || '加载失败');
    } finally {
      setPricesLoading(false);
    }
  }, []);

  useEffect(() => { loadOverview(); }, [loadOverview]);
  useEffect(() => { if (tab === 'prices') loadPrices(); }, [tab, loadPrices]);

  const loadDetail = useCallback(async (userId: string, from?: string, to?: string) => {
    const token = getToken();
    if (!token) return;
    setDetailLoading(true);
    setDetailErr('');
    try {
      const qs = new URLSearchParams({ user_id: userId });
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);
      const r = await fetch(`/api/admin/ces/ai/usage?${qs.toString()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || `加载失败（${r.status}）`);
      setDetail(d);
      setFromDate(d.from || '');
      setToDate(d.to || '');
    } catch (e: any) {
      setDetailErr(e?.message || '加载失败');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const openDetail = (c: CustomerRow) => {
    setDetailUser(c);
    setDetail(null);
    setDetailErr('');
    setFromDate('');
    setToDate('');
    loadDetail(c.user_id);
  };

  // ── AI 钱包 ──

  const loadWalletLedger = useCallback(async (userId: string, pageNo: number) => {
    const token = getToken();
    if (!token) return;
    setLedgerLoading(true);
    setLedgerErr('');
    try {
      const qs = new URLSearchParams({ user_id: userId, page: String(pageNo), size: '10' });
      const r = await fetch(`/api/admin/ces/ai/wallet/ledger?${qs.toString()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || `加载失败（${r.status}）`);
      setLedgerItems(d.items || []);
      setLedgerTotal(Number(d.total) || 0);
      setLedgerPage(Number(d.page) || pageNo);
    } catch (e: any) {
      setLedgerErr(e?.message || '加载失败');
      setLedgerItems([]);
      setLedgerTotal(0);
    } finally {
      setLedgerLoading(false);
    }
  }, []);

  const openLedger = (c: CustomerRow) => {
    setLedgerUser(c);
    setLedgerItems([]);
    setLedgerTotal(0);
    setLedgerErr('');
    setLedgerPage(1);
    loadWalletLedger(c.user_id, 1);
  };

  const openAdjust = (c: CustomerRow) => {
    setAdjustUser(c);
    setAdjustAmount('');
    setAdjustNote('');
    // 幂等键弹窗打开时生成一次：重复点击/网络重试都带同一个 key，服务端只入账一次
    setAdjustKey(genIdempotencyKey());
    setAdjustErr('');
  };

  const submitAdjust = async () => {
    if (!adjustUser) return;
    const token = getToken();
    if (!token) return;
    const amt = Number(adjustAmount);
    if (!adjustAmount.trim() || !Number.isFinite(amt) || amt === 0) {
      setAdjustErr('请输入非零金额（正数加余额，负数冲正）');
      return;
    }
    if (Math.abs(amt * 100 - Math.round(amt * 100)) > 1e-6) {
      setAdjustErr('金额最多两位小数');
      return;
    }
    if (amt < 0 && !adjustNote.trim()) {
      setAdjustErr('减少余额（冲正）必须填写备注');
      return;
    }
    setAdjustErr('');
    setAdjustSaving(true);
    try {
      const r = await fetch('/api/admin/ces/ai/wallet/adjust', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          user_id: adjustUser.user_id,
          amount: amt,
          note: adjustNote.trim(),
          idempotency_key: adjustKey,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || d?.error?.message || `入账失败（${r.status}）`);
      const target = adjustUser;
      const who = target.email || target.user_id.slice(0, 8);
      // 以服务端返回的 amount 为准（幂等重放时返回的是首次入账金额，不是本次输入框里的值）
      const applied = Number.isFinite(Number(d?.amount)) && Number(d?.amount) !== 0 ? Number(d.amount) : amt;
      setAdjustUser(null);
      setWalletNotice(
        `${applied > 0 ? '已入账' : '已冲正'} ${fmtBalance(Math.abs(applied))}（${who}），当前余额 ${fmtBalance(d.balance)}。请让客户在 CES「授权与激活 → 刷新授权」，余额立即生效。`,
      );
      loadOverview();
    } catch (e: any) {
      setAdjustErr(e?.message || '入账失败');
    } finally {
      setAdjustSaving(false);
    }
  };

  const savePrice = async () => {
    if (!form) return;
    const token = getToken();
    if (!token) return;
    setFormErr('');
    setSaving(true);
    try {
      const protocol =
        form.kind === 'search'
          ? form.protocol
          : form.kind === 'embedding'
            ? form.protocol
            : form.kind === 'rerank'
              ? form.protocol || RERANK_VL_PROTOCOL
              : form.kind === 'asr'
                ? ASR_PROTOCOL
                : 'openai';
      const payload: any = {
        model: form.model.trim(),
        kind: form.kind,
        protocol,
        provider: 'custom',
        input_price_per_1m: form.kind === 'search' ? 0 : Number(form.input_price_per_1m),
        output_price_per_1m: form.kind === 'chat' || form.kind === 'asr' ? Number(form.output_price_per_1m) : 0,
        price_in_image_per_1m:
          (form.kind === 'embedding' && form.protocol === MULTIMODAL_PROTOCOL) ||
          (form.kind === 'rerank' && form.protocol === RERANK_VL_PROTOCOL)
            ? Number(form.price_in_image_per_1m)
            : 0,
        price_per_call: form.kind === 'search' ? Number(form.price_per_call) : 0,
        is_default: form.is_default,
        enabled: form.enabled,
        routes: form.routes.map((r, i) => ({
          ...(r.id ? { id: r.id } : {}),
          priority: Number(r.priority === '' ? i : r.priority),
          endpoint_url: r.endpoint_url.trim(),
          ...(form.kind === 'asr' ? { read_endpoint_url: (r.read_endpoint_url || '').trim() || null } : {}),
          upstream_model: r.upstream_model.trim() || null,
          auth_type: r.auth_type || defaultAuth(form.protocol, form.kind),
          timeout_sec: Number(r.timeout_sec || 60),
          enabled: true,
          ...(r.api_key.trim() ? { api_key: r.api_key.trim() } : {}),
        })),
      };
      const r = await fetch('/api/admin/ces/ai/prices', {
        method: form.isNew ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || d?.code || `保存失败（${r.status}）`);
      setForm(null);
      setProbeMap((prev) => { const n = { ...prev }; delete n[payload.model]; return n; });
      setPriceNotice(form.isNew ? `已添加模型 ${payload.model}` : `已保存模型 ${payload.model}`);
      loadPrices();
      loadOverview();
    } catch (e: any) {
      setFormErr(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const removePrice = async (p: PriceRow) => {
    if (!window.confirm(`确定删除模型「${p.model}」？\n已有历史用量的模型会改为停用（保留历史账单）。`)) return;
    const token = getToken();
    if (!token) return;
    setPricesErr('');
    try {
      const r = await fetch(`/api/admin/ces/ai/prices?model=${encodeURIComponent(p.model)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || `删除失败（${r.status}）`);
      setPriceNotice(d.message || '已删除');
      loadPrices();
      loadOverview();
    } catch (e: any) {
      setPricesErr(e?.message || '删除失败');
    }
  };

  const toggleEnabled = async (p: PriceRow) => {
    const token = getToken();
    if (!token) return;
    setPricesErr('');
    try {
      const r = await fetch('/api/admin/ces/ai/prices', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: p.model, enabled: !p.enabled }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || `操作失败（${r.status}）`);
      setProbeMap((prev) => { const n = { ...prev }; delete n[p.model]; return n; });
      loadPrices();
      loadOverview();
    } catch (e: any) {
      setPricesErr(e?.message || '操作失败');
    }
  };

  // 通信检测：调平台管理接口 POST /api/admin/ces/ai/probe，逐条探测主/备用接口
  const probePrice = async (p: PriceRow) => {
    const token = getToken();
    if (!token) return;
    let fileUrl: string | undefined;
    if (p.kind === 'asr') {
      const v = window.prompt(
        '语音转文字检测需要一段公网可访问的音频地址（http/https）。\n会提交 1 次真实转写任务（只做连通性检测，不计客户用量）：',
      );
      if (!v || !v.trim()) return;
      fileUrl = v.trim();
    }
    setProbeMap((prev) => ({ ...prev, [p.model]: { model: p.model, kind: p.kind, pending: true } }));
    try {
      const payload: any = { model: p.model };
      if (fileUrl) payload.file_url = fileUrl;
      const r = await fetch('/api/admin/ces/ai/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(d?.error?.message || d?.message || `检测失败（${r.status}）`);
      }
      const pr: ProbeResult = { ...(d as ProbeResult), model: p.model, kind: p.kind };
      setProbeMap((prev) => ({ ...prev, [p.model]: pr }));
      // 检测失败（HTTP 200 但 ok=false，或请求异常）→ 弹居中详情弹窗，便于截图/复制完整报错
      if (!pr.ok) {
        setProbeErr(pr);
        setProbeCopied(false);
      }
    } catch (e: any) {
      const failed: ProbeResult = {
        model: p.model,
        kind: p.kind,
        ok: false,
        error: String(e?.message || '检测失败'),
        tested_at: new Date().toISOString(),
      };
      setProbeMap((prev) => ({ ...prev, [p.model]: failed }));
      setProbeErr(failed);
      setProbeCopied(false);
    }
  };

  const pages = Math.max(1, Math.ceil(total / size));

  return (
    <div>
      {/* 一级页签（FDE 预约 / CES 客户用量）在 /hub/customers；这里只保留 CES 内部的二级切换 */}
      <div className="flex items-center justify-end flex-wrap gap-3 mb-3">
        <div className="flex items-center gap-1 bg-white rounded-lg border border-neutral-200 p-1">
          <button
            onClick={() => setTab('usage')}
            className={`h-7 px-3 rounded-md text-xs font-medium ${tab === 'usage' ? 'bg-brand-600 text-white' : 'text-neutral-600 hover:bg-neutral-100'}`}
          >
            客户用量
          </button>
          <button
            onClick={() => setTab('prices')}
            className={`h-7 px-3 rounded-md text-xs font-medium ${tab === 'prices' ? 'bg-brand-600 text-white' : 'text-neutral-600 hover:bg-neutral-100'}`}
          >
            模型单价
          </button>
        </div>
      </div>

      {tab === 'usage' && (
        <>
          {/* 统计卡 */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
              <div className="text-[11px] text-neutral-500">客户数</div>
              <div className="text-xl font-bold mt-0.5">{summary?.customers ?? '-'}</div>
              <div className="text-[10.5px] text-neutral-400 mt-0.5">已授权设备 / 有用量的账号</div>
            </div>
            <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
              <div className="text-[11px] text-neutral-500">本月 tokens</div>
              <div className="text-xl font-bold mt-0.5">{summary ? fmtNum(summary.month_tokens) : '-'}</div>
              <div className="text-[10.5px] text-neutral-400 mt-0.5">调用 {summary ? fmtNum(summary.month_calls) : '-'} 次</div>
            </div>
            <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
              <div className="text-[11px] text-neutral-500">本月费用</div>
              <div className="text-xl font-bold mt-0.5 text-brand-700">{summary ? fmtCost(summary.month_cost_cny) : '-'}</div>
              <div className="text-[10.5px] text-neutral-400 mt-0.5">按各次调用单价快照折算</div>
            </div>
            <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
              <div className="text-[11px] text-neutral-500">今日 tokens</div>
              <div className="text-xl font-bold mt-0.5">{summary ? fmtNum(summary.today_tokens) : '-'}</div>
              <div className="text-[10.5px] text-neutral-400 mt-0.5">今日费用 {summary ? fmtCost(summary.today_cost_cny) : '-'}</div>
            </div>
          </div>

          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <div className="flex items-center gap-2">
              <input
                value={qInput}
                onChange={(e) => setQInput(e.target.value)}
                placeholder="搜客户邮箱 / 昵称"
                className="h-8 px-3 rounded-lg border border-neutral-200 bg-white text-xs w-56 focus:border-brand-400 focus:outline-none"
              />
              <button onClick={loadOverview} className="h-8 px-3 rounded-lg bg-white border border-neutral-200 text-xs text-neutral-600 hover:border-brand-300">刷新</button>
            </div>
            <span className="text-[11px] text-neutral-400">
              模型：启用 {summary?.models_enabled ?? 0} / 共 {summary?.models_total ?? 0}（在「模型单价」里管理）
            </span>
          </div>

          {err && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-4 py-2.5 text-xs text-red-700">{err}</div>}
          {walletNotice && (
            <div className="mb-3 rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-xs text-emerald-800 flex items-start justify-between gap-3">
              <span>{walletNotice}</span>
              <button onClick={() => setWalletNotice('')} className="text-emerald-600 hover:text-emerald-800 shrink-0">关闭</button>
            </div>
          )}

          <div className="bg-white border rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[1000px]">
                <thead className="bg-neutral-100 text-neutral-500 text-xs uppercase">
                  <tr>
                    <th className="px-4 py-3 text-left">客户</th>
                    <th className="px-4 py-3 text-right">AI 余额</th>
                    <th className="px-4 py-3 text-right">设备</th>
                    <th className="px-4 py-3 text-right">本月调用</th>
                    <th className="px-4 py-3 text-right">本月输入 tokens</th>
                    <th className="px-4 py-3 text-right">本月输出 tokens</th>
                    <th className="px-4 py-3 text-right">图片 tokens</th>
                    <th className="px-4 py-3 text-right">本月 tokens</th>
                    <th className="px-4 py-3 text-right">本月费用</th>
                    <th className="px-4 py-3 text-right">今日 tokens</th>
                    <th className="px-4 py-3 text-left">最后调用</th>
                    <th className="px-4 py-3 text-right"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {loading && (
                    <tr><td colSpan={12} className="px-4 py-10 text-center text-neutral-400 text-xs">加载中…</td></tr>
                  )}
                  {!loading && customers.length === 0 && (
                    <tr><td colSpan={12} className="px-4 py-10 text-center text-neutral-400 text-xs">暂无客户记录</td></tr>
                  )}
                  {!loading && customers.map((c) => (
                    <tr key={c.user_id} className="hover:bg-neutral-50">
                      <td className="px-4 py-3">
                        <div className="font-medium text-neutral-800">{c.email || '（无邮箱）'}</div>
                        <div className="text-[11px] text-neutral-400">{c.name || c.user_id.slice(0, 8)}</div>
                      </td>
                      <td className="px-4 py-3 text-right text-xs whitespace-nowrap">
                        <button
                          onClick={() => openLedger(c)}
                          title="查看 AI 钱包流水"
                          className={`font-semibold underline decoration-dotted underline-offset-2 hover:opacity-80 ${Number(c.balance) < 0 ? 'text-red-600' : Number(c.balance) > 0 ? 'text-emerald-700' : 'text-neutral-500'}`}
                        >
                          {fmtBalance(c.balance)}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{c.devices}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_calls)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_prompt_tokens)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_completion_tokens)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_image_tokens || 0)}</td>
                      <td className="px-4 py-3 text-right text-xs font-medium text-neutral-800">{fmtNum(c.month_tokens)}</td>
                      <td className="px-4 py-3 text-right text-xs font-semibold text-brand-700">{fmtCost(c.month_cost_cny)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-500">{fmtNum(c.today_tokens)}</td>
                      <td className="px-4 py-3 text-xs text-neutral-500 whitespace-nowrap">{fmtTime(c.last_call_at)}</td>
                      <td className="px-4 py-3 text-right">
                        <button onClick={() => openAdjust(c)} className="text-xs font-medium text-emerald-700 hover:text-emerald-900 whitespace-nowrap mr-3">加余额</button>
                        <button onClick={() => openDetail(c)} className="text-xs font-medium text-brand-600 hover:text-brand-800 whitespace-nowrap">用量明细</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pages > 1 && (
              <div className="flex items-center justify-between px-4 py-3 border-t border-neutral-100 text-xs text-neutral-500">
                <span>共 {total} 个客户 · 第 {page} / {pages} 页</span>
                <div className="flex gap-2">
                  <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="px-2.5 py-1 rounded border border-neutral-200 disabled:opacity-40">上一页</button>
                  <button disabled={page >= pages} onClick={() => setPage((p) => p + 1)} className="px-2.5 py-1 rounded border border-neutral-200 disabled:opacity-40">下一页</button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {tab === 'prices' && (
        <>
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <p className="text-xs text-neutral-500">
              对话 / 向量按 token 计价（元 / 百万 token），搜索按成功调用一次次计价（元 / 次）。每个模型可配置自定义接口 URL 和主/备用接口（优先级 0 主、1 起备）。改价只影响新调用，历史账单按调用时快照保留。
            </p>
            <div className="flex items-center gap-2">
              <button onClick={loadPrices} className="h-8 px-3 rounded-lg bg-white border border-neutral-200 text-xs text-neutral-600 hover:border-brand-300">刷新</button>
              <button
                onClick={() => { setForm({ ...EMPTY_FORM }); setFormErr(''); }}
                className="h-8 px-3 rounded-lg bg-brand-600 text-white text-xs font-medium hover:bg-brand-700"
              >
                + 添加模型
              </button>
            </div>
          </div>

          {priceNotice && (
            <div className="mb-3 rounded-lg bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-xs text-emerald-700 flex items-center justify-between gap-2">
              <span>{priceNotice}</span>
              <button onClick={() => setPriceNotice('')} className="text-emerald-600 hover:text-emerald-800">关闭</button>
            </div>
          )}
          {pricesErr && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-4 py-2.5 text-xs text-red-700">{pricesErr}</div>}

          <div className="bg-white border rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[900px]">
                <thead className="bg-neutral-100 text-neutral-500 text-xs uppercase">
                  <tr>
                    <th className="px-4 py-3 text-left">模型</th>
                    <th className="px-4 py-3 text-left">类型</th>
                    <th className="px-4 py-3 text-left">协议 / 接口（主 + 备）</th>
                    <th className="px-4 py-3 text-right">输入（元/百万）</th>
                    <th className="px-4 py-3 text-right">输出（元/百万）</th>
                    <th className="px-4 py-3 text-right">按次（元/次）</th>
                    <th className="px-4 py-3 text-left">状态</th>
                    <th className="px-4 py-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {pricesLoading && (
                    <tr><td colSpan={8} className="px-4 py-10 text-center text-neutral-400 text-xs">加载中…</td></tr>
                  )}
                  {!pricesLoading && prices.length === 0 && (
                    <tr><td colSpan={8} className="px-4 py-10 text-center text-neutral-400 text-xs">还没有模型，点右上角「添加模型」</td></tr>
                  )}
                  {!pricesLoading && prices.map((p) => (
                    <tr key={p.model} className="hover:bg-neutral-50">
                      <td className="px-4 py-3 font-mono text-xs text-neutral-800">
                        {p.model}
                        {p.is_default && <span className="ml-2 px-1 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px]">默认</span>}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${p.kind === 'chat' ? 'bg-brand-50 text-brand-700' : p.kind === 'embedding' ? 'bg-indigo-50 text-indigo-700' : p.kind === 'rerank' ? 'bg-purple-50 text-purple-700' : 'bg-amber-50 text-amber-700'}`}>
                          {kindLabel(p.kind)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-neutral-600">
                        <div className="font-mono text-[11px] text-neutral-500">
                          {p.protocol} · {(p.routes || []).length} 条接口
                        </div>
                        <div className="font-mono text-[11px] text-neutral-400 truncate max-w-[300px]">
                          {(p.routes || [])[0]?.endpoint_url || '—'}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-800">
                        {p.kind === 'search' ? '—' : `¥${Number(p.input_price_per_1m).toFixed(2)}`}
                        {(p.kind === 'embedding' && p.protocol === MULTIMODAL_PROTOCOL) ||
                        (p.kind === 'rerank' && p.protocol === RERANK_VL_PROTOCOL) ? (
                          <div className="text-[10px] text-neutral-400">图 ¥{Number(p.price_in_image_per_1m || 0).toFixed(2)}</div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-800">
                        {p.kind === 'chat' || p.kind === 'asr' ? `¥${Number(p.output_price_per_1m).toFixed(2)}` : '—'}
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-800">
                        {p.kind === 'search' ? `¥${Number(p.price_per_call).toFixed(4)}` : '—'}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${p.enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-neutral-100 text-neutral-500'}`}>
                          {p.enabled ? '启用' : '停用'}
                        </span>
                        {probeMap[p.model] && (
                          probeMap[p.model].pending ? (
                            <div className="mt-1 text-[11px] text-neutral-500">检测中…</div>
                          ) : probeMap[p.model].ok ? (
                            <div className="mt-1 text-[11px] text-emerald-600 font-medium whitespace-nowrap" title={probeTitle(probeMap[p.model])}>
                              通信正常 · {probeMap[p.model].latency_ms ?? '—'}ms
                            </div>
                          ) : (
                            <div className="mt-1 text-[11px] text-red-600 max-w-[170px] truncate" title={probeTitle(probeMap[p.model])}>
                              通信异常：{probeMap[p.model].error || probeMap[p.model].message || '全部接口失败'}
                            </div>
                          )
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <button
                          onClick={() => probePrice(p)}
                          disabled={!!probeMap[p.model]?.pending}
                          title="用最小探针请求检测该模型的主/备用接口是否连通（不计入客户用量）"
                          className="text-xs font-medium text-emerald-600 hover:text-emerald-800 mr-3 disabled:opacity-50"
                        >
                          {probeMap[p.model]?.pending ? '检测中…' : '通信检测'}
                        </button>
                        <button
                          onClick={() => {
                            setForm({
                              isNew: false,
                              model: p.model,
                              kind: p.kind,
                              protocol: p.protocol || defaultProtocolFor(p.kind),
                              input_price_per_1m: String(p.input_price_per_1m),
                              output_price_per_1m: String(p.output_price_per_1m),
                              price_in_image_per_1m: String(p.price_in_image_per_1m || 0),
                              price_per_call: String(p.price_per_call || 0),
                              is_default: p.is_default,
                              enabled: p.enabled,
                              routes: (p.routes && p.routes.length ? p.routes : [{
                                priority: 0, endpoint_url: p.routes?.[0]?.endpoint_url || '',
                                upstream_model: p.upstream_model || '', auth_type: defaultAuth(p.protocol, p.kind),
                                timeout_sec: 60,
                              }]).map((r, i) => ({
                                id: r.id,
                                priority: String(r.priority ?? i),
                                endpoint_url: r.endpoint_url || '',
                                read_endpoint_url: r.read_endpoint_url || '',
                                upstream_model: r.upstream_model || '',
                                api_key: '',
                                auth_type: r.auth_type || defaultAuth(p.protocol, p.kind),
                                timeout_sec: String(r.timeout_sec || 60),
                                key_mask: r.key_mask,
                              })),
                            });
                            setFormErr('');
                          }}
                          className="text-xs font-medium text-brand-600 hover:text-brand-800 mr-3"
                        >
                          编辑
                        </button>
                        <button onClick={() => toggleEnabled(p)} className="text-xs font-medium text-neutral-500 hover:text-neutral-700 mr-3">
                          {p.enabled ? '停用' : '启用'}
                        </button>
                        <button onClick={() => removePrice(p)} className="text-xs font-medium text-red-500 hover:text-red-700">
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* 客户用量明细弹窗 */}
      {detailUser && (
        <Modal onClose={() => setDetailUser(null)}>
          <div className="bg-white rounded-xl w-full max-w-4xl max-h-[85vh] overflow-auto p-5">
            <div className="flex items-start justify-between gap-3 mb-3">
              <div>
                <h2 className="text-base font-bold text-neutral-900">用量明细 · {detailUser.email || detailUser.user_id.slice(0, 8)}</h2>
                <p className="text-[11px] text-neutral-500 mt-0.5">{detailUser.name || '—'} · 按日 / 按模型（中国时区）</p>
              </div>
              <button onClick={() => setDetailUser(null)} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
            </div>

            {detailErr && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{detailErr}</div>}

            <div className="flex items-center gap-2 flex-wrap mb-3">
              <label className="text-[11px] text-neutral-500">从</label>
              <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="h-8 px-2 rounded-lg border border-neutral-200 text-xs" />
              <label className="text-[11px] text-neutral-500">到</label>
              <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="h-8 px-2 rounded-lg border border-neutral-200 text-xs" />
              <button
                onClick={() => loadDetail(detailUser.user_id, fromDate, toDate)}
                className="h-8 px-3 rounded-lg bg-brand-600 text-white text-xs font-medium hover:bg-brand-700"
              >
                查询
              </button>
              {detailLoading && <span className="text-[11px] text-neutral-400">加载中…</span>}
            </div>

            {detail && (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
                  <div className="rounded-lg border border-neutral-200 px-3 py-2">
                    <div className="text-[11px] text-neutral-500">区间调用</div>
                    <div className="text-base font-bold">{fmtNum(detail.totals.calls)}</div>
                  </div>
                  <div className="rounded-lg border border-neutral-200 px-3 py-2">
                    <div className="text-[11px] text-neutral-500">总 tokens</div>
                    <div className="text-base font-bold">{fmtNum(detail.totals.total_tokens)}</div>
                  </div>
                  <div className="rounded-lg border border-neutral-200 px-3 py-2">
                    <div className="text-[11px] text-neutral-500">输入 / 输出 / 图片</div>
                    <div className="text-sm font-semibold">{fmtNum(detail.totals.prompt_tokens)} / {fmtNum(detail.totals.completion_tokens)} / {fmtNum(detail.totals.image_tokens || 0)}</div>
                  </div>
                  <div className="rounded-lg border border-neutral-200 px-3 py-2">
                    <div className="text-[11px] text-neutral-500">区间费用</div>
                    <div className="text-base font-bold text-brand-700">{fmtCost(detail.totals.cost_cny)}</div>
                  </div>
                </div>

                <h3 className="text-xs font-semibold text-neutral-700 mb-1.5">按模型汇总</h3>
                <div className="border border-neutral-200 rounded-lg overflow-hidden mb-4">
                  <table className="w-full text-xs">
                    <thead className="bg-neutral-100 text-neutral-500">
                      <tr>
                        <th className="px-3 py-2 text-left">模型</th>
                        <th className="px-3 py-2 text-left">类型</th>
                        <th className="px-3 py-2 text-right">调用</th>
                        <th className="px-3 py-2 text-right">输入 tokens</th>
                        <th className="px-3 py-2 text-right">输出 tokens</th>
                        <th className="px-3 py-2 text-right">图片 tokens</th>
                        <th className="px-3 py-2 text-right">费用</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100">
                      {detail.by_model.length === 0 && (
                        <tr><td colSpan={7} className="px-3 py-6 text-center text-neutral-400">该区间没有成功调用</td></tr>
                      )}
                      {detail.by_model.map((m) => (
                        <tr key={`${m.kind}-${m.model}`}>
                          <td className="px-3 py-2 font-mono">{m.model}</td>
                          <td className="px-3 py-2 text-neutral-600">{kindLabel(m.kind)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.calls)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.prompt_tokens)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.completion_tokens)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.image_tokens || 0)}</td>
                          <td className="px-3 py-2 text-right font-medium">{fmtCost(m.cost_cny)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <h3 className="text-xs font-semibold text-neutral-700 mb-1.5">按日明细</h3>
                <div className="border border-neutral-200 rounded-lg overflow-hidden max-h-64 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-neutral-100 text-neutral-500 sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left">日期</th>
                        <th className="px-3 py-2 text-left">模型</th>
                        <th className="px-3 py-2 text-right">调用</th>
                        <th className="px-3 py-2 text-right">输入 tokens</th>
                        <th className="px-3 py-2 text-right">输出 tokens</th>
                        <th className="px-3 py-2 text-right">图片 tokens</th>
                        <th className="px-3 py-2 text-right">费用</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100">
                      {detail.by_day.length === 0 && (
                        <tr><td colSpan={7} className="px-3 py-6 text-center text-neutral-400">该区间没有成功调用</td></tr>
                      )}
                      {detail.by_day.map((r) => (
                        <tr key={`${r.day}-${r.model}`}>
                          <td className="px-3 py-2 whitespace-nowrap">{r.day}</td>
                          <td className="px-3 py-2 font-mono">{r.model}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.calls)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.prompt_tokens)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.completion_tokens)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.image_tokens || 0)}</td>
                          <td className="px-3 py-2 text-right font-medium">{fmtCost(r.cost_cny)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}

      {/* 模型单价 新增/编辑弹窗 */}
      {form && (
        <Modal onClose={() => setForm(null)} align="top" closeOnBackdrop={false} closeOnEsc={false}>
          <div className="bg-white rounded-xl w-full max-w-2xl max-h-[90vh] overflow-auto p-5">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-bold text-neutral-900">{form.isNew ? '添加模型' : `编辑模型 · ${form.model}`}</h2>
              <button onClick={() => setForm(null)} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
            </div>

            {formErr && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{formErr}</div>}

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">模型名（对外，调用方传的 model）</label>
                  <input
                    value={form.model}
                    disabled={!form.isNew}
                    onChange={(e) => setForm({ ...form, model: e.target.value })}
                    placeholder="如 deepseek-flash / bocha-search"
                    className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm font-mono disabled:bg-neutral-100 disabled:text-neutral-500 focus:border-brand-400 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">类型</label>
                  <select
                    value={form.kind}
                    onChange={(e) => {
                      const kind = e.target.value as ModelKind;
                      const protocol = defaultProtocolFor(kind);
                      setForm({
                        ...form,
                        kind,
                        protocol,
                        routes: form.routes.map((r) => ({
                          ...r,
                          auth_type: defaultAuth(protocol, kind),
                          // 重排上游建议超时 10 秒：把未改过的默认 60 一起带过去
                          ...(kind === 'rerank' && r.timeout_sec === '60' ? { timeout_sec: '10' } : {}),
                        })),
                      });
                    }}
                    className="w-full h-9 px-2 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                  >
                    <option value="chat">文本对话（chat）</option>
                    <option value="embedding">向量（embedding）</option>
                    <option value="search">搜索（search）</option>
                    <option value="asr">语音转文字（asr）</option>
                    <option value="rerank">重排（rerank）</option>
                  </select>
                </div>
              </div>

              {form.kind === 'search' && (
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">搜索接口协议（只决定请求/响应字段映射，接口 URL 在下方自行填写）</label>
                  <select
                    value={form.protocol}
                    onChange={(e) => {
                      const protocol = e.target.value;
                      setForm({
                        ...form,
                        protocol,
                        routes: form.routes.map((r) => ({ ...r, auth_type: defaultAuth(protocol, form.kind) })),
                      });
                    }}
                    className="w-full h-9 px-2 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                  >
                    {SEARCH_PROTOCOLS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                  </select>
                </div>
              )}

              {form.kind === 'embedding' && (
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">向量接口协议（接口 URL 在下方自行填写）</label>
                  <select
                    value={form.protocol}
                    onChange={(e) => {
                      const protocol = e.target.value;
                      setForm({
                        ...form,
                        protocol,
                        routes: form.routes.map((r) => ({ ...r, auth_type: defaultAuth(protocol, form.kind) })),
                      });
                    }}
                    className="w-full h-9 px-2 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                  >
                    {EMBEDDING_PROTOCOLS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                  </select>
                </div>
              )}

              {form.kind === 'rerank' && (
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">重排接口协议（接口 URL 在下方自行填写）</label>
                  <select
                    value={form.protocol}
                    onChange={(e) => {
                      const protocol = e.target.value;
                      setForm({
                        ...form,
                        protocol,
                        routes: form.routes.map((r) => ({ ...r, auth_type: defaultAuth(protocol, form.kind) })),
                      });
                    }}
                    className="w-full h-9 px-2 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                  >
                    {RERANK_PROTOCOLS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                  </select>
                </div>
              )}

              {form.kind === 'asr' && (
                <div className="text-[11px] text-neutral-500 bg-neutral-50 border border-neutral-200 rounded-lg px-3 py-2">
                  语音转文字固定使用阿里云百炼异步录音文件识别协议：先在下方填「提交任务」完整 URL（如 .../api/v1/services/audio/asr/transcription），
                  查询结果默认同源 /api/v1/tasks/&#123;task_id&#125;（可在路由 read_endpoint_url 覆盖）。
                </div>
              )}

              <div className="grid grid-cols-3 gap-3">
                {form.kind === 'search' ? (
                  <div>
                    <label className="block text-[11px] text-neutral-500 mb-1">每次调用单价（元 / 次）</label>
                    <input
                      type="number" min={0} step="0.0001"
                      value={form.price_per_call}
                      onChange={(e) => setForm({ ...form, price_per_call: e.target.value })}
                      className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                    />
                  </div>
                ) : (
                  <>
                    <div>
                      <label className="block text-[11px] text-neutral-500 mb-1">
                        {(form.kind === 'embedding' && form.protocol === MULTIMODAL_PROTOCOL) ||
                        (form.kind === 'rerank' && form.protocol === RERANK_VL_PROTOCOL)
                          ? '文本输入单价（元 / 百万 token）'
                          : '输入单价（元 / 百万 token）'}
                      </label>
                      <input
                        type="number" min={0} step="0.0001"
                        value={form.input_price_per_1m}
                        onChange={(e) => setForm({ ...form, input_price_per_1m: e.target.value })}
                        className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                      />
                    </div>
                    {((form.kind === 'embedding' && form.protocol === MULTIMODAL_PROTOCOL) ||
                      (form.kind === 'rerank' && form.protocol === RERANK_VL_PROTOCOL)) && (
                      <div>
                        <label className="block text-[11px] text-neutral-500 mb-1">图片输入单价（元 / 百万 token）</label>
                        <input
                          type="number" min={0} step="0.0001"
                          value={form.price_in_image_per_1m}
                          onChange={(e) => setForm({ ...form, price_in_image_per_1m: e.target.value })}
                          className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                        />
                      </div>
                    )}
                    <div>
                      <label className="block text-[11px] text-neutral-500 mb-1">输出单价（元 / 百万 token）</label>
                      <input
                        type="number" min={0} step="0.0001"
                        disabled={form.kind !== 'chat' && form.kind !== 'asr'}
                        value={form.kind === 'chat' || form.kind === 'asr' ? form.output_price_per_1m : '0'}
                        onChange={(e) => setForm({ ...form, output_price_per_1m: e.target.value })}
                        className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm disabled:bg-neutral-100 disabled:text-neutral-400 focus:border-brand-400 focus:outline-none"
                      />
                    </div>
                  </>
                )}
              </div>

              <div className="flex items-center gap-5">
                <label className="flex items-center gap-2 text-xs text-neutral-600">
                  <input type="checkbox" checked={form.is_default}
                    onChange={(e) => setForm({ ...form, is_default: e.target.checked })} />
                  设为该类型默认模型
                </label>
                <label className="flex items-center gap-2 text-xs text-neutral-600">
                  <input type="checkbox" checked={form.enabled}
                    onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
                  启用（停用后新调用会被拒绝，历史账单保留）
                </label>
              </div>

              <div className="border-t border-neutral-100 pt-3">
                <div className="flex items-center justify-between mb-2">
                  <div>
                    <div className="text-xs font-semibold text-neutral-700">接口路由（主接口 priority=0，备用接口 1 起）</div>
                    <div className="text-[11px] text-neutral-400 mt-0.5">
                      {form.kind === 'search'
                        ? '填完整搜索接口 URL（可自定义/代理地址）；超时、5xx、429、401 时自动切换下一条备用接口。'
                        : form.kind === 'embedding' && form.protocol === MULTIMODAL_PROTOCOL
                          ? '填完整接口地址（如 https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding）；只填 Base URL（…/api/v1 或 …/compatible-mode/v1）时系统自动补全原生路径；主接口失败自动切备用。'
                          : form.kind === 'rerank'
                            ? '填完整接口地址（如 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank）；只填 Base URL（…/api/v1）时系统自动补全原生路径；建议超时 10 秒；主接口失败自动切备用。'
                            : form.kind === 'asr'
                            ? '填提交任务完整接口地址（如 https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription）；只填 Base URL（…/api/v1）时系统自动补全；主接口失败自动切备用。'
                            : '填 Base URL（如 https://api.deepseek.com/v1，百炼用 https://{业务空间}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1），系统自动拼接 /chat/completions 或 /embeddings；百炼填成 …/api/v1 也会自动改为 compatible-mode/v1；主接口失败自动切备用。'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const nextP = form.routes.reduce((m, r) => Math.max(m, Number(r.priority) || 0), 0) + 1;
                      setForm({ ...form, routes: [...form.routes, emptyRoute(form.kind, form.protocol, nextP)] });
                    }}
                    className="h-7 px-2.5 rounded-lg border border-neutral-200 text-xs text-neutral-600 hover:border-brand-300 whitespace-nowrap"
                  >
                    + 添加备用接口
                  </button>
                </div>
                <div className="space-y-2.5">
                  {form.routes.map((r, idx) => (
                    <div key={idx} className="rounded-lg border border-neutral-200 p-3 bg-neutral-50/40">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-[11px] font-medium text-neutral-600">
                          接口 {idx + 1} · {Number(r.priority) === 0 ? '主接口' : '备用接口'}
                        </span>
                        {form.routes.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setForm({ ...form, routes: form.routes.filter((_, i) => i !== idx) })}
                            className="text-[11px] text-red-500 hover:text-red-700"
                          >
                            删除
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-6 gap-2">
                        <div>
                          <label className="block text-[10.5px] text-neutral-500 mb-1">优先级</label>
                          <input
                            type="number" min={0} max={99}
                            value={r.priority}
                            onChange={(e) => {
                              const routes = [...form.routes];
                              routes[idx] = { ...r, priority: e.target.value };
                              setForm({ ...form, routes });
                            }}
                            className="w-full h-8 px-2 rounded-lg border border-neutral-200 text-xs focus:border-brand-400 focus:outline-none"
                          />
                        </div>
                        <div className="col-span-4">
                          <label className="block text-[10.5px] text-neutral-500 mb-1">接口 URL</label>
                          <input
                            value={r.endpoint_url}
                            onChange={(e) => {
                              const routes = [...form.routes];
                              routes[idx] = { ...r, endpoint_url: e.target.value };
                              setForm({ ...form, routes });
                            }}
                            placeholder={
                              form.kind === 'search'
                                ? 'https://api.bochaai.com/v1/web-search'
                                : form.kind === 'embedding' && form.protocol === MULTIMODAL_PROTOCOL
                                  ? 'https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding'
                                  : form.kind === 'rerank'
                                    ? 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank'
                                    : form.kind === 'asr'
                                    ? 'https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription'
                                    : 'https://api.deepseek.com/v1'
                            }
                            className="w-full h-8 px-2 rounded-lg border border-neutral-200 text-xs font-mono focus:border-brand-400 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-[10.5px] text-neutral-500 mb-1">超时（秒）</label>
                          <input
                            type="number" min={1} max={170}
                            value={r.timeout_sec}
                            onChange={(e) => {
                              const routes = [...form.routes];
                              routes[idx] = { ...r, timeout_sec: e.target.value };
                              setForm({ ...form, routes });
                            }}
                            className="w-full h-8 px-2 rounded-lg border border-neutral-200 text-xs focus:border-brand-400 focus:outline-none"
                          />
                        </div>
                        {form.kind !== 'search' && (
                          <div className="col-span-2">
                            <label className="block text-[10.5px] text-neutral-500 mb-1">上游模型名（选填，留空=模型名）</label>
                            <input
                              value={r.upstream_model}
                              onChange={(e) => {
                                const routes = [...form.routes];
                                routes[idx] = { ...r, upstream_model: e.target.value };
                                setForm({ ...form, routes });
                              }}
                              placeholder="deepseek-v4-flash"
                              className="w-full h-8 px-2 rounded-lg border border-neutral-200 text-xs font-mono focus:border-brand-400 focus:outline-none"
                            />
                          </div>
                        )}
                        <div className={form.kind === 'search' ? 'col-span-4' : 'col-span-4'}>
                          <label className="block text-[10.5px] text-neutral-500 mb-1">
                            API Key{r.key_mask ? `（已存 ${r.key_mask}，留空保持）` : ''}
                          </label>
                          <input
                            type="password" autoComplete="new-password"
                            value={r.api_key}
                            onChange={(e) => {
                              const routes = [...form.routes];
                              routes[idx] = { ...r, api_key: e.target.value };
                              setForm({ ...form, routes });
                            }}
                            placeholder={r.key_mask ? '留空表示保持原 Key' : '粘贴该接口的 API Key'}
                            className="w-full h-8 px-2 rounded-lg border border-neutral-200 text-xs focus:border-brand-400 focus:outline-none"
                          />
                        </div>
                      </div>
                      {form.kind === 'asr' && (
                        <div className="mt-2">
                          <label className="block text-[10.5px] text-neutral-500 mb-1">
                            查询接口地址（选填，可用 &#123;task_id&#125; 占位；留空默认同源 /api/v1/tasks/&#123;task_id&#125;）
                          </label>
                          <input
                            value={r.read_endpoint_url || ''}
                            onChange={(e) => {
                              const routes = [...form.routes];
                              routes[idx] = { ...r, read_endpoint_url: e.target.value };
                              setForm({ ...form, routes });
                            }}
                            placeholder="https://dashscope.aliyuncs.com/api/v1/tasks/{task_id}"
                            className="w-full h-8 px-2 rounded-lg border border-neutral-200 text-xs font-mono focus:border-brand-400 focus:outline-none"
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setForm(null)} className="h-9 px-4 rounded-lg border border-neutral-200 text-sm text-neutral-600 hover:bg-neutral-50">
                取消
              </button>
              <button
                onClick={savePrice}
                disabled={saving || !form.model.trim()}
                className="h-9 px-4 rounded-lg bg-brand-600 text-white text-sm font-medium hover:bg-brand-700 disabled:opacity-50"
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* 通信检测失败详情弹窗：居中、完整错误可选中复制（Modal 走 Portal，z-[100] 不被顶栏遮挡） */}
      {probeErr && (() => {
        const text = probeDetailText(probeErr);
        const close = () => { setProbeErr(null); setProbeCopied(false); };
        return (
          <Modal onClose={close}>
            <div className="bg-white rounded-xl w-full max-w-xl shadow-xl p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-neutral-900">通信检测失败</h2>
                  <p className="text-[11px] text-neutral-500 mt-0.5">
                    模型 <span className="font-mono text-neutral-700">{probeErr.model}</span>
                    {probeErr.kind ? ` · ${kindLabel(String(probeErr.kind))}` : ''}
                  </p>
                </div>
                <button onClick={close} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
              </div>
              <pre className="mt-3 max-h-[45vh] overflow-auto rounded-lg border border-red-200 bg-red-50/60 p-3 text-xs leading-relaxed text-red-700 whitespace-pre-wrap break-all select-text">{text}</pre>
              <div className="flex justify-end gap-2 mt-4">
                <button
                  onClick={async () => {
                    const ok = await copyText(text);
                    setProbeCopied(ok);
                    if (ok) setTimeout(() => setProbeCopied(false), 1500);
                  }}
                  className="h-9 px-4 rounded-lg border border-neutral-200 text-sm text-neutral-600 hover:bg-neutral-50"
                >
                  {probeCopied ? '已复制' : '复制错误信息'}
                </button>
                <button onClick={close} className="h-9 px-4 rounded-lg bg-brand-600 text-white text-sm font-medium hover:bg-brand-700">
                  关闭
                </button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* 人工加余额弹窗（不走任何支付通道：线下收款后管理员直接入账，写流水 + 幂等键防双击） */}
      {adjustUser && (
        <Modal onClose={() => setAdjustUser(null)} closeOnBackdrop={false} closeOnEsc={false}>
          <div className="bg-white rounded-xl w-full max-w-md p-5">
            <div className="flex items-start justify-between gap-3 mb-3">
              <div>
                <h2 className="text-base font-bold text-neutral-900">加余额</h2>
                <p className="text-[11px] text-neutral-500 mt-0.5">
                  {adjustUser.email || '（无邮箱）'} · 当前余额 {fmtBalance(adjustUser.balance)}
                </p>
              </div>
              <button onClick={() => setAdjustUser(null)} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
            </div>

            {adjustErr && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{adjustErr}</div>}

            <div className="space-y-3">
              <div>
                <label className="block text-[11px] text-neutral-500 mb-1">金额（元，正数入账；负数冲正须填备注）</label>
                <input
                  value={adjustAmount}
                  onChange={(e) => setAdjustAmount(e.target.value)}
                  placeholder="例如 100 或 -100"
                  inputMode="decimal"
                  className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] text-neutral-500 mb-1">备注</label>
                <input
                  value={adjustNote}
                  onChange={(e) => setAdjustNote(e.target.value)}
                  placeholder="如：微信收款 100 元 / 冲正误加"
                  className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                />
              </div>
              <p className="text-[11px] text-neutral-400 leading-relaxed">
                不接任何支付通道，确认后立即写入余额与流水（操作人取当前登录管理员）。到账需客户在 CES「授权与激活 → 刷新授权」。
              </p>
            </div>

            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setAdjustUser(null)} className="h-9 px-4 rounded-lg border border-neutral-200 text-sm text-neutral-600 hover:bg-neutral-50">
                取消
              </button>
              <button
                onClick={submitAdjust}
                disabled={adjustSaving}
                className="h-9 px-4 rounded-lg bg-brand-600 text-white text-sm font-medium hover:bg-brand-700 disabled:opacity-50"
              >
                {adjustSaving ? '提交中…' : '确认入账'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* AI 钱包流水弹窗：按 source + metadata 通用渲染（未来 payment / refund 行无需改前端） */}
      {ledgerUser && (() => {
        const ledgerSize = 10;
        const ledgerPages = Math.max(1, Math.ceil(ledgerTotal / ledgerSize));
        return (
          <Modal onClose={() => setLedgerUser(null)}>
            <div className="bg-white rounded-xl w-full max-w-4xl max-h-[85vh] overflow-auto p-5">
              <div className="flex items-start justify-between gap-3 mb-3">
                <div>
                  <h2 className="text-base font-bold text-neutral-900">AI 钱包流水 · {ledgerUser.email || ledgerUser.user_id.slice(0, 8)}</h2>
                  <p className="text-[11px] text-neutral-500 mt-0.5">
                    当前余额 {fmtBalance(ledgerUser.balance)} · 累计入账 {fmtBalance(ledgerUser.total_recharged)} · 累计消耗 {fmtBalance(ledgerUser.total_consumed)}
                  </p>
                </div>
                <button onClick={() => setLedgerUser(null)} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
              </div>

              {ledgerErr && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{ledgerErr}</div>}

              <div className="flex justify-end mb-2">
                <button
                  onClick={() => loadWalletLedger(ledgerUser.user_id, ledgerPage)}
                  className="h-8 px-3 rounded-lg bg-white border border-neutral-200 text-xs text-neutral-600 hover:border-brand-300"
                >
                  刷新
                </button>
              </div>

              <div className="border border-neutral-200 rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs min-w-[760px]">
                    <thead className="bg-neutral-100 text-neutral-500">
                      <tr>
                        <th className="px-3 py-2 text-left">时间</th>
                        <th className="px-3 py-2 text-left">类型</th>
                        <th className="px-3 py-2 text-right">金额</th>
                        <th className="px-3 py-2 text-right">变动后余额</th>
                        <th className="px-3 py-2 text-left">备注 / 说明</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100">
                      {ledgerLoading && (
                        <tr><td colSpan={5} className="px-3 py-6 text-center text-neutral-400">加载中…</td></tr>
                      )}
                      {!ledgerLoading && ledgerItems.length === 0 && (
                        <tr><td colSpan={5} className="px-3 py-6 text-center text-neutral-400">暂无流水</td></tr>
                      )}
                      {!ledgerLoading && ledgerItems.map((it) => (
                        <tr key={it.id}>
                          <td className="px-3 py-2 text-neutral-500 whitespace-nowrap">{fmtFullTime(it.created_at)}</td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <span className="inline-block px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-700 text-[11px]">
                              {walletSourceLabel(it.source)}
                            </span>
                            {it.operator_user_id && (
                              <span className="ml-1 text-[10.5px] text-neutral-400">操作人 {it.operator_user_id.slice(0, 8)}</span>
                            )}
                          </td>
                          <td className={`px-3 py-2 text-right font-medium whitespace-nowrap ${it.amount < 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                            {fmtEntryAmount(it.amount)}
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">{fmtBalance(it.balance_after)}</td>
                          <td className="px-3 py-2 text-neutral-600">
                            <div>{it.note || '—'}</div>
                            <div className="text-[10.5px] text-neutral-400 break-all">{walletMetaText(it)}</div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {ledgerPages > 1 && (
                <div className="flex items-center justify-between px-1 py-3 text-xs text-neutral-500">
                  <span>共 {ledgerTotal} 条 · 第 {ledgerPage} / {ledgerPages} 页</span>
                  <div className="flex gap-2">
                    <button
                      disabled={ledgerPage <= 1}
                      onClick={() => loadWalletLedger(ledgerUser.user_id, ledgerPage - 1)}
                      className="px-2.5 py-1 rounded border border-neutral-200 disabled:opacity-40"
                    >
                      上一页
                    </button>
                    <button
                      disabled={ledgerPage >= ledgerPages}
                      onClick={() => loadWalletLedger(ledgerUser.user_id, ledgerPage + 1)}
                      className="px-2.5 py-1 rounded border border-neutral-200 disabled:opacity-40"
                    >
                      下一页
                    </button>
                  </div>
                </div>
              )}
            </div>
          </Modal>
        );
      })()}
    </div>
  );
}
