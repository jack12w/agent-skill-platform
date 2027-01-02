import { Controller, Get, Header, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { CesDeviceFpService } from './ces-device-fp.service';

/**
 * CES 设备硬件指纹 —— 账号页只读接口（需登录账号本人）。
 *
 * 单独成控制器：CesController 是设备令牌鉴权（明确不挂 AuthGuard），
 * 这里必须挂用户 JWT 守卫，两者不能混在一个控制器里。
 *
 * 路由（全局前缀 api）：
 *   GET /api/ces/device-fp/mine?pluginId=<uuid>
 *     → { mode, threshold, rebind_limit, remaining_rebinds, devices:[{device_id, fp_status, ...}] }
 *   只读 ces_device_fp / ces_device_fp_event / plugin_devices，不写插件表。
 *   解绑仍走既有 DELETE /api/plugins/:id/devices/:deviceId（本模块不提供解绑接口）。
 */
@Controller('ces/device-fp')
@UseGuards(AuthGuard)
export class CesDeviceFpController {
  constructor(private readonly fp: CesDeviceFpService) {}

  private uid(req: Request): string {
    return (req as any).user?.sub;
  }

  @Get('mine')
  @Header('Cache-Control', 'no-store')
  mine(@Req() req: Request, @Query('pluginId') pluginId: string) {
    return this.fp.listForAccount(this.uid(req), pluginId);
  }
}
