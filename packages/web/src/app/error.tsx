'use client';

import { useEffect } from 'react';
import { reportClientError } from '../lib/client-error-report';

/**
 * 路由段错误边界：页面渲染/水合异常时显示可恢复提示并上报，不再白屏或静默无反应。
 */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportClientError({
      message: error?.message || 'render error',
      stack: error?.stack || '',
      source: 'error-boundary',
      path: typeof window !== 'undefined' ? window.location.pathname : undefined,
      digest: error?.digest || null,
    });
  }, [error]);

  return (
    <div className="max-w-xl mx-auto px-4 py-20 text-center">
      <h1 className="text-xl font-bold mb-2">页面加载出错了 / Something went wrong</h1>
      <p className="text-sm text-neutral-500 mb-6 break-words">
        {error?.message || 'Unknown error'}
      </p>
      <div className="flex items-center justify-center gap-3">
        <button
          type="button"
          onClick={() => reset()}
          className="px-4 py-2 text-sm rounded-lg bg-brand-600 text-white hover:bg-brand-700"
        >
          重试 / Retry
        </button>
        <a href="/" className="px-4 py-2 text-sm rounded-lg border hover:bg-neutral-100">
          返回首页 / Home
        </a>
      </div>
    </div>
  );
}
