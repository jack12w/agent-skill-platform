'use client';

import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import Link from 'next/link';
import useTranslation from '../../hooks/useTranslation';

interface AdminUser { sub: string; email: string; role: string }

function decodeToken(): AdminUser | null {
  try {
    const token = localStorage.getItem('token');
    if (!token) return null;
    return JSON.parse(atob(token.split('.')[1]));
  } catch { return null; }
}

const MENU = [
  { key: 'stats',     label: 'admin.stats',       icon: 'M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6' },
  { key: 'reviews',   label: 'admin.reviews',      icon: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z' },
  { key: 'users',     label: 'admin.users',        icon: 'M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197m13.5-9a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0z' },
  { key: 'skills',    label: 'admin.skills',       icon: 'M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10' },
  { key: 'plugins',   label: 'admin.plugins',      icon: 'M11 3a1 1 0 011 1v1h2a2 2 0 012 2v2h1a1 1 0 110 2h-1v2a2 2 0 01-2 2h-2v1a1 1 0 11-2 0v-1H8a2 2 0 01-2-2v-2H5a1 1 0 110-2h1V8a2 2 0 012-2h2V4a1 1 0 011-1z' },
  { key: 'referrals', label: 'admin.referrals',    icon: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z' },
  { key: 'tags',      label: 'admin.tags',         icon: 'M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z' },
  { key: 'tag-groups', label: 'admin.tagGroups',     icon: 'M4 6h16M4 10h16M4 14h16M4 18h16' },
  { key: 'comments',  label: 'admin.comments',     icon: 'M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z' },
  { key: 'teams',     label: 'admin.teams',        icon: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z' },
  { key: 'logs',      label: 'admin.logs',         icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01' },
  { key: 'feedbacks', label: 'admin.feedbacks',   icon: 'M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z' },
  // FDE 预约线索：紧贴「意见反馈」之后，两个都是「人提交进来的东西」，归在一起好找
  { key: 'fde-leads', label: 'admin.fdeLeads',    icon: 'M9 5H7a2 2 0 00-2 2v11a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 8l2 2 4-4' },
  // CES 业务中台客户用量与模型单价（厂商侧，看所有客户）
  { key: 'ces-ai',    label: 'admin.cesAi',        icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z' },
  { key: 'settings',  label: 'admin.settings',     icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z M15 12a3 3 0 11-6 0 3 3 0 016 0z' },
  { key: 'payment',   label: 'admin.payment',       icon: 'M3 10h18M3 14h18M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z' },
];

// hub 页面全局样式：
// - body overflow hidden：页面级不滚动，滚动只发生在 hub 内容区
// - overscroll-behavior none：禁止滚到底后的橡皮筋/scroll chaining。
//   根布局有 fixed 定位的 aurora 渐变背景层，旧代码滚到底继续滚会触发页面橡皮筋位移，
//   视口底部露出极光渐变 → 用户看到"底部弹出一条渐变通栏"。
// - body:has([data-hub]) main min-height 0：覆盖根布局 main 的 min-h-screen，
//   否则 body 总比视口高出一个 NavBar 高度，hub 容器下方存在透明区可透出渐变。
const HUB_STYLE = `body { overflow: hidden; } html, body { overscroll-behavior: none; } footer { display: none !important; } body:has([data-hub]) main { min-height: 0 !important; }`;

export default function HubLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { t } = useTranslation();
  const [authorized, setAuthorized] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const user = decodeToken();
    if (!user || user.role !== 'admin') {
      router.replace('/');
      return;
    }
    setAuthorized(true);
    setLoaded(true);
  }, [router]);

  if (!loaded) return <style>{HUB_STYLE}</style>;
  if (!authorized) return <style>{HUB_STYLE}</style>;

  const activeKey = pathname === '/hub' ? 'stats' : pathname.split('/hub/')[1]?.split('/')[0] || 'stats';

  return (
    <>
      <meta name="robots" content="noindex, nofollow" />
      <style>{HUB_STYLE}</style>
      {/* 容器高度 = 视口 - NavBar 实际高度（NavBar 由内容撑开：移动端 p-4+logo h-8+border=65px，桌面 p-6+logo h-9+border=85px）。
          旧值 56px/75px 与实际不符，底部会留白透出 aurora 渐变背景。NavBar 尺寸改动时需同步此处。 */}
      <div className="flex h-[calc(100dvh-65px)] md:h-[calc(100dvh-85px)] overflow-hidden" data-hub="">
      {/* Sidebar */}
      <aside className="w-52 bg-white border-r border-neutral-200 shrink-0 hidden md:flex md:flex-col h-full relative">
        <div className="px-4 py-4 border-b border-neutral-100 shrink-0">
          <h2 className="text-sm font-semibold text-neutral-900">SkillDepot</h2>
          <p className="text-xs text-neutral-500 mt-0.5">{t('admin.title')}</p>
        </div>
        <nav className="py-1 overflow-y-auto flex-1">
          {MENU.map(item => (
            <Link
              key={item.key}
              href={item.key === 'stats' ? '/hub' : `/hub/${item.key}`}
              className={`flex items-center gap-2.5 px-4 py-2 text-sm transition-colors ${
                activeKey === item.key
                  ? 'bg-brand-50 text-brand-700 font-medium border-r-2 border-brand-600'
                  : 'text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900'
              }`}
            >
              <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
              </svg>
              {t(item.label)}
            </Link>
          ))}
        </nav>
        <div className="shrink-0 p-3 border-t border-neutral-100">
          <Link href="/" className="flex items-center gap-2 text-xs text-neutral-500 hover:text-neutral-700 transition-colors">
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M10 19l-7-7m0 0l7-7m-7 7h18" />
            </svg>
            {t('admin.backToSite')}
          </Link>
        </div>
      </aside>

      {/* Mobile nav */}
      <div className="md:hidden fixed bottom-0 left-0 right-0 bg-white border-t border-neutral-200 z-40 flex overflow-x-auto">
        {MENU.map(item => (
          <Link
            key={item.key}
            href={item.key === 'stats' ? '/hub' : `/hub/${item.key}`}
            className={`flex flex-col items-center justify-center min-w-[64px] py-2 px-1 text-[10px] ${
              activeKey === item.key ? 'text-brand-600' : 'text-neutral-400'
            }`}
          >
            <svg className="w-5 h-5 mb-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
            </svg>
            {t(item.label)}
          </Link>
        ))}
      </div>

      {/* Content（overscroll-contain：滚到底后不再向页面传递滚动/橡皮筋） */}
      <main className="flex-1 bg-neutral-100 p-4 md:p-6 pb-16 md:pb-6 overflow-auto overscroll-contain">
        {children}
      </main>
    </div>
    </>
  );
}
