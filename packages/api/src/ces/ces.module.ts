import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { CesController } from './ces.controller';
import { CesAdminController } from './ces-admin.controller';
import { CesDeviceFpController } from './ces-device-fp.controller';
import { CesDeviceFpAdminController } from './ces-device-fp-admin.controller';
import { CesService } from './ces.service';
import { CesAiService } from './ces-ai.service';
import { CesUsageQueueService } from './ces-usage-queue.service';
import { CesWalletService } from './ces-wallet.service';
import { CesDeviceFpService } from './ces-device-fp.service';

/**
 * CES 业务中台（SkillDepot 插件商品 ces-business-hub）平台侧模块。
 *
 * 完全独立的旁路模块：
 *  - 不注册任何 TypeORM 实体（全部用参数化原生 SQL，避免 synchronize:false 下的 schema 漂移）；
 *  - 只读查询既有 plugin_devices / plugins / users / plugin_subscriptions（经 resolvePluginSubscription）
 *    及 teams / team_members（团队版成员名单与席位，只读）；
 *  - 自有表仅 ces_ai_prices / ces_ai_usage（migrations/0049_ces_ai.sql，幂等新建）、
 *    ces_ai_wallet / ces_ai_wallet_ledger（migrations/0053_ces_ai_wallet.sql）、
 *    ces_device_heartbeat（migrations/0055_ces_heartbeat.sql，设备心跳序号，按 plugin_devices.id 计数）与
 *    ces_device_fp / ces_device_fp_event（migrations/0056_ces_device_fp.sql，设备硬件指纹基线/事件流水，
 *    配置读 platform_settings key `ces_device_fp`）；
 *  - 不改 plugins / auth / subscriptions 模块任何逻辑，回滚只需移除本模块注册。
 */
@Module({
  imports: [CommonModule],
  controllers: [CesController, CesAdminController, CesDeviceFpController, CesDeviceFpAdminController],
  providers: [CesService, CesAiService, CesUsageQueueService, CesWalletService, CesDeviceFpService],
  exports: [CesService],
})
export class CesModule {}
