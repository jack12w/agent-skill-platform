import { Controller, Logger, Post, Body, Req } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PageView } from './page-view.entity';
import * as crypto from 'crypto';
import { Request } from 'express';

@Controller('analytics')
export class AnalyticsController {
  private readonly logger = new Logger('ClientError');

  constructor(
    @InjectRepository(PageView) private pvRepo: Repository<PageView>,
  ) {}

  @Post('pageview')
  async record(@Body() body: { path: string; referrer?: string }, @Req() req: Request) {
    if (body.path?.startsWith('/hub') || body.path?.startsWith('/api')) return { ok: true };
    // 优先取 X-Real-IP / X-Forwarded-For（Docker/Nginx 反向代理场景）
    const ip = (req.headers['x-real-ip'] as string)
      || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
      || req.ip
      || req.socket?.remoteAddress
      || 'unknown';
    const ipHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);
    const ua = (req.headers['user-agent'] || '').toString().slice(0, 200);

    await this.pvRepo.save({
      path: body.path?.slice(0, 500) || '/',
      ip_hash: ipHash,
      user_agent: ua,
      referrer: body.referrer?.slice(0, 500) || null,
    });
    return { ok: true };
  }

  /**
   * 前端异常上报（A1）：只落日志不入库，供排查「点了没反应 / 白屏」。
   * 必须在客户端错误边界 / 全局监听里调用；失败静默，绝不返回 5xx。
   */
  @Post('client-error')
  async clientError(
    @Body() body: { message?: string; stack?: string; source?: string; path?: string; digest?: string | null },
    @Req() req: Request,
  ) {
    const one = (v: unknown, max: number) =>
      String(v ?? '').replace(/[\r\n\t]+/g, ' | ').slice(0, max);
    const ip = (req.headers['x-real-ip'] as string)
      || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
      || req.ip
      || 'unknown';
    const ua = (req.headers['user-agent'] || '').toString().slice(0, 160);
    this.logger.warn(
      `client-error source=${one(body?.source, 40) || 'unknown'} path=${one(body?.path, 200)} ` +
      `msg=${one(body?.message, 300)} digest=${one(body?.digest, 80)} ` +
      `ip=${one(ip, 64)} ua=${one(ua, 160)} stack=${one(body?.stack, 2000)}`,
    );
    return { ok: true };
  }
}
