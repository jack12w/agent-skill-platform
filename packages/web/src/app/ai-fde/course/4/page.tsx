import type { Metadata } from 'next';
import ToolCardFrame from '../../../components/ToolCardFrame';

/**
 * 第四堂工具卡（AI 综合）。
 *
 * 卡本体：public/ai-fde/course-4.html（由课件目录的单文件卡产出，配色已换成站内品牌紫；
 * 已填/勾选/达标这类语义状态保留绿色，与前三堂一致）。
 * 卡内结构：01 访客画像表（三类人占比与合计自动核对）→ 02 漏斗体检表（六段转化率/流失自动算，断点单选）→
 * 03 本周诊断单（断点自动带入 + 证据/唯一动作/负责人/验收数/回看日）→ 04 客户分层表（四层 + 活跃/沉睡自动判）→ 05 交付自检。
 *
 * noindex 理由同前三堂：登录后的操作台，正文只有 iframe，进索引只会多一条空壳页。
 */
export const metadata: Metadata = {
  title: '学员工具卡 · 第四堂 AI 综合',
  description: 'Accio Work 四堂课第四堂的在线工具卡：访客画像表（总访客 + 三类人占比自动算）、漏斗体检表（曝光→定金六段转化率与流失自动算、断点单选）、本周诊断单（证据 / 唯一动作 / 负责人 / 验收数 / 回看日）、客户分层表（核心 / 成长 / 稳定 / 散单 + 活跃 / 沉睡自动判）、交付自检四项。',
  robots: { index: false, follow: false },
};

export default function CourseFourPage() {
  return (
    <ToolCardFrame
      src="/ai-fde/course-4.html"
      label="第四堂 · AI 综合"
      iframeTitle="第四堂 AI 综合 · 学员工具卡"
      redirect="/ai-fde/course/4"
    />
  );
}
