'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import useTranslation from '../../hooks/useTranslation';
import PluginCheckoutModal from '../components/PluginCheckoutModal';
import RichText from '../components/RichText';
import { captureReferral } from '../components/AuthProvider';

interface Plugin {
  id: string;
  slug: string;
  name: string;
  tagline?: string | null;
  description?: string | null;
  icon_url?: string | null;
  category: string;
  /** 实付月价（分） */
  price_monthly_cents: number;
  /** 划线原价（分）；null = 不展示划线价 */
  list_price_monthly_cents?: number | null;
  /** 促销截止；null = 促销静态生效（不自动回价） */
  promo_ends_at?: string | null;
  /** 订阅有效期（天）；30=包月，365=包年。价格单位按它切（见 priceUnit） */
  subscription_duration_days?: number | null;
  /** 商品含的功能点 */
  features?: string[] | null;
  status: string;
  download_key?: string | null;
  /* ── 0041（2026-10-28）：商品类型 / 档位归属 / 限购 / 续费 ── */
  kind?: 'standard' | 'tier' | 'trial';
  parent_plugin_id?: string | null;
  /** 每用户限购次数；null/undefined = 不限 */
  max_purchases_per_user?: number | null;
  renew_allowed?: boolean;
}

interface MySub {
  id: string;
  user_id: string;
  plugin_id: string;
  status: string;
  expires_at: string;
  /** personal=个人版 / team=企业版（企业版订单由支付回调映射到主插件行并置 team） */
  tier?: string;
  /** 席位制（0035）：true = 权益来自所在团队订阅（本人仅是成员） */
  via_team?: boolean;
}

/** 权益实体所在的主插件 slug（与后端 MAIN_PLUGIN_SLUG 一致） */
const MAIN_PLUGIN_SLUG = 'alibaba-toolkit';
/** 企业版档位 slug（团队权益）——其余档位都是个人权益 */
const B2B_TIER_SLUG = 'alibaba-toolkit-b2b';

/**
 * 主插件的「档位商品」判定（与后端 isMainPluginTierSlug 逐字对齐，2026-10-12 四轮质检）。
 *
 * 后台「插件管理」允许运营手工新建商品：除企业版 `-b2b` 外，线上还有
 * `alibaba-toolkit-year`（Pro 标准版年付）这类**同一插件的价格档位**。
 * 它们的权益实体都落在主插件行上，故市场页必须把档位卡片映射到主行去查订阅，
 * 否则买过档位的用户在档位卡片上看到「订阅」按钮 → 重复付费。
 * 旧实现只硬编码了 `-b2b` 一个 slug，运营每加一个档位就会重新踩一次这个坑。
 */
function isTierSlug(slug?: string | null): boolean {
  const s = String(slug ?? '');
  return s !== MAIN_PLUGIN_SLUG && s.startsWith(`${MAIN_PLUGIN_SLUG}-`);
}

/**
 * 商品级判定（0041，与后端 isTierLikePlugin 逐条对齐）：显式字段优先、slug 前缀兜底。
 *
 * 2026-10-28 事故：试用商品的 slug 被运营填成 `7testing`，前缀判据失效 →
 * 市场页把它当独立商品渲染，订阅状态与权益行对不上。显式 parent_plugin_id 修掉这个洞。
 */
function isTierPlugin(p: Plugin): boolean {
  if (p.kind === 'tier' || p.kind === 'trial') return true;
  if (p.parent_plugin_id) return true;
  return isTierSlug(p.slug);
}

const EMOJI: Record<string, string> = {
  '客户开发': '🎯',
  '数据采集': '🛒',
  '自动化': '⚙️',
};

function authHeaders(): Record<string, string> {
  try {
    const token = localStorage.getItem('token');
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

function isAuthed(): boolean {
  try {
    return !!localStorage.getItem('token');
  } catch {
    return false;
  }
}

/** 与后端 isSubscriptionEntitled 对齐：active/cancelled 且未到期 → 有权 */
function rowEntitled(s: MySub): boolean {
  return (
    (s.status === 'active' || s.status === 'cancelled') &&
    new Date(s.expires_at).getTime() > Date.now()
  );
}

/**
 * 同一插件多行订阅（个人行 + 团队行）的选行优先级，与后端
 * resolvePluginSubscription 的 ORDER BY 口径逐条对齐：
 *   有权 > 团队 > expires_at 晚。
 * 不一致的后果：市场页对已购团队版的用户显示「订阅」按钮 → 重复付费。
 */
function betterSub(a: MySub, b: MySub): boolean {
  const ea = rowEntitled(a);
  const eb = rowEntitled(b);
  if (ea !== eb) return ea;
  const ta = a.tier === 'team' || !!a.via_team;
  const tb = b.tier === 'team' || !!b.via_team;
  if (ta !== tb) return ta;
  return new Date(a.expires_at).getTime() > new Date(b.expires_at).getTime();
}

export default function PluginsPage() {
  const { t } = useTranslation();
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [subs, setSubs] = useState<Record<string, MySub>>({});
  const [loading, setLoading] = useState(true);
  const [cat, setCat] = useState<string>('all');
  const [payId, setPayId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // 「我的订阅」拉取失败 → 无法判断每张卡片是否已订阅。此时**必须**禁用订阅按钮：
  // 否则已付费用户看到可点的「订阅」→ 重复下单。2026-10-12 四轮质检：
  // 三轮只加了文案（声称「已暂停展示订阅按钮」）却没实现，属文案与行为不符。
  const [subsUnknown, setSubsUnknown] = useState(false);
  /**
   * 限购名额（0041）：`{ [pluginId]: {used, limit, exhausted} }`。
   * 拉取失败时保持空对象 → 卡片不显示「已领取」；服务端下单拦截仍是最终防线，
   * 所以这里**不**把整页切成错误态（否则一次统计接口抖动会让整个市场页不可用）。
   */
  const [limits, setLimits] = useState<
    Record<string, { used: number; limit: number; exhausted: boolean }>
  >({});

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/plugins');
      if (res.ok) {
        setPlugins(await res.json());
        setErr(null);
      } else {
        // 2026-10-12 三轮质检：原实现失败静默 → plugins 保持 [] → 渲染「暂无数据」，
        // 把服务故障伪装成「平台没有商品」，用户无法察觉也无法重试。
        setErr(t('plugins.loadFailed'));
      }
    } catch {
      setErr(t('plugins.loadFailed'));
    } finally {
      setLoading(false);
    }
  };

  const loadMine = async () => {
    if (!isAuthed()) return;
    try {
      const res = await fetch('/api/plugins/mine', { headers: authHeaders() });
      if (res.ok) {
        const list: MySub[] = await res.json();
        const map: Record<string, MySub> = {};
        // ⚠️ 同一用户可同时持有个人行+团队行（0035），后端按 started_at DESC 返回。
        // 旧实现 for 循环直接覆盖 = **最旧的行胜出**：过期个人行会遮住有效团队行，
        // 用户看到「订阅」按钮点进去重复付费（正是 0035 注释声称要避免的场景）。
        // 选行口径与后端 resolvePluginSubscription 对齐：有权 → 团队 → 到期晚。
        for (const s of list) {
          const cur = map[s.plugin_id];
          if (!cur || betterSub(s, cur)) map[s.plugin_id] = s;
        }
        setSubs(map);
        setSubsUnknown(false);
      } else if (res.status !== 401) {
        // 2026-10-12 三轮质检：非 401 的失败（500/网络）原为静默 → subs 保持 {}
        // → isActive() 全返回 null → **已付费用户看到「订阅」按钮**，可能重复下单。
        // 401 属「登录态失效」，按访客视图展示是合理的，不提示；其余必须显式报错。
        setErr(t('plugins.mineLoadFailed'));
        setSubsUnknown(true);
      } else {
        // 401：按访客视图展示（无订阅状态可判断，但此时也确实没有可保护的已购权益）
        setSubsUnknown(false);
      }
    } catch {
      setErr(t('plugins.mineLoadFailed'));
      setSubsUnknown(true);
    }
  };

  /** 限购名额（0041）：未登录 / 拉取失败都静默降级为空，服务端下单拦截兜底 */
  const loadLimits = async () => {
    if (!isAuthed()) return;
    try {
      const res = await fetch('/api/plugins/limits', { headers: authHeaders() });
      if (!res.ok) return;
      setLimits(await res.json());
    } catch {
      /* 静默：不影响浏览与购买主流程 */
    }
  };

  useEffect(() => {
    load();
    loadMine();
    loadLimits();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 邀请归因捕获（迁移 0034）：邀请链接统一落在本页 ?ref=CODE，存 localStorage 30 天。
  // 消费点两处：邮箱注册随请求带上；微信路径登录后由 AuthProvider 轮询 claim 补绑。
  useEffect(() => {
    try {
      const ref = new URLSearchParams(window.location.search).get('ref');
      if (ref) captureReferral(ref);
    } catch {
      /* 静默：归因失败不影响主流程 */
    }
  }, []);

  const categories = useMemo(() => {
    const set = new Set(plugins.map((p) => p.category));
    return ['all', ...Array.from(set)];
  }, [plugins]);

  const visible = useMemo(
    () => (cat === 'all' ? plugins : plugins.filter((p) => p.category === cat)),
    [plugins, cat],
  );

  const isActive = (p: Plugin): MySub | null => {
    // 0042（一档一行）：订阅行的 plugin_id 就是「用户买的那个商品」，
    // 市场页按商品 id 精确匹配即可 —— 不再需要把档位卡片映射到主行去猜，
    // 也因此**每种档位各自独立**：买过基础版仍可买 Pro（升级），
    // 买过 Pro 的人也仍可看到基础版可购（低档不隐藏，按需自行选择）。
    const s = subs[p.id];
    if (!s) return null;
    // 与后端 isSubscriptionEntitled 对齐：cancelled（到期不再续费）但未到期 → 仍算已订阅，
    // 否则取消过的用户会在市场页看到「订阅」按钮，点进去重复付费。
    // expired 状态即便 expires_at 在未来也无权（后台强制终止）。
    // 2026-10-12 质检：旧写法 `s.status !== 'expired'` 是黑名单口径——未来任何新状态
    // （pending/trial/…）都会被误判为有权；改成 rowEntitled 白名单（active/cancelled
    // 且未到期），与后端逐条一致。
    return rowEntitled(s) ? s : null;
  };

  const handleDownload = async (p: Plugin) => {
    if (!isAuthed()) {
      window.location.href = '/auth';
      return;
    }
    try {
      const res = await fetch(`/api/plugins/${p.id}/download`, { headers: authHeaders() });
      if (res.status === 401) {
        window.location.href = '/auth';
        return;
      }
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.message || t('plugins.downloadFail'));
      }
      const data = await res.json();
      if (data?.url) window.location.href = data.url;
      else setErr(t('plugins.noDownloadUrl'));
    } catch (e: any) {
      setErr(e.message || t('plugins.downloadFail'));
    }
  };

  const onPaid = () => {
    setPayId(null);
    loadMine();
  };

  // 整元不显示小数，非整元保留两位（避免 ¥79.5 被四舍五入成 ¥80）
  const yuan = (cents: number) => {
    const v = Number(cents || 0) / 100;
    return Number.isInteger(v) ? String(v) : v.toFixed(2);
  };

  // ── 促销价判定（必须与服务端 plugin-pricing.util.ts 完全一致）──
  // 服务端下单走 effectivePluginPrice()，这里只负责展示；两处规则同为：
  // promo_ends_at 为空 → 促销静态生效；已过期 → 回落到划线原价。
  const promoActive = (p: Plugin) => {
    if (!p.promo_ends_at) return true;
    const ts = new Date(p.promo_ends_at).getTime();
    return !Number.isFinite(ts) ? true : ts > Date.now();
  };
  const payCents = (p: Plugin) => {
    const promo = Number(p.price_monthly_cents || 0);
    if (promoActive(p)) return promo;
    const list = Number(p.list_price_monthly_cents || 0);
    return list > 0 ? list : promo;
  };
  const strikeCents = (p: Plugin) => {
    const list = Number(p.list_price_monthly_cents || 0);
    return list > payCents(p) && promoActive(p) ? list : 0;
  };
  // 价格单位跟商品走（2026-10-12）：≥365 天 → 「元/年」；30 天 → 「元/月」；
  // 其余（90/180 天等中间配置）→ 「元/{n}天」。旧实现把非 365 的一律显示
  // 「元/月」，配 90 天的商品会被用户按月付理解（质检修正）。
  const priceUnit = (p: Plugin) => {
    const d = Number(p.subscription_duration_days) || 30;
    if (d >= 365) return t('plugins.perYear');
    if (d === 30) return t('plugins.perMonth');
    return t('plugins.perDays', { n: d });
  };

  // ── 收银台档位下拉（2026-10-09）──
  // 选项 = 当前全部上架插件（个人版/企业版），价格沿用促销判定；
  // 默认选中调用方传入的 defaultOptionId —— 2026-11-15 起 = **点击入口的档位**，
  // 不再全局固定企业版（点 ¥49 却默认 ¥499 属跨价误购）。
  // ⚠️ 必须放在 payCents/strikeCents 声明之后：useMemo 工厂在 render 时同步执行，
  //    放前面会命中 const 的暂时性死区（TDZ）→ Cannot access before initialization。
  const checkoutOptions = useMemo(
    () =>
      plugins.map((p) => ({
        id: p.id,
        name: p.name,
        priceCents: payCents(p),
        listCents: strikeCents(p),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [plugins],
  );
  /**
   * 收银台默认档位（2026-11-15）：
   * 改为「点哪个档就默认哪个档」（defaultOptionId = payId），不再全局默认 Pro。
   * 原实现默认 Pro ¥499/年，用户点 ¥49/月 的卡片却看到 ¥499 —— 跨价误购风险。
   * 授权页「识别不到历史档位」时仍回落 Pro 标准版，那里没有「点击入口价」可继承。
   */

  /* Hero / 结尾 CTA 的主角插件：优先取已订阅的那一个，否则取第一款。
     没有上架插件时 primary 为 null，所有 CTA 自动隐藏（不再渲染空按钮）。 */
  const primary = useMemo(() => {
    if (!plugins.length) return null;
    return plugins.find((p) => isActive(p)) || plugins[0];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugins, subs]);

  const catBar = (
    <div className="flex flex-wrap gap-2 my-8">
      {categories.map((c) => (
        <button
          key={c}
          onClick={() => setCat(c)}
          className={`rounded-full px-4 py-1.5 text-sm border transition ${
            cat === c
              ? 'bg-[#E8112D] text-white border-[#E8112D]'
              : 'bg-white text-neutral-600 border-neutral-200 hover:bg-neutral-100'
          }`}
        >
          {c === 'all' ? t('plugins.allFilter') : c}
        </button>
      ))}
    </div>
  );

  /* 2026-11-15：安装包相关文案里的「下载」统一变成可点下载入口（点即走 handleDownload）。
     只覆盖**安装包 / 扩展包**语境：hero 注脚、免费清单、定价说明、三步上手、结尾 CTA、FAQ。
     **刻意不覆盖**「素材下载 / 一键下载图片视频 / 打包下载 / 入队即下载素材」——那是插件内部的
     功能描述，挂上下载链接会误导成「点了就下扩展包」，属于骗点击。
     实现：split 后逐段判断，只把等于关键词的那一段变成按钮，句子其余部分保持纯文本；
     primary 为空（没上架商品）时整句原样返回，不产生死链。 */
  const DL_EXACT = /^(下载安装包|下载|Download|download)$/;
  const DL_BTN_CLASS =
    'font-semibold text-[#E8112D] underline decoration-[#E8112D]/40 underline-offset-2 hover:text-[#D9102A]';
  /* 结尾 CTA 是红底白字，红色链接会直接消失 —— 单独一套反白样式。 */
  const DL_BTN_CLASS_ON_RED =
    'font-semibold text-white underline decoration-white/60 underline-offset-2 hover:text-[#FFF0F2]';
  const renderDl = (text: string, onRed = false) => {
    const p = primary;
    if (!p) return text;
    return text.split(/(下载安装包|下载|Download|download)/g).map((seg, i) =>
      DL_EXACT.test(seg) ? (
        <button
          key={i}
          type="button"
          onClick={() => handleDownload(p)}
          className={onRed ? DL_BTN_CLASS_ON_RED : DL_BTN_CLASS}
        >
          {seg}
        </button>
      ) : (
        <span key={i}>{seg}</span>
      ),
    );
  };

  /* FAQ 答案走的是 RichText（要解析 [文字](url) 技能链接），不能直接用 renderDl
     覆盖 —— 所以按下载词切段：命中段给按钮，其余段仍交给 RichText 解析链接。
     这样「下载」可点 与 站内技能链接 能同时存在于一段文案里。 */
  const renderDlRich = (text: string) => {
    const p = primary;
    if (!p) return <RichText text={text} />;
    return text.split(/(下载安装包|下载|Download|download)/g).map((seg, i) =>
      DL_EXACT.test(seg) ? (
        <button
          key={i}
          type="button"
          onClick={() => handleDownload(p)}
          className="font-semibold text-[#E8112D] underline decoration-[#E8112D]/40 underline-offset-2 hover:text-[#D9102A]"
        >
          {seg}
        </button>
      ) : (
        <RichText key={i} text={seg} />
      ),
    );
  };

  const fields = [
    [t('plugins.page.f1Name'), t('plugins.page.f1Desc')],
    [t('plugins.page.f2Name'), t('plugins.page.f2Desc')],
    [t('plugins.page.f3Name'), t('plugins.page.f3Desc')],
    [t('plugins.page.f4Name'), t('plugins.page.f4Desc')],
    [t('plugins.page.f5Name'), t('plugins.page.f5Desc')],
    [t('plugins.page.f6Name'), t('plugins.page.f6Desc')],
    [t('plugins.page.f7Name'), t('plugins.page.f7Desc')],
    [t('plugins.page.f8Name'), t('plugins.page.f8Desc')],
  ];

  const faqs = [
    // 安装放第一（入门第一问）：见 locales/zh.ts 里 q5q 的注释
    [t('plugins.page.q5q'), t('plugins.page.q5a')],
    [t('plugins.page.q1q'), t('plugins.page.q1a')],
    [t('plugins.page.q2q'), t('plugins.page.q2a')],
    [t('plugins.page.q4q'), t('plugins.page.q4a')],
    [t('plugins.page.q6q'), t('plugins.page.q6a')],
  ];

  /* 2026-12-02：四组 / 20 条，与 waimaochajian/插件工作条数据能力总览.md 逐条对齐
     （原先三组 14 条，缺买家参谋、竞店能力、订单台账、小满公海、广告三线、
     新版 Deep Search 六条）。分组按「一天里先干什么」：找货 → 上架 → 跟买家 → 看数据。
     加条就改对应数组，并同步 locales 与 data.ts 的 PLUGIN_FEATURES。 */
  const ovBars = [
    {
      name: t('plugins.page.ov1Name'),
      desc: t('plugins.page.ov1Desc'),
      pts: [
        t('plugins.page.ov1p1'),
        t('plugins.page.ov1p2'),
        t('plugins.page.ov1p3'),
        t('plugins.page.ov1p4'),
        t('plugins.page.ov1p5'),
      ],
    },
    {
      name: t('plugins.page.ov2Name'),
      desc: t('plugins.page.ov2Desc'),
      pts: [
        t('plugins.page.ov2p1'),
        t('plugins.page.ov2p2'),
        t('plugins.page.ov2p3'),
        t('plugins.page.ov2p4'),
        t('plugins.page.ov2p5'),
      ],
    },
    {
      name: t('plugins.page.ov3Name'),
      desc: t('plugins.page.ov3Desc'),
      pts: [
        t('plugins.page.ov3p1'),
        t('plugins.page.ov3p2'),
        t('plugins.page.ov3p3'),
        t('plugins.page.ov3p4'),
        t('plugins.page.ov3p5'),
      ],
    },
    {
      name: t('plugins.page.ov4Name'),
      desc: t('plugins.page.ov4Desc'),
      pts: [
        t('plugins.page.ov4p1'),
        t('plugins.page.ov4p2'),
        t('plugins.page.ov4p3'),
        t('plugins.page.ov4p4'),
        t('plugins.page.ov4p5'),
      ],
    },
  ];

  return (
    <div className="min-h-screen bg-neutral-50">
      {/* ==================== 双11 促销条（2026-11-10，纯静态展示文案） ==================== */}
      <div className="bg-gradient-to-r from-[#FF2D55] via-[#FF1F3D] to-[#E8112D]">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-2 text-center text-xs font-semibold tracking-wider text-white">
          {t('plugins.page.promoRibbon')}
        </div>
      </div>

      {/* ==================== Hero ==================== */}
      <section className="bg-gradient-to-b from-[#FFF0F2] via-[#FFF3E8] to-neutral-50">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 pt-14 sm:pt-20 pb-8 sm:pb-10 text-center">
          <div className="inline-block rounded-full bg-[#E8112D] px-4 py-1.5 text-xs font-semibold text-white border border-[#E8112D]">
            {t('plugins.page.promoBadge11')}
          </div>
          <h1 className="mt-5 text-3xl sm:text-4xl lg:text-5xl font-extrabold tracking-tight text-neutral-900">
            {t('plugins.page.title')}
          </h1>
          <p className="mt-4 text-sm sm:text-base text-neutral-600 max-w-3xl mx-auto leading-relaxed">
            {t('plugins.page.subtitle')}
          </p>

          <div className="mt-5 flex flex-wrap justify-center gap-2">
            {[t('plugins.page.tag1'), t('plugins.page.tag2'), t('plugins.page.tag3'), t('plugins.page.tag4')].map((x) => (
              <span key={x} className="rounded-full bg-white/80 border border-neutral-200 px-3 py-1 text-xs text-neutral-600">
                {x}
              </span>
            ))}
          </div>

          {primary && (
            <div className="mt-8 flex flex-wrap justify-center gap-3">
              {isActive(primary) ? (
                <Link
                  href="/account/plugins"
                  className="rounded-xl bg-[#E8112D] px-6 py-3 text-sm font-semibold text-white hover:bg-[#D9102A] shadow-lg"
                >
                  {t('plugins.page.heroManage')}
                </Link>
              ) : (
                <button
                  onClick={() => setPayId(primary.id)}
                  className="rounded-xl bg-[#E8112D] px-6 py-3 text-sm font-semibold text-white hover:bg-[#D9102A] shadow-lg"
                >
                  {t('plugins.page.heroSubscribe')}
                </button>
              )}
              <button
                onClick={() => handleDownload(primary)}
                className="rounded-xl border border-neutral-300 bg-white px-6 py-3 text-sm font-semibold text-neutral-700 hover:border-[#E8112D] hover:text-[#E8112D]"
              >
                {t('plugins.page.heroDownload')}
              </button>
            </div>
          )}

          <p className="mt-4 text-xs text-neutral-400">{renderDl(t('plugins.page.heroNote'))}</p>
        </div>
      </section>

      <div className="max-w-5xl mx-auto px-4 sm:px-6 pb-20">

        {/* ==================== 公众号连载教程（2026-11-10 新增，纯展示） ==================== */}
        {/* 2026-11-15：与 hero 底距同收（方案 C）——hero pb 从 80→40px，此处 40→16px，
            原来 120px 的空档压到 56px。 */}
        <section className="mt-4 rounded-3xl border border-[#FFC9CF] bg-[#FFF6F8] px-5 py-7 sm:px-8 sm:py-8">
          <div className="flex flex-col sm:flex-row items-center gap-6 sm:gap-8">
            <div className="min-w-0 flex-1 text-center sm:text-left">
              <p className="text-[11px] font-bold tracking-widest text-[#E8112D]">
                {t('plugins.page.tutorialEyebrow')}
              </p>
              <h2 className="mt-2 text-xl sm:text-2xl font-extrabold tracking-tight text-neutral-900">
                {t('plugins.page.tutorialTitle')}
              </h2>
              <p className="mt-2 text-sm text-neutral-600 leading-relaxed">
                {t('plugins.page.tutorialDesc')}
              </p>
              <p className="mt-3 text-xs font-semibold text-[#E8112D]">
                {t('plugins.page.tutorialHint')}
              </p>
            </div>
            <div className="shrink-0 rounded-2xl border border-[#FFC9CF] bg-white p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/wechat-tutorial-qr.jpg"
                alt={t('plugins.page.tutorialQrAlt')}
                className="h-40 w-40 sm:h-44 sm:w-44 object-contain"
              />
            </div>
          </div>
        </section>

        {/* ==================== 能力总览 ==================== */}
        <section className="mt-10">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.ovTitle')}
          </h2>
          <p className="mt-3 text-sm sm:text-base text-neutral-600 leading-relaxed">
            {t('plugins.page.ovLead')}
          </p>

          {/* 2026-12-02：工作条从 14 条补到 20 条后分四组。原 md:grid-cols-3 放四张卡
              会掉成 3+1，最后一张孤零零半宽；改 2 列排 2×2，每条工作条也多了横向空间。 */}
          <div className="mt-8 grid gap-5 md:grid-cols-2">
            {ovBars.map((b, i) => (
              <div key={b.name} className="bg-white rounded-2xl border border-neutral-200 p-6 shadow-card">
                <div className="text-xs font-bold text-[#E8112D]">0{i + 1}</div>
                <h3 className="mt-2 text-lg font-bold text-neutral-900">{b.name}</h3>
                <p className="mt-2 text-sm text-neutral-600 leading-relaxed">{b.desc}</p>
                <ul className="mt-4 space-y-2 text-sm text-neutral-600">
                  {b.pts.map((p) => (
                    <li key={p} className="flex gap-2">
                      <span className="text-[#E8112D] font-bold">✓</span>
                      <span><RichText text={p} /></span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>

        {/* ==================== 采集字段 ==================== */}
        <section className="mt-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.fTitle')}
          </h2>
          <p className="mt-3 text-sm sm:text-base text-neutral-600 leading-relaxed">
            {t('plugins.page.fLead')}
          </p>

          {/* 2026-10-12：字段表收口——首屏只留一句价值话术（fLead），完整表格折叠。
              结构与 FAQ 的 details 一致，样式复用同一套圆角卡片。 */}
          <details className="mt-8 group rounded-2xl border border-neutral-200 bg-white px-5 py-4">
            <summary className="cursor-pointer list-none text-sm font-semibold text-[#E8112D] marker:hidden">
              {t('plugins.page.fFull')}
              <span className="float-right text-neutral-400 transition group-open:rotate-45">＋</span>
            </summary>
            <div className="mt-4 overflow-hidden rounded-xl border border-neutral-200">
              <table className="w-full text-left text-sm">
                <tbody>
                  {fields.map(([n, d], i) => (
                    <tr key={n} className={i % 2 ? 'bg-neutral-50' : 'bg-white'}>
                      <td className="w-1/3 px-5 py-3.5 font-semibold text-neutral-900 border-b border-neutral-100">
                        {n}
                      </td>
                      <td className="px-5 py-3.5 text-neutral-600 border-b border-neutral-100">{d}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>

        {/* ==================== 订阅前后差别 ==================== */}
        <section className="mt-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.gTitle')}
          </h2>
          <p className="mt-3 text-sm sm:text-base text-neutral-600 leading-relaxed">
            {t('plugins.page.gLead')}
          </p>

          <div className="mt-8 grid gap-5 md:grid-cols-2">
            <div className="bg-white rounded-2xl border border-neutral-200 p-6 shadow-card">
              <h3 className="text-base font-bold text-neutral-900">{t('plugins.page.gFreeTitle')}</h3>
              <ul className="mt-4 space-y-2 text-sm text-neutral-600">
                {[
                  t('plugins.page.gFree1'),
                  t('plugins.page.gFree2'),
                  t('plugins.page.gFree3'),
                ].map((x) => (
                  <li key={x} className="flex gap-2">
                    <span className="text-neutral-400 font-bold">·</span>
                    <span>{renderDl(x)}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="bg-[#FFF0F2] rounded-2xl border border-[#FFC9CF] p-6">
              <h3 className="text-base font-bold text-[#501313]">{t('plugins.page.gPaidTitle')}</h3>
              <ul className="mt-4 space-y-2 text-sm text-neutral-700">
                {[
                  t('plugins.page.gPaid1'),
                  t('plugins.page.gPaid2'),
                  t('plugins.page.gPaid3'),
                  t('plugins.page.gPaid4'),
                ].map((x) => (
                  <li key={x} className="flex gap-2">
                    <span className="text-[#E8112D] font-bold">✓</span>
                    <span>{x}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        {/* ==================== 价格与订阅（功能按钮保留在这里） ==================== */}
        <section className="mt-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.pTitle')}
          </h2>
          <p className="mt-3 text-sm text-neutral-600 leading-relaxed">
            {t('plugins.page.pLead')}
          </p>

          {catBar}

          {err && (
            <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{err}</div>
          )}

          {loading ? (
            <div className="py-16 text-center text-sm text-neutral-400">{t('plugins.loading')}</div>
          ) : visible.length === 0 ? (
            // 2026-10-12 三轮质检：加载失败时上方已有红色错误条，此处不再叠加
            // 「暂无数据」——同屏两个矛盾提示会让用户误以为平台真的没商品。
            err ? null : (
              <div className="py-16 text-center text-sm text-neutral-400">{t('home.noData')}</div>
            )
          ) : (
            <div className="space-y-4">
              {visible.map((p) => {
                const sub = isActive(p);
                // 0041：限购名额（后端只返回配置了上限的商品，其余为 undefined）
                const lim = limits[p.id];
                const emoji = p.icon_url ? null : EMOJI[p.category] || '🧩';
                // 优先用商品自带的功能点；老数据没填时退回按「；」拆 description
                const features =
                  p.features && p.features.length > 0
                    ? p.features
                    : (p.description || '')
                        .split(/[；;]/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                const strike = strikeCents(p);
                return (
                  <div
                    key={p.id}
                    className={`flex flex-col md:flex-row gap-5 items-start bg-white rounded-2xl border p-6 transition hover:shadow-lg ${
                      sub ? 'border-green-200' : 'border-neutral-200'
                    }`}
                  >
                    <div className="w-12 h-12 shrink-0 rounded-xl bg-[#FFF0F2] flex items-center justify-center text-2xl">
                      {p.icon_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={p.icon_url} alt={p.name} className="w-12 h-12 rounded-xl object-cover" />
                      ) : (
                        <span>{emoji}</span>
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="font-bold text-neutral-900">{p.name}</h3>
                        <span className="text-xs text-neutral-400">{p.category}</span>
                        {sub && (
                          <span className="rounded-lg bg-green-50 border border-green-200 px-2.5 py-0.5 text-[11px] font-semibold text-green-700">
                            {t('plugins.subscribed')} · {t('plugins.validUntil')}{' '}
                            {new Date(sub.expires_at).toLocaleDateString('zh-CN')}
                          </span>
                        )}
                        {/* 0041：限购徽标 —— 让用户在点进去之前就知道「这个只能买一次」 */}
                        {!!lim && (
                          <span className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700">
                            {t('plugins.limitBadge')}
                            {lim.limit}
                            {t('plugins.limitUnit')}
                          </span>
                        )}
                      </div>
                      {p.tagline && <p className="mt-1.5 text-sm text-neutral-500">{p.tagline}</p>}
                      {features.length > 0 && (
                        <ul className="mt-3 space-y-1 text-sm text-neutral-600">
                          {features.slice(0, 4).map((f, i) => (
                            <li key={i} className="flex gap-2">
                              <span className="text-[#E8112D] font-bold">✓</span>
                              <span>{f}</span>
                            </li>
                          ))}
                          {features.length > 4 && (
                            <li className="text-xs text-neutral-400">
                              {t('plugins.descLabel')} · {features.length}
                            </li>
                          )}
                        </ul>
                      )}
                    </div>

                    {/* 价格列。2026-09-28：必须用 flex-nowrap 把「限时特惠」死死锁在同一行；
                        flex-wrap 会导致价格字符串一宽（如 ¥39.90 → ¥9.90）标签就掉到下一行，
                        造成不同插件卡片样式不一致。md:w-64 给宽字符/大数字留足余量。 */}
                    <div className="w-full md:w-64 shrink-0">
                      <div className="flex flex-nowrap items-baseline gap-x-1.5">
                        {!!strike && (
                          <span className="text-sm text-neutral-400 line-through min-w-0">
                            ¥{yuan(strike)}
                          </span>
                        )}
                        <span className="text-2xl font-extrabold text-neutral-900 shrink-0">
                          ¥{yuan(payCents(p))}
                        </span>
                        <span className="text-sm text-neutral-400 shrink-0">{priceUnit(p)}</span>
                        {!!strike && (
                          <span className="rounded-md bg-[#E8112D] border border-[#E8112D] px-1.5 py-0.5 text-[10px] font-semibold text-white shrink-0 whitespace-nowrap">
                            {t('plugins.promoBadge')}
                          </span>
                        )}
                      </div>
                      <div className="mt-3 flex gap-3">
                        <button
                          onClick={() => handleDownload(p)}
                          className="flex-1 rounded-lg border border-neutral-200 py-2.5 text-sm font-semibold text-neutral-700 bg-white hover:border-[#E8112D] hover:text-[#E8112D]"
                        >
                          {t('plugins.download')}
                        </button>
                        {sub ? (
                          <Link
                            href="/account/plugins"
                            className="flex-1 rounded-lg border border-neutral-200 py-2.5 text-sm font-semibold text-neutral-700 bg-white text-center hover:bg-neutral-50"
                          >
                            {t('plugins.manage')}
                          </Link>
                        ) : subsUnknown ? (
                          // 订阅状态未知 → 按钮置灰并说明原因，避免重复下单
                          // （2026-10-12 四轮质检：让 mineLoadFailed 的文案名副其实）
                          <button
                            type="button"
                            disabled
                            title={t('plugins.mineLoadFailed')}
                            className="flex-1 rounded-lg border border-neutral-200 bg-neutral-100 py-2.5 text-sm font-semibold text-neutral-400 cursor-not-allowed"
                          >
                            {t('plugins.subsUnknown')}
                          </button>
                        ) : lim?.exhausted ? (
                          // 0041：已达限购次数（如「新用户试用」每人 1 次）→ 置灰不可再下单。
                          // 服务端下单接口同样拦截，这里只是把结果提前到点击之前。
                          <button
                            type="button"
                            disabled
                            title={t('plugins.limitReachedHint')}
                            className="flex-1 rounded-lg border border-neutral-200 bg-neutral-100 py-2.5 text-sm font-semibold text-neutral-400 cursor-not-allowed"
                          >
                            {t('plugins.limitReached')}
                          </button>
                        ) : (
                          <button
                            onClick={() => {
                              if (!isAuthed()) {
                                window.location.href = '/auth';
                                return;
                              }
                              setPayId(p.id);
                            }}
                            className="flex-1 rounded-lg bg-[#E8112D] py-2.5 text-sm font-semibold text-white hover:bg-[#D9102A]"
                          >
                            {t('plugins.subscribe')}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              <p className="text-xs text-neutral-400">{renderDl(t('plugins.page.pNote'))}</p>
            </div>
          )}
        </section>

        {/* ==================== 更新日志（2026-10-12 新增） ==================== */}
        {/* 既是「持续更新」的活广告，也是以后每次加工作条的固定落点：
            加页只改 locale 的 cl* 条目，不再动正文结构。 */}
        <section className="mt-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.clTitle')}
          </h2>
          <p className="mt-3 text-sm sm:text-base text-neutral-600 leading-relaxed">
            {t('plugins.page.clLead')}
          </p>
          <div className="mt-8 border-l-2 border-[#FFCBD3] ml-2">
            {[
              [t('plugins.page.cl1Date'), t('plugins.page.cl1Desc')],
              [t('plugins.page.cl2Date'), t('plugins.page.cl2Desc')],
              [t('plugins.page.cl3Date'), t('plugins.page.cl3Desc')],
              [t('plugins.page.cl4Date'), t('plugins.page.cl4Desc')],
            ].map(([date, desc]) => (
              <div key={date} className="relative pl-6 pb-6 last:pb-0">
                <span className="absolute -left-[7px] top-1 h-3 w-3 rounded-full bg-[#E8112D]" />
                <div className="text-xs font-semibold text-neutral-400">{date}</div>
                <p className="mt-1 text-sm text-neutral-600 leading-relaxed">{desc}</p>
              </div>
            ))}
          </div>
        </section>

        {/* ==================== 三步上手 ==================== */}
        <section className="mt-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.sTitle')}
          </h2>
          <p className="mt-3 text-sm text-neutral-600 leading-relaxed">{t('plugins.page.sLead')}</p>

          <div className="mt-8 grid gap-5 md:grid-cols-3">
            {[
              [t('plugins.page.s1Title'), t('plugins.page.s1Desc')],
              [t('plugins.page.s2Title'), t('plugins.page.s2Desc')],
              [t('plugins.page.s3Title'), t('plugins.page.s3Desc')],
            ].map(([title, desc], i) => (
              <div key={title} className="rounded-2xl border border-neutral-200 bg-white p-6 shadow-card">
                <div className="h-8 w-8 rounded-lg bg-[#E8112D] text-white text-sm font-bold flex items-center justify-center">
                  {i + 1}
                </div>
                <h3 className="mt-3 text-base font-bold text-neutral-900">{renderDl(title)}</h3>
                <p className="mt-1.5 text-sm text-neutral-600 leading-relaxed">{renderDl(desc)}</p>
              </div>
            ))}
          </div>
        </section>

        {/* ==================== FAQ ==================== */}
        <section className="mt-16">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tracking-tight">
            {t('plugins.page.qTitle')}
          </h2>
          <div className="mt-8 divide-y divide-neutral-200 rounded-2xl border border-neutral-200 bg-white">
            {faqs.map(([q, a]) => (
              <details key={q} className="group px-5 py-4">
                <summary className="cursor-pointer list-none text-sm sm:text-base font-semibold text-neutral-900 marker:hidden">
                  <span className="mr-2 text-[#E8112D]">Q</span>
                  {q}
                  <span className="float-right text-neutral-400 transition group-open:rotate-45">＋</span>
                </summary>
                <p className="mt-3 text-sm text-neutral-600 leading-relaxed">
                  <span className="mr-2 font-semibold text-[#E8112D]">A</span>
                  {renderDlRich(a)}
                </p>              </details>
            ))}
          </div>
        </section>

        {/* ==================== 结尾 CTA ==================== */}
        <section className="mt-16 rounded-3xl bg-gradient-to-r from-[#FF2D55] via-[#FF1F3D] to-[#E8112D] px-6 py-12 text-center">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            {t('plugins.page.ctaTitle')}
          </h2>
          <p className="mt-3 text-sm text-white/95">{renderDl(t('plugins.page.ctaDesc'), true)}</p>
          {primary && (
            <button
              onClick={() => handleDownload(primary)}
              className="mt-7 rounded-xl bg-white px-7 py-3 text-sm font-semibold text-[#E8112D] hover:bg-[#FFF0F2]"
            >
              {t('plugins.page.ctaBtn')}
            </button>
          )}
          <p className="mt-6 text-xs text-white/90 leading-relaxed">
            {t('plugins.page.disclaimer')}
          </p>
        </section>
      </div>

      {payId && (
        <PluginCheckoutModal
          pluginId={payId}
          pluginName={plugins.find((p) => p.id === payId)?.name}
          priceCents={
            plugins.find((p) => p.id === payId)
              ? payCents(plugins.find((p) => p.id === payId)!)
              : 0
          }
          listCents={
            plugins.find((p) => p.id === payId)
              ? strikeCents(plugins.find((p) => p.id === payId)!)
              : 0
          }
          options={checkoutOptions}
          defaultOptionId={payId}
          onClose={() => setPayId(null)}
          onPaid={onPaid}
        />
      )}
    </div>
  );
}
