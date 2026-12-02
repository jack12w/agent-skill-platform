import { Injectable, BadRequestException, NotFoundException, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, MoreThan } from 'typeorm';
import { FdeLead } from './fde-lead.entity';

export const LEAD_STATUSES = ['new', 'contacted', 'diagnosed', 'quoted', 'won', 'lost', 'invalid'] as const;
const TIERS = ['diagnose', 'l1', 'l2', 'l3', 'unknown'];

// 来源白名单：客户端可伪造，白名单外的值一律归 'other'。
// 不这么做的后果不是安全洞，是渠道归因被污染 —— 归因只能往前建，事后补不回来。
const LEAD_SOURCES = ['ai-fde', 'course-1', 'course-2', 'course-3', 'course-4', 'hub-qr', 'wechat', 'other'];
const DEFAULT_SOURCE = 'ai-fde';

export interface CreateLeadDto {
  name?: string;
  contact?: string;
  company?: string;
  industry?: string;
  teamSize?: string;
  revenue?: string;
  painPoints?: string;
  tier?: string;
  source?: string;
  courseProgress?: Record<string, number>;
}

@Injectable()
export class FdeService {
  private readonly logger = new Logger(FdeService.name);

  constructor(
    @InjectRepository(FdeLead) private readonly repo: Repository<FdeLead>,
    private readonly dataSource: DataSource,
  ) {}

  private static cut(v: unknown, max: number): string | null {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    return s ? s.slice(0, max) : null;
  }

  /**
   * 来源白名单化。
   *
   * source 由客户端提交，可信度为零。它不参与任何权限/计费判定，
   * 但会进后台展示和以后的渠道归因报表 —— 脏值一旦写进去，
   * 历史数据补不回来，所以入口就锁死：白名单外一律 'other'。
   * 不认识的渠道先落 'other'，确认后加进白名单即可，不会污染已有分类。
   */
  private static normSource(v: unknown): string {
    const s = FdeService.cut(v, 50);
    if (!s) return DEFAULT_SOURCE;
    const k = s.toLowerCase();
    return LEAD_SOURCES.includes(k) ? k : 'other';
  }

  /**
   * 课程进度白名单化。
   *
   * 不能直接把 body 里的对象塞进 jsonb：全局 body 上限是 10MB，
   * 公开接口放任存任意结构 = 免费的对象存储 + 后台渲染风险。
   * 只认 c1..c4 四个键，值裁到 0–100 的整数。
   */
  private static sanitizeProgress(v: unknown): Record<string, number> | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const src = v as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const k of ['c1', 'c2', 'c3', 'c4']) {
      const n = src[k];
      if (typeof n === 'number' && Number.isFinite(n)) {
        out[k] = Math.max(0, Math.min(100, Math.round(n)));
      }
    }
    return Object.keys(out).length ? out : null;
  }

  /**
   * 按 IP 的表单节流（10 分钟最多 3 条）。
   *
   * 全局限流器是 120 次/分钟/IP —— 对普通接口合适，但对一个公开表单太宽：
   * 脚本换着联系人刷，一分钟能灌 120 条脏线索。
   * 计数放进程内存：生产是单 api 容器，够用；多副本时阈值会被放大 N 倍，
   * 那时应挪到 Redis（和 RateLimitGuard 同一套 key 规范）。
   */
  private readonly ipHits = new Map<string, number[]>();
  private static readonly IP_WINDOW_MS = 10 * 60 * 1000;
  private static readonly IP_MAX = 3;
  private static readonly IP_MAP_CAP = 5000;

  private assertIpBudget(ip?: string) {
    if (!ip) return; // 拿不到真实 IP 时交给全局限流器，不在这里误伤
    const now = Date.now();
    const win = FdeService.IP_WINDOW_MS;
    const hits = (this.ipHits.get(ip) || []).filter((t) => now - t < win);
    if (hits.length >= FdeService.IP_MAX) {
      throw new HttpException('提交过于频繁，请稍后再试，或直接加微信联系我们', HttpStatus.TOO_MANY_REQUESTS);
    }
    hits.push(now);
    this.ipHits.set(ip, hits);

    // 防止 Map 被海量 IP 撑爆：超阈值时清掉窗口内已无记录的键
    if (this.ipHits.size > FdeService.IP_MAP_CAP) {
      for (const [k, v] of this.ipHits) {
        if (!v.some((t) => now - t < win)) this.ipHits.delete(k);
      }
    }
  }

  /**
   * 创建线索（公开接口）。
   *
   * 去重口径：同一个 contact 在 24 小时内、且状态仍为 new → 视为重复提交，
   * 只更新卡点描述，不再插新行。避免访客反复刷新表单把后台列表刷成一片红。
   */
  async create(dto: CreateLeadDto, userId: string | null, ip?: string): Promise<{ ok: true; duplicate: boolean }> {
    this.assertIpBudget(ip);
    const name = FdeService.cut(dto.name, 100);
    const contact = FdeService.cut(dto.contact, 200);
    if (!name) throw new BadRequestException('请填写称呼');
    if (!contact) throw new BadRequestException('请填写微信或手机号');
    // 联系方式最低限度校验：微信号 4 位以上 / 手机号 11 位。太短的一律当垃圾提交。
    if (contact.replace(/\s/g, '').length < 4) throw new BadRequestException('联系方式格式不正确');

    const tier = TIERS.includes(String(dto.tier)) ? String(dto.tier) : 'unknown';
    const since = new Date(Date.now() - 24 * 3600 * 1000);

    const existing = await this.repo.findOne({
      where: { contact, status: 'new', created_at: MoreThan(since) },
      order: { created_at: 'DESC' },
    });

    if (existing) {
      // 只补全信息，不覆盖已有备注
      existing.pain_points = FdeService.cut(dto.painPoints, 2000) || existing.pain_points;
      existing.company = existing.company || FdeService.cut(dto.company, 200);
      existing.team_size = existing.team_size || FdeService.cut(dto.teamSize, 50);
      existing.revenue = existing.revenue || FdeService.cut(dto.revenue, 50);
      existing.interested_tier = tier !== 'unknown' ? tier : existing.interested_tier;
      const progress = FdeService.sanitizeProgress(dto.courseProgress);
      if (progress) existing.course_progress = progress;
      await this.repo.save(existing);
      return { ok: true, duplicate: true };
    }

    const lead = this.repo.create({
      user_id: userId,
      name,
      contact,
      company: FdeService.cut(dto.company, 200),
      industry: FdeService.cut(dto.industry, 100),
      team_size: FdeService.cut(dto.teamSize, 50),
      revenue: FdeService.cut(dto.revenue, 50),
      pain_points: FdeService.cut(dto.painPoints, 2000),
      interested_tier: tier,
      source: FdeService.normSource(dto.source),
      course_progress: FdeService.sanitizeProgress(dto.courseProgress),
      status: 'new',
    });

    await this.repo.save(lead);
    this.logger.log(`新 FDE 线索 ${lead.id} · ${name} · ${contact}`);
    return { ok: true, duplicate: false };
  }

  async list(opts: { page?: number; size?: number; status?: string; q?: string }) {
    const page = Math.max(1, Number(opts.page) || 1);
    const size = Math.min(100, Math.max(1, Number(opts.size) || 20));

    const qb = this.repo.createQueryBuilder('l').orderBy('l.created_at', 'DESC');
    if (opts.status && LEAD_STATUSES.includes(opts.status as any)) {
      qb.andWhere('l.status = :status', { status: opts.status });
    }
    const q = (opts.q || '').trim();
    if (q) {
      qb.andWhere(
        '(l.name ILIKE :q OR l.contact ILIKE :q OR l.company ILIKE :q OR l.pain_points ILIKE :q)',
        { q: `%${q.slice(0, 50)}%` },
      );
    }

    const [items, total] = await qb
      .skip((page - 1) * size)
      .take(size)
      .getManyAndCount();

    // 「超 24h 未联系」由后端判定，前端只负责染色 —— 避免前后端各算一套阈值
    const now = Date.now();
    const rows = items.map((l) => ({
      ...l,
      overdue: l.status === 'new' && now - new Date(l.created_at).getTime() > 24 * 3600 * 1000,
    }));

    return { items: rows, total, page, size };
  }

  async stats() {
    const rows = await this.dataSource.query(`
      SELECT
        COUNT(*)::int                                                            AS total,
        COUNT(*) FILTER (WHERE status = 'new')::int                              AS new_count,
        COUNT(*) FILTER (WHERE status = 'new' AND created_at < now() - interval '24 hours')::int AS overdue,
        COUNT(*) FILTER (WHERE status IN ('diagnosed','quoted'))::int            AS in_progress,
        COUNT(*) FILTER (WHERE status = 'won')::int                              AS won,
        COUNT(*) FILTER (WHERE created_at > now() - interval '7 days')::int      AS week_count
      FROM fde_leads
    `);
    return rows?.[0] || { total: 0, new_count: 0, overdue: 0, in_progress: 0, won: 0, week_count: 0 };
  }

  async update(
    id: string,
    patch: { status?: string; note?: string; invalid_reason?: string },
    adminId: string,
  ) {
    const lead = await this.repo.findOne({ where: { id } });
    if (!lead) throw new NotFoundException('线索不存在');

    if (patch.status !== undefined) {
      if (!LEAD_STATUSES.includes(patch.status as any)) throw new BadRequestException('非法状态');
      // 无效线索必须留原因，否则无法反推是文案问题还是渠道问题
      if (patch.status === 'invalid' && !(patch.invalid_reason || lead.invalid_reason || '').trim()) {
        throw new BadRequestException('标记无效必须填写原因');
      }
      lead.status = patch.status;
      // 从「无效」挪回正常流程时清掉旧原因，避免详情里挂着一句对不上的理由
      if (patch.status !== 'invalid') lead.invalid_reason = null;
      // 首次离开 new 即视为已联系，写入 contacted_at 供「响应时长」统计
      if (patch.status !== 'new' && !lead.contacted_at) lead.contacted_at = new Date();
    }
    if (patch.note !== undefined) lead.note = FdeService.cut(patch.note, 5000);
    if (patch.invalid_reason !== undefined) lead.invalid_reason = FdeService.cut(patch.invalid_reason, 200);

    await this.repo.save(lead);
    this.logger.log(`FDE 线索 ${id} 更新 → ${lead.status}（by ${adminId}）`);
    return { ok: true, lead };
  }
}
