import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import Queue from 'bull';
import { CesWalletService } from './ces-wallet.service';

/** 一条待落库的 ces_ai_usage 记录（金额/成本已在调用侧算好，队列只负责可靠落库） */
export interface CesUsageRow {
  userId: string;
  deviceId: string;
  kind: string;
  model: string;
  promptTokens: number;
  cacheHitTokens: number;
  completionTokens: number;
  totalTokens: number;
  inputPrice: number;
  outputPrice: number;
  costCny: number;
  status: 'ok' | 'error';
  errorCode: string | null;
  requestId: string;
  billingUnit: 'token' | 'call';
  calls: number;
  callPrice: number;
  routeId: number | null;
  imageTokens: number;
  imagePrice: number;
}

const INSERT_SQL = `
  INSERT INTO ces_ai_usage
    (user_id, device_id, kind, model, prompt_tokens, cache_hit_tokens, completion_tokens,
     total_tokens, input_price_snapshot, output_price_snapshot, cost_cny, status, error_code,
     request_id, billing_unit, calls, call_price_snapshot, route_id, image_tokens, image_price_snapshot)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
  ON CONFLICT (request_id) WHERE request_id <> '' DO NOTHING
  RETURNING id
`;

/**
 * CES AI 用量记账的可靠落库通道（2026-12-18）。
 *
 * 背景：原 recordUsage 直接 INSERT，catch 后只打一行 error 日志就吞掉 ——
 *   DB 抖动 / 连接池耗尽 / 迁移未跑时，计费静默丢失，接口照常返回成功。
 *
 * 方案（不引入 RabbitMQ/Kafka/RocketMQ 等新中间件）：
 *   - 复用线上已部署的 Redis + Bull（与 MailQueueService 同一套设施）做持久化队列：
 *     入队即返回，Redis AOF 持久化；DB 暂时不可用时任务按指数退避重试（最多 10 次），
 *     恢复后自动补写，失败任务保留在 failed 集合里可对账/重放。
 *   - 幂等：ces_ai_usage.request_id 建部分唯一索引（migrations/0052），
 *     重复投递 ON CONFLICT DO NOTHING，不会重复计费。
 *   - Redis 未配置 / 入队超时（1.5s）→ 回退为带 2 次重试的同步直写，再失败才打 error 日志
 *     （日志带 request_id/model/cost，可人工/脚本补账）。
 *   - 进程内写入并发限制为 5，避免突发流量把 PG 连接池打满。
 */
@Injectable()
export class CesUsageQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(CesUsageQueueService.name);
  private queue: Queue.Queue | null = null;
  private lastErrorLogAt = 0;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly wallet: CesWalletService,
  ) {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
      this.logger.warn('未配置 REDIS_URL，CES 用量记账走同步直写（无队列重试）');
      return;
    }
    try {
      const q = new Queue('ces-ai-usage', {
        redis: redisUrl,
        defaultJobOptions: {
          attempts: 10,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      });
      // Redis 连接异常只记日志（节流），不丢弃队列：Bull 会自动重连；
      // 入队期间用 Promise.race 超时兜底，避免拖住客户请求。
      q.on('error', (err: any) => {
        const now = Date.now();
        if (now - this.lastErrorLogAt > 30_000) {
          this.lastErrorLogAt = now;
          this.logger.error(`CES usage queue Redis error: ${err?.message || err}`);
        }
      });
      q.on('failed', (job: any, err: any) => {
        const d = job?.data || {};
        this.logger.error(
          `ces_ai_usage job failed (attempt ${job?.attemptsMade}/${job?.opts?.attempts}): ` +
            `request_id=${d.requestId || '-'} model=${d.model || '-'} cost=${d.costCny ?? '-'} err=${err?.message || err}`,
        );
      });
      q.process('write', 5, async (job: Queue.Job<CesUsageRow>) => {
        await this.insertRow(job.data);
      });
      this.queue = q;
      this.logger.log('CES 用量记账队列已启用（Bull + Redis，ces-ai-usage）');
    } catch (err: any) {
      this.logger.error(`CES 用量队列初始化失败，降级同步直写: ${err?.message || err}`);
      this.queue = null;
    }
  }

  /** 入队（或降级直写）。永不抛出：记账失败不能把已经成功的上游响应变成 5xx。 */
  async record(row: CesUsageRow): Promise<void> {
    const q = this.queue;
    if (q) {
      try {
        const addPromise = q.add('write', row, { jobId: `u-${row.requestId}` });
        await Promise.race([
          addPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('enqueue timeout')), 1500)),
        ]);
        return;
      } catch (e: any) {
        this.logger.warn(`入队失败，回退同步直写 request_id=${row.requestId}: ${e?.message || e}`);
      }
    }
    await this.insertWithRetry(row);
  }

  private async insertWithRetry(row: CesUsageRow): Promise<void> {
    let lastErr: any = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.insertRow(row);
        return;
      } catch (e: any) {
        lastErr = e;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 150));
      }
    }
    // 最终失败：error 日志必须包含补账所需全部信息
    this.logger.error(
      `ces_ai_usage insert failed after retry: ${JSON.stringify({
        request_id: row.requestId,
        user_id: row.userId,
        model: row.model,
        kind: row.kind,
        status: row.status,
        cost_cny: row.costCny,
        error: lastErr?.message || String(lastErr),
      })}`,
    );
  }

  /**
   * 用量落库 + 钱包扣费同一事务（2026-12-20 钱包改造）：
   *   - 先 INSERT ces_ai_usage ... ON CONFLICT DO NOTHING RETURNING id：
   *     队列重试/重复投递时无返回行 → 直接结束，不重复扣；
   *   - 仅当新插入成功、status='ok' 且 cost>0 才通过 CesWalletService.applyEntry 扣钱包
   *     （source='usage' + source_ref=request_id，与流水唯一键二次幂等）；
   *   - 任一步失败整体回滚，交给 Bull 重试；最终失败进 failed 集合（需告警）。
   * 失败调用（status='error'，cost=0）只落用量行，不写钱包流水。
   */
  private async insertRow(row: CesUsageRow): Promise<void> {
    await this.dataSource.transaction(async (mgr) => {
      const inserted: any[] = await mgr.query(INSERT_SQL, [
        row.userId,
        row.deviceId,
        row.kind,
        row.model,
        Math.max(0, Math.floor(row.promptTokens || 0)),
        Math.max(0, Math.floor(row.cacheHitTokens || 0)),
        Math.max(0, Math.floor(row.completionTokens || 0)),
        Math.max(0, Math.floor(row.totalTokens || 0)),
        row.inputPrice,
        row.outputPrice,
        row.costCny,
        row.status,
        row.errorCode || null,
        row.requestId,
        row.billingUnit,
        row.calls,
        row.callPrice,
        row.routeId ?? null,
        Math.max(0, Math.floor(row.imageTokens || 0)),
        row.imagePrice,
      ]);
      if (!inserted || inserted.length === 0) return; // 幂等命中：已记过用量与账
      if (row.status === 'ok' && Number(row.costCny) > 0) {
        await this.wallet.applyEntry(
          {
            userId: row.userId,
            source: 'usage',
            sourceRef: row.requestId,
            amount: -Number(row.costCny),
            deviceId: row.deviceId || null,
            metadata: {
              model: row.model,
              kind: row.kind,
              billing_unit: row.billingUnit,
              route_id: row.routeId ?? null,
            },
          },
          mgr,
        );
      }
    });
  }

  async onModuleDestroy() {
    try {
      await this.queue?.close();
    } catch {
      /* 忽略关闭异常 */
    }
  }
}
