'use client';

import { useEffect, useState } from 'react';
import FdeLeadsPanel from '../../components/FdeLeadsPanel';
import CesAiPanel from '../../components/CesAiPanel';

/**
 * 管理后台 · 客户管理（/hub/customers）
 *
 * 原「FDE 预约」(/hub/fde-leads) 与「CES 客户用量」(/hub/ces-ai) 两个侧栏入口合并为这一页，
 * 页内 Tab 切换，旧路由只做跳转（?tab=fde / ?tab=ces）防止旧书签 404。
 * 面板内部的状态与请求各自独立：切走再切回会重新拉取（实时数据，no-store）。
 */

type MainTab = 'fde' | 'ces';

const TABS: Array<{ key: MainTab; label: string; title: string; desc: string }> = [
  {
    key: 'fde',
    label: 'FDE 预约',
    title: 'FDE 预约线索',
    desc: '超 24 小时未联系自动标红 · 状态决定跟进节奏',
  },
  {
    key: 'ces',
    label: 'CES 客户用量',
    title: 'CES 客户用量',
    desc: 'CES业务中台 · 各客户 AI token 消耗与费用（按调用时单价快照折算）· 模型单价可增删改',
  },
];

export default function HubCustomersPage() {
  // 初始为 null：等读完 URL 的 ?tab= 再渲染面板，避免从 /hub/ces-ai 跳来时先闪一下 FDE 面板并多发一次请求
  const [tab, setTab] = useState<MainTab | null>(null);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    setTab(t === 'ces' ? 'ces' : 'fde');
  }, []);

  const switchTab = (next: MainTab) => {
    setTab(next);
    // 地址栏同步但不触发路由重载，刷新/分享后停在当前页签
    try {
      const url = new URL(window.location.href);
      if (next === 'fde') url.searchParams.delete('tab');
      else url.searchParams.set('tab', next);
      window.history.replaceState(null, '', url.toString());
    } catch {}
  };

  const meta = TABS.find((x) => x.key === (tab || 'fde')) || TABS[0];

  return (
    <div>
      <div className="flex items-start justify-between flex-wrap gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-neutral-900 mb-1">{meta.title}</h1>
          <p className="text-xs text-neutral-500">{meta.desc}</p>
        </div>
        <div className="flex items-center gap-1 bg-white rounded-lg border border-neutral-200 p-1">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => switchTab(t.key)}
              className={`h-7 px-3 rounded-md text-xs font-medium ${tab === t.key ? 'bg-brand-600 text-white' : 'text-neutral-600 hover:bg-neutral-100'}`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'fde' && <FdeLeadsPanel />}
      {tab === 'ces' && <CesAiPanel />}
    </div>
  );
}
