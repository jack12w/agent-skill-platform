/**
 * 前端异常上报（静默、限流、去重）。
 * 后端 POST /api/analytics/client-error 只落日志不入库；失败不影响页面。
 * 上限：单页生命周期最多上报 5 条，按 message 去重，避免异常风暴刷爆日志。
 */
let sentCount = 0;
const seen = new Set<string>();

export function reportClientError(input: {
  message?: unknown;
  stack?: unknown;
  source?: string;
  path?: string;
  digest?: string | null;
}): void {
  try {
    if (typeof window === 'undefined') return;
    if (sentCount >= 5) return;
    const message = String(input.message || 'unknown').slice(0, 300);
    const stack = String(input.stack || '').slice(0, 2000);
    const key = `${input.source || ''}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    sentCount += 1;
    fetch('/api/analytics/client-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        stack,
        source: input.source || 'react',
        path: input.path || window.location.pathname,
        digest: input.digest || null,
      }),
      keepalive: true,
      cache: 'no-store',
    }).catch(() => {});
  } catch {
    /* 上报本身绝不能抛错 */
  }
}
