'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Modal from '../../components/Modal';

/**
 * FDE 预约线索管理。
 *
 * 为什么这个页面必须有：线索躺在库里没人看等于没有。
 * 所以三件事是硬要求 —— ① 超 24h 未联系标红；② 状态能流转（new→contacted→diagnosed→quoted→won/lost）；
 * ③ 标无效必须填原因（用来反推是文案问题还是渠道来了假人）。
 */

type Lead = {
  id: string;
  name: string;
  contact: string;
  company: string | null;
  team_size: string | null;
  revenue: string | null;
  pain_points: string | null;
  interested_tier: string | null;
  source: string;
  status: string;
  invalid_reason: string | null;
  note: string | null;
  contacted_at: string | null;
  created_at: string;
  overdue?: boolean;
};

type Stats = {
  total: number;
  new_count: number;
  overdue: number;
  in_progress: number;
  won: number;
  week_count: number;
};

const STATUS_LABEL: Record<string, string> = {
  new: '待联系',
  contacted: '已联系',
  diagnosed: '已诊断',
  quoted: '已报价',
  won: '已签约',
  lost: '已流失',
  invalid: '无效',
};

const STATUS_STYLE: Record<string, string> = {
  new: 'bg-brand-50 text-brand-700',
  contacted: 'bg-accent-50 text-accent-700',
  diagnosed: 'bg-indigo-50 text-indigo-700',
  quoted: 'bg-amber-50 text-amber-700',
  won: 'bg-emerald-50 text-emerald-700',
  lost: 'bg-neutral-100 text-neutral-500',
  invalid: 'bg-red-50 text-red-600',
};

const TIER_LABEL: Record<string, string> = {
  diagnose: '诊断',
  l1: 'L1 快配',
  l2: 'L2 标准',
  l3: 'L3 定制',
  unknown: '未选',
};

const STATUS_ORDER = ['new', 'contacted', 'diagnosed', 'quoted', 'won', 'lost', 'invalid'];

function getToken() {
  try { return localStorage.getItem('token'); } catch { return null; }
}

function fmt(t: string) {
  try {
    return new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return t; }
}

export default function HubFdeLeadsPage() {
  const [items, setItems] = useState<Lead[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState<Stats | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  // qInput 是输入框的值，q 是真正参与请求的值 —— 中间隔 400ms 防抖。
  // 不防抖的话每敲一个字符就是一次 ILIKE 全表扫描。
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [editing, setEditing] = useState<Lead | null>(null);
  // 请求序号：快速切换筛选时，先发的慢响应不能覆盖后发的快响应
  const reqSeq = useRef(0);

  const size = 20;

  useEffect(() => {
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setPage(1);
    }, 400);
    return () => clearTimeout(t);
  }, [qInput]);

  const load = useCallback(async () => {
    const token = getToken();
    if (!token) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    setErr('');
    try {
      const qs = new URLSearchParams({ page: String(page), size: String(size) });
      if (status) qs.set('status', status);
      if (q) qs.set('q', q);

      // 实时数据：no-store，否则会看到上一条线索的旧列表
      const [r1, r2] = await Promise.all([
        fetch(`/api/fde/leads?${qs.toString()}`, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }),
        fetch('/api/fde/leads/stats', { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } }),
      ]);
      if (seq !== reqSeq.current) return; // 已有更新的请求，丢弃这次结果
      if (!r1.ok) throw new Error(`列表加载失败（${r1.status}）`);
      const d1 = await r1.json();
      setItems(d1.items || []);
      setTotal(d1.total || 0);
      if (r2.ok) setStats(await r2.json());
    } catch (e: any) {
      if (seq !== reqSeq.current) return;
      setErr(e?.message || '加载失败');
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [page, status, q]);

  useEffect(() => { load(); }, [load]);

  const pages = Math.max(1, Math.ceil(total / size));

  return (
    <div>
      <div className="flex items-start justify-between flex-wrap gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-neutral-900 mb-1">FDE 预约线索</h1>
          <p className="text-xs text-neutral-500">超 24 小时未联系自动标红 · 状态决定跟进节奏</p>
        </div>
        <div className="flex items-center gap-2">
          <input
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            placeholder="搜称呼 / 联系方式 / 公司"
            className="h-8 px-3 rounded-lg border border-neutral-200 text-xs w-48 focus:border-brand-400 focus:outline-none"
          />
          <select
            value={status}
            onChange={(e) => { setStatus(e.target.value); setPage(1); }}
            className="h-8 px-2 rounded-lg border border-neutral-200 text-xs text-neutral-600 focus:border-brand-400 focus:outline-none"
          >
            <option value="">全部状态</option>
            {STATUS_ORDER.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </select>
          <button onClick={load} className="h-8 px-3 rounded-lg bg-white border border-neutral-200 text-xs text-neutral-600 hover:border-brand-300">刷新</button>
        </div>
      </div>

      {/* 四张统计卡 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
        <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
          <div className="text-[11px] text-neutral-500">待联系</div>
          <div className="text-xl font-bold mt-0.5">{stats?.new_count ?? '-'}</div>
          <div className={`text-[10.5px] mt-0.5 ${stats?.overdue ? 'text-red-500' : 'text-neutral-400'}`}>
            {stats?.overdue ? `${stats.overdue} 条已超 24h` : '暂无超时'}
          </div>
        </div>
        <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
          <div className="text-[11px] text-neutral-500">本周新增</div>
          <div className="text-xl font-bold mt-0.5">{stats?.week_count ?? '-'}</div>
          <div className="text-[10.5px] text-neutral-400 mt-0.5">近 7 天</div>
        </div>
        <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
          <div className="text-[11px] text-neutral-500">诊断 / 报价中</div>
          <div className="text-xl font-bold mt-0.5">{stats?.in_progress ?? '-'}</div>
          <div className="text-[10.5px] text-neutral-400 mt-0.5">已进入实质沟通</div>
        </div>
        <div className="bg-white rounded-xl border border-neutral-200 px-4 py-3">
          <div className="text-[11px] text-neutral-500">已签约</div>
          <div className="text-xl font-bold mt-0.5">{stats?.won ?? '-'}</div>
          <div className="text-[10.5px] text-neutral-400 mt-0.5">累计 {stats?.total ?? 0} 条线索</div>
        </div>
      </div>

      {err && <div className="mb-3 rounded-lg bg-red-50 border border-red-200 px-4 py-2.5 text-xs text-red-700">{err}</div>}

      <div className="bg-white border rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[820px]">
            <thead className="bg-neutral-100 text-neutral-500 text-xs uppercase">
              <tr>
                <th className="px-4 py-3 text-left whitespace-nowrap">提交时间</th>
                <th className="px-4 py-3 text-left">称呼</th>
                <th className="px-4 py-3 text-left">联系方式</th>
                <th className="px-4 py-3 text-left">公司 / 店铺</th>
                <th className="px-4 py-3 text-left">规模</th>
                <th className="px-4 py-3 text-left">意向</th>
                <th className="px-4 py-3 text-left">状态</th>
                <th className="px-4 py-3 text-right"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {loading && (
                <tr><td colSpan={8} className="px-4 py-10 text-center text-neutral-400 text-xs">加载中…</td></tr>
              )}
              {!loading && items.length === 0 && (
                <tr><td colSpan={8} className="px-4 py-10 text-center text-neutral-400 text-xs">还没有线索</td></tr>
              )}
              {!loading && items.map((l) => (
                <tr key={l.id} className={l.overdue ? 'bg-red-50/60 hover:bg-red-50' : 'hover:bg-neutral-50'}>
                  <td className="px-4 py-3 text-xs text-neutral-500 whitespace-nowrap">
                    {fmt(l.created_at)}
                    {l.overdue && <span className="ml-1.5 text-[10px] font-bold text-red-600">超 24h</span>}
                  </td>
                  <td className="px-4 py-3 font-medium">{l.name}</td>
                  <td className="px-4 py-3 text-neutral-600 whitespace-nowrap">{l.contact}</td>
                  <td className="px-4 py-3 text-neutral-600 max-w-[200px] truncate">{l.company || '—'}</td>
                  <td className="px-4 py-3 text-xs text-neutral-500 whitespace-nowrap">{l.team_size || '—'}</td>
                  <td className="px-4 py-3 text-xs text-neutral-500 whitespace-nowrap">{TIER_LABEL[l.interested_tier || 'unknown'] || '—'}</td>
                  <td className="px-4 py-3">
                    <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${STATUS_STYLE[l.status] || 'bg-neutral-100 text-neutral-600'}`}>
                      {STATUS_LABEL[l.status] || l.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button onClick={() => setEditing(l)} className="text-xs font-medium text-brand-600 hover:text-brand-800">跟进</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {pages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-neutral-100 text-xs text-neutral-500">
            <span>共 {total} 条 · 第 {page} / {pages} 页</span>
            <div className="flex gap-2">
              <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="px-2.5 py-1 rounded border border-neutral-200 disabled:opacity-40">上一页</button>
              <button disabled={page >= pages} onClick={() => setPage((p) => p + 1)} className="px-2.5 py-1 rounded border border-neutral-200 disabled:opacity-40">下一页</button>
            </div>
          </div>
        )}
      </div>

      {editing && (
        <FollowUpModal
          lead={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load(); }}
        />
      )}
    </div>
  );
}

function FollowUpModal({ lead, onClose, onSaved }: { lead: Lead; onClose: () => void; onSaved: () => void }) {
  const [status, setStatus] = useState(lead.status);
  const [note, setNote] = useState(lead.note || '');
  const [reason, setReason] = useState(lead.invalid_reason || '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const save = async () => {
    setErr('');
    const token = getToken();
    if (!token) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/fde/leads/${lead.id}`, {
        method: 'PATCH',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          status,
          note,
          // 只有真标「无效」时才带原因，否则会把上次随手填的原因粘在正常线索上
          ...(status === 'invalid' ? { invalid_reason: reason } : {}),
        }),
      });
      if (!res.ok) {
        const b = await res.json().catch(() => null);
        throw new Error(b?.message || `保存失败（${res.status}）`);
      }
      onSaved();
    } catch (e: any) {
      setErr(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal onClose={onClose} align="top">
      <div className="bg-white rounded-2xl w-full max-w-lg p-6">
        <div className="flex items-start justify-between mb-4">
          <div>
            <h3 className="text-lg font-bold">{lead.name}</h3>
            <div className="text-xs text-neutral-500 mt-0.5">{lead.contact}{lead.company ? ` · ${lead.company}` : ''}</div>
          </div>
          <button onClick={onClose} className="text-neutral-400 hover:text-neutral-700 text-xl leading-none">×</button>
        </div>

        <div className="rounded-lg bg-neutral-50 px-3.5 py-3 text-xs text-neutral-600 space-y-1 mb-4">
          <div>团队规模：{lead.team_size || '未填'} · 意向：{TIER_LABEL[lead.interested_tier || 'unknown'] || '未选'} · 来源：{lead.source}</div>
          <div>提交时间：{fmt(lead.created_at)}{lead.contacted_at ? ` · 首次联系：${fmt(lead.contacted_at)}` : ''}</div>
          <div className="pt-1 border-t border-neutral-200 mt-1">
            卡点：{lead.pain_points || '未填'}
          </div>
        </div>

        <div className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-neutral-700 mb-1">跟进状态</label>
            <div className="flex flex-wrap gap-1.5">
              {STATUS_ORDER.map((s) => (
                <button
                  key={s}
                  onClick={() => setStatus(s)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                    status === s ? 'bg-brand-600 text-white border-brand-600' : 'border-neutral-200 text-neutral-600 hover:border-brand-300'
                  }`}
                >
                  {STATUS_LABEL[s]}
                </button>
              ))}
            </div>
          </div>

          {status === 'invalid' && (
            <div>
              <label className="block text-xs font-medium text-neutral-700 mb-1">无效原因（必填）</label>
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={200}
                placeholder="如同一号码反复提交 / 同行询价 / 非目标规模"
                className="w-full h-10 rounded-lg border border-neutral-200 px-3 text-sm focus:border-brand-400 focus:outline-none"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-neutral-700 mb-1">跟进备注</label>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={5000}
              rows={4}
              placeholder="这次聊了什么、下一步约什么时间"
              className="w-full rounded-lg border border-neutral-200 px-3 py-2 text-sm resize-none focus:border-brand-400 focus:outline-none"
            />
          </div>

          {err && <div className="text-xs text-red-600">{err}</div>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button onClick={onClose} className="h-9 px-4 rounded-lg border border-neutral-200 text-sm">取消</button>
            <button onClick={save} disabled={saving} className="h-9 px-5 rounded-lg bg-brand-600 text-white text-sm font-semibold hover:bg-brand-700 disabled:opacity-60">
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
