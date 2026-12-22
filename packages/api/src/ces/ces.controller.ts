import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Post,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { CesAiService } from './ces-ai.service';
import { CesService } from './ces.service';

/**
 * CES 业务中台 —— 设备/网关公开接口（无用户 JWT，凭设备令牌）。
 *
 * 路由（全局前缀 api）：
 *   POST /api/ces/device/check          设备授权/订阅/用量检查（始终 200，看 body.valid）
 *   POST /api/ces/ai/chat/completions   OpenAI 兼容对话，走平台上游 key，按 token 记账
 *   POST /api/ces/ai/embeddings         OpenAI 兼容向量
 *   POST /api/ces/ai/rerank             重排模型网关（DashScope 原生 text-rerank，按 token 计费）
 *   POST /api/ces/ai/search             搜索模型网关（按次计费）
 *   POST /api/ces/ai/read               搜索模型正文阅读（可选，按次计费）
 *   GET  /api/ces/ai/me                 本设备归属客户的用量摘要 + 当前模型清单/价格表
 *
 * 说明：不挂 AuthGuard（这些调用来自客户电脑上的 CES 引擎，不是平台用户会话）；
 * 每次调用都自行校验 X-CES-Device-Id / X-CES-Device-Token（device/check 用 body 里的字段）。
 * 所有响应 no-store，避免中间层/浏览器缓存授权状态或 AI 响应。
 */
@Controller('ces')
export class CesController {
  constructor(
    private readonly ces: CesService,
    private readonly ai: CesAiService,
  ) {}

  @Post('device/check')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  deviceCheck(@Body() body: any) {
    return this.ces.deviceCheck(body || {});
  }

  @Post('ai/chat/completions')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  chat(@Req() req: Request, @Body() body: any) {
    return this.ai.chat(req.headers as Record<string, any>, body || {});
  }

  @Post('ai/embeddings')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  embeddings(@Req() req: Request, @Body() body: any) {
    return this.ai.embeddings(req.headers as Record<string, any>, body || {});
  }

  @Post('ai/asr')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  asr(@Req() req: Request, @Body() body: any) {
    return this.ai.asr(req.headers as Record<string, any>, body || {});
  }

  @Post('ai/rerank')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  rerank(@Req() req: Request, @Body() body: any) {
    return this.ai.rerank(req.headers as Record<string, any>, body || {});
  }

  @Post('ai/search')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  search(@Req() req: Request, @Body() body: any) {
    return this.ai.search(req.headers as Record<string, any>, body || {});
  }

  @Post('ai/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  readUrl(@Req() req: Request, @Body() body: any) {
    return this.ai.readUrl(req.headers as Record<string, any>, body || {});
  }

  @Get('ai/me')
  @Header('Cache-Control', 'no-store')
  async me(
    @Headers('x-ces-device-id') deviceId: string,
    @Headers('x-ces-device-token') deviceToken: string,
  ) {
    const auth = await this.ces.authenticate(deviceToken, deviceId);
    if (!auth.ok) {
      if (auth.code === 'SUBSCRIPTION_EXPIRED') {
        throw new HttpException({ error: { code: auth.code, message: auth.message } }, 402);
      }
      if (auth.code === 'WRONG_PLUGIN') {
        throw new HttpException({ error: { code: auth.code, message: auth.message } }, 403);
      }
      throw new HttpException({ error: { code: 'REAUTH', message: auth.message } }, 401);
    }
    const [ai, prices, wallet] = await Promise.all([
      this.ces.overviewForUser(auth.userId),
      // 设备侧只需要模型清单，不取接口路由（避免无谓解密路由 Key）
      this.ces.listPrices(true, false),
      // 平台 AI 钱包快照（与 device/check 同一口径；首次触达自动建钱包并赠 10 元）
      this.ces.walletSnapshot(auth.userId),
    ]);
    return {
      owner_user_id: auth.userId,
      expires_at: auth.expiresAt,
      plugin: auth.plugin,
      ai: {
        ...ai,
        ...wallet,
        ...this.ces.modelCatalog(prices),
      },
    };
  }
}
