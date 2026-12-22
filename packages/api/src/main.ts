import 'dotenv/config';
import { NestFactory, Reflector } from '@nestjs/core';
import { json, urlencoded } from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { AppModule } from './app.module';
import { RateLimitGuard } from './common/rate-limit.guard';
import { CacheInterceptor } from './common/cache.interceptor';
import { PgErrorFilter } from './common/pg-error.filter';
import { SystemMetricsService } from './common/system-metrics.service';
import { parseCorsOrigin } from './common/cors.util';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // ── Trust proxy（Docker/Nginx 反向代理后需信任 X-Forwarded-For） ──
  app.getHttpAdapter().getInstance().set('trust proxy', 1);

  // ── 安全头（Helmet） ──────────────────────
  app.use(helmet());

  // ── 响应压缩（gzip/brotli） ───────────────
  // 大幅减少传输量，尤其对列表/排行榜等大响应有效
  app.use(compression());

  // ── CORS（生产环境限制域名） ──────────────
  // 未配置该项 → 放行所有来源。
  // ⚠️ 不要走「先按逗号 split、再用 `|| '*'` 兜底」的老路：环境变量若被设成**空字符串**
  //    （`.env.production` 写了键但没填值 + compose 有映射），split 出来是 `['']`，
  //    非空数组是真值 → `||` 兜底失效 → 变成一份谁都不匹配的空白名单 →
  //    一个 CORS 头都不返回，全站跨源请求一起挂。解析细则与实测记录见 common/cors.util.ts。
  const corsOrigin = parseCorsOrigin(process.env.CORS_ORIGIN);
  app.enableCors({
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    maxAge: 86400,
  });
  // 启动即打印，避免「白名单到底有没有生效」靠猜（生产环境最怕静默配置错误）
  if (Array.isArray(corsOrigin)) {
    console.log(`🌐 CORS: 白名单模式（${corsOrigin.length} 个来源）→ ${corsOrigin.join(', ')}`);
  } else {
    console.log('🌐 CORS: 放行所有来源（未配置 CORS_ORIGIN）');
  }

  // ── 全局限流：每真实客户端 IP 每分钟 120 次（Redis 跨进程共享计数） ────  // 守卫内部已做：① X-Forwarded-For 取真实客户端 IP；② 拿不到真实 IP（反代/网桥）时回退全局大桶（2000/min），
  //    避免所有用户共享小桶被打满；③ Redis 不可用时降级内存兜底，绝不阻塞全站；④ /api/health 豁免。
  app.useGlobalGuards(new RateLimitGuard(120));

  // ── 全局驱动错误映射（2026-10-12 三轮质检） ────
  // PG 22P02（非法 UUID/数字格式）→ 400，其余维持默认 500。
  // 修复前 `GET /api/teams/not-a-uuid` 返回 500（实测生产）：语义错误 + 污染告警。
  app.useGlobalFilters(new PgErrorFilter());

  // ── 热点只读 GET 接口 Redis 响应缓存（扛 5000 在线的核心杠杆） ────
  // 仅白名单公开 GET（列表/详情/版本/榜单/分类/GEO feed）；匿名共享 + 登录用户按令牌隔离（防串号）；
  // Redis 不可用时直接放行不缓存。详见 cache.interceptor.ts。
  app.useGlobalInterceptors(new CacheInterceptor());

  // ── Body Parser 限制 ─────────────────────
  // verify 钩子缓存原始 body（req.rawBody），供微信支付回调验签使用（不修改既有 JSON 解析行为）
  // CES 重排（base64 多图，16 张 ×1.5MB 约 32MB）单独放宽到 40MB；其余接口维持 10MB。
  // 必须注册在全局 json 之前：Express 对已解析的 req._body 会跳过后续解析器。
  // 此时尚未 app.setGlobalPrefix('api')，故路径带 /api 前缀。
  app.use('/api/ces/ai/rerank', json({ limit: '40mb' }));
  app.use(json({ limit: '10mb', verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use(urlencoded({ limit: '10mb', extended: true }));
  // body 超过上限（如 rerank >40MB）时返回 JSON 413，而不是 Express 默认的 HTML 错误页（客户端按 4xx JSON 处理）
  app.use((err: any, req: any, res: any, next: any) => {
    if (err?.type === 'entity.too.large') {
      const path = String(req?.originalUrl || req?.url || '').split('?')[0];
      const limit = path === '/api/ces/ai/rerank' ? '40MB' : '10MB';
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: `请求体过大（上限 ${limit}）` } });
      return;
    }
    next(err);
  });

  // ── 关闭 Express 指纹，减少攻击面 ─────────
  app.getHttpAdapter().getInstance().disable('x-powered-by');

  // ── 全局 API 不允许索引 ──────────────────
  app.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    next();
  });

  // ── 全局超时中间件：每个请求默认最多 30s ──────
  // CES AI 网关（/api/ces/ai/*）上游大模型可能超过 30s，仅该路径放宽到 180s，其余路径保持 30s 不变。
  app.use((req, res: any, next: () => void) => {
    const path = String(req.originalUrl || req.url || '');
    const limit = path.startsWith('/api/ces/ai/') ? 180_000 : 30_000;
    res.setTimeout(limit, () => {
      if (!res.headersSent) {
        res.status(503).json({ message: 'Request timeout' });
      }
    });
    next();
  });

  // ── 请求计数中间件（用于系统监控 QPS）────
  // 仅统计 /api 路径且排除健康检查，避免污染指标
  const metrics = app.get(SystemMetricsService);
  app.use((req, res: any, next) => {
    const url = (req.originalUrl || req.url || '') as string;
    if (url.startsWith('/api') && !url.includes('/api/health')) {
      metrics.recordRequest();
      metrics.incInFlight();
      // 耗时埋点：从「请求进入 Node」开始计时，覆盖限流排队、守卫、controller 全链路。
      // 被 429 拒绝的请求不会进 controller，但同样会走到这里，因此限流命中可被完整捕获 ——
      // 这正是诊断「培训现场 50 人同 IP，首屏卡在加载中」所需的关键数据。
      const t0 = Date.now();
      // finish / close 都可能触发，用 ended 标志保证只减一次，避免 inFlight 泄露
      let ended = false;
      const dec = () => {
        if (!ended) {
          ended = true;
          metrics.decInFlight();
          metrics.recordResponse(url, res.statusCode || 0, Date.now() - t0);
        }
      };
      res.on('finish', dec);
      res.on('close', dec);
    }
    next();
  });

  app.setGlobalPrefix('api');

  const port = parseInt(process.env.PORT || '3001', 10);
  await app.listen(port, '0.0.0.0'); // 监听所有网卡，适配 Docker/多网卡

  console.log(`🚀 API running on http://0.0.0.0:${port}/api (PID: ${process.pid})`);
}
bootstrap();
