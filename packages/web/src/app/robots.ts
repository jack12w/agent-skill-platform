import { MetadataRoute } from 'next';

/**
 * robots.txt —— 唯一来源。
 *
 * ⚠️ 2026-12-02：这里曾经是死代码。`public/robots.txt`（6 月留下的静态文件）
 * 优先级高于本路由，把 app/robots.ts 完全遮住 —— 改了半年都没生效过。
 * 已删除该静态文件，现在以本文件为准。**不要再往 public/ 放 robots.txt**。
 *
 * 训练 vs 引用是两件事：
 *  - GPTBot / CCBot / cohere-ai = 训练语料爬虫
 *  - OAI-SearchBot / ChatGPT-User / PerplexityBot / ClaudeBot = 检索与引用
 * 本站是公开营销页，当前策略是「不封训练、放开引用」——与线上原有行为一致
 * （原静态文件里没有任何 AI 爬虫规则，全部走 `*` 的允许默认）。
 * 若以后要拒绝训练语料，把下面注释掉的那几条放开即可，不影响引用链路。
 */
export default function robots(): MetadataRoute.Robots {
  const PUBLIC = ['/', '/skills', '/leaderboard', '/plugins', '/ai-fde', '/teams/', '/users/'];
  const PRIVATE = ['/auth', '/hub', '/dashboard', '/submit', '/*/edit', '/api/'];

  return {
    rules: [
      {
        userAgent: '*',
        allow: PUBLIC,
        disallow: PRIVATE,
      },
      // 训练语料爬虫：暂不封。要封再放开这三条（Google 官方说明引用不依赖它们）。
      // { userAgent: 'GPTBot', disallow: '/' },
      // { userAgent: 'CCBot', disallow: '/' },
      // { userAgent: 'cohere-ai', disallow: '/' },

      // 生成式引擎的检索/引用链路：必须放开，否则 AI 回答里永远引不到本站。
      { userAgent: 'OAI-SearchBot', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'ChatGPT-User', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'PerplexityBot', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'Perplexity-User', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'ClaudeBot', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'Claude-User', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'anthropic-ai', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'Google-Extended', allow: PUBLIC, disallow: PRIVATE },
      { userAgent: 'Bingbot', allow: PUBLIC, disallow: PRIVATE },
    ],
    sitemap: `${process.env.NEXT_PUBLIC_BASE_URL || 'https://skills.rehomi.com'}/sitemap.xml`,
  };
}
