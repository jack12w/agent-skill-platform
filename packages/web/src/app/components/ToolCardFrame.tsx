'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

/**
 * 工具卡外壳：登录墙 + 全屏承载。
 *
 * 为什么抽成组件：四堂课的工具卡结构完全一致（登录判断 + 全屏 iframe + 三处全局样式覆写），
 * 每加一堂就复制一遍 130 行必然漂移。第一堂与第二堂现在共用这一份，第三四堂照抄两行即可。
 *
 * 卡本体是独立 HTML（public/ai-fde/course-N.html，配色已替换为站内品牌紫），
 * 这里不改卡内任何结构与交互。
 *
 * ⚠️ 已知边界：静态文件本身可被直接访问（/ai-fde/course-2.html）。
 * 本页只挡住入口，挡不住猜到 URL 的人。工具卡是免费内容，这个级别够了；
 * 若以后要严格鉴权，得把 HTML 放进 API 侧按 token 下发，别在这里加更复杂的判断。
 */

type Props = {
  /** public 下的卡路径，如 /ai-fde/course-2.html */
  src: string;
  /** 卡眉：第几堂 · 主题 */
  label: string;
  /** iframe 的 title，同时用于无障碍 */
  iframeTitle: string;
  /** 登录后回跳的本页路径 */
  redirect: string;
};

export default function ToolCardFrame({ src, label, iframeTitle, redirect }: Props) {
  const [state, setState] = useState<'checking' | 'authed' | 'anon'>('checking');

  useEffect(() => {
    let token: string | null = null;
    try { token = localStorage.getItem('token'); } catch { /* 隐私模式 */ }
    setState(token ? 'authed' : 'anon');
  }, []);

  return (
    <div className={`bg-white ${state === 'authed' ? 'h-full' : ''}`} data-course="">
      {/*
        工具卡整页铺满视口。三处必须覆写的全局样式：

        1) footer 隐藏 —— 全屏 iframe 下面再挂一条统一页脚会多出滚动条。
        2) html/body 锁高度 + body 走 flex 纵向，main 吃掉剩余空间。
        3) main 的 min-h-screen 归零，否则和 iframe 高度相加会溢出。

        ⚠️ 不要改回 calc(100dvh - 87px) 这种硬编码。导航高度随断点变化，
        实测 390px=73 / 768px=109 / 1024px=107 / 1280px=87 —— 中间宽度下菜单换行，
        写死任何一个值都会在别的断点露出滚动条。

        ⚠️ 高度链必须每一层都是确定值，少一层就退回 iframe 默认的 150px：
        body(100%) → main(flex:1) → div[data-course](h-full) → iframe(h-full)。
        上一版只在 iframe 上写 h-full、父 div 是 auto 高度，
        结果百分比高度无效、工具卡被裁成 150px —— 验证时必须断言 iframe 的
        实际高度≈视口高度，只断言「iframe 存在」会假通过。
      */}
      {state === 'authed' && (
        <style>{[
          'footer{display:none!important}',
          'html,body{height:100%!important;overflow:hidden}',
          'body{display:flex;flex-direction:column}',
          'main{flex:1 1 auto!important;min-height:0!important;overflow:hidden}',
        ].join('')}</style>
      )}

      {state === 'checking' && (
        <div className="flex items-center justify-center h-[60vh]">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-600" />
        </div>
      )}

      {state === 'anon' && (
        <div className="max-w-[480px] mx-auto px-6 py-16 text-center">
          <div className="text-[11px] font-bold tracking-wider text-accent-700 mb-2">{label}</div>
          <h1 className="text-2xl font-bold tracking-tight">登录后打开工具卡</h1>
          <p className="text-sm text-neutral-600 mt-3 leading-relaxed">
            卡里填的东西<b className="text-neutral-800">只存在你这台设备的浏览器里</b>，不上传服务器 ——
            刷新、关掉再打开都在，但换设备或清缓存就没有了。</p>
          <p className="text-sm text-neutral-600 mt-2 leading-relaxed">
            担心丢就先点右上「备份 .json」，换电脑时再「导入」。
          </p>
          <div className="mt-6 flex items-center justify-center gap-3">
            <Link
              href={`/auth?redirect=${encodeURIComponent(redirect)}`}
              className="h-11 px-6 rounded-xl bg-brand-600 text-white text-sm font-bold hover:bg-brand-700 flex items-center"
            >
              登录 / 注册
            </Link>
            <Link href="/ai-fde" className="h-11 px-6 rounded-xl border border-neutral-300 text-sm font-semibold flex items-center hover:border-brand-300 hover:text-brand-700">
              先看看课程
            </Link>
          </div>
          <p className="text-[11px] text-neutral-400 mt-6">4 堂课 · 进度存本机 · 全程免费</p>
        </div>
      )}

      {state === 'authed' && (
        <iframe
          src={src}
          title={iframeTitle}
          className="w-full block border-0 h-full"
        />
      )}
    </div>
  );
}
