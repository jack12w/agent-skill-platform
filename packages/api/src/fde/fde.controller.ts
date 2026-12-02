import {
  Controller,
  Post,
  Get,
  Patch,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  Header,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { FdeService, CreateLeadDto } from './fde.service';
import { AuthGuard } from '../auth/auth.guard';
import { AdminGuard } from '../common/admin.guard';

/**
 * AI FDE 预约接口。
 *
 * POST /api/fde/leads 公开（访客未登录也能留线索，登录用户自动回填 user_id）；
 * 其余全部 AuthGuard + AdminGuard，且强制 no-store ——
 * 线索列表是实时数据，被缓存会导致「明明刚提交却看不到」。
 */
@Controller('fde')
export class FdeController {
  constructor(
    private readonly svc: FdeService,
    private readonly jwt: JwtService,
  ) {}

  /** 可选身份解析：有合法 token 就挂 user_id，没有或非法一律当匿名，绝不因此拒绝提交 */
  private async optionalUserId(req: Request): Promise<string | null> {
    const raw = req.headers.authorization;
    if (!raw || !raw.startsWith('Bearer ')) return null;
    try {
      const payload: any = await this.jwt.verifyAsync(raw.slice(7));
      return payload?.sub || null;
    } catch {
      return null;
    }
  }

  @Post('leads')
  @Header('Cache-Control', 'no-store')
  async create(@Body() body: CreateLeadDto, @Req() req: Request) {
    const userId = await this.optionalUserId(req);
    // trust proxy 已开，req.ip 是真实客户端 IP（反代后不会拿到网桥地址）
    return this.svc.create(body || {}, userId, req.ip);
  }

  @UseGuards(AuthGuard, AdminGuard)
  @Get('leads')
  @Header('Cache-Control', 'no-store')
  list(
    @Query('page') page?: string,
    @Query('size') size?: string,
    @Query('status') status?: string,
    @Query('q') q?: string,
  ) {
    return this.svc.list({ page: Number(page), size: Number(size), status, q });
  }

  @UseGuards(AuthGuard, AdminGuard)
  @Get('leads/stats')
  @Header('Cache-Control', 'no-store')
  stats() {
    return this.svc.stats();
  }

  @UseGuards(AuthGuard, AdminGuard)
  @Patch('leads/:id')
  @Header('Cache-Control', 'no-store')
  update(
    @Param('id') id: string,
    @Body() body: { status?: string; note?: string; invalid_reason?: string },
    @Req() req: any,
  ) {
    return this.svc.update(id, body || {}, req?.user?.sub);
  }
}
