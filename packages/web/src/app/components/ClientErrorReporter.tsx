'use client';

import { useEffect } from 'react';
import { reportClientError } from '../../lib/client-error-report';

/**
 * 捕获渲染错误边界之外的未处理异常（异步 Promise、事件回调、脚本加载失败），
 * 统一上报到 /api/analytics/client-error。没有它，客户端崩溃只表现为「点了没反应」且服务端零日志。
 */
export default function ClientErrorReporter() {
  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      reportClientError({
        message: event.message || event.error?.message || 'window.error',
        stack: event.error?.stack || `${event.filename || ''}:${event.lineno || 0}:${event.colno || 0}`,
        source: 'window.error',
      });
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      reportClientError({
        message: reason?.message ? String(reason.message) : String(reason || 'unhandledrejection'),
        stack: reason?.stack || '',
        source: 'unhandledrejection',
      });
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);

  return null;
}
