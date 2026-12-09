import type { Metadata } from 'next';
import ToolCardFrame from '../../../components/ToolCardFrame';

/**
 * 第一堂工具卡（AI 基建）。
 *
 * 页面本身是服务端组件 —— 这样才导得出 metadata；交互部分全在 ToolCardFrame 里
 * （登录判断、全屏 iframe、三处全局样式覆写都搬过去了，第二堂起共用同一份）。
 * 工具卡是登录后的操作台，正文只有 iframe，没有可被抓取的实质内容，
 * 所以 noindex：留着它进索引只会多一条空壳页，落地页才是拿排名的那一页。
 */
export const metadata: Metadata = {
  title: '学员工具卡 · 第一堂 AI 基建',
  description: 'Accio Work 四堂课第一堂的在线工具卡：企业知识库、公司资料、产品资料、企业定位、定制规则、物流规则、售后规则、业务 SOP，八张基础表填完就是你自己的企业知识库。',
  robots: { index: false, follow: false },
};

export default function CourseOnePage() {
  return (
    <ToolCardFrame
      src="/ai-fde/course-1.html"
      label="第一堂 · AI 基建"
      iframeTitle="第一堂 AI 基建 · 学员工具卡"
      redirect="/ai-fde/course/1"
    />
  );
}
