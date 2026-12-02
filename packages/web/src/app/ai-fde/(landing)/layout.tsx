import type { Metadata } from 'next';
import {
  FdeServiceSchema,
  FdeCourseListSchema,
  FaqPageSchema,
  BreadcrumbSchema,
} from '../../../lib/structured-data';
import { COURSES, FAQS } from '../data';

/**
 * 只给落地页挂 metadata 和 JSON-LD。
 *
 * ⚠️ 本文件在 `(landing)` 路由组里，不是 `app/ai-fde/layout.tsx` ——
 * 若放在 ai-fde/ 根下，`/ai-fde/course/1`（工具卡页）也会套上这套
 * FDE 服务结构化数据，等于告诉搜索引擎工具卡页在卖 ¥1,980 诊断，那是错的。
 * 路由组不改 URL，只隔离 layout 作用域。
 */

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || 'https://skills.rehomi.com';
const URL_SELF = `${BASE_URL}/ai-fde`;

const TITLE = 'AI FDE 派驻服务与 Accio Work 四堂课';
const DESCRIPTION =
  '阿里国际站卖家的两条 AI 落地路径：一是免费的四堂 Accio Work 实战课与在线工具卡，填完就是你自己的企业知识库和业务 SOP；二是 FDE 前置部署工程师进驻交付，把能跑的工作流、看板与团队接得住的 SOP 装进你的业务里。¥1,980 现场诊断起步，签约年包全额抵扣，按里程碑付款。';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  keywords: [
    'AI FDE',
    'Forward Deployed Engineer',
    '前置部署工程师',
    'Accio Work',
    'Accio Work 四堂课',
    '阿里巴巴国际站 AI',
    '阿里国际站培训',
    '外贸 AI 落地',
    '跨境电商 AI 工具',
    '企业知识库搭建',
    'AI 智能体交付',
    'RFQ 报价',
    'RFQ 托管',
    'AWB 工具',
    '店铺装修',
    '询盘转化',
    '外贸业务 SOP',
    'AI 派驻服务',
    'AI 落地咨询',
    'SkillDepot',
  ],
  authors: [{ name: 'SkillDepot', url: BASE_URL }],
  creator: 'SkillDepot',
  publisher: 'SkillDepot',
  alternates: {
    canonical: URL_SELF,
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
    url: URL_SELF,
    siteName: 'SkillDepot',
    title: TITLE,
    description: DESCRIPTION,
    images: [
      {
        url: '/og-image.svg',
        width: 1200,
        height: 630,
        alt: 'AI FDE 派驻服务与 Accio Work 四堂课 · SkillDepot',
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

export default function AiFdeLandingLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <FdeServiceSchema />
      <FdeCourseListSchema courses={COURSES} />
      <FaqPageSchema faqs={FAQS} />
      <BreadcrumbSchema
        items={[
          { name: '首页', url: BASE_URL },
          { name: 'AI FDE 派驻服务', url: URL_SELF },
        ]}
      />
      {children}
    </>
  );
}
