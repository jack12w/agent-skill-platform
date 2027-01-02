'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import AccountNav from '../../components/AccountNav';
import PluginCheckoutModal from '../../components/PluginCheckoutModal';
import AiKeysPanel from './AiKeysPanel';
import useTranslation from '../../../hooks/useTranslation';

interface Plugin {
  id: string;
  slug: string;
  name: string;
  category: string;
  price_monthly_cents: number;
  /** 0041：是否允许续费。试用商品恒为 false → 卡片不渲染续费按钮 */
  renew_allowed?: boolean;
  /** 0041：商品类型，仅用于文案判断（trial 到期后要引导去市场重新选购） */
  kind?: 'standard' | 'tier' | 'trial';
  /** 0041：档位商品归属的主插件 id；仅用于「无订阅行」时定位设备所在插件族 */
  parent_plugin_id?: string | null;
}

interface MySub {
  id: string;
  plugin_id: string;
  status: string;
  expires_at: string;
  started_at: string;
  /** personal=个人版 / team=企业版（企业版订单由支付回调映射到主插件行并置 team） */
  tier?: string;
  /** 席位制（0035）：true = 权益来自所在团队订阅（本人不是团长，仅成员）。
   *  此类行不显示续费/取消（只有团长能续），显示「由团队提供」徽标。 */
  via_team?: boolean;
  /** true = 本人就是这张团队订阅行的团长（user_id 即本人），显示「团队版」+ 管理入口 */
  is_team_owner?: boolean;
  /** 团队行关联的团名（后端 leftJoin teams 带出；个人行为 null） */
  team_name?: string | null;
  /** 团队行 id：团长凭它跳 /teams/[id] 邀请成员（0035 补漏：此前全站无入口） */
  team_id?: string | null;
  /** 订阅行归属用户 id（团队行上=团长本人），配合 via_team 判断是否团长 */
  user_id?: string;
  /** 权益归属插件 id（0042）：一档一行后，plugin_id 就是「用户买的那个商品」，
   *  root_plugin_id 是它归属的插件。卡片标题与续费都用 plugin_id，不再靠 source 猜。 */
  root_plugin_id?: string | null;
  /** 席位（团队行才有，含团长）：团队版卖的就是这个 —— 能加几个账号 */
  seats?: number | null;
  /** 该团队在册成员数（含团长），后端 mySubscriptions 子查询带出；团队卡显示「已加入 N/M」 */
  member_count?: number | null;
}

interface DeviceRow {
  device_id: string;
  device_name?: string | null;
  /** 用户是否手动改过名：true 时后端不会再被客户端上报值覆盖 */
  name_custom?: boolean;
  platform?: string | null;
  last_seen_at?: string | null;
  created_at?: string | null;
  pending?: boolean;
  /** 这台设备占用哪一档订阅（0046 一档一台）；NULL = 历史行，重新授权后自动补 */
  subscription_id?: string | null;
  plan_name?: string | null;
}

/**
 * 按订阅行拆分的设备额度（`GET /plugins/:id/devices` 的 `tiers`）。
 *
 * ⚠️ 卡片上的「已授权 N/M 台设备」必须取**本行**的这一项，不能用接口里的
 * `max_devices` —— 那是插件族总量（各在期档位之和）。2026-10-29 实测：
 * 用户有基础版(1) + Team(1)，基础版卡上显示「已授权 1/2 台设备」，
 * 看起来像「基础版能绑 2 台」，与「一张卡一台」的口径直接冲突。
 */
interface DeviceTier {
  subscription_id: string;
  plan_name?: string | null;
  plan_slug?: string | null;
  /** personal | team（判据 = 可授权账号数 > 1，与 AI 门禁同源） */
  via?: 'personal' | 'team';
  entitled: boolean;
  /** 团队行才有：可授权账号数（含团长），**不是设备数** */
  seats?: number | null;
  quota: number;
  /** 本人占用本行的设备数 */
  used: number;
}

/** 设备接口响应：devices 是全插件共用的一份，tiers 才是「每张卡多少台」 */
interface DeviceResp {
  devices: DeviceRow[];
  /** 插件族总量，**不要**贴在单卡上（见 DeviceTier 注释） */
  max_devices: number;
  used: number;
  tiers?: DeviceTier[];
}

/** CES 设备硬件指纹（GET /api/ces/device-fp/mine，仅 CES 插件调用；其它插件无此接口） */
interface DeviceFpRow {
  device_id: string;
  fp_status: 'unbound' | 'matched' | 'mismatch' | 'suspended' | 'disabled';
  fp_score?: number | null;
  fp_bound_at?: string | null;
  fp_last_mismatch_at?: string | null;
  fp_suspended?: boolean;
}
interface DeviceFpResp {
  mode: 'off' | 'observe' | 'enforce';
  threshold: number;
  rebind_limit: number;
  remaining_rebinds: number | null;
  devices: DeviceFpRow[];
}

/** CES 主插件 slug（降级时后端默认值；用户在档位商品下买，设备仍挂在主插件 id 上） */
const CES_SLUG = 'ces-business-hub';

function fpStatusView(status: string | undefined): { key: string; cls: string } | null {
  switch (status) {
    case 'matched':
      return { key: 'plugins.deviceFpMatched', cls: 'text-emerald-600' };
    case 'mismatch':
      return { key: 'plugins.deviceFpMismatch', cls: 'text-amber-600' };
    case 'suspended':
      return { key: 'plugins.deviceFpSuspended', cls: 'text-red-600' };
    case 'unbound':
      return { key: 'plugins.deviceFpNone', cls: 'text-neutral-400' };
    default:
      return null;
  }
}

function authHeaders(): Record<string, string> {
  try {
    const token = localStorage.getItem('token');
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
function getUserId(): string | null {
  try {
    return JSON.parse(localStorage.getItem('user') || 'null')?.id || null;
  } catch {
    return null;
  }
}

/**
 * 账户页统一请求入口：自动带 token + **强制禁用 HTTP 缓存**。
 *
 * ⚠️ `cache: 'no-store'` 不是可选优化，是本页的正确性前提。
 * 2026-09-27 生产实测：用户点「解绑设备」→ 服务端确实写入了 `revoked_at`
 * （库里可查证），但页面计数与设备列表**纹丝不动**，用户看到的是
 * 「已解绑该设备」的黄色提示 + 仍旧 `已授权 1/1 台设备`。
 * 根因：`GET /plugins/:id/devices` 的响应没有任何 `Cache-Control`，
 * 浏览器按**启发式缓存**复用了之前那份快照，`loadDevices()` 拿回的是解绑
 * **之前**的数据 —— 用户视角就是「解绑无效 / 点了没反应」。
 *
 * 凡是「写操作之后要立刻读回」的接口（设备列表、我的订阅），一律不得读缓存。
 */
function apiFetch(url: string, init: RequestInit = {}) {
  return fetch(url, {
    cache: 'no-store',
    ...init,
    headers: { ...authHeaders(), ...((init.headers as Record<string, string>) || {}) },
  });
}

/**
 * 「取消订阅」按钮的总开关。
 *
 * 2026-09-28 置 false（隐藏）：平台**目前没有自动续费功能**，这个按钮挂在月度订阅卡上，
 * 看起来就像「关掉自动续费」的开关，用户会拿它当续费设置来解读，实际却只是一次
 * `cancel()`（状态标成 cancelled + 权益保留到 expires_at）。既然没有自动续费可关，
 * 留着这个入口只会制造误解。
 *
 * 置回 true 即恢复显示，不需要动 `handleCancel` 或后端 `cancel()`。
 * 注意：隐藏后 `cancelled` 状态变得只能由后台/脚本写入，页面上的
 * `cancelledHint`（「已停止续订，权益保留至 X」）与状态徽标仍会正常渲染。
 */
const SHOW_CANCEL_BUTTON = false;

export default function MyPluginsPage() {
  const { t } = useTranslation();
  const [subs, setSubs] = useState<MySub[]>([]);
  const [plugins, setPlugins] = useState<Record<string, Plugin>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [payInfo, setPayInfo] = useState<{ id: string; name?: string; price: number } | null>(null);
  /** 无订阅行时仍要能解绑：记下插件族主行 id，设备数据直接复用 deviceData */
  const [orphanPluginIds, setOrphanPluginIds] = useState<string[]>([]);
  /** CES 设备硬件指纹状态（只读）：键为插件族主行 id；失败静默，不阻塞设备面板 */
  const [fpData, setFpData] = useState<Record<string, DeviceFpResp>>({});

  // 子 TAB：我的插件订阅 | 密钥管理（T302：AI 取数密钥，AiKeysPanel 自包含）
  const [view, setView] = useState<'subs' | 'keys'>('subs');

  // 设备面板：按订阅**行**懒加载（展开时才请求）。
  // ⚠️ 键是订阅行 id 而非 plugin_id（2026-10-12 质检）：同一用户可同时持有个人行+
  // 团队行（同插件），用 plugin_id 会让两张卡的展开态/busy 态互相串联。
  // 数据本身仍按 plugin_id 存（设备就是按 user+plugin 隔离的，两卡看到同一份是对的）。
  const [deviceOpen, setDeviceOpen] = useState<string | null>(null);
  const [deviceData, setDeviceData] = useState<Record<string, DeviceResp>>({});
  const [deviceLoading, setDeviceLoading] = useState<string | null>(null);
  const [deviceBusy, setDeviceBusy] = useState<string | null>(null);
  // 内联改名：一次只允许改一行（`${pluginId}:${deviceId}`），避免多点并发写同一张表
  const [renameKey, setRenameKey] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  /** 拉取 CES 指纹状态（只读；非 CES 不调用；失败静默，不影响设备面板） */
  const loadFp = async (rootPluginId: string) => {
    try {
      const res = await apiFetch(
        `/api/ces/device-fp/mine?pluginId=${encodeURIComponent(rootPluginId)}`,
      );
      if (!res.ok) return;
      const data: DeviceFpResp = await res.json();
      setFpData((prev) => ({ ...prev, [rootPluginId]: data }));
    } catch {
      /* 静默：指纹状态是附加信息，拉取失败不挡设备管理 */
    }
  };

  const preloadFp = async (rootPluginIds: string[]) => {
    await Promise.all(rootPluginIds.map((id) => loadFp(id)));
  };

  const load = async () => {
    if (!getUserId()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [mineRes, listRes] = await Promise.all([
        apiFetch('/api/plugins/mine'),
        apiFetch('/api/plugins'),
      ]);
      // 失败时保留旧数据，绝不用空数组覆盖（否则一次抖动会把列表清空）
      let mine: MySub[] = [];
      if (mineRes.ok) {
        mine = await mineRes.json();
        setSubs(mine);
        setError(null);
        /* 2026-09-27 预取设备数：设备数据以前是「展开面板才拉」，于是收起状态下
         * 「已授权 N/M 台设备」只能显示兜底值 `?? 0` / `?? 2` —— 用户看到「0/2」，
         * 点开却变成真实的「1/1」，第一反应是「数字不对/有 bug」。
         * 这里对所有订阅各拉一次（只读接口），让收起时也是真值。
         * 2026-11-14：设备面板改为**任何订阅状态都渲染**（失效卡也要能解绑），
         * 预取不再只挑有效订阅，否则失效卡收起态会显示兜底数字。
         * 2026-10-12 质检：按 plugin_id 去重 —— 同一用户可同时持有个人行+团队行
         * （0035），两条行的 plugin_id 相同，旧实现会对同一插件并发打两次 /devices。
         * （indexOf 去重而非 Set 展开：tsconfig target 低于 es2015。） */
        const preloadIds = mine.map((s) => s.plugin_id);
        preloadDevices(preloadIds.filter((id, i) => preloadIds.indexOf(id) === i));
      } else {
        setError(t('plugins.loadFailed'));
      }
      if (listRes.ok) {
        const list: Plugin[] = await listRes.json();
        const map: Record<string, Plugin> = {};
        for (const p of list) map[p.id] = p;
        setPlugins(map);
        // CES 设备硬件指纹（只读；账号页只对 CES 主插件拉一次）
        const cesRootIds = list.filter((p) => p.slug === CES_SLUG).map((p) => p.id);
        if (cesRootIds.length) void preloadFp(cesRootIds);
        /**
         * 「任何状态都能解绑」的最后一环：连订阅行都没有时，页面原本只显示
         * 「暂无数据」，设备彻底没有入口。按插件族主行拉一次设备列表，
         * 数据仍落在 deviceData —— 解绑后 revokeDevice 的 loadDevices 会自然刷新。
         */
        if (!mine.length) {
          const rootIds = list.filter((p) => !p.parent_plugin_id).map((p) => p.id);
          setOrphanPluginIds(rootIds);
          void preloadDevices(rootIds.filter((id, i) => rootIds.indexOf(id) === i));
        } else {
          setOrphanPluginIds([]);
        }
      }
    } catch {
      setError(t('plugins.loadFailed'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadDevices = async (pluginId: string) => {
    setDeviceLoading(pluginId);
    try {
      const res = await apiFetch(`/api/plugins/${pluginId}/devices`);
      if (res.ok) {
        const data = await res.json();
        setDeviceData((prev) => ({ ...prev, [pluginId]: data }));
      } else {
        // 拉取失败必须说出来：否则面板显示空态，用户会以为「设备被清空了」
        setNotice(t('plugins.devicesLoadFailed', { code: res.status }));
      }
    } catch {
      setNotice(t('plugins.devicesLoadFailed', { code: t('plugins.networkError') }));
    } finally {
      setDeviceLoading(null);
    }
  };

  /**
   * 预取设备数（收起状态下也要显示真值）。
   *
   * 与 loadDevices 的差异：**不碰 deviceLoading**。展开面板时才需要 loading 观感；
   * 页面初始化时若把每个插件都置成 loading，会让「管理设备」点开一瞬间闪一下空态。
   * 单个失败静默 —— 计数退回兜底值，展开时还有一次真实请求兜着。
   */
  const preloadDevices = async (pluginIds: string[]) => {
    await Promise.all(
      pluginIds.map(async (pluginId) => {
        try {
          const res = await apiFetch(`/api/plugins/${pluginId}/devices`);
          if (!res.ok) return;
          const data = await res.json();
          setDeviceData((prev) => ({ ...prev, [pluginId]: data }));
        } catch {
          /* 静默：展开时再拉 */
        }
      }),
    );
  };

  const toggleDevices = async (subId: string, pluginId: string) => {
    const next = deviceOpen === subId ? null : subId;
    setDeviceOpen(next);
    if (next) await loadDevices(pluginId);
  };

  const handleCancel = async (pluginId: string) => {
    if (!confirm(t('plugins.cancelConfirm'))) return;
    setBusyId(pluginId);
    try {
      const res = await apiFetch(`/api/plugins/${pluginId}/cancel`, {
        method: 'POST',
      });
      // ⚠️ 失败必须说出来。旧实现失败时静默 —— 用户点了「取消订阅」什么也没发生，
      //    以为已经退订（下个月被扣费就是投诉）。
      if (res.ok) {
        const sub = subs.find((x) => x.plugin_id === pluginId);
        setNotice(t('plugins.cancelDone', { date: fmtDate(sub?.expires_at) }));
        load();
      } else {
        setNotice(t('plugins.cancelFailed'));
      }
    } catch {
      setNotice(t('plugins.cancelFailed'));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * 设备改名。成功后**只更新这一行的本地状态**（不整块重拉）：
   * 重拉会把整个设备面板刷成 loading、还会覆盖用户正在编辑的其他行。
   * 失败必须说出来 —— 改名静默失败，用户会以为已经改好，下次登录看到旧名再改一次，
   * 而「改了没生效」这件事本身没有任何可观测的地方。
   */
  const renameDevice = async (subId: string, pluginId: string, deviceId: string, name: string) => {
    const clean = name.trim();
    if (!clean) return;
    const key = `${subId}:${deviceId}`;
    setDeviceBusy(key);
    try {
      const res = await apiFetch(
        `/api/plugins/${pluginId}/devices/${encodeURIComponent(deviceId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_name: clean }),
        },
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const saved = data?.device_name || clean;
        setDeviceData((prev) => {
          const cur = prev[pluginId];
          if (!cur) return prev;
          return {
            ...prev,
            [pluginId]: {
              ...cur,
              devices: cur.devices.map((d) =>
                d.device_id === deviceId
                  ? { ...d, device_name: saved, name_custom: true }
                  : d,
              ),
            },
          };
        });
        setRenameKey(null);
        setRenameValue('');
        setNotice(t('plugins.renameDone', { name: saved }));
      } else {
        setNotice(t('plugins.renameFailed'));
      }
    } catch {
      setNotice(t('plugins.renameFailed'));
    } finally {
      setDeviceBusy(null);
    }
  };

  /**
   * 解绑一台设备。
   *
   * ⚠️ 2026-09-27：失败必须说出来。旧实现是 `if (res.ok) await loadDevices(...)`，
   * 失败路径完全静默 —— 用户点了「解绑」，页面一动不动、没有任何提示，
   * 既不知道是没解绑成功还是界面没刷新，插件那边也还持有有效令牌继续能用。
   * 现在按 HTTP 状态码给可操作文案（与 cancel / rename 同一条约定）。
   */
  const revokeDevice = async (subId: string, pluginId: string, deviceId: string) => {
    if (!confirm(t('plugins.revokeConfirm'))) return;
    setDeviceBusy(`${subId}:${deviceId}`);
    try {
      const res = await apiFetch(
        `/api/plugins/${pluginId}/devices/${encodeURIComponent(deviceId)}`,
        { method: 'DELETE' },
      );
      if (res.ok) {
        await loadDevices(pluginId);
        setNotice(t('plugins.revokeDone'));
      } else if (res.status === 404) {
        // 常见于「这份记录已经不在库里了」：本地列表过期，刷新一次即为最新
        await loadDevices(pluginId);
        setNotice(t('plugins.revokeGone'));
      } else {
        setNotice(t('plugins.revokeFailed', { code: res.status }));
      }
    } catch {
      setNotice(t('plugins.revokeFailed', { code: t('plugins.networkError') }));
    } finally {
      setDeviceBusy(null);
    }
  };

  const revokeAll = async (subId: string, pluginId: string) => {
    if (!confirm(t('plugins.resetDevicesConfirm'))) return;
    setDeviceBusy(`${subId}:all`);
    try {
      const res = await apiFetch(`/api/plugins/${pluginId}/reset-devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        /* ★ 带上 subscription_id：按钮挂在**这一张卡**里，只应解绑本卡名下的设备。
         * 不带的话后端会把这台插件下本人全部设备一起清掉 —— 用户在「基础版」卡上
         * 点一下，Team 专业版那台也被解绑，界面与副作用完全对不上（2026-10-29）。 */
        body: JSON.stringify({ subscription_id: subId }),
      });
      if (res.ok) {
        await loadDevices(pluginId);
        setNotice(t('plugins.revokeAllDone'));
      } else {
        setNotice(t('plugins.revokeFailed', { code: res.status }));
      }
    } catch {
      setNotice(t('plugins.revokeFailed', { code: t('plugins.networkError') }));
    } finally {
      setDeviceBusy(null);
    }
  };

  /**
   * 权益判定。**必须与后端 `isSubscriptionEntitled`（plugin-auth.util.ts）逐条对齐**：
   * active / cancelled 且未到期 → 有权；expired → 无权（即使 expires_at 在未来，
   * 那是后台强制终止的语义，前端不能把它显示成「还能用」）。
   *
   * 2026-09-26 修正：旧判定写死 `status === 'active'`，于是「取消订阅」一按，
   * 页面上设备面板、剩余天数全部消失，看起来像被断供了 —— 而权益其实还在。
   */
  const isEntitled = (s: MySub) =>
    (s.status === 'active' || s.status === 'cancelled') &&
    new Date(s.expires_at).getTime() > Date.now();

  /**
   * 历史设备（`subscription_id` 为空）挂到哪张卡。
   *
   * ⚠️ 位置不能上移：`isEntitled` 是 const 箭头函数，放到它的声明之前会踩 TDZ
   *    （`Cannot access 'isEntitled' before initialization` —— 2026-10-09 同一份代码
   *    在 useMemo 里踩过，tsc 查不出来，只有真渲染才崩）。
   *
   * 0046 已把所有存量设备回填了归属（生产实测未归属 0 台），但代码必须兜住漏网数据：
   * 一张卡只显示「本卡设备」之后，无归属的设备会**谁都看不到、也解绑不了**，
   * 白占一个名额。统一挂到第一张卡上（只挂一次，不会在多张卡里重复出现）。
   *
   * 2026-11-14：不再挑「第一张有效卡」—— 全过期时没有有效卡，无归属设备会挂到
   * 一张用户看不见的卡上；设备面板改为无条件渲染后，挂第一张卡即可一直可见可解绑。
   */
  const fallbackSubId = subs[0]?.id;

  /**
   * 账号里是否还有**有效的团队档**（可授权账号数 > 1）。
   *
   * 用途只有一个：在个人档卡片上标注「本档不含 AI，AI 由你的团队专业版提供」。
   * 没有这行说明时，用户在同一账号下换到绑基础版的机器会发现 AI 消失，
   * 看起来像 bug（2026-10-29 用户实测场景：微软浏览器绑基础版却能用 AI，
   * 修正为设备级鉴权后，这台机器就该没有 AI —— 需要一句话解释「为什么」）。
   */
  const hasEntitledTeamPlan = subs.some(
    (x) => isEntitled(x) && Number(x.seats ?? 0) > 1,
  );

  const statusLabel = (s: MySub) => {
    if (s.status === 'cancelled') return isEntitled(s) ? t('plugins.cancelledUntil') : t('plugins.expired');
    if (isEntitled(s)) return t('plugins.active');
    return t('plugins.expired');
  };
  const statusColor = (s: MySub) => {
    if (s.status === 'cancelled') {
      return isEntitled(s)
        ? 'bg-amber-50 text-amber-700 border-amber-200'
        : 'bg-neutral-100 text-neutral-500 border-neutral-200';
    }
    if (isEntitled(s)) return 'bg-green-50 text-green-700 border-green-200';
    return 'bg-amber-50 text-amber-700 border-amber-200';
  };

  const fmtDate = (v?: string | null) =>
    v ? new Date(v).toLocaleDateString('zh-CN') : '—';

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-10">
      <AccountNav />
      <h1 className="text-2xl font-bold mb-1">{t('plugins.myTitle')}</h1>
      <p className="text-sm text-neutral-500 mb-4">{t('plugins.myHint')}</p>

      {/* 子 TAB（默认「我的插件订阅」，与改版前完全一致） */}
      <div className="flex gap-1 mb-6 border-b border-neutral-200">
        {(
          [
            ['subs', t('plugins.tabSubs')],
            ['keys', t('plugins.tabKeys')],
          ] as const
        ).map(([v, text]) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={`text-sm px-4 py-2 -mb-px border-b-2 transition-colors ${
              view === v
                ? 'border-brand-600 text-brand-600 font-semibold'
                : 'border-transparent text-neutral-500 hover:text-neutral-800'
            }`}
          >
            {text}
          </button>
        ))}
      </div>

      {error && (
        <div className="mb-4 text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button onClick={load} className="shrink-0 underline">
            {t('plugins.retry')}
          </button>
        </div>
      )}

      {notice && (
        <div className="mb-4 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button
            onClick={() => setNotice(null)}
            className="shrink-0 text-lg leading-none text-amber-500 hover:text-amber-700"
            aria-label="close"
          >
            ×
          </button>
        </div>
      )}

      {view === 'subs' &&
      (!getUserId() ? (
        <div className="text-sm text-neutral-400">
          {t('plugins.needLogin')}
          <Link href="/auth" className="text-brand-600 hover:underline">
            {t('nav.login')}
          </Link>
        </div>
      ) : loading ? (
        <div className="py-10 text-center text-sm text-neutral-400">{t('plugins.loading')}</div>
      ) : subs.length === 0 ? (
        <div className="space-y-3">
          <div className="py-10 text-center text-sm text-neutral-400">
            {t('home.noData')} ·{' '}
            <Link href="/plugins" className="text-brand-600 hover:underline">
              {t('plugins.goMarket')}
            </Link>
          </div>
          {/* 无订阅行也保留解绑入口：数据来自 deviceData，解绑后由 loadDevices 自动刷新 */}
          {orphanPluginIds.map((pid) => {
            const rows = deviceData[pid]?.devices ?? [];
            if (!rows.length) return null;
            return (
              <div key={pid} className="bg-white border border-neutral-200 rounded-xl p-4">
                <div className="font-semibold text-sm text-neutral-900">
                  {t('plugins.orphanDevicesTitle')}
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-neutral-500">
                  {t('plugins.orphanDevicesHint')}
                </p>
                <ul className="mt-3 space-y-2">
                  {rows.map((d) => {
                    const busyKey = `orphan:${pid}:${d.device_id}`;
                    return (
                      <li key={d.device_id} className="flex items-center justify-between gap-3">
                        <div className="min-w-0 text-xs text-neutral-700 truncate">
                          {d.device_name || t('plugins.unknownDevice')}
                          {d.platform ? ` · ${d.platform}` : ''}
                        </div>
                        <button
                          onClick={() => revokeDevice(`orphan:${pid}`, pid, d.device_id)}
                          disabled={deviceBusy === busyKey}
                          className="shrink-0 text-[11px] text-red-600 border border-red-200 rounded-md px-2 py-1 hover:bg-red-50 disabled:opacity-50"
                        >
                          {deviceBusy === busyKey ? t('plugins.revoking') : t('plugins.revoke')}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="space-y-3">
          {subs.map((s) => {
            const p = plugins[s.plugin_id];
            const valid = isEntitled(s);
            const cancelled = s.status === 'cancelled';
            const viaTeam = !!s.via_team;
            // 团长 vs 成员：团长看「团队版」+ 管理入口；成员看「由团队提供」。
            // 之前统一显示「由团队提供」，团长误以为买的还是个人版（2026-10-12 实测反馈）。
            const teamOwner = viaTeam && (!!s.is_team_owner || s.user_id === getUserId());
            // 卡片标题（0042 一档一行）：订阅行的 plugin_id 就是用户**买的那个商品**，
            // 直接取它的名字即可 —— 买过基础版显示「基础版」、买过 Pro 显示「Pro 标准版」、
            // 买过试用显示「新用户试用」，到期也保留，不再被后一次购买覆盖。
            // 只有商品被下架/本次列表加载失败时才退到中性文案（不退回主插件名，
            // 否则年付用户会看到「基础版」以为自己买错了）。
            const displayName = p?.name || t('plugins.tierUnavailable');
            const dd = deviceData[s.plugin_id];
            const open = deviceOpen === s.id;
            /**
             * 团队行（0035 席位制）卖的是**席位**，不是设备：
             * 原实现无条件显示「已授权 N/M 台设备」，M 取商品的设备配额，
             * 团长会以为 3 台设备是 3 个账号（2026-10-28 用户实测反馈）。
             * 团队行改为显示「团队成员 已加入 N/M」，设备管理仍保留（只管本人那 1 台）。
             */
            const isTeamSeat = !!s.team_id;
            const seats = s.seats && s.seats > 0 ? s.seats : 3;
            const members = Math.max(1, Number(s.member_count ?? 1));
            /**
             * ★ 本卡的设备额度（2026-10-29 修正）：**一张订阅卡 = 1 台设备配额**。
             *
             * 旧实现取 `dd.max_devices`，而它是**插件族总量**（在期各档之和）：
             * 用户同时有基础版 + Team 专业版时，基础版卡上显示「已授权 1/2 台设备」，
             * 用户当场判断「基础版能绑 2 台」—— 与产品口径直接冲突。
             * 现在按 `subscription_id === 本行 id` 取该行自己的 used/quota；
             * 取不到时按 1 台兜底（历史设备未归属、或老后端没有 tiers 字段）。
             */
            const myTier = dd?.tiers?.find((x) => x.subscription_id === s.id);
            const devUsed = myTier ? myTier.used : 0;
            const devQuota = myTier ? myTier.quota : 1;
            /**
             * ★ 本卡名下的设备（2026-10-29 用户要求）：**一张卡只显示自己的设备**。
             *
             * 旧实现把 `dd.devices`（该插件下本人全部设备）整份渲染在每张卡里，
             * 于是基础版卡展开能看到 Team 专业版那台，只有小徽标区分 —— 用户明确
             * 反馈「自己显示自己的」。现在按 `subscription_id` 过滤；
             * 无归属的历史设备只挂到第一张有效卡（见 fallbackSubId），不会重复出现。
             */
            const myDevices = (dd?.devices ?? []).filter(
              (d) =>
                d.subscription_id === s.id ||
                (s.id === fallbackSubId && !d.subscription_id),
            );
            // CES 设备硬件指纹（只读）：仅 CES 插件显示；平台开关 off 时整块不显示
            const cesRootId = p?.parent_plugin_id || s.plugin_id;
            const isCesPlugin = (plugins[cesRootId] || p)?.slug === CES_SLUG;
            const fpInfo = isCesPlugin ? fpData[cesRootId] : undefined;
            const showFp = !!fpInfo && fpInfo.mode !== 'off';
            return (
              <div key={s.id} className="bg-white border border-neutral-200 rounded-xl p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-neutral-900 truncate">
                      {displayName}
                      {teamOwner ? (
                        <span className="ml-2 align-middle text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 border border-violet-200">
                          {t('plugins.teamBadge')}
                        </span>
                      ) : viaTeam ? (
                        <span className="ml-2 align-middle text-[10px] font-semibold px-1.5 py-0.5 rounded bg-brand-50 text-brand-700 border border-brand-100">
                          {t('plugins.providedByTeam')}
                        </span>
                      ) : null}
                    </div>
                    {/* 团队行显示团名：让团长确认权益挂在哪支团队上（自动建团可能复用旧团） */}
                    {viaTeam && s.team_name && (
                      <div className="text-xs text-neutral-500 mt-0.5 truncate">
                        {t('plugins.teamLabel')}: {s.team_name}
                      </div>
                    )}
                    <div className="text-xs text-neutral-400 mt-0.5">
                      {/* 2026-10-12 四轮质检：失效行原来拼的是 `plugins.active`（「生效中」），
                          于是卡片上「已过期」徽标与副标题「生效中 2026-03-01」自相矛盾。
                          失效行应显示订阅**开始**时间，故用中性的 startedOn。 */}
                      {valid
                        ? `${t('plugins.validUntil')} ${fmtDate(s.expires_at)}`
                        : `${t('plugins.startedOn')} ${fmtDate(s.started_at)}`}
                    </div>
                    {/* 档位能力（2026-10-29 设备级鉴权）：AI 随「团队档 + 该设备绑在这一档」
                        生效。个人档且账号另有团队档时明说一句 —— 否则用户换到绑基础版的
                        机器发现 AI 消失，会当成故障来报。 */}
                    {valid &&
                      (Number(s.seats ?? 0) > 1 ? (
                        <div className="text-xs text-violet-600 mt-0.5">
                          {t('plugins.planHasAi')}
                        </div>
                      ) : hasEntitledTeamPlan ? (
                        <div className="text-xs text-neutral-400 mt-0.5">
                          {t('plugins.planNoAi')}
                        </div>
                      ) : null)}
                  </div>
                  <span
                    className={`shrink-0 text-xs font-semibold px-2.5 py-1 rounded-lg border ${statusColor(s)}`}
                  >
                    {statusLabel(s)}
                  </span>
                </div>

                {/* 取消后权益仍在 → 必须明说，否则用户会以为自己被断供了（甚至来问退款） */}
                {cancelled && valid && (
                  <p className="mt-2 text-[11px] leading-relaxed text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                    {t('plugins.cancelledHint', { date: fmtDate(s.expires_at) })}
                  </p>
                )}

                {/* 2026-11-14：设备面板不再受订阅有效性限制，任何状态都能解绑设备 */}
                {
                  <div className="mt-3 rounded-lg bg-neutral-50 border border-neutral-100 p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs text-neutral-600">
                          {/* 失效卡不显示「N/M 台」：过期档额度为 0 会渲染成「1/0」这种矛盾数字，
                              改成「已绑定 N 台（仍可解绑）」。有效卡逻辑一字不动。 */}
                          {!valid
                            ? dd
                              ? t('plugins.devicesBoundExpired', { n: myDevices.length })
                              : t('plugins.devicesUsedLoading')
                            : isTeamSeat
                              ? t('plugins.teamSeatsUsed', { n: members, max: seats })
                              : dd
                                ? t('plugins.devicesUsed', { n: devUsed, max: devQuota })
                                : t('plugins.devicesUsedLoading')}
                        </div>
                        {/* 团队卡的第二行：团队版**同样**享受一卡一台的绑定权，
                            只是额度按人算（每个成员各占自己那 1 台），与 seats 是两个维度。 */}
                        {valid && isTeamSeat && dd && (
                          <div className="text-xs text-neutral-500 mt-0.5">
                            {t('plugins.teamDeviceUsed', { n: devUsed, max: devQuota })}
                          </div>
                        )}
                        {!open && (
                          <p className="mt-1 text-[11px] leading-relaxed text-neutral-400">
                            {!valid
                              ? t('plugins.expiredDevicesHint')
                              : isTeamSeat
                                ? t('plugins.teamSeatsHint')
                                : t('plugins.activateHint')}
                          </p>
                        )}
                      </div>
                      <button
                        onClick={() => toggleDevices(s.id, s.plugin_id)}
                        className="shrink-0 text-xs text-brand-600 border border-brand-200 rounded-md px-2.5 py-1 hover:bg-brand-50"
                      >
                        {open ? t('plugins.hideDevices') : t('plugins.manageDevices')}
                      </button>
                    </div>

                    {showFp && fpInfo && (
                      <div className="mt-2 rounded-md border border-neutral-200 bg-white px-2.5 py-1.5 text-[11px] leading-relaxed text-neutral-500">
                        <span className="text-neutral-600">{t('plugins.deviceFpTitle')}</span>
                        {typeof fpInfo.remaining_rebinds === 'number' && (
                          <span className="ml-2">
                            {t('plugins.deviceFpRemaining', { n: fpInfo.remaining_rebinds })}
                          </span>
                        )}
                        <div className="mt-0.5 text-neutral-400">{t('plugins.deviceFpHint')}</div>
                      </div>
                    )}

                    {open && (
                      <div className="mt-3 border-t border-neutral-200 pt-3">
                        {deviceLoading === s.plugin_id && !dd ? (
                          <div className="py-3 text-center text-[11px] text-neutral-400">
                            {t('plugins.loading')}
                          </div>
                        ) : !myDevices.length ? (
                          <div className="py-3 text-center text-[11px] text-neutral-400">
                            {t('plugins.noDevicesForPlan')}
                          </div>
                        ) : (
                          <>
                            <ul className="space-y-2">
                            {myDevices.map((d) => {
                              const rowKey = `${s.id}:${d.device_id}`;
                              const editing = renameKey === rowKey;
                              const rowBusy = deviceBusy === rowKey;
                              const fpr = showFp
                                ? fpInfo?.devices?.find((x) => x.device_id === d.device_id)
                                : undefined;
                              const fpv = fpr ? fpStatusView(fpr.fp_status) : null;
                              return (
                                <li
                                  key={d.device_id}
                                  className="flex items-center justify-between gap-3"
                                >
                                  <div className="min-w-0 flex-1">
                                    {editing ? (
                                      <input
                                        autoFocus
                                        value={renameValue}
                                        maxLength={40}
                                        onChange={(e) => setRenameValue(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            renameDevice(s.id, s.plugin_id, d.device_id, renameValue);
                                          } else if (e.key === 'Escape') {
                                            setRenameKey(null);
                                            setRenameValue('');
                                          }
                                        }}
                                        placeholder={t('plugins.renamePlaceholder')}
                                        className="w-full text-xs text-neutral-800 border border-brand-300 rounded-md px-2 py-1 focus:outline-none focus:ring-1 focus:ring-brand-400"
                                      />
                                    ) : (
                                      <>
                                        <div className="text-xs text-neutral-800 truncate">
                                          {d.device_name || t('plugins.unknownDevice')}
                                          {d.platform ? (
                                            <span className="text-neutral-400">
                                              {' '}
                                              · {d.platform}
                                            </span>
                                          ) : null}
                                          {d.name_custom ? (
                                            <span
                                              title={t('plugins.nameCustomHint')}
                                              className="ml-1.5 text-[10px] text-brand-600 border border-brand-200 rounded px-1"
                                            >
                                              {t('plugins.nameCustomBadge')}
                                            </span>
                                          ) : null}
                                          {d.pending ? (
                                            <span className="ml-1.5 text-[10px] text-amber-600 border border-amber-200 rounded px-1">
                                              {t('plugins.devicePending')}
                                            </span>
                                          ) : null}
                                          {/* 档位徽标已移除（2026-10-29）：一张卡只列本卡设备，
                                              每台的档位恒等于卡标题，再挂徽标是重复信息。 */}
                                        </div>
                                        <div className="text-[11px] text-neutral-400">
                                          {t('plugins.lastSeen')} {fmtDate(d.last_seen_at)}
                                          {fpv ? (
                                            <span className={`ml-2 ${fpv.cls}`}>
                                              · {t(fpv.key)}
                                            </span>
                                          ) : null}
                                        </div>
                                      </>
                                    )}
                                  </div>
                                  <div className="shrink-0 flex items-center gap-1.5">
                                    {editing ? (
                                      <>
                                        <button
                                          onClick={() =>
                                            renameDevice(s.id, s.plugin_id, d.device_id, renameValue)
                                          }
                                          disabled={rowBusy || !renameValue.trim()}
                                          className="text-[11px] text-white bg-brand-600 rounded-md px-2 py-1 hover:bg-brand-700 disabled:opacity-50"
                                        >
                                          {rowBusy ? t('plugins.saving') : t('plugins.renameSave')}
                                        </button>
                                        <button
                                          onClick={() => {
                                            setRenameKey(null);
                                            setRenameValue('');
                                          }}
                                          disabled={rowBusy}
                                          className="text-[11px] text-neutral-500 border border-neutral-200 rounded-md px-2 py-1 hover:bg-neutral-100 disabled:opacity-50"
                                        >
                                          {t('plugins.renameCancel')}
                                        </button>
                                      </>
                                    ) : (
                                      <>
                                        <button
                                          onClick={() => {
                                            setRenameKey(rowKey);
                                            setRenameValue(d.device_name || '');
                                          }}
                                          className="text-[11px] text-brand-600 border border-brand-200 rounded-md px-2 py-1 hover:bg-brand-50"
                                        >
                                          {t('plugins.rename')}
                                        </button>
                                        <button
                                          onClick={() => revokeDevice(s.id, s.plugin_id, d.device_id)}
                                          disabled={rowBusy}
                                          className="text-[11px] text-red-600 border border-red-200 rounded-md px-2 py-1 hover:bg-red-50 disabled:opacity-50"
                                        >
                                          {rowBusy ? t('plugins.revoking') : t('plugins.revoke')}
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </li>
                              );
                            })}
                            </ul>
                          </>
                        )}

                        {!!myDevices.length && (
                          <div className="mt-3 flex justify-end">
                            <button
                              onClick={() => revokeAll(s.id, s.plugin_id)}
                              disabled={deviceBusy === `${s.id}:all`}
                              className="text-[11px] text-neutral-500 border border-neutral-200 rounded-md px-2 py-1 hover:bg-neutral-100 disabled:opacity-50"
                            >
                              {deviceBusy === `${s.id}:all`
                                ? t('plugins.revoking')
                                : t('plugins.resetDevices')}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                }

                <div className="mt-3 flex items-center justify-end gap-2">
                  {/* 0035 补漏：团长在订阅卡上直达团队管理页（邀请/移除成员、改团名）。
                      此前 /teams/[id] 全站无入口，团长买完团队版无处添加成员。 */}
                  {teamOwner && s.team_id && valid && (
                    <Link
                      href={`/teams/${s.team_id}`}
                      className="text-xs text-brand-600 border border-brand-200 rounded-lg px-3 py-1.5 hover:bg-brand-50"
                    >
                      {t('plugins.manageTeam')}
                    </Link>
                  )}
                  {/* 席位制（0035）：团队覆盖的**成员**不显示续费——订阅实体在团长/团队行上，
                      成员续费个人档不会延长团队权益，只会造成「付了钱没效果」的客诉。
                      ⚠️ 2026-10-12 质检：团长本人的团队行 via_team 也是 true（team_id
                      非空），旧条件 !viaTeam 把团长一起藏了 → 全站没有任何入口能再下
                      团队版的单（市场页对团长也只显示「已订阅」）。故加 || teamOwner。 */}
                  {(!viaTeam || teamOwner) &&
                    (p?.renew_allowed === false ? (
                      /*
                       * 0041 / 0042：一次性权益（试用等 renew_allowed=false 的商品）
                       * 不提供续费入口 —— 收掉入口 + 后端拦截双保险，避免点了报错。
                       */
                      <span className="text-[11px] leading-relaxed text-neutral-400">
                        {t('plugins.renewDisabled')}
                      </span>
                    ) : (
                      <button
                        onClick={() => {
                          // 0042（一档一行）：续费 = 再买一次「这一行的商品」。
                          // s.plugin_id 就是用户当初买的那个商品，价格、时长、限购
                          // 全部由它决定 —— 不再有任何「按 tier 推断档位」的分支，
                          // 也就不可能把年付用户按 ¥49/月 续费（少给 335 天）。
                          if (!p) {
                            setNotice(t('plugins.tierUnavailable'));
                            return;
                          }
                          setPayInfo({
                            id: p.id,
                            name: p.name,
                            price: p.price_monthly_cents || 0,
                          });
                        }}
                        className="text-xs text-white bg-brand-600 rounded-lg px-3 py-1.5 hover:bg-brand-700"
                      >
                        {valid ? t('plugins.renew') : t('plugins.resubscribe')}
                      </button>
                    ))}
                  {/* cancelled 后不再显示「取消订阅」：再点一次毫无意义，只会让用户
                      以为上次没生效。想恢复就点「续费」（会顺延，不吞剩余天数）。
                      另外受 SHOW_CANCEL_BUTTON 总开关控制（见文件顶部说明），当前为隐藏。 */}
                  {SHOW_CANCEL_BUTTON && s.status === 'active' && valid && (
                    <button
                      onClick={() => handleCancel(s.plugin_id)}
                      disabled={busyId === s.plugin_id}
                      className="text-xs text-red-600 border border-red-200 rounded-lg px-3 py-1.5 hover:bg-red-50 disabled:opacity-50"
                    >
                      {t('plugins.cancel')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ))}

      {view === 'keys' && <AiKeysPanel onNotice={setNotice} />}

      {payInfo && (
        <PluginCheckoutModal
          pluginId={payInfo.id}
          pluginName={payInfo.name}
          priceCents={payInfo.price}
          onClose={() => setPayInfo(null)}
          onPaid={() => {
            setPayInfo(null);
            load();
          }}
        />
      )}
    </div>
  );
}
