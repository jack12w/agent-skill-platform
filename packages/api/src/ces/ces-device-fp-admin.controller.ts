import { Body, Controller, Get, Header, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { AdminGuard } from '../common/admin.guard';
import { CesDeviceFpService } from './ces-device-fp.service';

/**
 * CES 设备硬件指纹 —— 运营后台接口（需平台管理员）。
 *
 * 路由（全局前缀 api）：
 *   GET  /api/admin/ces/device-fp/devices?q=       设备行 + 指纹状态 + 剩余换机次数（按邮箱/姓名/device_id 搜索）
 *   GET  /api/admin/ces/device-fp/events?device_row_id=&user_id=  指纹事件流水（最近 100 条）
 *   POST /api/admin/ces/device-fp/quota-reset      { user_id, plugin_id, reason } → 写 quota_reset 事件释放额度
 */
@Controller('admin/ces/device-fp')
@UseGuards(AuthGuard, AdminGuard)
export class CesDeviceFpAdminController {
  constructor(private readonly fp: CesDeviceFpService) {}

  @Get('devices')
  @Header('Cache-Control', 'no-store')
  devices(@Query('q') q?: string) {
    return this.fp.adminDevices(q);
  }

  @Get('events')
  @Header('Cache-Control', 'no-store')
  events(
    @Query('device_row_id') deviceRowId?: string,
    @Query('user_id') userId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.fp.adminEvents({ deviceRowId, userId, limit });
  }

  @Post('quota-reset')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  quotaReset(@Req() req: Request, @Body() body: any) {
    return this.fp.adminQuotaReset((req as any).user?.sub || null, body || {});
  }
}
