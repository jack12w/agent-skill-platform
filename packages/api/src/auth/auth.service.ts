import { Injectable, Logger, UnauthorizedException, NotFoundException, BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, IsNull } from 'typeorm';
import { User } from './user.entity';
import { VerificationCode } from './verification-code.entity';
import { Skill } from '../skills/skill.entity';
import { Comment } from '../skills/comment.entity';
import { Subscription } from '../subscriptions/subscription.entity';
import { Notification } from '../subscriptions/notification.entity';
import { OssService } from '../storage/oss.service';
import { MailQueueService } from '../common/mail-queue.service';
import { WechatStateStore } from './wechat-state.store';
import { DistributedStore } from '../common/dist-state.store';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(VerificationCode)
    private codeRepository: Repository<VerificationCode>,
    @InjectRepository(Skill)
    private skillRepository: Repository<Skill>,
    @InjectRepository(Comment)
    private commentRepository: Repository<Comment>,
    private jwtService: JwtService,
    private ossService: OssService,
    private dataSource: DataSource,
    private mailQueue: MailQueueService,
  ) {}

  // ── 微信 OAuth 的 CSRF state ──
  // 存在 Redis 里（跨实例共享），进程内存仅作 Redis 不可用时的兜底。
  // 单容器时行为与原先一致；扩成多副本后仍能正确校验，不会大面积登录失败。
  private readonly wechatStates = new WechatStateStore<Record<string, never>>('wx:oauth:state');
  /** 绑定态额外记录发起绑定的 userId，回调据此把 openid 落到正确账号 */
  private readonly wechatBindStates = new WechatStateStore<{ userId: string }>('wx:bind:state');

  async register(email: string, pass: string, name: string, code?: string, referralCode?: string) {
    // 验证码必填，防止绕过邮箱验证直接注册
    if (!code) throw new BadRequestException('验证码必填');
    // 事务包裹：校验并消费验证码 + 创建用户。任一步失败整体回滚，
    // 验证码的 used=true 不会被误提交，用户可用同一验证码重试，避免「验证码错误」误报。
    return this.dataSource.transaction(async (manager) => {
      await this.verifyCode(email, code, manager);
      // 提前拦截重复注册：给出明确提示而非靠唯一约束抛 500，且不会烧掉验证码
      const existing = await manager.getRepository(User).findOne({ where: { email } });
      if (existing) throw new BadRequestException('该邮箱已注册，请直接登录');
      // 邀请归因（迁移 0034）：注册时绑定一次终身不变。码无效就静默忽略（不挡注册），
      // 新用户此时还没有自己的邀请码，天然不存在自邀。
      let referred_by: string | null = null;
      if (referralCode) {
        // 大小写/空白容错，与 claimReferral 同口径（2026-10-12 质检）
        const code = String(referralCode).trim().toUpperCase();
        if (code) {
          const referrer = await manager
            .getRepository(User)
            .findOne({ where: { referral_code: code } });
          if (referrer) referred_by = referrer.id;
        }
      }
      const salt = await bcrypt.genSalt();
      const password_hash = await bcrypt.hash(pass, salt);
      const user = manager.getRepository(User).create({ email, password_hash, name, referred_by });
      const saved = await manager.getRepository(User).save(user);
      const payload = { sub: saved.id, email: saved.email, role: saved.role };
      return {
        access_token: await this.jwtService.signAsync(payload),
        user: { id: saved.id, email: saved.email, name: saved.name, avatar_url: saved.avatar_url },
      };
    });
  }

  async login(email: string, pass: string) {
    const user = await this.userRepository.findOne({
      where: { email },
      select: ['id', 'email', 'password_hash', 'name', 'avatar_url', 'role'],
    });
    if (user && (await bcrypt.compare(pass, user.password_hash))) {
      const payload = { sub: user.id, email: user.email, role: user.role };
      // 登录成功即记一笔当日活跃（兜底：登录请求本身不带 token，中间件不会触发）
      this.userRepository
        .query(
          `INSERT INTO user_daily_active (user_id, day) VALUES ($1, CURRENT_DATE)
           ON CONFLICT (user_id, day) DO NOTHING`,
          [user.id],
        )
        .catch(() => {});
      return {
        access_token: await this.jwtService.signAsync(payload),
        user: { id: user.id, email: user.email, name: user.name, avatar_url: user.avatar_url },
      };
    }
    throw new UnauthorizedException();
  }

  async updateProfile(userId: string, data: { name?: string; avatar_url?: string; bio?: string; tags?: string[] }) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (data.name !== undefined) user.name = data.name;
    if (data.avatar_url !== undefined) user.avatar_url = data.avatar_url;
    if (data.bio !== undefined) user.bio = data.bio;
    if (data.tags !== undefined) user.tags = data.tags;
    await this.userRepository.save(user);
    return { id: user.id, email: user.email, name: user.name, avatar_url: user.avatar_url, bio: user.bio, tags: user.tags };
  }

  // 返回当前登录用户的完整资料（含 bio / tags），供前端挂载时同步 localStorage
  async getMe(userId: string) {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: ['id', 'email', 'name', 'avatar_url', 'bio', 'tags', 'role', 'email_verified', 'wechat_openid', 'wechat_openid_oa', 'wechat_openid_site', 'password_hash'],
    });
    if (!user) throw new NotFoundException('User not found');
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      avatar_url: user.avatar_url,
      bio: user.bio,
      tags: user.tags,
      role: user.role,
      wechatBound: !!(user.wechat_openid || user.wechat_openid_oa || user.wechat_openid_site),
      emailVerified: user.email_verified,
      hasPassword: !!user.password_hash,
    };
  }

  async updateAvatar(userId: string, fileBuffer: Buffer, mimetype: string) {
    const ext = mimetype === 'image/png' ? 'png' : mimetype === 'image/jpeg' ? 'jpg' : 'png';
    const objectKey = `avatars/${userId}.${ext}`;
    const url = await this.ossService.putBuffer(objectKey, fileBuffer, mimetype);
    await this.userRepository.update(userId, { avatar_url: url });
    const user = await this.userRepository.findOne({ where: { id: userId } });
    return { id: user!.id, email: user!.email, name: user!.name, avatar_url: url };
  }

  // ── 邮箱验证码 ───────────────────────────
  // 应用层限流（原为进程内 static Map，多副本下每个副本各计一份 → 冷却/锁定力度被稀释 N 倍，
  // 6 位验证码的暴力枚举窗口随之放大 N 倍。已迁入 Redis 跨副本共享，进程内存仅作降级兜底）：
  //  - sendCooldown：同邮箱两次「获取验证码」最小间隔，防狂点打满 SMTP 连接池
  //  - verifyAttempts：同邮箱验证码错误累计次数，超限锁定一段时间，防暴力枚举 6 位码
  private readonly sendCooldown = new DistributedStore('auth:send:cd'); // email -> 下次允许发送的时间戳
  private readonly verifyAttempts = new DistributedStore('auth:verify:attempts'); // email -> 窗口内错误次数
  private static readonly SEND_COOLDOWN_MS = 60 * 1000; // 同邮箱 60s 冷却
  private static readonly MAX_VERIFY_ATTEMPTS = 5; // 窗口内最多 5 次错误
  private static readonly VERIFY_WINDOW_SEC = 10 * 60; // 计数窗口 10 分钟（固定窗口，非滑动）

  async sendVerificationCode(email: string) {
    const now = Date.now();
    // 同邮箱发送冷却：命中则直接拒绝，不落库、不发信（防狂点耗尽连接池）
    const nextAllowed = Number(await this.sendCooldown.get(email)) || 0;
    if (now < nextAllowed) {
      const wait = Math.ceil((nextAllowed - now) / 1000);
      throw new BadRequestException(`验证码发送过于频繁，请 ${wait} 秒后再试`);
    }
    // TTL 与冷却时长一致：到点自动失效，无需额外清理逻辑
    await this.sendCooldown.set(
      email,
      String(now + AuthService.SEND_COOLDOWN_MS),
      AuthService.SEND_COOLDOWN_MS / 1000,
    );

    // P2-1 数据卫生：惰性清理该邮箱已使用/已过期的旧验证码，避免 verification_codes 表无限膨胀。
    // 每次获取新码时触发，无需额外定时任务依赖；仅删 junk（保留本次即将写入的未用记录之外）。
    await this.codeRepository.delete({ email, used: true });
    await this.codeRepository
      .createQueryBuilder()
      .delete()
      .from(VerificationCode)
      .where('email = :email AND expires_at < :now', { email, now: new Date() })
      .execute();

    // 生成 6 位密码学安全随机验证码（crypto.randomInt 均匀分布，不可预测；
    // 旧实现 Math.random() 非密码学安全，理论上可被预测/枚举）
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const expires_at = new Date(Date.now() + 10 * 60 * 1000); // 10 分钟有效

    await this.codeRepository.save({ email, code, used: false, expires_at });

    // 后台发送邮件，不阻塞 HTTP 响应：避免突发注册时请求被 SMTP 连接池排队阻塞
    // （曾导致「获取验证码」转圈约 40s）。用户立即收到「已发送」，邮件由后台投递。
    void this.sendOtpMail(email, code);

    // 仅非生产环境且未配置 SMTP 时，在响应中回吐明文码方便本地调试。
    // 生产环境绝不返回 code（防 P1-6 验证码/凭据泄露）。
    if (process.env.NODE_ENV !== 'production' && !process.env.SMTP_USER) {
      return { message: '验证码已生成（SMTP 未配置，验证码仅返回本次响应）', code, expires_in: 600 };
    }
    // 邮件为后台投递，无法即时确认送达：给中性提示，避免用户误判「码错」而反复重试（P1-2）
    return { message: '验证码已发送，若几分钟内未收到，请检查垃圾箱', expires_in: 600 };
  }

  /** 后台发送 OTP 邮件（不阻塞请求）：交给邮件队列异步投递，失败仅记录日志 */
  private sendOtpMail(email: string, code: string) {
    this.mailQueue.sendOtp(email, code);
  }

  // manager 可选：传入时复用调用方事务，保证「校验+消费+建用户」原子回滚
  private async verifyCode(email: string, code: string, manager?: EntityManager) {
    // 尝试次数限制（防暴力枚举 6 位码）：窗口内错误达上限则暂时锁定该邮箱
    // 计数跨副本共享，窗口随首次错误固定（不因后续错误续期，避免持续试探永远出不了窗口）
    const cnt = await this.verifyAttempts.getCount(email);
    if (cnt >= AuthService.MAX_VERIFY_ATTEMPTS) {
      throw new BadRequestException('验证码错误次数过多，请稍后重试');
    }
    const repo = manager ? manager.getRepository(VerificationCode) : this.codeRepository;
    const record = await repo.findOne({
      where: { email, code, used: false },
      order: { created_at: 'DESC' },
    });
    if (!record || new Date() > record.expires_at) {
      // 记一次失败（record 为空=码错，或已过期都计入，防枚举）
      await this.bumpVerifyAttempts(email);
      throw new BadRequestException(record ? '验证码已过期' : '验证码错误');
    }
    // 原子消费：仅当 used=false 时才置 true，并校验 affected 行数，
    // 并发场景下败者 update 命中 0 行 → 抛错，避免同一验证码被重复消费
    const result = await repo.update({ id: record.id, used: false }, { used: true });
    if (result.affected === 0) {
      await this.bumpVerifyAttempts(email);
      throw new BadRequestException('验证码错误');
    }
    // 校验成功：清零该邮箱失败计数。
    // 刻意**不 await**：此处正处在调用方（注册/重置密码）的 DB 事务内，且刚 UPDATE 过
    // 验证码行、持有行锁；等 Redis 回执（最坏 1s 超时）会白白拉长行锁持有时间。
    // 清零丢失可接受：计数本就有 10 分钟窗口，残留计数只会让用户下次多等，不影响安全。
    void this.verifyAttempts.reset(email).catch(() => {});
  }

  /** 累加某邮箱的验证码错误次数（固定窗口，用于暴力枚举防护） */
  private async bumpVerifyAttempts(email: string): Promise<void> {
    await this.verifyAttempts.incr(email, AuthService.VERIFY_WINDOW_SEC);
  }

  // ── 忘记密码 ───────────────────────────
  async resetPassword(email: string, code: string, newPassword: string) {
    if (!code) throw new BadRequestException('验证码不能为空');
    // 同样用事务包裹，保证验证码消费与密码更新原子：失败回滚，验证码可重试
    return this.dataSource.transaction(async (manager) => {
      await this.verifyCode(email, code, manager);
      const user = await manager.getRepository(User).findOne({ where: { email } });
      if (!user) throw new NotFoundException('该邮箱未注册');
      const salt = await bcrypt.genSalt();
      user.password_hash = await bcrypt.hash(newPassword, salt);
      await manager.getRepository(User).save(user);
      return { message: '密码已重置，请使用新密码登录' };
    });
  }

  // ── 微信登录 ─────────────────────────────
  // 微信登录总开关：关闭后所有微信链路（登录 / 绑定）在 API 层直接拒绝
  private assertWechatLoginEnabled() {
    if (process.env.WECHAT_LOGIN_ENABLED !== 'true') {
      throw new BadRequestException('微信登录未启用');
    }
  }

  async getWechatAuthUrl() {
    this.assertWechatLoginEnabled();
    const appId = process.env.WECHAT_APPID;
    // 网站应用(PC 扫码/绑定)与公众号是两套独立 AppID/OpenID 命名空间，
    // 绝不可静默回退到公众号 AppID，否则 openid 落错列 → 账号分裂。
    // 生产必须显式配置 WECHAT_APPID，缺失即禁用本路径而非带着错 AppID 跑。
    if (!appId) throw new BadRequestException('网站应用微信登录未配置（WECHAT_APPID）');
    const redirectUri = encodeURIComponent(
      process.env.WECHAT_REDIRECT_URI || `${process.env.PUBLIC_BASE_URL}/api/auth/wechat/callback`
    );
    const state = crypto.randomBytes(16).toString('hex');
    // 存入 Redis（5 分钟 TTL），回调时原子消费，防止 CSRF 与重放
    await this.wechatStates.put(state, {});
    return {
      url: `https://open.weixin.qq.com/connect/qrconnect?appid=${appId}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_login&state=${state}#wechat_redirect`,
      state,
    };
  }

  // ── 微信身份统一查找（双 openid 命名空间 + unionid 归并） ──
  // 公众号(oa) 与 网站应用(site) 的 openid 互不通用；同一微信用户跨入口靠 unionid 归并。
  // 旧列 wechat_openid 仅作历史兜底（单列时代留下的账号），新流程不再写入。
  private async findUserByWechatIdentity(ids: { oaOpenid?: string; siteOpenid?: string; unionid?: string }) {
    const select: (keyof User)[] = [
      'id', 'email', 'name', 'avatar_url',
      'wechat_openid', 'wechat_openid_oa', 'wechat_openid_site', 'wechat_unionid', 'role',
    ];
    if (ids.oaOpenid) {
      const u = await this.userRepository.findOne({ where: { wechat_openid_oa: ids.oaOpenid }, select });
      if (u) return u;
    }
    if (ids.siteOpenid) {
      const u = await this.userRepository.findOne({ where: { wechat_openid_site: ids.siteOpenid }, select });
      if (u) return u;
    }
    if (ids.unionid) {
      const u = await this.userRepository.findOne({ where: { wechat_unionid: ids.unionid }, select });
      if (u) return u;
    }
    const legacyOpenid = ids.oaOpenid || ids.siteOpenid;
    if (legacyOpenid) {
      const u = await this.userRepository.findOne({ where: { wechat_openid: legacyOpenid }, select });
      if (u) return u;
    }
    return null;
  }

  async wechatCallback(code: string, state: string) {
    this.assertWechatLoginEnabled();
    // Verify state to prevent CSRF attacks
    // take() 原子「读取并删除」：state 只会被消费一次，且跨实例可见
    const stored = await this.wechatStates.take(state);
    if (!stored) {
      throw new BadRequestException('Invalid or expired state parameter');
    }

    const appId = process.env.WECHAT_APPID;
    // 网站应用(PC 扫码/绑定)与公众号是两套独立 AppID/OpenID 命名空间，
    // 绝不可静默回退到公众号 AppID，否则 openid 落错列 → 账号分裂。
    // 生产必须显式配置 WECHAT_APPID，缺失即禁用本路径而非带着错 AppID 跑。
    if (!appId) throw new BadRequestException('网站应用微信登录未配置（WECHAT_APPID）');
    const appSecret = process.env.WECHAT_APPSECRET;
    if (!appSecret) throw new BadRequestException('WeChat AppSecret not configured');
    // 1. 用 code 交换 access_token
    const tokenRes = await fetch(
      `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${appId}&secret=${appSecret}&code=${code}&grant_type=authorization_code`
    );
    const tokenData = await tokenRes.json();
    if (tokenData.errcode) {
      throw new BadRequestException(`微信登录失败: ${tokenData.errmsg}`);
    }

    const { openid, unionid, access_token } = tokenData;

    // 2. 获取用户信息
    const userRes = await fetch(
      `https://api.weixin.qq.com/sns/userinfo?access_token=${access_token}&openid=${openid}`
    );
    const wechatUser = await userRes.json();

    // 3. 查找或创建用户
    // PC 扫码(网站应用) openid 落 wechat_openid_site 列；同一微信的公众号入口靠 unionid 归并，
    // 避免同一用户在 PC/微信内两个入口分裂成两个账号（各自 role 不同，
    // 典型表现：邮箱登录是 admin，微信登录却落到 role='user' 的小号）。
    let user = await this.findUserByWechatIdentity({ siteOpenid: openid, unionid });
    if (user) {
      let dirty = false;
      if (user.wechat_openid_site !== openid) { user.wechat_openid_site = openid; dirty = true; }
      if (unionid && user.wechat_unionid !== unionid) { user.wechat_unionid = unionid; dirty = true; }
      if (dirty) await this.userRepository.save(user);
    } else {
      user = this.userRepository.create({
        email: null,
        password_hash: '',
        name: wechatUser.nickname || '微信用户',
        wechat_openid_site: openid,
        wechat_unionid: unionid || null,
        email_verified: false,
        avatar_url: wechatUser.headimgurl || null,
      });
      await this.userRepository.save(user);
    }

    const payload = { sub: user.id, email: user.email, role: user.role };
    return {
      access_token: await this.jwtService.signAsync(payload),
      user: { id: user.id, email: user.email, name: user.name, avatar_url: user.avatar_url },
    };
  }

  // ── 微信内网页授权静默登录（snsapi_base，微信内置浏览器用） ──
  // 与 PC 弹窗扫码(qrconnect)不同：用户在微信内打开网页时，点需要登录的操作(创建团队/上传技能)
  // 直接静默授权，无需跳转邮箱登录页；openid 查/建逻辑复用下方同一套，避免账号分裂。
  // scope 说明：snsapi_base 静默无感但拿不到 unionid；snsapi_userinfo 弹一次授权页、可拿 unionid。
  // 流程默认 base 先行（老用户无感），新用户由 mp-callback 识别后升级为 userinfo 再授权一次。
  async getWechatMpAuthUrl(redirect: string, scope: 'snsapi_base' | 'snsapi_userinfo' = 'snsapi_base') {
    this.assertWechatLoginEnabled();
    if (!redirect || !redirect.startsWith('/')) {
      throw new BadRequestException('非法跳转地址');
    }
    // 公众号网页授权（snsapi_base）必须用「公众号」凭证 WECHAT_OA_APPID：
    // 网页授权域名配在该公众号下，且与 PC 网站应用扫码登录(WECHAT_APPID / wx4e9b…) 是两套独立 AppID / OpenID 命名空间，不可混用。
    const appId = process.env.WECHAT_OA_APPID || 'wxb2537aa7600236a7';
    const appSecret = process.env.WECHAT_OA_APPSECRET;
    if (!appId || !appSecret) {
      throw new BadRequestException('公众号网页授权未配置（WECHAT_OA_APPID / WECHAT_OA_APPSECRET）');
    }
    const base = process.env.PUBLIC_BASE_URL || 'https://skills.rehomi.com';
    const callbackUri = encodeURIComponent(`${base}/api/auth/wechat/mp-callback?rd=${encodeURIComponent(redirect)}`);
    const state = crypto.randomBytes(16).toString('hex');
    await this.wechatStates.put(state, {});
    return {
      url: `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${appId}&redirect_uri=${callbackUri}&response_type=code&scope=${scope}&state=${state}#wechat_redirect`,
    };
  }

  async wechatMpLogin(code: string, state: string, redirect: string) {
    this.assertWechatLoginEnabled();
    const stored = await this.wechatStates.take(state);
    if (!stored) {
      throw new BadRequestException('state 无效或已过期');
    }
    if (!redirect || !redirect.startsWith('/')) {
      throw new BadRequestException('非法跳转地址');
    }
    const appId = process.env.WECHAT_OA_APPID || 'wxb2537aa7600236a7';
    const appSecret = process.env.WECHAT_OA_APPSECRET;
    if (!appSecret) throw new BadRequestException('公众号 AppSecret(WECHAT_OA_APPSECRET) 未配置');
    // 官方文档：unionid 仅当 scope=snsapi_userinfo 时返回；snsapi_base 静默授权只给 openid。
    const tokenRes = await fetch(
      `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${appId}&secret=${appSecret}&code=${code}&grant_type=authorization_code`
    );
    const tokenData = await tokenRes.json();
    if (tokenData.errcode) throw new BadRequestException(`微信登录失败: ${tokenData.errmsg}`);
    const { openid, unionid, access_token } = tokenData;
    const isUserinfoScope = String(tokenData.scope || '').includes('snsapi_userinfo');

    // 1) 公众号 openid 命中 → 老用户直接登录（snsapi_base 全程无感）
    let user = await this.findUserByWechatIdentity({ oaOpenid: openid });
    if (user) {
      if (user.wechat_openid_oa !== openid) {
        user.wechat_openid_oa = openid;
        await this.userRepository.save(user);
      }
      const payload = { sub: user.id, email: user.email, role: user.role };
      return {
        access_token: await this.jwtService.signAsync(payload),
        user: { id: user.id, email: user.email, name: user.name, avatar_url: user.avatar_url },
        redirect,
      };
    }

    // 2) 查无此人且拿不到 unionid（snsapi_base）→ 通知调用方升级为 snsapi_userinfo 再授权一次，
    //    拿到 unionid 才能与 PC 扫码登录的账号归并。若已是 userinfo 仍无 unionid
    //    （公众号未绑定开放平台），不再循环升级，按公众号 openid 兜底建号。
    if (!unionid && !isUserinfoScope) {
      return { needUserinfoAuth: true as const, redirect };
    }

    // 3) snsapi_userinfo：可拉昵称/头像；按 unionid 归并 PC 账号或新建
    let wechatUser: { nickname?: string; headimgurl?: string } = {};
    if (isUserinfoScope) {
      const userRes = await fetch(
        `https://api.weixin.qq.com/sns/userinfo?access_token=${access_token}&openid=${openid}`
      );
      wechatUser = await userRes.json();
    }

    user = unionid ? await this.findUserByWechatIdentity({ unionid }) : null;
    if (user) {
      let dirty = false;
      if (user.wechat_openid_oa !== openid) { user.wechat_openid_oa = openid; dirty = true; }
      if (unionid && user.wechat_unionid !== unionid) { user.wechat_unionid = unionid; dirty = true; }
      if (dirty) await this.userRepository.save(user);
    } else {
      user = this.userRepository.create({
        email: null,
        password_hash: '',
        name: wechatUser.nickname || '微信用户',
        wechat_openid_oa: openid,
        wechat_unionid: unionid || null,
        email_verified: false,
        avatar_url: wechatUser.headimgurl || null,
      });
      await this.userRepository.save(user);
    }

    const payload = { sub: user.id, email: user.email, role: user.role };
    return {
      access_token: await this.jwtService.signAsync(payload),
      user: { id: user.id, email: user.email, name: user.name, avatar_url: user.avatar_url },
      redirect,
    };
  }

  // ── 本地开发：模拟微信登录 ───────────────
  /**
   * 本地开发模拟微信登录：跳过微信 OAuth 直接建号并签发 7 天有效 JWT。
   *
   * ⚠️ **生产必须禁用** —— 这是一个无需任何凭证即可换取有效 JWT 的后门
   * （POST /api/auth/wechat/mock-login 无需登录、无需验证码、无需微信授权）。
   * 门禁放在 service 而非 controller：controller 只是入口之一，放在这里能同时
   * 挡住将来任何新增的调用路径。生产返回 404（当作路由不存在），不暴露其存在。
   */
  async mockWechatLogin(nickname?: string) {
    if (process.env.NODE_ENV === 'production') {
      throw new NotFoundException();
    }
    const mockOpenId = 'dev_mock_openid_' + Date.now();
    const mockName = nickname || '微信用户(测试)';
    let user = await this.userRepository.findOne({
      where: { wechat_openid: mockOpenId },
      select: ['id', 'email', 'name', 'avatar_url', 'wechat_openid', 'wechat_unionid', 'role'],
    });
    if (!user) {
      user = this.userRepository.create({
        email: `wx_mock_${Date.now()}@wechat.local`,
        password_hash: '',
        name: mockName,
        wechat_openid: mockOpenId,
      });
      await this.userRepository.save(user);
    }
    const payload = { sub: user.id, email: user.email, role: user.role };
    return {
      access_token: await this.jwtService.signAsync(payload),
      user: { id: user.id, email: user.email, name: user.name, avatar_url: user.avatar_url },
    };
  }

  // ── 未读评论通知 ────────────────────────
  // ── 邀请推广（迁移 0034，2026-10-12）──
  // 归因链路：邀请链接 ?ref=CODE → 前端存 localStorage → ①邮箱注册时随请求绑定；
  // ②微信路径登录后由前端调 claimReferral 补绑（收口点：AuthProvider 轮询）。
  // 佣金（referral_rewards）本期只建表不写入，按订单人工月结。

  /** 生成 8 位邀请码。去掉易混淆字符（0/O/1/I），码空间 32^8 ≈ 1.1 万亿 */
  private genReferralCode(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += alphabet[crypto.randomInt(alphabet.length)];
    return s;
  }

  /**
   * 我的邀请信息。邀请码懒生成：首次调用才落库，存量用户零迁移成本。
   * 统计口径：invited_count = 通过我注册的人数；subscribed_count = 其中已支付插件订阅的人数
   * （按 order_items.snapshot->>'referrer_id' 归因——下单时快照，历史归因不受后续绑定变更影响）。
   */
  async getMyReferral(userId: string) {
    const me = await this.userRepository.findOne({ where: { id: userId } });
    if (!me) throw new NotFoundException('User not found');
    if (!me.referral_code) {
      // 唯一索引冲突重试（概率极低，3 次足够；全失败则本次返回空码，下次再生成）。
      // ⚠️ 绝不能把没落库的码返回给用户——那会生成一条永远无法归因的死邀请链接
      // （2026-10-12 质检发现：旧实现 break 后仍返回内存中的码）。
      let saved = false;
      for (let i = 0; i < 3; i++) {
        try {
          me.referral_code = this.genReferralCode();
          await this.userRepository.update(me.id, { referral_code: me.referral_code });
          saved = true;
          break;
        } catch {
          /* unique 冲突 → 换一个码重试 */
        }
      }
      if (!saved) me.referral_code = null;
    }
    const invited = await this.userRepository.count({ where: { referred_by: userId } });
    const rows: { cnt: number }[] = await this.userRepository.query(
      `SELECT COUNT(DISTINCT o.user_id)::int AS cnt
         FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
        WHERE oi.snapshot->'referrer'->>'referrer_id' = $1
          AND o.status IN ('PAID', 'DELIVERED')`,
      [userId],
    );
    return {
      referral_code: me.referral_code,
      invited_count: Number(invited || 0),
      subscribed_count: Number(rows[0]?.cnt || 0),
    };
  }

  /**
   * 登录后补绑邀请关系（微信注册路径的收口：PC 扫码 / 公众号静默登录建号时拿不到 ref）。
   * 规则（2026-10-12 拍板）：绑定一次终身不变；仅「注册 7 天内」的新账号可补绑（老用户点
   * 别人链接不被误归因）；不能自邀；码无效静默返回不报错（前端据此清理 localStorage）。
   * update 带 referred_by IS NULL 条件：并发/重复调用天然幂等。
   */
  async claimReferral(userId: string, referralCode?: string) {
    if (!referralCode) return { bound: false, reason: 'missing_code' };
    // 邀请码大小写/空白容错（2026-10-12 质检）：码按大写字母表生成，用户手打小写或带
    // 空格时应静默归一而不是判失效——否则用户分享出去对方输错大小写就静默不归因。
    const code = String(referralCode).trim().toUpperCase();
    if (!code) return { bound: false, reason: 'missing_code' };
    const me = await this.userRepository.findOne({
      where: { id: userId },
      select: ['id', 'referral_code', 'referred_by', 'created_at'],
    });
    if (!me) throw new NotFoundException('User not found');
    if (me.referred_by) return { bound: false, reason: 'already_bound' };
    if (Date.now() - new Date(me.created_at).getTime() > 7 * 86400_000) {
      return { bound: false, reason: 'account_too_old' };
    }
    if (me.referral_code && me.referral_code === code) {
      return { bound: false, reason: 'self_invite' };
    }
    const referrer = await this.userRepository.findOne({
      where: { referral_code: code },
    });
    if (!referrer || referrer.id === me.id) return { bound: false, reason: 'code_not_found' };
    await this.userRepository.update(
      { id: me.id, referred_by: IsNull() },
      { referred_by: referrer.id },
    );
    return { bound: true, referrer_id: referrer.id };
  }

  async getUnreadComments(userId: string, since?: string) {
    const qb = this.commentRepository
      .createQueryBuilder('c')
      .leftJoinAndSelect('c.user', 'user')
      .leftJoinAndSelect('c.skill', 'skill')
      .where('skill.owner_user_id = :userId', { userId })
      .andWhere('c.user_id != :userId', { userId });

    if (since) {
      qb.andWhere('c.created_at > :since', { since: new Date(since) });
    }

    const comments = await qb
      .orderBy('c.created_at', 'DESC')
      .take(20)
      .getMany();

    const count = await qb.getCount();

    const items = comments.map((c) => ({
      id: c.id,
      skill_name: (c.skill as any)?.name ?? 'Unknown',
      skill_slug: (c.skill as any)?.slug ?? c.skill_id,
      user_name: c.user?.name ?? 'Anonymous',
      user_avatar: c.user?.avatar_url ?? null,
      content: c.content.length > 80 ? c.content.slice(0, 80) + '...' : c.content,
      created_at: c.created_at,
    }));

    return { count, comments: items };
  }

  // ── 微信绑定（已登录会话发起，避免重复账号） ──
  async getWechatBindUrl(userId: string) {
    this.assertWechatLoginEnabled();
    const appId = process.env.WECHAT_APPID;
    // 网站应用(PC 扫码/绑定)与公众号是两套独立 AppID/OpenID 命名空间，
    // 绝不可静默回退到公众号 AppID，否则 openid 落错列 → 账号分裂。
    // 生产必须显式配置 WECHAT_APPID，缺失即禁用本路径而非带着错 AppID 跑。
    if (!appId) throw new BadRequestException('网站应用微信登录未配置（WECHAT_APPID）');
    const base = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
    const redirectUri = encodeURIComponent(`${base}/api/auth/wechat/bind-callback`);
    const state = crypto.randomBytes(16).toString('hex');
    // 绑定态关联当前登录用户，回调据此把 openid 落到正确账号
    await this.wechatBindStates.put(state, { userId });
    return {
      url: `https://open.weixin.qq.com/connect/qrconnect?appid=${appId}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_login&state=${state}#wechat_redirect`,
      state,
    };
  }

  async completeWechatBind(code: string, state: string) {
    this.assertWechatLoginEnabled();
    const stored = await this.wechatBindStates.take(state);
    if (!stored) {
      throw new BadRequestException('Invalid or expired state parameter');
    }
    const userId = stored.userId;

    const appId = process.env.WECHAT_APPID;
    // 网站应用(PC 扫码/绑定)与公众号是两套独立 AppID/OpenID 命名空间，
    // 绝不可静默回退到公众号 AppID，否则 openid 落错列 → 账号分裂。
    // 生产必须显式配置 WECHAT_APPID，缺失即禁用本路径而非带着错 AppID 跑。
    if (!appId) throw new BadRequestException('网站应用微信登录未配置（WECHAT_APPID）');
    const appSecret = process.env.WECHAT_APPSECRET;
    if (!appSecret) throw new BadRequestException('WeChat AppSecret not configured');

    const tokenRes = await fetch(
      `https://api.weixin.qq.com/sns/oauth2/access_token?appid=${appId}&secret=${appSecret}&code=${code}&grant_type=authorization_code`,
    );
    const tokenData = await tokenRes.json();
    if (tokenData.errcode) throw new BadRequestException(`微信绑定失败: ${tokenData.errmsg}`);
    const { openid, unionid, access_token } = tokenData;

    const userRes = await fetch(
      `https://api.weixin.qq.com/sns/userinfo?access_token=${access_token}&openid=${openid}`,
    );
    const wechatUser = await userRes.json();

    // 冲突检查：该微信已落在其他账号（公众号/网站应用 openid 或 unionid 任一命中即视为同一微信）
    const conflict = await this.findUserByWechatIdentity({ siteOpenid: openid, unionid });
    if (conflict && conflict.id !== userId) {
      // 已绑在无邮箱的微信小号 → 合并进当前(邮箱)账号；已绑在有邮箱的真实账号 → 拒绝
      if (conflict.email) throw new BadRequestException('该微信已绑定其他账号');
      await this.mergeAccounts(conflict.id, userId);
    }

    // PC 绑定(网站应用) openid 落 wechat_openid_site 列；显式 select 以便读取既有 unionid 做兜底
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: ['id', 'wechat_openid_site', 'wechat_unionid', 'avatar_url'],
    });
    user.wechat_openid_site = openid;
    user.wechat_unionid = unionid || user.wechat_unionid || null;
    if (wechatUser.headimgurl) user.avatar_url = wechatUser.headimgurl;
    await this.userRepository.save(user);
    return { ok: true };
  }

  // ── 绑定邮箱（已登录会话发起；邮箱已属他人时自动合并账号） ──
  async bindEmail(userId: string, email: string, code: string, password?: string) {
    await this.verifyCode(email, code);
    // ⚠️ 必须显式 select 微信身份列（select:false 字段默认不加载），否则冲突判断读不到值，
    // 会导致已绑微信的邮箱账号在合并时被错误覆盖微信身份。
    const currentUser = await this.userRepository.findOne({
      where: { id: userId },
      select: ['id', 'email', 'name', 'avatar_url', 'email_verified', 'password_hash', 'wechat_openid', 'wechat_openid_oa', 'wechat_openid_site', 'wechat_unionid'],
    });
    if (!currentUser) throw new NotFoundException('User not found');

    const existing = await this.userRepository.findOne({
      where: { email },
      select: ['id', 'wechat_openid', 'wechat_openid_oa', 'wechat_openid_site', 'wechat_unionid'],
    });
    if (existing && existing.id !== userId) {
      // 邮箱已被另一账号占用：把当前(多为微信小号)账号合并进该邮箱账号。
      // 双方都持有微信身份且完全不重叠（双 openid + unionid 无一相同）→ 是两个不同微信用户，拒绝合并。
      const curIds = [currentUser.wechat_openid, currentUser.wechat_openid_oa, currentUser.wechat_openid_site, currentUser.wechat_unionid].filter(Boolean);
      const exIds = [existing.wechat_openid, existing.wechat_openid_oa, existing.wechat_openid_site, existing.wechat_unionid].filter(Boolean);
      if (exIds.length > 0 && !exIds.some((v) => curIds.includes(v))) {
        throw new BadRequestException('该邮箱已绑定其他微信账号，无法合并');
      }
      await this.mergeAccounts(userId, existing.id);
      await this.userRepository.update(existing.id, { email_verified: true });
      const merged = await this.userRepository.findOne({ where: { id: existing.id } });
      const payload = { sub: merged.id, email: merged.email, role: merged.role };
      return {
        access_token: await this.jwtService.signAsync(payload),
        user: { id: merged.id, email: merged.email, name: merged.name, avatar_url: merged.avatar_url },
        merged: true,
      };
    }

    // 无冲突：普通绑定
    currentUser.email = email;
    currentUser.email_verified = true;
    if (password) {
      const salt = await bcrypt.genSalt();
      currentUser.password_hash = await bcrypt.hash(password, salt);
    }
    await this.userRepository.save(currentUser);
    const payload = { sub: currentUser.id, email, role: currentUser.role };
    return {
      access_token: await this.jwtService.signAsync(payload),
      user: { id: currentUser.id, email, name: currentUser.name, avatar_url: currentUser.avatar_url },
      merged: false,
    };
  }

  async setPassword(userId: string, newPassword: string) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    const salt = await bcrypt.genSalt();
    user.password_hash = await bcrypt.hash(newPassword, salt);
    await this.userRepository.save(user);
    return { ok: true };
  }

  /**
   * 合并账号：把 fromId 的全部数据迁移到 toId（含订单/权益/资金/插件订阅与设备绑定），删除 fromId。
   * 用于「邮箱用户误点微信登录生成小号」「微信小号后绑邮箱」后的自动合并。
   *
   * 设计（2026-12-18 重写：原实现只迁了 4 张表，碰到 orders 外键直接回滚报错）：
   *  1) 锁两行用户（FOR UPDATE）防并发合并；from 已不存在视为幂等成功；管理员账号拒绝合并（admin_logs 审计）。
   *  2) 显式迁移有唯一约束/资金语义的表：冲突时合并（金额相加、到期取较晚、状态保活），绝不静默删除。
   *  3) 插件数据（plugin_subscriptions / plugin_devices / plugin_auth_requests / ai_*）：用户 2026-12-18 明确授权
   *     合并必须带走插件数据——这里只做「数据归属迁移」，不改插件订阅/席位业务逻辑；插件团按「并团 + 到期取晚」处理。
   *  4) 运行时从 pg_constraint 发现所有指向 users 的外键：未显式列出的表统一 UPDATE 到 toId（迁移文件有缺漏也能覆盖），
   *     复合外键直接拒绝合并（fail-closed）。
   *  5) 任何 PG 约束错误（23503/23505/23502）→ 回滚并抛 409 友好文案，不把约束名/SQL 泄露给终端用户。
   */
  private async mergeAccounts(fromId: string, toId: string) {
    if (!fromId || !toId || fromId === toId) return;
    try {
      await this.dataSource.transaction(async (manager) => {
        // ── 1. 锁两行并校验角色 ──
        const locked: Array<{ id: string; role: string; referred_by: string | null }> = await manager.query(
          `SELECT id, role, referred_by FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
          [[fromId, toId]],
        );
        const fromRow = locked.find((u) => u.id === fromId);
        const toRow = locked.find((u) => u.id === toId);
        if (!toRow) throw new BadRequestException('合并目标账号不存在');
        if (!fromRow) return; // 已被并发合并 → 幂等返回
        if (fromRow.role !== 'user') {
          throw new ConflictException('管理员账号不支持自动合并，请联系人工处理');
        }

        // ── 2. 普通归属迁移（无唯一冲突风险的 FK 表）──
        for (const sql of [
          `UPDATE comments SET user_id = $2 WHERE user_id = $1`,
          `UPDATE events SET user_id = $2 WHERE user_id = $1`,
          `UPDATE feedbacks SET user_id = $2 WHERE user_id = $1`,
          `UPDATE notifications SET user_id = $2 WHERE user_id = $1`,
          `UPDATE orders SET user_id = $2 WHERE user_id = $1`,
          `UPDATE order_items SET seller_user_id = $2 WHERE seller_user_id = $1`,
          `UPDATE refunds SET applied_by = $2 WHERE applied_by = $1`,
          `UPDATE refunds SET reviewed_by = $2 WHERE reviewed_by = $1`,
          `UPDATE withdrawals SET user_id = $2 WHERE user_id = $1`,
          `UPDATE withdrawals SET reviewed_by = $2 WHERE reviewed_by = $1`,
          `UPDATE admin_logs SET admin_user_id = $2 WHERE admin_user_id = $1`,
          `UPDATE skills SET owner_user_id = $2 WHERE owner_user_id = $1`,
          `UPDATE skills SET created_by = $2 WHERE created_by = $1`,
          `UPDATE memberships SET user_id = $2 WHERE user_id = $1`,
        ]) {
          await manager.query(sql, [fromId, toId]);
        }

        // ── 3. 邀请归因（users.referred_by 自引用外键）──
        // 目标被 from 邀请过 → 作废（不能自己邀请自己）；目标无邀请人 → 继承 from 的；其余指向 from 的改指向 to
        await manager.query(`UPDATE users SET referred_by = NULL WHERE id = $2 AND referred_by = $1`, [fromId, toId]);
        if (!toRow.referred_by && fromRow.referred_by && fromRow.referred_by !== fromId && fromRow.referred_by !== toId) {
          await manager.query(`UPDATE users SET referred_by = $2 WHERE id = $1`, [toId, fromRow.referred_by]);
        }
        await manager.query(
          `UPDATE users SET referred_by = CASE WHEN id = $2 THEN NULL ELSE $2 END WHERE referred_by = $1`,
          [fromId, toId],
        );

        // ── 4. 团队：先处理插件团（有 owner 唯一索引 uq_teams_owner_plugin，必须并团而不是裸改 owner）──
        const fromPluginTeams: Array<{ id: string }> = await manager.query(
          `SELECT id FROM teams WHERE owner_user_id = $1 AND kind = 'plugin' ORDER BY created_at ASC`,
          [fromId],
        );
        const toPluginTeams: Array<{ id: string }> = await manager.query(
          `SELECT id FROM teams WHERE owner_user_id = $1 AND kind = 'plugin' ORDER BY created_at ASC`,
          [toId],
        );
        let keeperTeam = toPluginTeams[0]?.id || null;
        for (const ft of fromPluginTeams) {
          if (!keeperTeam) {
            // 目标没有插件团：直接转移归属，订阅行在下面统一迁移
            await manager.query(`UPDATE teams SET owner_user_id = $2 WHERE id = $1`, [ft.id, toId]);
            keeperTeam = ft.id;
            continue;
          }
          // 两个账号各有插件团 → 并团：成员、团队订阅、团队关注/申请全部并入 keeper，再删空团
          await manager.query(
            `INSERT INTO team_members (team_id, user_id, role, joined_at)
             SELECT $2, user_id, role, joined_at FROM team_members WHERE team_id = $1
             ON CONFLICT (team_id, user_id) DO NOTHING`,
            [ft.id, keeperTeam],
          );
          await manager.query(`DELETE FROM team_members WHERE team_id = $1`, [ft.id]);

          const teamSubs: Array<{ id: string; plugin_id: string }> = await manager.query(
            `SELECT id, plugin_id FROM plugin_subscriptions WHERE team_id = $1`,
            [ft.id],
          );
          for (const fs of teamSubs) {
            const exist: Array<{ id: string }> = await manager.query(
              `SELECT id FROM plugin_subscriptions WHERE user_id = $1 AND plugin_id = $2 AND team_id = $3 LIMIT 1`,
              [toId, fs.plugin_id, keeperTeam],
            );
            if (exist.length) {
              // 同一插件两边都有团队订阅：保留到期更晚者，设备绑定重指到保留行后删重复行
              await manager.query(
                `UPDATE plugin_subscriptions t
                    SET expires_at = GREATEST(t.expires_at, f.expires_at),
                        started_at = LEAST(t.started_at, f.started_at),
                        status = CASE WHEN t.status = 'active' THEN 'active'
                                      WHEN f.status = 'active' AND f.expires_at > now() THEN 'active'
                                      ELSE t.status END
                   FROM plugin_subscriptions f WHERE t.id = $1 AND f.id = $2`,
                [exist[0].id, fs.id],
              );
              await manager.query(`UPDATE plugin_devices SET subscription_id = $2 WHERE subscription_id = $1`, [
                fs.id,
                exist[0].id,
              ]);
              await manager.query(`DELETE FROM plugin_subscriptions WHERE id = $1`, [fs.id]);
            } else {
              await manager.query(`UPDATE plugin_subscriptions SET team_id = $2, user_id = $3 WHERE id = $1`, [
                fs.id,
                keeperTeam,
                toId,
              ]);
            }
          }
          // 团队关注 / 加入申请里指向被并团的 target_id 一并改指 keeper（去重后）
          await manager.query(
            `DELETE FROM subscriptions s WHERE s.target_type = 'team' AND s.target_id = $1
               AND EXISTS (SELECT 1 FROM subscriptions e WHERE e.subscriber_id = s.subscriber_id AND e.target_type = 'team' AND e.target_id = $2)`,
            [ft.id, keeperTeam],
          );
          await manager.query(
            `UPDATE subscriptions SET target_id = $2 WHERE target_type = 'team' AND target_id = $1`,
            [ft.id, keeperTeam],
          );
          await manager.query(
            `UPDATE team_join_requests r SET team_id = $2 WHERE r.team_id = $1
               AND NOT EXISTS (SELECT 1 FROM team_join_requests e WHERE e.team_id = $2 AND e.user_id = r.user_id)`,
            [ft.id, keeperTeam],
          );
          await manager.query(`DELETE FROM team_join_requests WHERE team_id = $1`, [ft.id]);
          await manager.query(`DELETE FROM teams WHERE id = $1`, [ft.id]);
        }
        // 非插件团（kind 非 plugin，无 owner 唯一约束）：直接转交
        await manager.query(
          `UPDATE teams SET owner_user_id = $2 WHERE owner_user_id = $1 AND kind IS DISTINCT FROM 'plugin'`,
          [fromId, toId],
        );

        // 普通团队成员：先删目标已是成员的重复行，再迁移其余
        await manager.query(
          `DELETE FROM team_members tm WHERE tm.user_id = $1 AND EXISTS (SELECT 1 FROM team_members e WHERE e.team_id = tm.team_id AND e.user_id = $2)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE team_members SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(
          `DELETE FROM team_join_requests r WHERE r.user_id = $1 AND EXISTS (SELECT 1 FROM team_join_requests e WHERE e.team_id = r.team_id AND e.user_id = $2)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE team_join_requests SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // ── 5. 订阅 / 权益 / 创作者订阅（唯一约束冲突时合并语义）──
        await manager.query(
          `DELETE FROM subscriptions s WHERE s.subscriber_id = $1 AND EXISTS (SELECT 1 FROM subscriptions e WHERE e.subscriber_id = $2 AND e.target_type = s.target_type AND e.target_id = s.target_id)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE subscriptions SET subscriber_id = $2 WHERE subscriber_id = $1`, [fromId, toId]);

        // 权益：同 (skill_id, license) 合并：永久(expires_at NULL)优先，否则取较晚到期；保留目标原 source/granted_at
        await manager.query(
          `UPDATE entitlements t
              SET expires_at = CASE WHEN t.expires_at IS NULL OR f.expires_at IS NULL THEN NULL
                                    ELSE GREATEST(t.expires_at, f.expires_at) END
             FROM entitlements f
            WHERE t.user_id = $2 AND f.user_id = $1 AND t.skill_id = f.skill_id AND t.license = f.license`,
          [fromId, toId],
        );
        await manager.query(
          `DELETE FROM entitlements f WHERE f.user_id = $1 AND EXISTS (SELECT 1 FROM entitlements t WHERE t.user_id = $2 AND t.skill_id = f.skill_id AND t.license = f.license)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE entitlements SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        await manager.query(
          `UPDATE creator_subscriptions t
              SET expires_at = GREATEST(t.expires_at, f.expires_at),
                  started_at = LEAST(t.started_at, f.started_at),
                  status = CASE WHEN t.status = 'active' THEN 'active'
                                WHEN f.status = 'active' AND f.expires_at > now() THEN 'active'
                                ELSE t.status END
             FROM creator_subscriptions f
            WHERE t.user_id = $2 AND f.user_id = $1 AND t.target_type = f.target_type AND t.target_id = f.target_id`,
          [fromId, toId],
        );
        await manager.query(
          `DELETE FROM creator_subscriptions f WHERE f.user_id = $1 AND EXISTS (SELECT 1 FROM creator_subscriptions t WHERE t.user_id = $2 AND t.target_type = f.target_type AND t.target_id = f.target_id)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE creator_subscriptions SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // ── 6. 资金：余额合并（主键 user_id 冲突 → 各项金额相加、version+1，再删 from 行）──
        await manager.query(
          `UPDATE creator_balances t
              SET available_cents = t.available_cents + f.available_cents,
                  frozen_cents = t.frozen_cents + f.frozen_cents,
                  total_earned_cents = t.total_earned_cents + f.total_earned_cents,
                  total_withdrawn_cents = t.total_withdrawn_cents + f.total_withdrawn_cents,
                  version = t.version + 1
             FROM creator_balances f
            WHERE t.user_id = $2 AND f.user_id = $1`,
          [fromId, toId],
        );
        await manager.query(
          `DELETE FROM creator_balances f WHERE f.user_id = $1 AND EXISTS (SELECT 1 FROM creator_balances t WHERE t.user_id = $2)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE creator_balances SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // 余额流水：幂等索引 (user_id, ref_id, biz_type, direction) 冲突时保留目标行，其余迁移
        await manager.query(
          `DELETE FROM balance_transactions f WHERE f.user_id = $1 AND f.ref_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM balance_transactions t WHERE t.user_id = $2 AND t.ref_id = f.ref_id AND t.biz_type = f.biz_type AND t.direction = f.direction)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE balance_transactions SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // ── 7. 插件数据迁移（仅数据归属；插件订阅/权益判定代码一行未改）──
        // 7a. 个人插件订阅（team_id IS NULL，唯一键 (user_id, plugin_id)）：
        await manager.query(
          `UPDATE plugin_subscriptions t
              SET expires_at = GREATEST(t.expires_at, f.expires_at),
                  started_at = LEAST(t.started_at, f.started_at),
                  status = CASE WHEN t.status = 'active' THEN 'active'
                                WHEN f.status = 'active' AND f.expires_at > now() THEN 'active'
                                ELSE t.status END
             FROM plugin_subscriptions f
            WHERE t.user_id = $2 AND f.user_id = $1 AND t.team_id IS NULL AND f.team_id IS NULL
              AND t.plugin_id = f.plugin_id`,
          [fromId, toId],
        );
        // 冲突被删的 from 订阅若有设备指向它，先把设备改挂到保留下来的目标订阅
        await manager.query(
          `UPDATE plugin_devices d SET subscription_id = t.id
             FROM plugin_subscriptions f, plugin_subscriptions t
            WHERE d.subscription_id = f.id AND f.user_id = $1 AND f.team_id IS NULL
              AND t.user_id = $2 AND t.team_id IS NULL AND t.plugin_id = f.plugin_id`,
          [fromId, toId],
        );
        await manager.query(
          `DELETE FROM plugin_subscriptions f WHERE f.user_id = $1 AND f.team_id IS NULL
             AND EXISTS (SELECT 1 FROM plugin_subscriptions t WHERE t.user_id = $2 AND t.team_id IS NULL AND t.plugin_id = f.plugin_id)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE plugin_subscriptions SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // 7b. 插件设备（唯一键 (user_id, plugin_id, device_id)）：
        //     目标同设备已吊销、而来源仍有效 → 直接删掉目标那条吊销行，来源行随后整行迁过去
        //     （不能把来源 token_hash 写给目标行：两行会暂时同 hash 撞 uq_plugin_devices_token）
        await manager.query(
          `DELETE FROM plugin_devices t
            WHERE t.user_id = $2 AND t.revoked_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM plugin_devices f
                           WHERE f.user_id = $1 AND f.plugin_id = t.plugin_id
                             AND f.device_id = t.device_id AND f.revoked_at IS NULL)`,
          [fromId, toId],
        );
        //     其余仍冲突的行（目标同设备仍有效，或两边都已吊销）：保留目标行，删来源重复行
        await manager.query(
          `DELETE FROM plugin_devices f WHERE f.user_id = $1
             AND EXISTS (SELECT 1 FROM plugin_devices t WHERE t.user_id = $2 AND t.plugin_id = f.plugin_id AND t.device_id = f.device_id)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE plugin_devices SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // 7c. 其它插件 / AI 数据表（无 users 外键，纯归属列）
        await manager.query(`UPDATE plugin_auth_requests SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE ai_api_key SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE ai_push_log SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE ai_usage_event SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE fde_leads SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE ces_ai_usage SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE referral_rewards SET referrer_id = $2 WHERE referrer_id = $1`, [fromId, toId]);
        await manager.query(`UPDATE referral_rewards SET invitee_id = $2 WHERE invitee_id = $1`, [fromId, toId]);

        // AI 数据集：两套部分唯一索引分别去重（0028/0029/0032）：
        //   a) 快照行（dedupe_val IS NULL）唯一键 (user_id, vendor_slug, type, range_days, collected_at, seq)
        //   b) 词级行（dedupe_val IS NOT NULL）唯一键 (user_id, vendor_slug, type, dedupe_val)
        // 不能用同一组列混判：否则会把不同关键词的 dedupe 行误删，或让同关键词行在 UPDATE user_id 时撞唯一索引。
        await manager.query(
          `DELETE FROM ai_dataset f WHERE f.user_id = $1 AND f.dedupe_val IS NULL AND EXISTS (
             SELECT 1 FROM ai_dataset t WHERE t.user_id = $2 AND t.dedupe_val IS NULL
               AND t.vendor_slug = f.vendor_slug AND t.type = f.type AND t.range_days = f.range_days
               AND t.collected_at = f.collected_at AND t.seq = f.seq)`,
          [fromId, toId],
        );
        // 词级行：同一关键词两边都有时保留采集时间更新的一份（payload/count/schema_ver 覆盖到目标行）
        await manager.query(
          `UPDATE ai_dataset t
              SET payload = f.payload, count = f.count, schema_ver = f.schema_ver, collected_at = f.collected_at
             FROM ai_dataset f
            WHERE t.user_id = $2 AND f.user_id = $1
              AND t.dedupe_val IS NOT NULL AND f.dedupe_val IS NOT NULL
              AND t.vendor_slug = f.vendor_slug AND t.type = f.type AND t.dedupe_val = f.dedupe_val
              AND f.collected_at > t.collected_at`,
          [fromId, toId],
        );
        await manager.query(
          `DELETE FROM ai_dataset f WHERE f.user_id = $1 AND f.dedupe_val IS NOT NULL AND EXISTS (
             SELECT 1 FROM ai_dataset t WHERE t.user_id = $2 AND t.dedupe_val IS NOT NULL
               AND t.vendor_slug = f.vendor_slug AND t.type = f.type AND t.dedupe_val = f.dedupe_val)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE ai_dataset SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // 活跃日志：主键 (user_id, day) 去重后迁移
        await manager.query(
          `DELETE FROM user_daily_active f WHERE f.user_id = $1 AND EXISTS (SELECT 1 FROM user_daily_active t WHERE t.user_id = $2 AND t.day = f.day)`,
          [fromId, toId],
        );
        await manager.query(`UPDATE user_daily_active SET user_id = $2 WHERE user_id = $1`, [fromId, toId]);

        // ── 8. 兜底：运行时发现所有指向 users 的外键，未显式处理的表统一迁移归属 ──
        const knownCols = new Set([
          'comments.user_id', 'events.user_id', 'feedbacks.user_id', 'notifications.user_id',
          'orders.user_id', 'order_items.seller_user_id', 'refunds.applied_by', 'refunds.reviewed_by',
          'withdrawals.user_id', 'withdrawals.reviewed_by', 'admin_logs.admin_user_id',
          'skills.owner_user_id', 'skills.created_by', 'memberships.user_id',
          'subscriptions.subscriber_id', 'team_members.user_id', 'team_join_requests.user_id',
          'teams.owner_user_id', 'entitlements.user_id', 'creator_subscriptions.user_id',
          'creator_balances.user_id', 'balance_transactions.user_id',
        ]);
        const fks: Array<{ tbl: string; col: string; ncols: number; name: string }> = await manager.query(
          `SELECT quote_ident(c.relname) AS tbl,
                  quote_ident(a.attname) AS col,
                  con.conname AS name,
                  array_length(con.conkey, 1)::int AS ncols
             FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
            WHERE con.contype = 'f' AND con.confrelid = 'users'::regclass AND con.conrelid <> 'users'::regclass
            ORDER BY 1, 2`,
        );
        for (const fk of fks) {
          if (fk.ncols > 1) {
            throw new ConflictException('账号存在无法自动合并的关联数据（复合外键），已记录，请联系客服处理');
          }
          const key = `${fk.tbl.replace(/"/g, '')}.${fk.col.replace(/"/g, '')}`;
          if (knownCols.has(key)) continue;
          await manager.query(`UPDATE ${fk.tbl} SET ${fk.col} = $2 WHERE ${fk.col} = $1`, [fromId, toId]);
          this.logger.warn(`mergeAccounts generic FK migrated: ${key}`);
        }

        // ── 9. 微信身份/头像：仅填补目标缺失项，不覆盖目标已有身份 ──
        // 用原生 SQL 读取（wechat_* 在实体里是 select:false；这里也不依赖 TypeORM 实体元数据）
        const idRows: Array<Record<string, any>> = await manager.query(
          `SELECT id, wechat_openid, wechat_openid_oa, wechat_openid_site, wechat_unionid, avatar_url
             FROM users WHERE id IN ($1, $2)`,
          [fromId, toId],
        );
        const fromWx = idRows.find((u) => u.id === fromId);
        const toWx = idRows.find((u) => u.id === toId);
        if (fromWx && toWx) {
          const sets: string[] = [];
          const vals: any[] = [];
          for (const col of ['wechat_openid', 'wechat_openid_oa', 'wechat_openid_site', 'wechat_unionid', 'avatar_url']) {
            if (!toWx[col] && fromWx[col]) {
              vals.push(fromWx[col]);
              sets.push(`${col} = $${vals.length}`);
            }
          }
          if (sets.length) {
            vals.push(toId);
            await manager.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
          }
        }
        await manager.query(`DELETE FROM users WHERE id = $1`, [fromId]);
        this.logger.log(`mergeAccounts ok from=${fromId} to=${toId}`);
      });
    } catch (e: any) {
      if (e instanceof HttpException) throw e;
      const code = e?.driverError?.code || e?.code || '';
      const constraint = e?.driverError?.constraint || e?.constraint || '';
      this.logger.error(
        `mergeAccounts failed from=${fromId} to=${toId} code=${code || 'unknown'} constraint=${constraint || '-'}: ${e?.message || e}`,
      );
      if (code === '23503' || code === '23505' || code === '23502' || code === '23514') {
        throw new ConflictException('该账号存在历史数据，暂时无法自动合并，已记录，请联系客服处理');
      }
      throw e;
    }
  }
}
