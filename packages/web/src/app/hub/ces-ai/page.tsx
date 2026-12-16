'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * CES 业务中台 · 客户用量与模型单价（厂商后台 /hub/ces-ai）。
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
  month_tokens: number;
  month_cost_cny: number;
  today_tokens: number;
  today_cost_cny: number;
  last_call_at: string | null;
};

type PriceRow = {
  model: string;
  kind: 'chat' | 'embedding';
  provider: string;
  upstream_model: string | null;
  input_price_per_1m: number;
  output_price_per_1m: number;
  enabled: boolean;
  updated_at?: string;
};

type UsageDetail = {
  user: { user_id: string; email: string | null; name: string | null };
  from: string;
  to: string;
  totals: { calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; cost_cny: number };
  by_model: Array<{ model: string; kind: string; calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; cost_cny: number }>;
  by_day: Array<{ day: string; model: string; kind: string; calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; cost_cny: number }>;
};

type PriceForm = {
  isNew: boolean;
  model: string;
  kind: 'chat' | 'embedding';
  provider: string;
  upstream_model: string;
  input_price_per_1m: string;
  output_price_per_1m: string;
  enabled: boolean;
};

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

const EMPTY_FORM: PriceForm = {
  isNew: true,
  model: '',
  kind: 'chat',
  provider: 'deepseek',
  upstream_model: '',
  input_price_per_1m: '0',
  output_price_per_1m: '0',
  enabled: true,
};

export default function HubCesAiPage() {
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

  // ── 模型单价 ──
  const [prices, setPrices] = useState<PriceRow[]>([]);
  const [pricesLoading, setPricesLoading] = useState(false);
  const [pricesErr, setPricesErr] = useState('');
  const [priceNotice, setPriceNotice] = useState('');
  const [form, setForm] = useState<PriceForm | null>(null);
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  // 上游实时可用模型（DeepSeek GET /models；百炼给预设），供「上游模型名」直接选
  const [upModels, setUpModels] = useState<Array<{ id: string; owned_by?: string; name?: string }>>([]);
  const [upLoading, setUpLoading] = useState(false);
  const [upMsg, setUpMsg] = useState('');
  const [upErr, setUpErr] = useState('');
  const upSeq = useRef(0);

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

  const loadUpstream = useCallback(async (providerRaw: string, refresh = false) => {
    const token = getToken();
    if (!token) return;
    const provider = (providerRaw || '').trim().toLowerCase() || 'deepseek';
    const seq = ++upSeq.current;
    setUpLoading(true);
    setUpErr('');
    try {
      const qs = new URLSearchParams({ provider });
      if (refresh) qs.set('refresh', '1');
      const r = await fetch(`/api/admin/ces/ai/upstream-models?${qs.toString()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json().catch(() => ({}));
      if (seq !== upSeq.current) return;
      if (!r.ok) {
        throw new Error(d?.error?.message || d?.message || `拉取上游模型失败（${r.status}）`);
      }
      const list = Array.isArray(d.models) ? d.models : [];
      setUpModels(list);
      if (d.configured === false) {
        setUpMsg(d.message || '未配置上游密钥，可先手填上游模型名');
      } else {
        setUpMsg(d.message || `已从上游拉取 ${list.length} 个可用模型，可直接选择或手填`);
      }
    } catch (e: any) {
      if (seq !== upSeq.current) return;
      setUpModels([]);
      setUpErr(e?.message || '拉取上游模型失败');
    } finally {
      if (seq === upSeq.current) setUpLoading(false);
    }
  }, []);

  const formProvider = form?.provider || '';
  const formOpen = !!form;
  useEffect(() => {
    if (!formOpen) return;
    setUpModels([]);
    setUpMsg('');
    setUpErr('');
    const t = setTimeout(() => loadUpstream(formProvider), 350);
    return () => clearTimeout(t);
  }, [formOpen, formProvider, loadUpstream]);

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

  const savePrice = async () => {
    if (!form) return;
    const token = getToken();
    if (!token) return;
    setFormErr('');
    setSaving(true);
    try {
      const payload: any = {
        model: form.model.trim(),
        kind: form.kind,
        provider: form.provider.trim().toLowerCase(),
        upstream_model: form.upstream_model.trim() || null,
        input_price_per_1m: Number(form.input_price_per_1m),
        output_price_per_1m: form.kind === 'embedding' ? 0 : Number(form.output_price_per_1m),
        enabled: form.enabled,
      };
      const r = await fetch('/api/admin/ces/ai/prices', {
        method: form.isNew ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d?.message || d?.code || `保存失败（${r.status}）`);
      setForm(null);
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
      loadPrices();
      loadOverview();
    } catch (e: any) {
      setPricesErr(e?.message || '操作失败');
    }
  };

  const pages = Math.max(1, Math.ceil(total / size));

  return (
    <div>
      <div className="flex items-start justify-between flex-wrap gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-neutral-900 mb-1">CES 客户用量</h1>
          <p className="text-xs text-neutral-500">
            CES业务中台 · 各客户 AI token 消耗与费用（按调用时单价快照折算）· 模型单价可增删改
          </p>
        </div>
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

          <div className="bg-white border rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[1000px]">
                <thead className="bg-neutral-100 text-neutral-500 text-xs uppercase">
                  <tr>
                    <th className="px-4 py-3 text-left">客户</th>
                    <th className="px-4 py-3 text-right">设备</th>
                    <th className="px-4 py-3 text-right">本月调用</th>
                    <th className="px-4 py-3 text-right">本月输入 tokens</th>
                    <th className="px-4 py-3 text-right">本月输出 tokens</th>
                    <th className="px-4 py-3 text-right">本月 tokens</th>
                    <th className="px-4 py-3 text-right">本月费用</th>
                    <th className="px-4 py-3 text-right">今日 tokens</th>
                    <th className="px-4 py-3 text-left">最后调用</th>
                    <th className="px-4 py-3 text-right"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {loading && (
                    <tr><td colSpan={10} className="px-4 py-10 text-center text-neutral-400 text-xs">加载中…</td></tr>
                  )}
                  {!loading && customers.length === 0 && (
                    <tr><td colSpan={10} className="px-4 py-10 text-center text-neutral-400 text-xs">暂无客户用量记录</td></tr>
                  )}
                  {!loading && customers.map((c) => (
                    <tr key={c.user_id} className="hover:bg-neutral-50">
                      <td className="px-4 py-3">
                        <div className="font-medium text-neutral-800">{c.email || '（无邮箱）'}</div>
                        <div className="text-[11px] text-neutral-400">{c.name || c.user_id.slice(0, 8)}</div>
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{c.devices}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_calls)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_prompt_tokens)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-600">{fmtNum(c.month_completion_tokens)}</td>
                      <td className="px-4 py-3 text-right text-xs font-medium text-neutral-800">{fmtNum(c.month_tokens)}</td>
                      <td className="px-4 py-3 text-right text-xs font-semibold text-brand-700">{fmtCost(c.month_cost_cny)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-500">{fmtNum(c.today_tokens)}</td>
                      <td className="px-4 py-3 text-xs text-neutral-500 whitespace-nowrap">{fmtTime(c.last_call_at)}</td>
                      <td className="px-4 py-3 text-right">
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
              输入 / 输出单价单位：元 / 百万 token。文本模型（chat）填两栏；向量模型（embedding）只填输入价。改价只影响新调用，历史账单按调用时快照保留。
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
                    <th className="px-4 py-3 text-left">上游通道</th>
                    <th className="px-4 py-3 text-left">上游模型名</th>
                    <th className="px-4 py-3 text-right">输入（元/百万）</th>
                    <th className="px-4 py-3 text-right">输出（元/百万）</th>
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
                      <td className="px-4 py-3 font-mono text-xs text-neutral-800">{p.model}</td>
                      <td className="px-4 py-3">
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${p.kind === 'chat' ? 'bg-brand-50 text-brand-700' : 'bg-indigo-50 text-indigo-700'}`}>
                          {p.kind === 'chat' ? '文本对话' : '向量'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-neutral-600">{p.provider}</td>
                      <td className="px-4 py-3 text-xs text-neutral-500 font-mono">{p.upstream_model || '（同模型名）'}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-800">¥{Number(p.input_price_per_1m).toFixed(2)}</td>
                      <td className="px-4 py-3 text-right text-xs text-neutral-800">
                        {p.kind === 'embedding' ? '—' : `¥${Number(p.output_price_per_1m).toFixed(2)}`}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${p.enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-neutral-100 text-neutral-500'}`}>
                          {p.enabled ? '启用' : '停用'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <button
                          onClick={() => {
                            setForm({
                              isNew: false,
                              model: p.model,
                              kind: p.kind,
                              provider: p.provider,
                              upstream_model: p.upstream_model || '',
                              input_price_per_1m: String(p.input_price_per_1m),
                              output_price_per_1m: String(p.output_price_per_1m),
                              enabled: p.enabled,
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
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setDetailUser(null)}>
          <div className="bg-white rounded-xl w-full max-w-4xl max-h-[85vh] overflow-auto p-5" onClick={(e) => e.stopPropagation()}>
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
                    <div className="text-[11px] text-neutral-500">输入 / 输出</div>
                    <div className="text-sm font-semibold">{fmtNum(detail.totals.prompt_tokens)} / {fmtNum(detail.totals.completion_tokens)}</div>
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
                        <th className="px-3 py-2 text-right">费用</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100">
                      {detail.by_model.length === 0 && (
                        <tr><td colSpan={6} className="px-3 py-6 text-center text-neutral-400">该区间没有成功调用</td></tr>
                      )}
                      {detail.by_model.map((m) => (
                        <tr key={`${m.kind}-${m.model}`}>
                          <td className="px-3 py-2 font-mono">{m.model}</td>
                          <td className="px-3 py-2 text-neutral-600">{m.kind === 'chat' ? '文本' : '向量'}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.calls)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.prompt_tokens)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(m.completion_tokens)}</td>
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
                        <th className="px-3 py-2 text-right">费用</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100">
                      {detail.by_day.length === 0 && (
                        <tr><td colSpan={6} className="px-3 py-6 text-center text-neutral-400">该区间没有成功调用</td></tr>
                      )}
                      {detail.by_day.map((r) => (
                        <tr key={`${r.day}-${r.model}`}>
                          <td className="px-3 py-2 whitespace-nowrap">{r.day}</td>
                          <td className="px-3 py-2 font-mono">{r.model}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.calls)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.prompt_tokens)}</td>
                          <td className="px-3 py-2 text-right">{fmtNum(r.completion_tokens)}</td>
                          <td className="px-3 py-2 text-right font-medium">{fmtCost(r.cost_cny)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 模型单价 新增/编辑弹窗 */}
      {form && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setForm(null)}>
          <div className="bg-white rounded-xl w-full max-w-lg p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-bold text-neutral-900">{form.isNew ? '添加模型' : `编辑模型 · ${form.model}`}</h2>
              <button onClick={() => setForm(null)} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
            </div>

            {formErr && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">{formErr}</div>}

            <div className="space-y-3">
              <div>
                <label className="block text-[11px] text-neutral-500 mb-1">模型名（对外，调用方传的 model）</label>
                <input
                  value={form.model}
                  disabled={!form.isNew}
                  onChange={(e) => setForm({ ...form, model: e.target.value })}
                  placeholder="如 deepseek-flash"
                  className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm font-mono disabled:bg-neutral-100 disabled:text-neutral-500 focus:border-brand-400 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">类型</label>
                  <select
                    value={form.kind}
                    onChange={(e) => setForm({ ...form, kind: e.target.value as 'chat' | 'embedding' })}
                    className="w-full h-9 px-2 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                  >
                    <option value="chat">文本对话（chat）</option>
                    <option value="embedding">向量（embedding）</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">上游通道</label>
                  <input
                    value={form.provider}
                    onChange={(e) => setForm({ ...form, provider: e.target.value })}
                    list="ces-provider-list"
                    placeholder="deepseek / dashscope"
                    className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm font-mono focus:border-brand-400 focus:outline-none"
                  />
                  <datalist id="ces-provider-list">
                    <option value="deepseek" />
                    <option value="dashscope" />
                  </datalist>
                </div>
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-[11px] text-neutral-500">上游模型名（选填；留空 = 与模型名相同）</label>
                  <button
                    type="button"
                    onClick={() => loadUpstream(form.provider, true)}
                    disabled={upLoading}
                    className="text-[11px] font-medium text-brand-600 hover:text-brand-800 disabled:opacity-50"
                  >
                    {upLoading ? '拉取中…' : '从上游拉取模型列表'}
                  </button>
                </div>
                <input
                  value={form.upstream_model}
                  onChange={(e) => {
                    const v = e.target.value;
                    setForm((f) => {
                      if (!f) return f;
                      const next = { ...f, upstream_model: v };
                      // 新增模型时：只有当选中的是「上游列表里的完整模型 ID」才自动带出对外模型名。
                      // 不能按「model 为空就同步」处理 —— 手输时每敲一个字符都触发 onChange，
                      // 对外模型名会被卡死在第一个字符（如 d）。对外名已被手动改过也不覆盖。
                      const id = v.trim();
                      if (f.isNew && id && upModels.some((m) => m.id === id)) {
                        if (!f.model.trim() || f.model.trim() === f.upstream_model.trim()) next.model = id;
                      }
                      return next;
                    });
                  }}
                  list="ces-upstream-model-list"
                  placeholder="如 deepseek-v4-flash（点右上角拉取）"
                  className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm font-mono focus:border-brand-400 focus:outline-none"
                />
                <datalist id="ces-upstream-model-list">
                  {upModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name ? `${m.name}${m.owned_by ? ' · ' + m.owned_by : ''}` : m.owned_by || m.id}
                    </option>
                  ))}
                </datalist>
                {upErr ? (
                  <p className="mt-1 text-[11px] text-red-600">{upErr}</p>
                ) : upMsg ? (
                  <p className="mt-1 text-[11px] text-neutral-500">{upMsg}</p>
                ) : null}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">输入单价（元 / 百万 token）</label>
                  <input
                    type="number"
                    min={0}
                    step="0.0001"
                    value={form.input_price_per_1m}
                    onChange={(e) => setForm({ ...form, input_price_per_1m: e.target.value })}
                    className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm focus:border-brand-400 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-neutral-500 mb-1">输出单价（元 / 百万 token）</label>
                  <input
                    type="number"
                    min={0}
                    step="0.0001"
                    disabled={form.kind === 'embedding'}
                    value={form.kind === 'embedding' ? '0' : form.output_price_per_1m}
                    onChange={(e) => setForm({ ...form, output_price_per_1m: e.target.value })}
                    className="w-full h-9 px-3 rounded-lg border border-neutral-200 text-sm disabled:bg-neutral-100 disabled:text-neutral-400 focus:border-brand-400 focus:outline-none"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs text-neutral-600">
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                />
                启用（停用后新调用会被拒绝，历史账单保留）
              </label>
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
        </div>
      )}
    </div>
  );
}
