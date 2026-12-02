/**
 * /plugins 的 SEO / GEO 数据源。
 *
 * ⚠️ 与 ai-fde 的 data.ts 不同：plugins 页面的文案全部走 `t()`（locales/zh.ts），
 * 页面本身一行不改 —— 那是插件业务代码，属明确红线。所以这里的内容是**副本**，
 * 只供服务端 layout 生成结构化数据用。
 *
 * 副本就会有漂移风险。规矩：
 *  1. 本文件只放**已上线、已公开**的文案，不新写卖点、不编数字；
 *  2. 改 locales/zh.ts 里 plugins.page 的 qNq/qNa / ovNpM 时，必须同步改这里；
 *  3. .tmp/_plugins_seo_verify.cjs 会逐字比对两边，不一致直接报 FAIL —— 靠断言
 *     兜住漂移，而不是靠人记得。
 */

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || 'https://skills.rehomi.com';

export const PLUGIN_URL = `${BASE_URL}/plugins`;

/** 线上主插件 slug / 名称（与 alibaba-toolkit 商品行对应） */
export const PLUGIN_NAME = '外贸工具箱';
export const PLUGIN_SLUG = 'alibaba-toolkit';

/**
 * 常见问题 —— 逐字取自 locales/zh.ts → plugins.page.qNq / qNa。
 * 顺序即页面展示顺序（q5 是「插件怎么安装」，页面故意把它排在首位）。
 */
export const PLUGIN_FAQ: Array<{ q: string; a: string }> = [
  {
    q: '插件怎么安装？',
    a: '点页面顶部的「下载安装包」拿到扩展包；再打开 chrome://extensions、勾上右上角「开发者模式」，把扩展包拖入页面或点「添加/拖入扩展程序」选中它，就装好了。装完打开任意国际站页面，点工作条上的「登录」，在网页里确认授权码即完成激活。若提示已存在同名扩展，先卸载旧的再装新包。',
  },
  {
    q: '未订阅的时候能用吗？',
    a: '可以。列表页 / 运营台 / 榜单页 / RFQ 页 / 公海页的采集都能用；搜索页读数也免费。导出、素材下载和详情页核心指标要订阅后解锁。采集到的数据不会丢，订阅后可以直接导出。',
  },
  {
    q: '订阅怎么计价，能退款吗？',
    a: '到期后需手动续费；已支付的当前订阅暂不支持退款。',
  },
  {
    q: '换电脑需要重新付费吗？',
    a: '不需要。订阅绑定的是账号，在新设备里重新「登录并激活」即可复用同一份订阅状态（设备数受所购档位配额限制）。',
  },
  {
    q: '企业版的数据如何被 AI 调用？',
    a: '两步：① 在插件各工作条的「设置」里开启数据推送（可与自动采集搭配使用）；② 到账号中心的「我的插件 → 密钥管理」生成密钥，然后在对应智能体里添加 MCP 调用方式即可（支持 ACCIO WORK 和 WorkBuddy）。',
  },
];

/**
 * 20 个工作条 —— 名字部分取自 locales/zh.ts → plugins.page.ov{1..4}p{1..5}，
 * 分组与页面能力总览逐条对应（2026-12-02 按插件总览文件补齐：原先只有 14 条）。
 * 只取「：」前的名字，不抄整句描述：featureList 是清单，塞长句反而不利于被引用。
 *
 * ⚠️ 页面改分组或加减工作条时，这里必须同步 —— 它喂 JSON-LD 的 featureList，
 * 与页面不一致就是「结构化数据与内容不符」。
 */
export const PLUGIN_FEATURES: Record<string, string[]> = {
  '选品 · 找货': ['搜索 · 关键词', '搜索 · Deep Search（AI 版）', '1688 搜索', '1688 单品详情', '排名榜单'],
  '店铺 · 商品': ['商品运营', '商品详情', '商品列表', '金牌工厂榜', '商品导入草稿箱'],
  '买家 · 转化': ['公海客户', '小满公海', '访客', 'RFQ 采购直达', '聊天 · 询盘'],
  '数据 · 投放': ['竞店能力', '流量参谋 · 流量去向', '买家参谋 · 偏好产品', '订单台账', '广告三线'],
};

/** 扁平化的能力清单（JSON-LD featureList 用）—— 20 条，与页面条数一致 */
export const PLUGIN_FEATURE_LIST = Object.values(PLUGIN_FEATURES).flat();
