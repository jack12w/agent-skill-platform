import type { Metadata } from 'next';
import ToolCardFrame from '../../../components/ToolCardFrame';

/**
 * 第二堂工具卡（AI 获客）。
 *
 * 卡本体：public/ai-fde/course-2.html（由课件目录的单文件卡产出，配色已换成站内品牌紫）。
 * 卡内结构：01 获客结构 → 02 RFQ 报价 → 03 七封 EDM → 04 全站推 → 05 归因 → 06 社媒 → 07 产出物验收。
 *
 * noindex 理由同第一堂：登录后的操作台，正文只有 iframe，进索引只会多一条空壳页。
 */
export const metadata: Metadata = {
  title: '学员工具卡 · 第二堂 AI 获客',
  description: 'Accio Work 四堂课第二堂的在线工具卡：获客结构、RFQ 报价（准入筛选 + 五维打分 + 三段式三档报价）、七封 EDM 序列、全站推配置单、归因四层、社媒 90 天、产出物验收。',
  robots: { index: false, follow: false },
};

export default function CourseTwoPage() {
  return (
    <ToolCardFrame
      src="/ai-fde/course-2.html"
      label="第二堂 · AI 获客"
      iframeTitle="第二堂 AI 获客 · 学员工具卡"
      redirect="/ai-fde/course/2"
    />
  );
}
