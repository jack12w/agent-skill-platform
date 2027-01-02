// 设备硬件指纹纯逻辑单测（node --test 直接运行，不依赖 jest）
// 运行：node --test packages/api/test/ces-device-fp.util.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DEFAULT_FP_CONFIG,
  absorbSignals,
  countValidSignals,
  decideFingerprint,
  emptySignals,
  normalizeFpConfig,
  parseFpHeader,
  scoreFingerprint,
} from '../src/ces/ces-device-fp.util.ts';

const h = (s) => createHash('sha256').update(String(s)).digest('hex');
const SIG = {
  board: h('board-A'),
  disk: h('disk-A'),
  cpu: h('cpu-A'),
  install: h('install-A'),
};
const cfg = (over = {}) => ({ ...DEFAULT_FP_CONFIG, mode: 'enforce', ...over });
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

test('parseFpHeader：合法 base64url / 标准 base64 / 非法输入回落空指纹语义', () => {
  const good = parseFpHeader(
    b64url({ algo: 'ces-fp-v1', signals: { ...SIG, cpu: SIG.cpu.toUpperCase() } }),
  );
  assert.ok(good);
  assert.equal(good.signals.board, SIG.board);
  assert.equal(good.signals.cpu, SIG.cpu); // 大写归一为小写

  // 标准 base64（含 = 填充）也接受
  const std = Buffer.from(JSON.stringify({ algo: 'ces-fp-v1', signals: SIG })).toString('base64');
  assert.ok(parseFpHeader(std));

  // 缺失 / 非 base64 / 非法 JSON / algo 不认识 → null（按空指纹处理，不 400）
  assert.equal(parseFpHeader(undefined), null);
  assert.equal(parseFpHeader(''), null);
  assert.equal(parseFpHeader('!!!not-base64!!!'), null);
  assert.equal(parseFpHeader(b64url({ algo: 'ces-fp-v2', signals: SIG })), null);
  // 非法 hex 项归一为空串
  const badItem = parseFpHeader(
    b64url({ algo: 'ces-fp-v1', signals: { board: 'xyz', disk: SIG.disk } }),
  );
  assert.equal(badItem.signals.board, '');
  assert.equal(badItem.signals.disk, SIG.disk);
});

test('normalizeFpConfig：缺省回落 + 越界夹紧', () => {
  const d = normalizeFpConfig(undefined);
  assert.equal(d.mode, 'off');
  assert.equal(d.threshold, 60);
  assert.equal(d.rebind_limit, 5);
  assert.equal(d.window_months, 12);
  assert.equal(d.min_signals, 2);
  assert.deepEqual(d.weights, { board: 50, disk: 20, cpu: 10, install: 20 });

  const dirty = normalizeFpConfig({
    mode: 'bogus',
    threshold: 999,
    rebind_limit: -3,
    window_months: 0,
    min_signals: 99,
    weights: { board: -1, disk: 'abc' },
  });
  assert.equal(dirty.mode, 'off');
  assert.equal(dirty.threshold, 100);
  assert.equal(dirty.rebind_limit, 0);
  assert.equal(dirty.window_months, 1);
  assert.equal(dirty.min_signals, 4);
  assert.equal(dirty.weights.board, 0);
  assert.equal(dirty.weights.disk, 20);
});

test('countValidSignals / scoreFingerprint：满分、换盘、空值永不计分', () => {
  assert.equal(countValidSignals(SIG), 4);
  assert.equal(countValidSignals(emptySignals()), 0);

  const full = scoreFingerprint(SIG, { ...SIG }, DEFAULT_FP_CONFIG.weights);
  assert.equal(full.score, 100);
  assert.deepEqual(full.matched.sort(), ['board', 'cpu', 'disk', 'install']);
  assert.equal(full.diff.length, 0);

  // 换盘：丢 disk 20 → 80，disk 进 diff
  const diskChanged = scoreFingerprint(
    SIG,
    { ...SIG, disk: h('disk-B') },
    DEFAULT_FP_CONFIG.weights,
  );
  assert.equal(diskChanged.score, 80);
  assert.deepEqual(diskChanged.diff, ['disk']);

  // 本次缺失（空串）：不计分也不算 diff（不覆盖基线）
  const missing = scoreFingerprint(
    SIG,
    { ...SIG, install: '' },
    DEFAULT_FP_CONFIG.weights,
  );
  assert.equal(missing.score, 80);
  assert.deepEqual(missing.diff, []);

  // 基线为空 + 本次有值：不得分，但算 diff（可通过后吸收补全基线）
  const fill = scoreFingerprint(
    { ...SIG, install: '' },
    { ...SIG },
    DEFAULT_FP_CONFIG.weights,
  );
  assert.equal(fill.score, 80);
  assert.deepEqual(fill.diff, ['install']);
});

test('absorbSignals：只覆盖非空 diff 项，空值保留旧基线', () => {
  const next = absorbSignals(
    SIG,
    { board: h('board-B'), disk: '', cpu: SIG.cpu, install: h('install-B') },
    ['board', 'install'],
  );
  assert.equal(next.board, h('board-B'));
  assert.equal(next.install, h('install-B'));
  assert.equal(next.disk, SIG.disk); // 空值不覆盖
  assert.equal(next.cpu, SIG.cpu);
});

test('判定矩阵：off / 无基线 / 满分 / 漂移吸收 / 换主板 / 换主板+换盘', () => {
  // off：disabled
  assert.equal(
    decideFingerprint({ config: cfg({ mode: 'off' }), hasBaseline: true, baseline: SIG, current: SIG, freshToken: false }).type,
    'disabled',
  );

  // 无基线：有效信号不足 2 → invalid；≥2 → bind_new
  const invalid = decideFingerprint({
    config: cfg(),
    hasBaseline: false,
    current: { ...emptySignals(), board: SIG.board },
    freshToken: false,
  });
  assert.equal(invalid.type, 'invalid');
  assert.equal(invalid.validCount, 1);
  assert.equal(
    decideFingerprint({ config: cfg(), hasBaseline: false, current: SIG, freshToken: false }).type,
    'bind_new',
  );

  // 满分 matched
  const same = decideFingerprint({ config: cfg(), hasBaseline: true, baseline: SIG, current: SIG, freshToken: false });
  assert.equal(same.type, 'matched');
  assert.equal(same.score, 100);

  // 换盘 + 本次 install 采集为空：丢 disk20 + install20 → 60 过线 drifted，吸收 disk；
  // 空值 install 不覆盖旧基线（保持 SIG.install）
  const disk = decideFingerprint({
    config: cfg(),
    hasBaseline: true,
    baseline: SIG,
    current: { ...SIG, disk: h('disk-B'), install: '' },
    freshToken: false,
  });
  assert.equal(disk.type, 'drifted');
  assert.equal(disk.score, 60);
  assert.deepEqual(disk.diff, ['disk']);
  assert.equal(disk.nextSignals.disk, h('disk-B'));
  assert.equal(disk.nextSignals.install, SIG.install);

  // 重装系统 80 → drifted 吸收 install
  const reinstall = decideFingerprint({
    config: cfg(),
    hasBaseline: true,
    baseline: SIG,
    current: { ...SIG, install: h('install-B') },
    freshToken: false,
  });
  assert.equal(reinstall.type, 'drifted');
  assert.equal(reinstall.score, 80);
  assert.deepEqual(reinstall.diff, ['install']);

  // 换主板 50 → enforce 挂起 / observe 只观测
  const board = { ...SIG, board: h('board-B') };
  const suspend = decideFingerprint({ config: cfg(), hasBaseline: true, baseline: SIG, current: board, freshToken: false });
  assert.equal(suspend.type, 'mismatch_suspend');
  assert.equal(suspend.score, 50);
  const observe = decideFingerprint({
    config: cfg({ mode: 'observe' }),
    hasBaseline: true,
    baseline: SIG,
    current: board,
    freshToken: false,
  });
  assert.equal(observe.type, 'mismatch_observe');
  assert.equal(observe.score, 50);

  // 换主板+换盘 30
  const both = decideFingerprint({
    config: cfg(),
    hasBaseline: true,
    baseline: SIG,
    current: { ...SIG, board: h('board-B'), disk: h('disk-B') },
    freshToken: false,
  });
  assert.equal(both.type, 'mismatch_suspend');
  assert.equal(both.score, 30);

  // 空指纹（全空）对已有基线：不匹配
  const emptyCur = decideFingerprint({
    config: cfg(),
    hasBaseline: true,
    baseline: SIG,
    current: emptySignals(),
    freshToken: false,
  });
  assert.equal(emptyCur.type, 'mismatch_suspend');
  assert.equal(emptyCur.score, 0);

  // 新令牌 + 不匹配 → 换绑候选（带新基线）
  const fresh = decideFingerprint({ config: cfg(), hasBaseline: true, baseline: SIG, current: board, freshToken: true });
  assert.equal(fresh.type, 'rebind_candidate');
  assert.equal(fresh.score, 50);
  assert.equal(fresh.nextSignals.board, h('board-B'));
  assert.equal(fresh.nextSignals.disk, SIG.disk);

  // 已知边界：仅 board+cpu 匹配恰为 60（≥阈值且有效信号 2 项）→ 过线
  const boundary = decideFingerprint({
    config: cfg(),
    hasBaseline: true,
    baseline: SIG,
    current: { board: SIG.board, cpu: SIG.cpu, disk: '', install: '' },
    freshToken: false,
  });
  assert.equal(boundary.type, 'matched');
  assert.equal(boundary.score, 60);
});
