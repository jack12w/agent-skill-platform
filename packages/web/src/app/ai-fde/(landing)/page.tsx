'use client';

import { useState } from 'react';
import Link from 'next/link';
import { COURSES, FAQS } from '../data';

/**
 * AI FDE 落地页。
 *
 * 页面结构是一条漏斗，不是两个并列板块：
 *   S1 双轨分流（免费学 / 付费做）+ 首屏可核对数字条 → S1.5 痛点区（能解决什么）
 *   → S2 四堂工具卡 → S2.5「学完还是不行」的付费出口
 *   → S3 FDE 派驻交付（四步法 → 不接的单 → 案例（带可核对结果数字）→ 诊断门票 + L1/L2/L3 + 交付机制 + FAQ + 预约表单 / 需求单）
 *   → S4 自己学 vs 找人做 对照表
 *
 * 口径约束（2026-12-02 定）：
 *   1) 页面不出现任何第三方服务方名称与资质（服务方信息一律不上页面）。
 *   2) 不接线上支付：诊断与年包都走「预约 → 人工报价 → 合同收款」，
 *      不写 orders、不碰 0047 团队订阅门禁。
 *   3) 四堂课均已上线（live=true）；后续若新增未产出课程，live=false 仍走「内容准备中 + 开课提醒我」，不挂灰色「即将开放」。
 *   4) 付款节奏对外只说三个里程碑：签约 50% / 测试完 30% / 正式运行 20%。
 *   5) 案例的「结果数字」只写案例原文里能核对的事实或可数结构（3→10+ 家 / 3 段 / 3 块），
 *      不写没统计过的百分比、增速与耗时；拿到真实指标后再替换，不许叠加推测数字。
 */

const CHIP = 'inline-flex items-center px-1.5 py-0.5 rounded text-[10.5px] font-medium';

// 课程与 FAQ 放在 ./data.ts —— layout.tsx 要用同一份数据生成 JSON-LD


const STAGES = [
  ['启动', '项目章程 / 范围 / 责任矩阵', '指定项目与业务负责人', '启动确认'],
  ['对齐', '需求清单 / 业务访谈 / 样本规则', '提供资料、权限与验收标准', '需求确认'],
  ['配置', '配置文档 / Skill 设计卡 / 知识库说明', '参与共创与规则确认', 'Demo 可跑'],
  ['验证', '测试记录 / 问题清单 / UAT 记录', '真实样本回测与反馈', '验收确认'],
  ['运营', '操作手册 / 培训记录 / 复盘报告', '使用、反馈、更新业务规则', '复盘闭环'],
];

const PRICE_ITEMS = [
  ['智能体 · 库内启用', '¥1,080 / 个'],
  ['智能体 · 深度定制', '¥1,800 起 / 个'],
  ['Skill · 含装调验', '¥1,200 / 项'],
  ['系统接口对接', '¥1,980 起 / 个'],
  ['企业知识库搭建', '¥3,980 起 / 套'],
  ['上门装调验', '¥2,680 / 次'],
  ['共创工作坊（半天）', '¥3,680 / 次'],
  ['驻场工程师', '¥12,800 起 / 月'],
];

/**
 * 已交付案例的「结果数字」。
 *
 * 口径：只写案例原文里能数出来、能核对的事实，不写没统计过的百分比或增速。
 *   - 3 → 10+ 家：原文「原本服务大客户 3 家，升级后服务 10+ 家」
 *   - 3 段链路：原文「自动跟进、持续跟进、公海盘活」三项连成一条循环
 *   - 3 块能力：原文「多渠道接待识别 / 在线试衣 / 社媒效果汇总」三项接入
 * 一旦拿到客户真实的效率指标（耗时、激活数、覆盖率），替换 value/note，别叠加推测数字。
 */
type CaseKpi = { value: string; label: string; note: string };

const CASES: { tag: string; headline: string; kpi: CaseKpi; rows: string[][]; meta: string }[] = [
  {
    tag: '食品粮油 · 年营收 3 个亿',
    headline: '线上商城与线下餐饮系统 AI 升级，服务大客户从 3 家做到 10+ 家',
    kpi: { value: '3 → 10+', label: '服务大客户数', note: '升级前 3 家 → 升级后 10+ 家；客户、供应商、积分兑换在同一套体系里跑' },
    rows: [
      ['卡在哪', '线上商城系统与线下餐饮系统各自为政，客户管理与供应商管理分散，积分兑换等日常动作靠人工；团队人力有限，原本只能服务 3 家大客户。'],
      ['做了什么', '对两套系统做 AI 转型升级：把客户管理、供应商管理接通，接入积分兑换系统，重复的登记、查询、跟进与兑换动作交给 AI 处理。'],
      ['结果', '原本服务大客户 3 家，升级后服务 10+ 家；客户、供应商、积分兑换在同一套体系里跑。'],
    ],
    meta: '交付期 8 周 · L3 定制',
  },
  {
    tag: '食品包装 · 成熟业务团队',
    headline: '国际站全链路大循环：自动跟进、持续跟进、公海盘活',
    kpi: { value: '3 段', label: '自动跟进循环', note: '询盘回完一轮就断档 → 自动跟进 / 持续触达 / 公海盘活 3 段连成一条循环' },
    rows: [
      ['卡在哪', '持续跟单靠人记，询盘回完一轮就断档；沉默客户沉进公海没人回捞，也说不清 AI 到底有没有在帮团队跟进、沟通到哪一步。'],
      ['做了什么', '搭国际站业务自动跟进、持续跟进、公海盘活的全链路大循环系统：按规则自动跟进与持续触达，沉默客户回到公海再激活；跟进过程与沟通记录可见，能快速看到 AI 如何帮团队跟进客户与沟通。'],
      ['结果', '跟进从「靠人记」变成 3 段自动循环：自动跟进、持续触达、公海盘活连成一条链路，跟进过程与沟通记录留痕，可查、可复盘。'],
    ],
    meta: '交付期 4 周 · L2 标准',
  },
  {
    tag: '多业务线 · 老板亲自操盘',
    headline: '多渠道客户接待与识别交给 AI，服装、社媒业务各补一块能力',
    kpi: { value: '3 块', label: '接入业务的能力', note: '多渠道接待识别 / 在线试衣 / 社媒效果汇总，直接接进原来靠人跑的业务流程' },
    rows: [
      ['卡在哪', '老板亲自操盘多个项目，多渠道客户接待与识别占掉大量时间，本该花时间服务的是大客户；服装项目缺线上试穿体验，社媒效果数据散在各处。'],
      ['做了什么', '把多渠道客户接待与识别交给 AI；给服装项目加在线试衣系统，客户上传头像就能在线试穿；给社媒系统加多渠道效果数据汇总，让专员快速知道什么样品能成为爆款。'],
      ['结果', '3 块能力接到业务流程里：接待识别交给 AI、在线试衣上线、社媒效果汇总可见；腾出的时间回到大客户身上。'],
    ],
    meta: '交付期 4 周 · L2 标准',
  },
];

/** 痛点区：每条问句都对应四堂课工具卡里真实存在的能力，不写没有产出的解法 */
const PAINS: { group: string; desc: string; course: number; items: [string, string][] }[] = [
  {
    group: '获客 · 询盘进不来',
    desc: '从选场景到接单，都在抢时间',
    course: 2,
    items: [
      ['RFQ 来得挺多，业务员不会筛也不会报价？', '五维准入 + 打分，过了线才用三段式模板出报价'],
      ['EDM 发了没回音，首封到底该写什么？', '首封邮件结构与跟进节点，第 2 堂工具卡直接填'],
      ['自有域名、社媒、媒体中心都建了，线索还是散的？', '四条获客渠道的动作清单，逐项对齐'],
      ['全站推 / AWB 都在投，说不清哪条带来询盘？', '渠道绑定与 AWB 实操写进同一张卡'],
    ],
  },
  {
    group: '转化 · 询盘变不成订单',
    desc: '回完一轮就断档，靠人记、靠感觉',
    course: 3,
    items: [
      ['询盘回完一轮就断档，跟进全靠人记？', '三追两放 + 话术库，把跟进节点写成规则'],
      ['客户是谁、靠不靠谱，全靠业务员自己查？', '背调结论卡 + A/B/C/D 分级，先分层再回'],
      ['PI 开得慢，报价一改就出错？', 'PI 十二字段表单，改价只改一处'],
      ['不同客户一套话术，回复策略全凭感觉？', '回复策略四段 + 话术库按分层调用'],
    ],
  },
  {
    group: '经营 · 说不清生意卡在哪',
    desc: '资料散、漏斗断、报表靠人导',
    course: 4,
    items: [
      ['企业资料、报价、物流、售后规则散在各人电脑里？', '第 1 堂 8 张基础表，填完就是企业知识库'],
      ['访客、询盘、订单，到底哪一段漏得最多？', '漏斗体检表六段转化率 + 断点高亮'],
      ['客户谁活跃谁沉睡，说不清楚？', '客户分层 + 最近成交日期自动判定'],
      ['每周要花一天导数据做报表？', '本周诊断单自动带入断点，直接给下一步动作'],
    ],
  },
];

/** FDE 四步法：从本页已有的服务项推出来，不引入页面不存在的交付承诺 */
const FDE_STEPS: [string, string][] = [
  ['先诊断，再动手', '3–4 小时现场诊断，当场说清哪几个场景值得做、每个交付什么、怎么验收。'],
  ['按你的规矩定制', '企业资料、报价与业务规则整理成知识库，做成只属于你的 AI 专员和工作流。'],
  ['接进你在用的系统', 'CRM、ERP、邮件打通，AI 在你现有流程里干活，不用多学一个软件。'],
  ['教会团队，陪到用好', '上门装调验、共创工作坊、1v1 培训逐项打勾，SOP 与资产留在你的企业空间。'],
];

/**
 * 谁来交付这单：两位负责人的对外介绍。
 * 事实已确认：年 GMV 过亿；4 项软著、主导开发；AWB = Accio Work；涂龙飞负责技术开发。
 */
const DELIVERERS: { name: string; role: string; points: string[] }[] = [
  {
    name: '胡李东',
    role: '操盘手 · 交付负责人',
    points: [
      '14 年国际站操盘，年 GMV 过亿',
      '主导独立站、CRM、ERP 开发上线，4 项软著',
      'Accio Work 应用落地；从选场景到验收本人签字',
    ],
  },
  {
    name: '涂龙飞',
    role: '技术开发 · 工程交付',
    points: [
      '15 年开发经验，前海康威视研发组长',
      '高并发架构，主导政企网关、大数据平台、营销与 OA 等海内外项目上线',
      '负责 FDE 交付的技术开发',
    ],
  },
];

const COMPARE = [
  ['交付对象', '方法与工具卡', '可运行的业务系统'],
  ['落地主体', '你自己摸索', '工程师与你团队共同装机'],
  ['业务适配', '通用模板', '按你的渠道与报价规则定制'],
  ['验收标准', '四堂课学完', '里程碑 + UAT 逐项打勾'],
  ['资产归属', '你自己填的卡', '知识库 / 智能体 / SOP 归企业'],
  ['花钱', '0 元', '¥1,980 诊断起 · 签约可抵'],
];

type FormState = {
  name: string;
  contact: string;
  company: string;
  teamSize: string;
  tier: string;
  pain: string;
};

const EMPTY_FORM: FormState = { name: '', contact: '', company: '', teamSize: '', tier: '', pain: '' };

/**
 * 表单字段容器：可见 label + htmlFor 绑定。
 *
 * 不用 placeholder 顶替 label —— 一输入就消失，读屏软件念「编辑框，空白」，
 * 浏览器自动填充也认不出字段。label 必须真实存在且可见。
 */
function Field({
  id,
  label,
  hint,
  required,
  span,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  required?: boolean;
  span?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-1 ${span ? 'sm:col-span-2' : ''}`}>
      <label htmlFor={id} className="text-[11.5px] font-medium text-neutral-600">
        {label}
        {required && <span className="text-red-500 ml-0.5" aria-hidden="true">*</span>}
        {hint && <span className="text-neutral-400 font-normal ml-1">{hint}</span>}
      </label>
      {children}
    </div>
  );
}

export default function AiFdePage() {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [errField, setErrField] = useState<'' | 'name' | 'contact'>('');
  const [copied, setCopied] = useState(false);
  const [briefText, setBriefText] = useState('');

  const set = (k: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const v = e.target.value;
    setForm((p) => ({ ...p, [k]: v }));
    // 用户开始改这个字段就解除它的错误态，否则红框会一直挂着
    if (k === errField) { setErrField(''); setError(''); }
  };

  /**
   * 「选这档」「预约诊断」等按钮点了之后把预算区间填上，
   * 再交给 <a href="#fde-contact"> 原生滚动到表单。
   *
   * 这里不抢焦点 —— 表单第一个空字段是「称呼」，把焦点给下拉框会让人以为只需填预算，
   * 而且在手机上会直接弹出选择器、遮住刚滚下来的表单。
   */
  const pickTier = (t: string) => setForm((p) => ({ ...p, tier: t }));

  /**
   * 需求单：表单之外的第二条线索路径。
   * 后端 /api/fde/leads 挂了、或者访客不想留联系方式时，仍能带走一份结构化需求。
   * 只拼已填字段，不编内容；读不到剪贴板就把文本摊开让人手动复制。
   */
  const buildBrief = () => {
    const TIER_LABEL: Record<string, string> = {
      diagnose: '先做 ¥1,980 诊断', l1: 'L1 · 1 万档', l2: 'L2 · 2 万档', l3: 'L3 · 3.8 万以上',
    };
    const TEAM_LABEL: Record<string, string> = {
      '1-5': '1–5 人', '5-15': '5–15 人', '15+': '15 人以上 / 多业务线',
    };
    return [
      '【FDE 需求单 · SkillDepot】',
      `公司 / 店铺：${form.company || '待补'}`,
      `称呼：${form.name || '待补'}`,
      `联系方式：${form.contact || '待补'}`,
      `团队规模：${TEAM_LABEL[form.teamSize] || '待补'}`,
      `预算区间：${TIER_LABEL[form.tier] || '待补'}`,
      `现在最卡的一件事：${form.pain || '待补'}`,
      '',
      '下一步：15 分钟电话初筛 → 3 小时现场诊断（¥1,980，签约任一档年包全额抵扣）',
    ].join('\n');
  };

  const copyBrief = async () => {
    const text = buildBrief();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setBriefText('');
      window.setTimeout(() => setCopied(false), 4000);
    } catch {
      // 非安全上下文 / 无痕模式：摊开文本手动复制，别让线索卡在按钮上
      setBriefText(text);
      setCopied(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setErrField('');
    if (!form.name.trim()) { setErrField('name'); return setError('请填写称呼'); }
    if (!form.contact.trim()) { setErrField('contact'); return setError('请填写微信或手机号'); }

    setSending(true);
    try {
      let token: string | null = null;
      try { token = localStorage.getItem('token'); } catch { /* 无痕模式 */ }

      const res = await fetch('/api/fde/leads', {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          name: form.name,
          contact: form.contact,
          company: form.company,
          teamSize: form.teamSize,
          tier: form.tier || 'unknown',
          painPoints: form.pain,
          source: 'ai-fde',
        }),
      });

      if (!res.ok) {
        // 400 是后端字段校验（称呼/联系方式），把后端文案直接给用户看。
        // Nest 的 message 可能是字符串也可能是数组，统一归一化，别把 [object Object] 甩给用户。
        const body = await res.json().catch(() => null);
        const m = body?.message;
        const text = Array.isArray(m) ? m.join('；') : typeof m === 'string' ? m : '';
        throw new Error(text || '提交失败，请稍后重试或直接加微信');
      }
      setDone(true);
      setForm(EMPTY_FORM);
    } catch (err: any) {
      setError(err?.message || '网络异常，请稍后重试');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="bg-white">
      {/* ═══════════ S1 HERO ═══════════ */}
      <section className="relative overflow-hidden bg-gradient-to-b from-brand-50 to-white px-4 md:px-6 pt-12 md:pt-14 pb-10 md:pb-12">
        <div className="absolute -top-24 right-0 w-[420px] h-[420px] rounded-full bg-brand-200/40 blur-3xl pointer-events-none" />
        <div className="absolute -top-10 left-1/3 w-[300px] h-[300px] rounded-full bg-accent-200/30 blur-3xl pointer-events-none" />

        <div className="relative max-w-[1080px] mx-auto">
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            <span className={`${CHIP} bg-brand-100 text-brand-700`}>Accio Work 四堂课 · 学员工具卡</span>
            <span className="text-xs text-neutral-500">14 年国际站操盘 · 只做能验收的交付</span>
          </div>

          <h1 className="text-[30px] md:text-[44px] font-bold leading-[1.15] tracking-tight max-w-[780px]">
            把 AI 变成你外贸团队里
            <br className="hidden md:block" />
            <span className="bg-gradient-to-r from-brand-600 to-accent-500 bg-clip-text text-transparent">真正干活的那个人</span>
          </h1>
          <p className="text-sm md:text-[15px] text-neutral-600 mt-4 max-w-[640px] leading-relaxed">
            课上先跟着填第一张卡——企业知识库、产品资料、报价与物流规则，8 张表填完就是你自己的。
            <br className="hidden md:block" />
            真到自己跑不动那一步，下半页有工程师进场替你搭。
          </p>

          <div className="grid md:grid-cols-2 gap-4 mt-8 md:mt-9">
            {/* 左：免费 */}
            <div className="rounded-2xl bg-white border border-accent-200 p-5 md:p-6 shadow-sm hover:shadow-md transition-shadow flex flex-col">
              <div className="flex items-center justify-between mb-3 gap-2">
                <span className={`${CHIP} bg-accent-50 text-accent-700 border border-accent-200`}>FREE · 自己动手</span>
                <span className="text-[11px] text-neutral-400 shrink-0">4 堂课 · 附工具卡</span>
              </div>
              <h2 className="text-[19px] font-bold">AI 学员工具卡</h2>
              <p className="text-[13px] text-neutral-600 mt-2 leading-relaxed flex-1">
                四堂课打通 AI 基建、获客、转化、经营复盘。每堂课配一张能直接填的在线工具卡——填完就是你自己企业的知识库和 SOP。
              </p>
              <div className="flex items-center gap-2.5 mt-4 text-xs text-neutral-500 flex-wrap">
                <span>4 堂课</span><span className="w-1 h-1 rounded-full bg-neutral-300" />
                <span>边填边存 · 存本机</span><span className="w-1 h-1 rounded-full bg-neutral-300" />
                <span>登录免费</span>
              </div>
              <Link
                href="/ai-fde/course/1"
                className="mt-5 w-full h-11 rounded-xl bg-accent-600 text-white text-sm font-semibold hover:bg-accent-700 transition-colors flex items-center justify-center"
              >
                从第一堂 AI 基建开始
              </Link>
            </div>

            {/* 右：付费 */}
            <div className="relative rounded-2xl bg-gradient-to-br from-brand-700 via-brand-600 to-brand-800 p-5 md:p-6 shadow-lg overflow-hidden flex flex-col">
              <div className="absolute -right-8 -top-8 w-32 h-32 rounded-full bg-white/10 pointer-events-none" />
              <div className="relative flex items-center justify-between mb-3 gap-2">
                <span className={`${CHIP} bg-white/15 text-white/90 border border-white/25`}>PAID · 我只要结果</span>
                <span className="text-[11px] text-white/60 shrink-0">每月只接 3 家</span>
              </div>
              <h2 className="relative text-[19px] font-bold text-white">FDE 派驻交付</h2>
              <p className="text-[13px] text-white/75 mt-2 leading-relaxed flex-1">
                从诊断到 Agent 上线，工程师进驻你的业务里干活。交付的不是课程，是能跑的工作流、能看的看板，和一套团队接得住的 SOP。
              </p>
              <div className="relative flex items-center gap-2.5 mt-4 text-xs text-white/70 flex-wrap">
                <span>诊断 ¥1,980</span><span className="w-1 h-1 rounded-full bg-white/40" />
                <span>签约全额抵扣</span><span className="w-1 h-1 rounded-full bg-white/40" />
                <span>10 天–12 周</span>
              </div>
              <a
                href="#fde-contact"
                onClick={() => pickTier('diagnose')}
                className="relative mt-5 w-full h-11 rounded-xl bg-white text-brand-700 text-sm font-bold hover:bg-brand-50 transition-colors flex items-center justify-center"
              >
                预约 3 小时现场诊断
              </a>
              <div className="relative text-center text-[11px] text-white/50 mt-2">不签约也把产出物留给你</div>
            </div>
          </div>

          {/* 首屏数字条：数字全部来自本页已上线课程 / 已交付案例 / 已写明的服务口径，可逐条核对 */}
          <div className="mt-6 grid grid-cols-2 md:grid-cols-4 gap-2.5">
            {[
              ['4 / 4', '堂课与工具卡已上线'],
              ['3 条', '已交付案例 · 按行业脱敏'],
              ['10 天–12 周', '按档位的交付周期'],
              ['50 / 30 / 20', '按里程碑付款'],
            ].map(([v, l]) => (
              <div key={l} className="rounded-xl bg-white/75 border border-brand-100 px-3.5 py-3">
                <div className="text-[19px] md:text-[21px] font-bold text-brand-700 leading-none">{v}</div>
                <div className="text-[11px] text-neutral-500 mt-1.5 leading-snug">{l}</div>
              </div>
            ))}
          </div>
          <div className="mt-3 flex items-center gap-2 text-[11.5px] text-neutral-500 flex-wrap">
            <span className="text-neutral-700 font-medium">已交付案例里的一个前后对比：</span>
            <span className="text-brand-700 font-semibold">服务大客户 3 → 10+ 家</span>
            <a href="#fde-cases" className="text-brand-700 border-b border-brand-300">看三条案例 →</a>
          </div>

          <div className="mt-5 flex items-center gap-2 text-xs text-neutral-500 flex-wrap">
            <span>课上先把卡填了，免费的。</span>
            <a href="#compare" className="text-brand-700 font-medium border-b border-brand-300">真要人替你搭，再看这两条路的差别 →</a>
          </div>
        </div>
      </section>

      {/* ═══════════ S1.5 痛点区：先让客户自检「说的是不是我」，再谈免费/付费 ═══════════ */}
      <section id="problems" className="px-4 md:px-6 py-12 md:py-14 bg-neutral-50 border-t border-neutral-100 scroll-mt-20">
        <div className="max-w-[1080px] mx-auto">
          <div className="flex items-center gap-2 mb-2">
            <span className="w-5 h-5 rounded bg-brand-100 text-brand-700 text-[10px] font-bold flex items-center justify-center">01</span>
            <span className="text-[11px] font-bold tracking-wider text-brand-700">能解决什么</span>
          </div>
          <h2 className="text-2xl md:text-[28px] font-bold tracking-tight">这些事，正在拖慢你的效率和增长</h2>
          <p className="text-sm text-neutral-600 mt-2 max-w-[700px] leading-relaxed">
            不同的生意卡在不同的地方。下面是国际站卖家找我们最多的三类问题——每一条都对应一张已经上线的工具卡，或一次能验收的派驻交付。
          </p>
          <div className="grid md:grid-cols-3 gap-4 mt-7">
            {PAINS.map((g) => (
              <div key={g.group} className="rounded-2xl bg-white border border-neutral-200 p-5 flex flex-col">
                <div className="text-[15px] font-bold">{g.group}</div>
                <div className="text-[11.5px] text-neutral-500 mt-1">{g.desc}</div>
                <div className="mt-4 space-y-3 flex-1">
                  {g.items.map(([q, a]) => (
                    <div key={q} className="border-l-2 border-brand-200 pl-3">
                      <div className="text-[12.5px] font-semibold text-neutral-800 leading-snug">{q}</div>
                      <div className="text-[11.5px] text-neutral-500 mt-1 leading-relaxed">{a}</div>
                    </div>
                  ))}
                </div>
                <Link
                  href={`/ai-fde/course/${g.course}`}
                  className="mt-4 h-9 rounded-lg bg-brand-50 text-brand-700 text-[12px] font-semibold hover:bg-brand-100 flex items-center justify-center"
                >
                  打开第 {g.course} 堂工具卡 →
                </Link>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ═══════════ S2 四堂课 ═══════════ */}
      <section className="px-4 md:px-6 py-12 md:py-14 bg-white border-t border-neutral-100">
        <div className="max-w-[1080px] mx-auto">
          <div className="flex items-end justify-between flex-wrap gap-4 mb-8">
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="w-5 h-5 rounded bg-accent-100 text-accent-700 text-[10px] font-bold flex items-center justify-center">S2</span>
                <span className="text-[11px] font-bold tracking-wider text-accent-700">免费 · 登录即可学</span>
              </div>
              <h2 className="text-2xl md:text-[28px] font-bold tracking-tight">AI 学员工具卡</h2>
              <p className="text-sm text-neutral-600 mt-2 max-w-[620px] leading-relaxed">
                每堂课一个主题、一张在线工具卡。卡里填的东西会存下来，第四堂填完，你的企业知识库、获客清单、转化话术、经营诊断就都有了。
              </p>
            </div>
            <div className="rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-3 min-w-[190px]">
              <div className="flex items-center justify-between text-[11px] text-neutral-500 mb-1.5">
                <span>已上线课程</span><span className="font-semibold text-neutral-800">4 / 4</span>
              </div>
              <div className="h-1.5 rounded-full bg-neutral-200 overflow-hidden">
                <div className="h-full w-full bg-accent-500 rounded-full" />
              </div>
              <div className="text-[11px] text-brand-700 mt-2 font-medium">四堂课全部上线 · 登录即可开始</div>
            </div>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {COURSES.map((c) => (
              <div
                key={c.no}
                className={`relative rounded-2xl p-5 flex flex-col transition-all ${
                  c.live
                    ? 'border-2 border-accent-300 bg-white hover:shadow-md'
                    : 'border border-neutral-200 bg-white'
                }`}
              >
                {c.live && (
                  <div className={`absolute -top-2.5 left-4 ${CHIP} bg-accent-600 text-white`}>工具卡已上线</div>
                )}
                <div className="flex items-start justify-between mb-3 mt-1">
                  <span className={`text-2xl font-bold leading-none ${c.live ? 'text-accent-200' : 'text-neutral-200'}`}>{c.no}</span>
                  <span className={`${CHIP} ${c.live ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-neutral-100 text-neutral-500'}`}>
                    {c.live ? '可开始' : '内容准备中'}
                  </span>
                </div>
                <div className="text-[10px] font-bold text-accent-700 tracking-wider mb-1">{c.label}</div>
                <h3 className="text-[15px] font-bold leading-snug">{c.title}</h3>
                <div className="mt-2.5 flex flex-wrap gap-1">
                  {c.items.map((i) => (
                    <span key={i} className={`${CHIP} bg-neutral-100 text-neutral-600`}>{i}</span>
                  ))}
                </div>
                <div className="mt-3 pt-3 border-t border-dashed border-neutral-200 flex-1">
                  <div className="text-[11px] text-neutral-500">
                    产出 · <span className="text-neutral-800 font-medium">{c.output}</span>
                  </div>
                </div>
                {c.live ? (
                  <Link
                    href={`/ai-fde/course/${Number(c.no)}`}
                    className="mt-3 h-9 rounded-lg bg-accent-600 text-white text-[12.5px] font-semibold hover:bg-accent-700 flex items-center justify-center"
                  >
                    打开工具卡 →
                  </Link>
                ) : (
                  <a
                    href="#fde-contact"
                    onClick={() =>
                      setForm((p) => ({ ...p, pain: p.pain || `【开课提醒】第 ${c.no === '02' ? '二' : c.no === '03' ? '三' : '四'}堂开课时通知我` }))
                    }
                    className="mt-3 h-9 rounded-lg border border-neutral-200 text-neutral-500 text-[12.5px] font-medium hover:border-accent-300 hover:text-accent-700 flex items-center justify-center"
                  >
                    开课提醒我
                  </a>
                )}
              </div>
            ))}
          </div>

          {/* 卡住的付费出口：全页转化率最高的位置 */}
          <div className="mt-6 rounded-2xl border border-brand-200 bg-gradient-to-r from-brand-50 to-accent-50/60 px-5 md:px-6 py-5 flex items-center justify-between flex-wrap gap-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-white border border-brand-200 flex items-center justify-center text-brand-600 text-lg shrink-0">?</div>
              <div>
                <div className="text-sm font-bold">四堂课都学完，数据还是没起来？</div>
                <div className="text-[12.5px] text-neutral-600 mt-1">
                  多半不是工具问题——是场景选错了，或者没人天天跑。让工程师看一眼你的店，3 小时能说清卡在哪。
                </div>
              </div>
            </div>
            <a
              href="#fde-contact"
              onClick={() => pickTier('diagnose')}
              className="shrink-0 h-10 px-5 rounded-xl bg-brand-600 text-white text-[13px] font-semibold hover:bg-brand-700 flex items-center"
            >
              预约诊断 →
            </a>
          </div>
        </div>
      </section>

      {/* ═══════════ S3 FDE ═══════════ */}
      <section className="bg-gradient-to-b from-brand-900 via-brand-900 to-neutral-900 px-4 md:px-6 py-14 md:py-16 text-white">
        <div className="max-w-[1080px] mx-auto">
          <div className="flex items-center gap-2 mb-3">
            <span className="w-5 h-5 rounded bg-white/15 text-white text-[10px] font-bold flex items-center justify-center">S3</span>
            <span className="text-[11px] font-bold tracking-wider text-brand-200">付费 · 派驻交付</span>
          </div>
          <h2 className="text-2xl md:text-[30px] font-bold tracking-tight">FDE 派驻服务</h2>
          <p className="text-sm text-white/70 mt-3 max-w-[680px] leading-relaxed">
            <b className="text-white">FDE = Forward Deployed Engineer</b>，前置部署工程师——进驻你的业务里、对交付结果负责的人。
            卖的不是账号、不是课程、也不是代运营，是<b className="text-white">能跑起来的 AI 工作流和增长结果</b>。
          </p>

          {/* FDE 怎么干：先讲方法，再讲不接什么单 */}
          <div className="mt-9">
            <h3 className="text-base font-bold mb-4">不只给你一个 AI 工具，而是派人把 AI 做进你的业务</h3>
            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {FDE_STEPS.map(([t, d], i) => (
                <div key={t} className="rounded-xl bg-white/[0.06] border border-white/10 px-4 py-4">
                  <div className="text-[11px] font-bold text-accent-300 mb-2">0{i + 1}</div>
                  <div className="text-[13.5px] font-bold">{t}</div>
                  <div className="text-[11.5px] text-white/55 mt-1.5 leading-relaxed">{d}</div>
                </div>
              ))}
            </div>
          </div>

          {/* 谁来交付这单：回答老板「这单谁来做、会不会转包」，放在四步法之后、不接的单之前 */}
          <div id="fde-team" className="mt-9 scroll-mt-24">
            <h3 className="text-base font-bold mb-1">谁来交付这单</h3>
            <p className="text-xs text-white/50 mb-4">不是销售接单再转包：诊断、方案、验收由操盘手和工程师自己走。</p>
            <div className="grid sm:grid-cols-3 gap-3">
              {DELIVERERS.map((p) => (
                <div key={p.name} className="rounded-xl bg-white/[0.06] border border-white/10 px-4 py-4">
                  <div className="flex items-center gap-2.5 mb-3">
                    <span className="w-9 h-9 rounded-full bg-accent-500/15 border border-accent-500/30 text-accent-300 text-[14px] font-bold flex items-center justify-center shrink-0">
                      {p.name.slice(0, 1)}
                    </span>
                    <div className="min-w-0">
                      <div className="text-[14.5px] font-bold leading-tight">{p.name}</div>
                      <div className="text-[11px] text-accent-300 mt-1">{p.role}</div>
                    </div>
                  </div>
                  <ul className="space-y-1.5">
                    {p.points.map((x) => (
                      <li key={x} className="text-[11.5px] text-white/60 leading-relaxed flex gap-1.5">
                        <span className="text-white/30 shrink-0">·</span>
                        <span>{x}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              <div className="rounded-xl bg-white/[0.03] border border-dashed border-white/15 px-4 py-4">
                <div className="flex items-center gap-2.5 mb-3">
                  <span className="w-9 h-9 rounded-full bg-white/10 border border-white/15 text-white/70 text-[13px] font-bold flex items-center justify-center shrink-0">
                    诺
                  </span>
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-bold leading-tight">不转包</div>
                    <div className="text-[11px] text-white/45 mt-1">交付承诺</div>
                  </div>
                </div>
                <ul className="space-y-1.5">
                  {['系统、Agent、定时任务由我们自己写，不外包不转包', '知识库、SOP、智能体留在你企业空间，不在我们电脑上', '每月只接 3 家，人不够就不接'].map((x) => (
                    <li key={x} className="text-[11.5px] text-white/60 leading-relaxed flex gap-1.5">
                      <span className="text-white/30 shrink-0">·</span>
                      <span>{x}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>

          {/* 我们不接这样的单 */}
          <div className="mt-8 grid sm:grid-cols-3 gap-3 max-w-[880px]">
            {['只想买个账号，不投入团队和流程的', '还没形成稳定产品、报价与交付能力的', '不想改经营方式，只要业绩承诺的'].map((x) => (
              <div key={x} className="rounded-xl bg-white/[0.06] border border-white/10 px-4 py-3.5">
                <div className="text-[11px] text-white/40 mb-1">我们不接</div>
                <div className="text-[12.5px] font-medium leading-snug">{x}</div>
              </div>
            ))}
          </div>
          <p className="text-xs text-white/40 mt-3">选择服务对象，本身就是我们对交付质量的承诺。</p>

          {/* 做过什么（红框位置：先讲我们接什么，再给结果证据） */}
          <div id="fde-cases" className="mt-10 scroll-mt-24">
            <div className="flex items-end justify-between gap-3 flex-wrap mb-4">
              <div>
                <h3 className="text-base font-bold">做过什么</h3>
                <p className="text-[12px] text-white/50 mt-1">三条已交付案例：卡在哪、我们做了什么、最后变成什么样。结果只写案例里能核对的数字。</p>
              </div>
              <span className="text-[11px] text-white/40">按行业脱敏呈现</span>
            </div>
            <div className="grid md:grid-cols-3 gap-4">
              {CASES.map((c) => (
                <div key={c.tag} className="rounded-xl bg-white/[0.06] border border-white/10 p-5 flex flex-col">
                  <div className="text-[11px] text-accent-300 font-medium">{c.tag}</div>
                  <div className="text-[14.5px] font-semibold leading-relaxed mt-1.5">{c.headline}</div>
                  <div className="mt-3 rounded-lg bg-white/[0.07] border border-white/10 px-3 py-2.5">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span className="text-[22px] font-bold leading-none text-accent-300">{c.kpi.value}</span>
                      <span className="text-[11px] text-white/60">{c.kpi.label}</span>
                    </div>
                    <div className="text-[11px] text-white/45 mt-1.5 leading-snug">{c.kpi.note}</div>
                  </div>
                  <dl className="mt-3 space-y-2.5 flex-1">
                    {c.rows.map(([k, v]) => (
                      <div key={k}>
                        <dt className="text-[11px] font-semibold tracking-wide text-white/55">{k}</dt>
                        <dd className="text-[12px] text-white/70 leading-relaxed mt-0.5">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="mt-3.5 pt-3 border-t border-white/10 text-[11px] text-white/50">{c.meta}</div>
                </div>
              ))}
            </div>
          </div>

          {/* 门票：诊断 */}
          <div className="mt-12 rounded-2xl bg-gradient-to-r from-accent-500/15 to-brand-500/10 border border-accent-400/40 p-5 md:p-6 relative overflow-hidden">
            <div className="absolute right-0 top-0 bottom-0 w-1/3 bg-gradient-to-l from-accent-400/10 to-transparent pointer-events-none" />
            <div className="relative flex flex-col md:flex-row md:items-center gap-6">
              <div className="flex-1">
                <div className={`${CHIP} bg-accent-400 text-neutral-900 mb-2`}>第一步 · 所有人都从这开始</div>
                <h3 className="text-xl font-bold">FDE 现场诊断 · 3–4 小时</h3>
                <p className="text-[13px] text-white/70 mt-2 leading-relaxed max-w-[560px]">
                  一个工程师坐在你公司里，带一个业务负责人和一个执行人，当场把 1 个智能体 + 3 项 Skill 配出来跑通。
                  结束时你拿到：哪三个场景先做、每个场景交付什么、怎么验收、多久上线。
                </p>
                <div className="flex items-center gap-4 mt-4 text-xs text-white/60 flex-wrap">
                  <span className="flex items-center gap-1.5"><span className="text-accent-400">✓</span>签约后诊断费<b className="text-white"> 100% 抵扣</b></span>
                  <span className="flex items-center gap-1.5"><span className="text-accent-400">✓</span>不签约，产出物归你</span>
                </div>
              </div>
              <div className="shrink-0 text-center md:text-right">
                <div className="flex items-baseline gap-2 md:justify-end">
                  <span className="text-[32px] font-bold">¥1,980</span>
                  <span className="text-[13px] text-white/40 line-through">¥2,820</span>
                </div>
                <div className="text-[11px] text-white/45 mt-1">补贴价 · 4 个前提条件</div>
                <a
                  href="#fde-contact"
                  onClick={() => pickTier('diagnose')}
                  className="mt-3 h-11 px-6 rounded-xl bg-accent-400 text-neutral-900 text-[13.5px] font-bold hover:bg-accent-300 inline-flex items-center"
                >
                  预约诊断
                </a>
              </div>
            </div>
          </div>

          {/* 三档 */}
          <div className="mt-10">
            <div className="flex items-end justify-between flex-wrap gap-3 mb-5">
              <div>
                <h3 className="text-lg font-bold">三档年包 · 把同一套方法装进不同规模的团队</h3>
                <p className="text-[12.5px] text-white/50 mt-1.5">每一行都是能在验收单上打勾的东西。单点累加价 = 按价目表逐项购买的总价。</p>
              </div>
              <div className="text-[11px] text-white/40">不含 AWB 官方授权年费与差旅</div>
            </div>

            <div className="grid md:grid-cols-3 gap-4">
              {/* L1 */}
              <div className="rounded-2xl bg-white/[0.07] border border-white/10 p-5 md:p-6 flex flex-col">
                <div className="text-[11px] font-bold tracking-wider text-white/50">L1 · 快配 · 1–5 人</div>
                <h4 className="text-lg font-bold mt-2">先把一个场景跑通</h4>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-3xl font-bold">¥10,800</span>
                  <span className="text-xs text-white/50">/ 年</span>
                </div>
                <div className="mt-1.5 text-[11px] text-white/40">单点累加 ¥21,200 · <span className="text-accent-400 font-semibold">约 5 折</span></div>
                <ul className="mt-4 space-y-2 text-[12.5px] text-white/75 flex-1">
                  {[
                    <>上门装调验 <b className="text-white">3 次</b>（装 / 调 / 验分段做）</>,
                    <>共创工作坊 1 次 · 半天现场出成果</>,
                    <>方案设计 1 份：场景清单 + 流程图</>,
                    <>1v1 专项培训 1 次 + 线下沙龙 2 场</>,
                    <>阶段复盘 2 次 + 专属服务群 1 年</>,
                  ].map((li, i) => (
                    <li key={i} className="flex gap-2"><span className="text-accent-400 shrink-0">✓</span><span>{li}</span></li>
                  ))}
                </ul>
                <div className="mt-3 pt-3 border-t border-white/10 text-[11px] text-white/45">交付 10–15 天 · 验收 4 个场景跑通 + 定时任务</div>
                <a href="#fde-contact" onClick={() => pickTier('l1')} className="mt-4 h-10 rounded-xl border border-white/25 text-[13px] font-semibold hover:bg-white/10 flex items-center justify-center">选这档</a>
              </div>

              {/* L2 推荐 */}
              <div className="relative rounded-2xl bg-white p-5 md:p-6 text-neutral-900 shadow-2xl flex flex-col ring-2 ring-accent-400">
                <div className={`absolute -top-3 left-1/2 -translate-x-1/2 ${CHIP} bg-accent-400 text-neutral-900 whitespace-nowrap px-3 py-1`}>主力推荐 · 5–15 人</div>
                <div className="text-[11px] font-bold tracking-wider text-brand-600">L2 · 标准</div>
                <h4 className="text-lg font-bold mt-2">把销冠打法复制给全团队</h4>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-3xl font-bold">¥21,800</span>
                  <span className="text-xs text-neutral-500">/ 年</span>
                </div>
                <div className="mt-1.5 text-[11px] text-neutral-500">单点累加 <span className="line-through">¥53,600</span> · <span className="text-brand-600 font-semibold">约 4 折</span></div>
                <ul className="mt-4 space-y-2 text-[12.5px] text-neutral-700 flex-1">
                  {[
                    <>上门装调验 <b className="text-neutral-900">6 次</b>（按月排期，一次进场解决一批人）</>,
                    <>共创工作坊 4 次 + 方案设计 4 份</>,
                    <>三方系统对接 1 个（CRM 或 ERP，只读优先）</>,
                    <>1v1 专项培训 3 次（按岗位分开讲）</>,
                    <>线下沙龙 4 场 + 月度经营看板 + 复盘 4 次</>,
                  ].map((li, i) => (
                    <li key={i} className="flex gap-2"><span className="text-brand-600 shrink-0">✓</span><span>{li}</span></li>
                  ))}
                </ul>
                <div className="mt-3 pt-3 border-t border-neutral-200 text-[11px] text-neutral-500">交付 18–25 天 · 验收 3 个场景定时运行 + 4 份方案逐项确认</div>
                <a href="#fde-contact" onClick={() => pickTier('l2')} className="mt-4 h-10 rounded-xl bg-brand-600 text-white text-[13px] font-bold hover:bg-brand-700 flex items-center justify-center">选这档</a>
              </div>

              {/* L3 */}
              <div className="rounded-2xl bg-white/[0.07] border border-white/10 p-5 md:p-6 flex flex-col">
                <div className="text-[11px] font-bold tracking-wider text-white/50">L3 · 定制 · 集团 / 多业务线</div>
                <h4 className="text-lg font-bold mt-2">可解释的区间价，不是面议</h4>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="text-[26px] font-bold">¥38,000 起</span>
                </div>
                <div className="mt-1.5 text-[11px] text-white/40">52k / 78k / 120k 四档区间</div>
                <ul className="mt-4 space-y-2 text-[12.5px] text-white/75 flex-1">
                  {[
                    '单场景 ¥38,000 起 · 单一入口、低复杂度规则',
                    '单场景增强 ¥52,000 起 · 含知识库沉淀与回测',
                    '多系统协同 ¥78,000 起 · 含权限治理与 UAT',
                    '集团方案 ¥120,000 起 · 含系统互联 + 驻场运维',
                  ].map((li) => (
                    <li key={li} className="flex gap-2"><span className="text-accent-400 shrink-0">✓</span><span>{li}</span></li>
                  ))}
                </ul>
                <div className="mt-3 pt-3 border-t border-white/10 text-[11px] text-white/45">交付 6–12 周 · 验收 按项目章程逐项</div>
                <a href="#fde-contact" onClick={() => pickTier('l3')} className="mt-4 h-10 rounded-xl border border-white/25 text-[13px] font-semibold hover:bg-white/10 flex items-center justify-center">先聊需求</a>
              </div>
            </div>

            {/* 单点价目 */}
            <div className="mt-4 rounded-xl bg-white/[0.04] border border-white/10 px-5 py-4">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="text-xs text-white/60">每一项也都能单独买、单独验收：</div>
                <div className="text-[11px] text-white/35">单次采购满 5 项 9 折 · 加急 +20% · 差旅实报</div>
              </div>
              <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-2 mt-3 text-[11.5px] text-white/55">
                {PRICE_ITEMS.map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2"><span>{k}</span><span className="text-white/80 shrink-0">{v}</span></div>
                ))}
              </div>
            </div>
          </div>

          {/* 交付机制 */}
          <div className="mt-14">
            <h3 className="text-base font-bold mb-1">交付机制 · 五个阶段，每个阶段都有确认</h3>
            <p className="text-[12.5px] text-white/50 mb-5">周期按场景数量、资料质量与配合度确认；范围变化走变更确认。</p>
            <div className="overflow-x-auto">
              <table className="w-full text-[11.5px] min-w-[720px]">
                <thead className="text-white/40 border-b border-white/10">
                  <tr>
                    <th className="text-left py-2.5 pr-4 font-medium w-[12%]">阶段</th>
                    <th className="text-left py-2.5 pr-4 font-medium w-[30%]">我们交付</th>
                    <th className="text-left py-2.5 pr-4 font-medium w-[30%]">你参与</th>
                    <th className="text-left py-2.5 font-medium w-[18%]">阶段确认</th>
                  </tr>
                </thead>
                <tbody className="text-white/70 divide-y divide-white/[0.07]">
                  {STAGES.map(([s, a, b, c]) => (
                    <tr key={s}>
                      <td className="py-3 pr-4 font-semibold text-white">{s}</td>
                      <td className="py-3 pr-4">{a}</td>
                      <td className="py-3 pr-4">{b}</td>
                      <td className="py-3"><span className={`${CHIP} bg-accent-400/20 text-accent-300`}>{c}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* 付款节奏：写在这里是因为它比任何一句承诺都硬 */}
            <div className="mt-5 rounded-xl border border-accent-400/30 bg-accent-400/[0.07] px-5 py-4">
              <div className="flex items-center justify-between flex-wrap gap-3">
                <div className="text-[12.5px] text-white/70">
                  <b className="text-white">付款按里程碑走</b>，验收单打不了勾就不结下一笔。
                </div>
                <div className="flex items-center gap-2 text-[11.5px] flex-wrap">
                  {['签约 50%', '测试完 30%', '正式运行 20%'].map((m, i) => (
                    <span key={m} className="flex items-center gap-2">
                      {i > 0 && <span className="text-white/25">→</span>}
                      <span className="px-2 py-1 rounded bg-white/10 text-white/75">{m}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <p className="text-[11.5px] text-white/40 mt-3">
              交付完成后，知识库、Skill、SOP、报表与方法留在你的企业空间——不在我们电脑上。
            </p>
          </div>

          {/* FAQ */}
          <div className="mt-14 grid md:grid-cols-2 gap-x-8 gap-y-5">
            <div>
              <h3 className="text-base font-bold mb-4">常见问题</h3>
              <div className="space-y-4">
                {FAQS.slice(0, 2).map((f) => (
                  <div key={f.q}>
                    <div className="text-[13px] font-semibold">{f.q}</div>
                    <div className="text-xs text-white/55 mt-1 leading-relaxed">{f.a}</div>
                    {f.milestones && (
                      <div className="mt-2 flex items-center gap-1.5 text-[11px] flex-wrap">
                        {f.milestones.map((m, i) => (
                          <span key={m} className="flex items-center gap-1.5">
                            {i > 0 && <span className="text-white/25">→</span>}
                            <span className="px-1.5 py-0.5 rounded bg-white/10 text-white/70">{m}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
            <div className="md:pt-9 space-y-4">
              {FAQS.slice(2).map((f) => (
                <div key={f.q}>
                  <div className="text-[13px] font-semibold">{f.q}</div>
                  <div className="text-xs text-white/55 mt-1 leading-relaxed">{f.a}</div>
                </div>
              ))}
            </div>
          </div>

          {/* 表单 */}
          <div id="fde-contact" className="mt-14 rounded-2xl bg-white p-6 md:p-7 text-neutral-900 scroll-mt-24">
            <div className="grid md:grid-cols-[1fr_1.1fr] gap-8 items-start">
              <div>
                <h3 className="text-[22px] font-bold tracking-tight">先聊，不收费</h3>
                <p className="text-[13px] text-neutral-600 mt-2 leading-relaxed">
                  提交后我们会先给一个 15 分钟电话初筛：你的规模、卡点、预算，够不够得上诊断的门槛。
                  <br />
                  够，就约 3 小时现场；不够，我们直接说，并告诉你先补什么。
                </p>
                <div className="mt-5 space-y-2 text-[12.5px] text-neutral-600">
                  <div className="flex items-center gap-2"><span className="w-1.5 h-1.5 rounded-full bg-accent-500" />每月只接 3 家诊断</div>
                  <div className="flex items-center gap-2"><span className="w-1.5 h-1.5 rounded-full bg-accent-500" />工作日 24 小时内回复</div>
                  <div className="flex items-center gap-2"><span className="w-1.5 h-1.5 rounded-full bg-accent-500" />诊断需业务负责人到场，否则改期</div>
                </div>
              </div>

              {done ? (
                <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-6 text-center">
                  <div className="text-[15px] font-bold text-emerald-800">收到，我们工作日 24 小时内联系你</div>
                  <p className="text-[12.5px] text-emerald-700 mt-2 leading-relaxed">
                    会先给一个 15 分钟电话初筛。如果这周名额满了，我们会直接说，不占你时间。
                  </p>
                  <button
                    onClick={() => { setDone(false); setForm(EMPTY_FORM); setError(''); setErrField(''); }}
                    className="mt-4 text-[12.5px] font-medium text-emerald-800 underline"
                  >
                    再提交一份
                  </button>
                </div>
              ) : (
                <form onSubmit={submit} className="grid sm:grid-cols-2 gap-3" noValidate>
                  <Field id="fde-in-name" label="称呼" required>
                    <input
                      id="fde-in-name"
                      value={form.name}
                      onChange={set('name')}
                      maxLength={100}
                      autoComplete="name"
                      aria-required="true"
                      aria-invalid={errField === 'name' || undefined}
                      aria-describedby={errField === 'name' ? 'fde-form-error' : undefined}
                      className={`h-10 rounded-lg border px-3 text-[13px] bg-neutral-50 focus:outline-none ${errField === 'name' ? 'border-red-400 focus:border-red-500' : 'border-neutral-200 focus:border-brand-400'}`}
                      placeholder="王经理"
                    />
                  </Field>
                  <Field id="fde-in-contact" label="联系方式" required>
                    <input
                      id="fde-in-contact"
                      value={form.contact}
                      onChange={set('contact')}
                      maxLength={200}
                      autoComplete="tel"
                      inputMode="text"
                      aria-required="true"
                      aria-invalid={errField === 'contact' || undefined}
                      aria-describedby={errField === 'contact' ? 'fde-form-error' : undefined}
                      className={`h-10 rounded-lg border px-3 text-[13px] bg-neutral-50 focus:outline-none ${errField === 'contact' ? 'border-red-400 focus:border-red-500' : 'border-neutral-200 focus:border-brand-400'}`}
                      placeholder="微信号或手机号"
                    />
                  </Field>
                  <Field id="fde-in-company" label="公司 / 店铺" span>
                    <input
                      id="fde-in-company"
                      value={form.company}
                      onChange={set('company')}
                      maxLength={200}
                      autoComplete="organization"
                      className="h-10 rounded-lg border border-neutral-200 px-3 text-[13px] bg-neutral-50 focus:border-brand-400 focus:outline-none"
                      placeholder="公司名，或国际站 / 独立站链接"
                    />
                  </Field>
                  <Field id="fde-in-team" label="团队规模">
                    <select
                      id="fde-in-team"
                      value={form.teamSize}
                      onChange={set('teamSize')}
                      className="h-10 rounded-lg border border-neutral-200 px-3 text-[13px] bg-neutral-50 text-neutral-600 focus:border-brand-400 focus:outline-none"
                    >
                      <option value="">请选择</option>
                      <option value="1-5">1–5 人</option>
                      <option value="5-15">5–15 人</option>
                      <option value="15+">15 人以上 / 多业务线</option>
                    </select>
                  </Field>
                  <Field id="fde-in-tier" label="预算区间">
                    <select
                      id="fde-in-tier"
                      value={form.tier}
                      onChange={set('tier')}
                      className="h-10 rounded-lg border border-neutral-200 px-3 text-[13px] bg-neutral-50 text-neutral-600 focus:border-brand-400 focus:outline-none"
                    >
                      <option value="">请选择</option>
                      <option value="diagnose">先做 ¥1,980 诊断</option>
                      <option value="l1">L1 · 1 万档</option>
                      <option value="l2">L2 · 2 万档</option>
                      <option value="l3">L3 · 3.8 万以上</option>
                    </select>
                  </Field>
                  <Field id="fde-in-pain" label="现在最卡的一件事" span>
                    <textarea
                      id="fde-in-pain"
                      value={form.pain}
                      onChange={set('pain')}
                      maxLength={2000}
                      className="h-20 rounded-lg border border-neutral-200 px-3 py-2 text-[13px] bg-neutral-50 resize-none focus:border-brand-400 focus:outline-none"
                      placeholder="例如：RFQ 来得挺多，业务员回复慢又不会报价"
                    />
                  </Field>
                  {error && (
                    <div
                      id="fde-form-error"
                      role="alert"
                      aria-live="assertive"
                      className="sm:col-span-2 text-[12px] text-red-600"
                    >
                      {error}
                    </div>
                  )}
                  <div className="sm:col-span-2 grid sm:grid-cols-2 gap-2.5">
                    <button
                      type="submit"
                      disabled={sending}
                      className="h-11 rounded-xl bg-brand-600 text-white text-sm font-bold hover:bg-brand-700 disabled:opacity-60"
                    >
                      {sending ? '提交中…' : '提交预约'}
                    </button>
                    <button
                      type="button"
                      onClick={copyBrief}
                      className="h-11 rounded-xl border border-neutral-300 bg-white text-neutral-700 text-[13px] font-semibold hover:border-brand-300 hover:text-brand-700"
                    >
                      {copied ? '需求单已复制 ✓' : '复制需求单'}
                    </button>
                  </div>
                  {briefText && (
                    <div className="sm:col-span-2">
                      <div className="text-[11.5px] text-neutral-500 mb-1">剪贴板不可用，全选下面内容手动复制：</div>
                      <textarea
                        readOnly
                        value={briefText}
                        aria-label="FDE 需求单文本"
                        className="w-full h-32 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 text-[12px] leading-relaxed resize-none focus:outline-none"
                      />
                    </div>
                  )}
                  <div className="sm:col-span-2 text-[11px] text-neutral-400 text-center">
                    不想填表也可以复制需求单发给我们；提交即同意我们通过微信/电话联系你，不做他用
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ═══════════ S4 对照表 ═══════════ */}
      <section id="compare" className="px-4 md:px-6 py-12 md:py-14 bg-white scroll-mt-20">
        <div className="max-w-[900px] mx-auto">
          <div className="text-center mb-7">
            <h2 className="text-2xl font-bold tracking-tight">课上自己填，还是让我们进场？</h2>
            <p className="text-[13px] text-neutral-500 mt-2">先把四堂课的卡填完。填得动，这笔钱不用花。</p>
          </div>
          <div className="rounded-2xl border border-neutral-200 overflow-hidden">
            <div className="grid grid-cols-3 bg-neutral-50 border-b border-neutral-200 text-xs font-semibold text-neutral-500">
              <div className="px-3 md:px-5 py-3">&nbsp;</div>
              <div className="px-3 md:px-5 py-3 text-center border-l border-neutral-200">AI 学员工具卡</div>
              <div className="px-3 md:px-5 py-3 text-center border-l border-neutral-200 text-brand-700 bg-brand-50">FDE 派驻交付</div>
            </div>
            {COMPARE.map(([k, a, b], idx) => (
              <div key={k} className={`grid grid-cols-3 text-[12.5px] ${idx < COMPARE.length - 1 ? 'border-b border-neutral-100' : ''}`}>
                <div className="px-3 md:px-5 py-3.5 text-neutral-500">{k}</div>
                <div className="px-3 md:px-5 py-3.5 text-center border-l border-neutral-100">{a}</div>
                <div className="px-3 md:px-5 py-3.5 text-center border-l border-neutral-100 bg-brand-50/40">{b}</div>
              </div>
            ))}
          </div>
          <div className="text-center mt-6">
            <a
              href="#fde-contact"
              onClick={() => pickTier('diagnose')}
              className="inline-flex items-center h-11 px-6 rounded-xl bg-neutral-900 text-white text-[13.5px] font-semibold hover:bg-neutral-800"
            >
              直接约 3 小时诊断
            </a>
          </div>
        </div>
      </section>

      {/* 页脚 CTA */}
      <section className="px-4 md:px-6 py-10 bg-brand-50/60 border-t border-neutral-200 text-center">
        <div className="text-[15px] font-semibold">还在犹豫？先领第一张工具卡，免费。</div>
        <div className="text-[12.5px] text-neutral-500 mt-1.5">填完 AI 基建那 8 张表，你就知道自己的店该不该上 AI。</div>
        <div className="flex items-center justify-center gap-3 mt-4 flex-wrap">
          <Link href="/ai-fde/course/1" className="h-10 px-5 rounded-xl bg-accent-600 text-white text-[13px] font-semibold flex items-center hover:bg-accent-700">从第一堂开始</Link>
          <a href="#fde-contact" onClick={() => pickTier('diagnose')} className="h-10 px-5 rounded-xl border border-neutral-300 bg-white text-[13px] font-semibold flex items-center hover:border-brand-300 hover:text-brand-700">预约诊断</a>
        </div>
      </section>
    </div>
  );
}
