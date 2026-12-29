'use client';

import { useEffect } from 'react';
import { reportClientError } from '../lib/client-error-report';

/**
 * 全局错误边界：根布局本身抛错时兜底（必须自带 html/body，不能依赖 layout 与全局样式）。
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportClientError({
      message: error?.message || 'root layout error',
      stack: error?.stack || '',
      source: 'global-error',
      path: typeof window !== 'undefined' ? window.location.pathname : undefined,
      digest: error?.digest || null,
    });
  }, [error]);

  return (
    <html lang="zh-CN">
      <body style={{ fontFamily: 'system-ui, sans-serif', textAlign: 'center', padding: '80px 16px' }}>
        <h1 style={{ fontSize: 18, marginBottom: 8 }}>平台页面加载出错了 / Application error</h1>
        <p style={{ fontSize: 13, color: '#666', marginBottom: 24, wordBreak: 'break-word' }}>
          {error?.message || 'Unknown error'}
        </p>
        <button
          type="button"
          onClick={() => reset()}
          style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid #ddd', cursor: 'pointer' }}
        >
          重试 / Retry
        </button>
      </body>
    </html>
  );
}
