import type { Metadata } from 'next';
import {
  FaqPageSchema,
  BreadcrumbSchema,
  PluginSoftwareAppSchema,
  type PluginOfferInput,
} from '../../lib/structured-data';
import { PLUGIN_URL, PLUGIN_NAME, PLUGIN_FAQ, PLUGIN_FEATURE_LIST } from './data';

/**
 * /plugins 的 metadata 与结构化数据。
 *
 * 为什么必须单独建这个 layout：page.tsx 是 `'use client'`，客户端组件导不出
 * metadata —— 在这之前 /plugins 在搜索结果里只有全站默认标题
 * 「SkillDepot — AI Agent Skills Marketplace」，canonical 还指向**首页**，
 * 等于主动告诉 Google「这页是首页的副本」。
 *
 * 这个目录下只有 page.tsx 一个路由，没有子页面，所以放在 plugins/layout.tsx
 * 是安全的，不会像 ai-fde 那样污染子页（那边得用 (landing) 路由组隔离）。
 *
 * ⚠️ 价格不写死。写死的价格迟早与实付不符，而结构化数据里的价格与页面
 * 不一致会直接丢掉富媒体资格。这里从 /api/plugins 实时取，取不到就整个
 * 不输出 offers（宁缺勿错），与 sitemap.ts 拉 API 的做法一致。
 */

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || 'https://skills.rehomi.com';

const TITLE = '外贸工具箱 · 阿里国际站选品与采集插件';
const DESCRIPTION =
  '一个 Chrome 扩展覆盖阿里国际站选品、采集与复盘全链路：选品找货、店铺商品、买家转化、数据投放四条主线二十个工作条，搜索与 1688 选品、商品与同行数据、RFQ 商机、公海与访客买家、聊天记录、订单台账、三个广告后台一并采齐，字段覆盖销量、访客、询盘转化、类目、价格、素材六类（近 180 天销量、30 天访客、询盘转化、类目与供应商数据、主图与 SKU 图），一键导出 CSV / Excel。安装包免费下载，采集免费，导出与素材需订阅。';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  keywords: [
    '外贸工具箱',
    '阿里国际站插件',
    '阿里巴巴国际站采集工具',
    '国际站选品工具',
    '国际站数据导出',
    'RFQ 采集',
    'RFQ 商机挖掘',
    '公海客户导出',
    '国际站访客分析',
    '竞品店铺采集',
    '1688 选品插件',
    '跨境电商浏览器插件',
    'Chrome 扩展 外贸',
    '商品导入草稿箱',
    '询盘转化率',
    '国际站运营工具',
    'SkillDepot',
  ],
  authors: [{ name: 'SkillDepot', url: BASE_URL }],
  creator: 'SkillDepot',
  publisher: 'SkillDepot',
  alternates: {
    canonical: PLUGIN_URL,
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-video-preview': -1,
      'max-image-preview': 'large',
      'max-snippet': -1,
    },
  },
  openGraph: {
    type: 'website',
    locale: 'zh_CN',
    url: PLUGIN_URL,
    siteName: 'SkillDepot',
    title: TITLE,
    description: DESCRIPTION,
    images: [
      {
        url: '/og-image.svg',
        width: 1200,
        height: 630,
        alt: '外贸工具箱 · 阿里国际站选品与采集插件 · SkillDepot',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
    images: ['/og-image.svg'],
  },
};

type ApiPlugin = {
  slug?: string;
  name?: string;
  price_monthly_cents?: number | null;
  list_price_monthly_cents?: number | null;
  currency?: string;
  subscription_duration_days?: number | null;
  promo_ends_at?: string | null;
  status?: string;
  kind?: string;
  parent_plugin_id?: string | null;
};

/**
 * 拉线上档位，换算成 JSON-LD 的 Offer。
 *
 * - 只认 `kind === 'standard'` 或主插件行；档位商品（parent_plugin_id 指向主行）
 *   就是「同一个软件的不同订阅档」，全部作为 Offer 列出。
 * - 展示价用现价（price_monthly_cents），原价只进 description，不进 price ——
 *   Google 会用 price 与页面展示价对比，写原价等于给了它一个不一致的理由。
 */
async function loadOffers(): Promise<PluginOfferInput[]> {
  try {
    const apiBase = `http://${process.env.API_HOST || 'localhost'}:${process.env.API_PORT || '3001'}`;
    const res = await fetch(`${apiBase}/api/plugins`, {
      // 价格变动不需要秒级生效；10 分钟内一致即可，避免每次渲染都压 API
      next: { revalidate: 600 },
    });
    if (!res.ok) return [];
    const raw = await res.json();
    const list: ApiPlugin[] = Array.isArray(raw) ? raw : (raw?.items ?? raw?.data ?? []);
    if (!Array.isArray(list) || list.length === 0) return [];

    return list
      .filter((p) => {
        // 只收主插件行与它的档位行，别把未来别的插件混进来
        if (p.status && p.status !== 'active') return false;
        return p.slug === 'alibaba-toolkit' || String(p.slug || '').startsWith('alibaba-toolkit-');
      })
      .map((p) => {
        const days = p.subscription_duration_days ?? 30;
        const cents = p.price_monthly_cents ?? 0;
        const listCents = p.list_price_monthly_cents ?? 0;
        const price = (cents / 100).toFixed(2).replace(/\.00$/, '');
        const listPrice = listCents > cents ? (listCents / 100).toFixed(2).replace(/\.00$/, '') : '';
        const unit = days >= 365 ? '年' : '月';
        return {
          name: `${PLUGIN_NAME} · ${p.name || '订阅'}`,
          price,
          priceCurrency: p.currency || 'CNY',
          description:
            `订阅期 ${days} 天（按${unit}计费）` +
            (listPrice ? `，原价 ¥${listPrice}` : '') +
            '；到期后需手动续费，已支付的当前订阅暂不支持退款。',
          availability: 'https://schema.org/InStock',
          url: PLUGIN_URL,
        };
      })
      .filter((o) => Number(o.price) > 0);
  } catch {
    // API 不可用 → 不输出 offers。宁可少一块结构化数据，也不要写一个错价格。
    return [];
  }
}

export default async function PluginsLayout({ children }: { children: React.ReactNode }) {
  const offers = await loadOffers();

  return (
    <>
      <PluginSoftwareAppSchema
        name={PLUGIN_NAME}
        url={PLUGIN_URL}
        description={DESCRIPTION}
        applicationCategory="BusinessApplication"
        operatingSystem="Chrome, Microsoft Edge"
        features={PLUGIN_FEATURE_LIST}
        offers={offers}
      />
      <FaqPageSchema faqs={PLUGIN_FAQ} />
      <BreadcrumbSchema
        items={[
          { name: '首页', url: BASE_URL },
          { name: '插件市场', url: PLUGIN_URL },
        ]}
      />
      {children}
    </>
  );
}
