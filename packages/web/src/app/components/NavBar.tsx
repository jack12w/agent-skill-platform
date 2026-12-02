'use client';

import { useState } from 'react';
import Link from 'next/link';
import AvatarMenu from './AvatarMenu';
import NotificationBell from './NotificationBell';
import ShareButton from './ShareButton';
import useTranslation from '../../hooks/useTranslation';

export default function NavBar() {
  const { t, lang, toggleLang } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [showMobileSearch, setShowMobileSearch] = useState(false);

  const navLinks = [
    { href: '/skills', label: t('nav.skills'), blue: false },
    // AI FDE 放在第 2 位：它承接「学完课不会做」的人，仅次于技能广场这个主入口。
    // isNew 只是视觉抓手，不参与排序逻辑；下线时删掉该字段即可。
    { href: '/ai-fde', label: t('nav.aiFde'), blue: false, isNew: true },
    { href: '/leaderboard', label: t('nav.leaderboard'), blue: false },
    { href: '/plugins', label: t('nav.plugins'), blue: false },
    { href: '/help', label: t('nav.help'), blue: false },
    { href: '/submit', label: t('nav.submit'), blue: true },
  ];

  const langLabel = lang === 'zh' ? 'English' : '中文';

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const q = search.trim();
    if (q) {
      window.location.href = `/skills?query=${encodeURIComponent(q)}`;
      setShowMobileSearch(false);
    }
  };

  return (
    <nav className="sticky top-0 z-10 flex items-center justify-between p-4 md:p-6 border-b gap-4 bg-brand-50/60 backdrop-blur-md border-neutral-200/60">
      <Link href="/" className="flex items-center gap-2 shrink-0">
        <img src="/logo.svg" alt="SkillDepot" className="h-8 md:h-9 w-auto" />
      </Link>

      {/*
        桌面端：搜索 + 导航 + 语言 + 头像。
        断点必须是 lg(1024) 不是 md(768)：6 个导航项 + 48px 搜索框 + 语言 + 分享 + 铃铛 + 头像
        在 768px 需要约 828px，md 展开会撑出横向滚动条（iPad 竖屏正好 768）。
        lg 展开时还要保证不换行：链接必须 whitespace-nowrap，搜索框在 lg 收窄到 160px（xl 恢复 192）。
换行会把 1024 撑成 107px 高的双行导航，NEW 标还会压到「排行榜」上。改这几处前先量。
      */}
      <div className="hidden lg:flex items-center gap-4">
        <form onSubmit={handleSearch} className="w-40 xl:w-48">
          <div className="relative group">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-neutral-500 transition-colors" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('nav.search')} className="w-full pl-9 pr-3 py-1.5 text-sm border border-neutral-200 rounded-full bg-white focus:border-brand-400 focus:outline-none transition-colors" />
            <button type="submit" className="hidden" />
          </div>
        </form>
        {navLinks.map((link) => (
          <Link key={link.href} href={link.href} className={`relative whitespace-nowrap text-sm font-medium ${link.blue ? 'text-brand-600 hover:text-brand-800' : 'hover:text-brand-500'}`}>
            {link.label}
            {(link as any).isNew && (
              <span className="absolute -top-2 -right-4 px-1 py-px rounded text-[9px] font-bold leading-none bg-accent-500 text-white">NEW</span>
            )}
          </Link>
        ))}
        <div className="flex items-center gap-1 text-sm text-neutral-600 cursor-pointer hover:text-neutral-900" onClick={toggleLang}>
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
          <span>{langLabel}</span>
          <svg className="w-3 h-3 ml-0.5" viewBox="0 0 1024 1024" fill="currentColor"><path d="M543.962 746.182l384.163-401.629c17.681-18.504 17.68-48.475 0-66.947s-46.361-18.474-64.043 0L511.953 645.8l-352.155-368.194c-17.68-18.474-46.331-18.474-64.012 0s-17.682 48.444 0 66.947L479.949 746.182c17.652 18.504 46.331 18.504 64.012 0z"/></svg>
        </div>
        <ShareButton />
        <NotificationBell />
        <AvatarMenu />
      </div>

      {/* 移动端：搜索图标 + 铃铛 + 头像 + 汉堡 */}
      <div className="flex lg:hidden items-center gap-2 ml-auto">
        <button onClick={() => setShowMobileSearch(!showMobileSearch)} className="p-2 text-neutral-500 hover:text-neutral-700" aria-label="Search">
          <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        </button>
        <NotificationBell />
        <AvatarMenu />
        <div className="hidden lg:block"><ShareButton /></div>
        <button onClick={() => setMenuOpen(!menuOpen)} className="p-2 -mr-2 text-neutral-600 hover:text-neutral-900" aria-label="Menu">
          {menuOpen ? (
            <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          ) : (
            <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
          )}
        </button>
      </div>

      {/* 移动端搜索栏（点击展开） */}
      {showMobileSearch && (
        <div className="absolute top-16 left-0 right-0 bg-white/90 backdrop-blur-md border-b shadow-lg lg:hidden z-50 p-4">
          <form onSubmit={handleSearch}>
            <div className="relative">
              <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-neutral-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('nav.search')} className="w-full pl-9 pr-3 py-2 text-sm border rounded-lg focus:border-brand-400 focus:outline-none" autoFocus />
              <button type="submit" className="hidden" />
            </div>
          </form>
        </div>
      )}

      {/* 移动端下拉菜单 */}
      {menuOpen && (
        <div className="absolute top-16 left-0 right-0 bg-white/90 backdrop-blur-md border-b shadow-lg lg:hidden z-50">
          <div className="flex flex-col p-4 space-y-3">
            {navLinks.map((link) => (
              <Link key={link.href} href={link.href} onClick={() => setMenuOpen(false)}
                className={`text-base font-medium py-2 ${link.blue ? 'text-brand-600' : 'hover:text-brand-500'}`}
              >
                {link.label}
              </Link>
            ))}
            <hr className="border-neutral-100" />
            <button onClick={() => { toggleLang(); setMenuOpen(false); }}
              className="flex items-center gap-2 text-base font-medium py-2 text-neutral-600 hover:text-neutral-900 w-full text-left"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/>
                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>
              </svg>
              {langLabel}
            </button>
          </div>
        </div>
      )}
    </nav>
  );
}
