import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { AdminGuard } from '../common/admin.guard';
import { CesService } from './ces.service';
import { CesAiService } from './ces-ai.service';
import { CesWalletService } from './ces-wallet.service';

/**
 * CES 业务中台后台接口（厂商侧，需平台管理员）。
 *
 * 路由（全局前缀 api，类前缀 admin/ces/ai）：
 *   GET    /api/admin/ces/ai/overview        客户用量总览 + 客户列表（含 AI 钱包余额）
 *   GET    /api/admin/ces/ai/usage           单客户按日/按模型明细（?user_id=&from=&to=）
 *   GET    /api/admin/ces/ai/prices          模型单价列表
 *   POST   /api/admin/ces/ai/prices          新增模型
 *   PUT    /api/admin/ces/ai/prices          编辑模型（body 带 model 定位，避免模型名含 `/` 破坏路径）
 *   DELETE /api/admin/ces/ai/prices?model=   删除模型（有历史用量 → 只停用）
 *   GET    /api/admin/ces/ai/upstream-models?provider=&refresh=  从上游拉取可用模型列表（选模型用）
 *   GET    /api/admin/ces/ai/wallet/ledger?user_id=&page=&size=  单客户 AI 钱包流水（按 source 通用返回）
 *   POST   /api/admin/ces/ai/wallet/adjust   管理员手动加/减 AI 余额（不走任何支付通道，写流水 + 幂等）
 *
 * 只读接口全部 no-store（实时账单，不能被缓存成旧数据）。
 */
@Controller('admin/ces/ai')
@UseGuards(AuthGuard, AdminGuard)
export class CesAdminController {
  constructor(
    private readonly ces: CesService,
    private readonly cesAi: CesAiService,
    private readonly wallet: CesWalletService,
  ) {}

  @Get('overview')
  @Header('Cache-Control', 'no-store')
  overview(@Query('q') q?: string, @Query('page') page?: string, @Query('size') size?: string) {
    return this.ces.adminOverview({ q, page, size });
  }

  @Get('usage')
  @Header('Cache-Control', 'no-store')
  usage(
    @Query('user_id') userId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.ces.adminUsageDetail({ user_id: userId, from, to });
  }

  @Get('upstream-models')
  @Header('Cache-Control', 'no-store')
  upstreamModels(@Query('provider') provider?: string, @Query('refresh') refresh?: string) {
    return this.cesAi.listUpstreamModels(provider || 'deepseek', refresh === '1' || refresh === 'true');
  }

  @Get('prices')
  @Header('Cache-Control', 'no-store')
  async prices() {
    return { items: await this.ces.listPrices(false) };
  }

  @Post('prices')
  @Header('Cache-Control', 'no-store')
  async createPrice(@Body() body: any) {
    return this.ces.createPrice(body || {});
  }

  @Put('prices')
  @Header('Cache-Control', 'no-store')
  async updatePrice(@Body() body: any) {
    const model = String(body?.model || '').trim();
    return this.ces.updatePrice(model, body || {});
  }

  @Delete('prices')
  @Header('Cache-Control', 'no-store')
  async deletePrice(@Query('model') model?: string) {
    return this.ces.deletePrice(String(model || '').trim());
  }

  // 通信检测（2026-12-18）：对指定模型的主/备用接口发最小探针请求，返回逐条路由是否正常 + 耗时
  @Post('probe')
  @Header('Cache-Control', 'no-store')
  async probe(@Body() body: any) {
    return this.cesAi.probeModel(body?.model, { file_url: body?.file_url });
  }

  // ── AI 钱包（2026-12-20，migrations/0053）：管理员手动加/减余额，不走任何支付通道 ──

  @Get('wallet/ledger')
  @Header('Cache-Control', 'no-store')
  walletLedger(
    @Query('user_id') userId?: string,
    @Query('page') page?: string,
    @Query('size') size?: string,
  ) {
    return this.wallet.listEntries({ userId, page, size });
  }

  @Post('wallet/adjust')
  @Header('Cache-Control', 'no-store')
  async walletAdjust(@Req() req: Request, @Body() body: any) {
    // 操作人只认登录态（AuthGuard + AdminGuard），不接受前端传入
    const operatorUserId = String((req as any).user?.sub || '').trim();
    return this.wallet.adminAdjust({
      userId: body?.user_id,
      amount: body?.amount,
      note: body?.note,
      operatorUserId,
      idempotencyKey: body?.idempotency_key,
    });
  }
}
