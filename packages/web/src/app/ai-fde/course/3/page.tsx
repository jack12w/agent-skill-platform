import type { Metadata } from 'next';
import ToolCardFrame from '../../../components/ToolCardFrame';

/**
 * 第三堂工具卡（AI 转化）。
 *
 * 卡本体：public/ai-fde/course-3.html（由课件目录的单文件卡产出，配色已换成站内品牌紫；
 * 卡里的绿色保留给「已填 / 达标 / A 级」这类语义状态，和第一二堂一致）。
 * 卡内结构：01 背调结论卡（五问打分自动出级别）→ 02 回复策略四段构建器 →
 * 03 PI 十二字段（金额/交期/有效期自动算）→ 04 话术库（七场景六字段）→ 05 交付自检。
 *
 * noindex 理由同前两堂：登录后的操作台，正文只有 iframe，进索引只会多一条空壳页。
 */
export const metadata: Metadata = {
  title: '学员工具卡 · 第三堂 AI 转化',
  description: 'Accio Work 四堂课第三堂的在线工具卡：客户背调结论卡（五问打分自动出 A/B/C/D 级）、回复策略四段构建器、PI 十二字段生成器（金额 / 交期 / 有效期自动算）、话术库（七场景六字段）、交付自检四项。',
  robots: { index: false, follow: false },
};

export default function CourseThreePage() {
  return (
    <ToolCardFrame
      src="/ai-fde/course-3.html"
      label="第三堂 · AI 转化"
      iframeTitle="第三堂 AI 转化 · 学员工具卡"
      redirect="/ai-fde/course/3"
    />
  );
}
