#!/usr/bin/env node
/**
 * watch.test.mjs — 三层轮询、去重、限额、状态文件、日志轮转的回归测试。
 *
 * 运行：node --test scripts/watch.test.mjs
 *
 * 全部用 mkdtemp 临时目录，**不碰真实的 %LOCALAPPDATA%**：
 * 每个用例都显式传 dir，不用 defaultStateDir()。
 * 通知一律注入假 notifier，不会真的弹窗。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, statSync, utimesSync, readdirSync,
  appendFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

import {
  dedupeKey, reasonClass, canNotify, recordSent, emptyState, loadState, saveState,
  probeJobs, probeMtime, diffProbe, foldProbe, candidatesFromScan,
  createLogger, dispatchCandidates, runTick, defaultStateDir, __internals,
  pruneNotified, NOTIFIED_TTL_HOURS, notifyTitle, NOTIFY_STATES,
  findStopPoint, readTranscriptTail, classifyCandidate, createObservationLog,
  observationStats, formatStats, readObservationRows, NOTIFY_KINDS, unclassifiableMinIdleSec, tooRecentToNotify,
  traceability, readJobStates, probeWaiting, readLiveSessionStates, buildInbox, formatInbox, healthCheck, formatHealth, HEALTH_PERIODS,
  claimOwnership, readOwner, ownerPath, askedCandidates, witnessPath, writeWitness, readWitness, checkStateIntegrity, HOST_FACT_STATES,
  procWitnessPath, writeProcWitness, readProcWitness, judgeProcess, PROC_TOLERANCE_MS, processStartedAt,
  pidIsAlive, probeFailureReason, BEAT_TIMEOUT_MS,
  requestIdTime, lastTimelineStateTime, resolveJobEventTime, BLOCKED_MAX_AGE,
  readLogHealth, logHealthPath, LOG_HEALTH_FILE,
  convergeBySession, runAskedScanInChild, checkSingleton, readProcWitnessDetailed,
  recordCrash,
} from './watch.mjs';
import {
  makeNonce, livenessEndpoint, startLivenessServer, probeLiveness, parseBeatFrame, stateOfErrorCode,
} from './proc-liveness.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'ow-watch-test-'));
const MIN = 60_000;
/** 本文件所在目录（= `scripts/`）。哨兵要起真进程跑 `watch.mjs` 的 CLI。 */
const HERE = import.meta.dirname;

// ── 去重（AC2）────────────────────────────────────────────────────────

test('AC2 去重：同一个键只通知一次，喂 3 次相同状态只出 1 条', async () => {
  const dir = tmp();
  try {
    const calls = [];
    const notifier = async (n) => { calls.push(n); };
    const state = emptyState();
    const candidate = {
      sessionId: 'sess-1', state: 'STALLED',
      reason: 'novelty=0.18,0.15,0.12', project: 'demo', source: 'scan',
    };

    // 三轮，每轮间隔 11 分钟（跨过全局 10 分钟间隔，确保不是限额在挡）
    let now = Date.now();
    for (let i = 0; i < 3; i++) {
      await dispatchCandidates([candidate], { state, logger: null, notifier, nowMs: now });
      now += 11 * MIN;
    }
    assert.equal(calls.length, 1, '相同键必须只发一次');
    const key = dedupeKey('sess-1', 'STALLED', 'novelty=0.18,0.15,0.12');
    assert.equal(state.notified[key].notifyCount, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AC2 去重：reason 变化视为新事件', async () => {
  const dir = tmp();
  try {
    const calls = [];
    const notifier = async (n) => { calls.push(n); };
    const state = emptyState();
    let now = Date.now();

    await dispatchCandidates([{ sessionId: 's', state: 'STALLED', reason: 'novelty=0.2', project: 'p' }],
      { state, notifier, nowMs: now });
    now += 11 * MIN;
    // 原因变了：novelty → hb_gap
    await dispatchCandidates([{ sessionId: 's', state: 'STALLED', reason: 'hb_gap=400s > p95=120s', project: 'p' }],
      { state, notifier, nowMs: now });

    assert.equal(calls.length, 2, 'reason 变化必须再发一条');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-024：同一会话的 WAITING 与 ASKED 必须只留一条，且宿主事实优先', () => {
  // 这是 `dedupeKey` 收敛不了的那一类：state 被编进哈希，所以两条件不同键。
  // 实测两个键确实不同（见下面的断言），所以在 `convergeBySession` 之前，
  // 它们会各自通过 `seen` 检查 —— 用户收到两条说同一件事的通知。
  const waiting = { sessionId: 'sess-A', state: 'WAITING', reason: 'permission-prompt', project: 'p' };
  const asked = { sessionId: 'sess-A', state: 'ASKED', reason: 'permission-prompt', project: 'p' };

  assert.notEqual(
    dedupeKey(waiting.sessionId, waiting.state, waiting.reason),
    dedupeKey(asked.sessionId, asked.state, asked.reason),
    '前提：两条件确实是不同键，否则本条缺陷不存在',
  );

  // 顺序无关：无论谁先到，留下的都必须是宿主事实那条。
  for (const order of [[waiting, asked], [asked, waiting]]) {
    const r = convergeBySession(order);
    assert.equal(r.kept.length, 1, '同一会话只留一条');
    assert.equal(r.kept[0].state, 'WAITING', '宿主事实优先于推断');
    assert.equal(r.dropped.length, 1);
    assert.equal(r.dropped[0].state, 'ASKED');
  }
});

test('DF-024：不同会话各不相同，不能被误收敛', () => {
  const r = convergeBySession([
    { sessionId: 'a', state: 'WAITING', reason: 'x' },
    { sessionId: 'b', state: 'WAITING', reason: 'x' },
    { sessionId: 'c', state: 'ASKED', reason: 'x' },
  ]);
  assert.equal(r.kept.length, 3, '会话不同就是不同的事，一条都不能丢');
  assert.equal(r.dropped.length, 0);
});

test('DF-024：同级之间保留先到的，不做隐含严重度排序', () => {
  // 两个都是宿主事实（WAITING / BLOCKED）时，没有可信的严重度序 ——
  // 保留先到的，行为可预测。编一个排序会让判定看起来比实际更聪明。
  const r = convergeBySession([
    { sessionId: 's', state: 'WAITING', reason: 'first' },
    { sessionId: 's', state: 'BLOCKED', reason: 'second' },
  ]);
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].reason, 'first', '同级保留先到的');
});

test('DF-024：空输入与垃圾输入不抛', () => {
  assert.deepEqual(convergeBySession([]), { kept: [], dropped: [] });
  assert.deepEqual(convergeBySession(null), { kept: [], dropped: [] });
  assert.deepEqual(convergeBySession(undefined), { kept: [], dropped: [] });
});

test('AC2 去重键：sessionId | state | reasonClass | evidenceFingerprint 的 sha256 前 16 位', () => {
  const k = dedupeKey('abc', 'STALLED', 'novelty=0.1', 'fp1');
  assert.match(k, /^[0-9a-f]{16}$/);
  assert.equal(k, dedupeKey('abc', 'STALLED', 'novelty=0.1', 'fp1'), '同参数必须同键');

  // novelty 的数字每轮都漂，必须归为同一类，否则去重退化成限流
  assert.equal(
    dedupeKey('abc', 'STALLED', 'novelty=0.18,0.15,0.12', 'fp1'),
    dedupeKey('abc', 'STALLED', 'novelty=0.01,0.02,0.03', 'fp1'),
    'novelty 数字不同但同类，键必须相同',
  );

  // 但这些维度变化时必须换键
  assert.notEqual(k, dedupeKey('abc', 'FAILED', 'novelty=0.1', 'fp1'), 'state 变 → 新键');
  assert.notEqual(k, dedupeKey('abc', 'STALLED', 'hb_gap=1240s', 'fp1'), 'reason 类别变 → 新键');
  assert.notEqual(k, dedupeKey('abd', 'STALLED', 'novelty=0.1', 'fp1'), 'sessionId 变 → 新键');
  assert.notEqual(k, dedupeKey('abc', 'STALLED', 'novelty=0.1', 'fp2'), '证据指纹变（卡在别处）→ 新键');
});

test('reasonClass 剥掉会漂移的数字与括号', () => {
  assert.equal(reasonClass('novelty=0.18,0.15,0.12'), 'novelty');
  assert.equal(reasonClass('hb_gap=1240s > p95=620s'), 'hb_gap');
  assert.equal(reasonClass('dormant'), 'dormant');
  assert.equal(reasonClass('host-reported-blocked'), 'host-reported-blocked');
  assert.equal(reasonClass(''), 'unknown');
  assert.equal(reasonClass(null), 'unknown');
});

// ── 限额（AC6）────────────────────────────────────────────────────────

test('AC6 限额：每会话 24h 不超过 2 条', async () => {
  const dir = tmp();
  try {
    let n = 0;
    const notifier = async () => { n++; };
    const state = emptyState();
    let now = Date.now();
    // 5 个不同 **reason 类别**，同一会话，间隔 11 分钟。
    // 注意不能用 novelty=0.0/0.1/… —— 那几个剥掉数字后是同一个类，按设计只算一次。
    const reasons = ['novelty=0.1', 'hb_gap=600s', 'host-reported-failed', 'dormant', 'read-only'];
    for (const r of reasons) {
      await dispatchCandidates([{ sessionId: 'same', state: 'STALLED', reason: r, project: 'p' }],
        { state, notifier, nowMs: now });
      now += 11 * MIN;
    }
    assert.equal(n, 2, '同一会话 24h 内最多 2 条');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AC6 限额：全局 24h 不超过 8 条', async () => {
  const dir = tmp();
  try {
    let n = 0;
    const notifier = async () => { n++; };
    const state = emptyState();
    let now = Date.now();
    for (let i = 0; i < 14; i++) {
      // 每 11 分钟一条，跨过 10 分钟间隔；会话各不相同，避开单会话限额
      await dispatchCandidates([{ sessionId: `s${i}`, state: 'FAILED', reason: 'host-reported-failed', project: 'p' }],
        { state, notifier, nowMs: now });
      now += 11 * MIN;
    }
    assert.equal(n, 8, '全局 24h 内最多 8 条');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AC6 限额：全局 10 分钟内最多 1 条（突发合并）', async () => {
  const dir = tmp();
  try {
    let n = 0;
    const notifier = async () => { n++; };
    const state = emptyState();
    const now = Date.now();
    // 同一时刻 5 个不同会话同时 FAILED
    const burst = Array.from({ length: 5 }, (_, i) => ({
      sessionId: `b${i}`, state: 'FAILED', reason: 'host-reported-failed', project: 'p',
    }));
    const r = await dispatchCandidates(burst, { state, notifier, nowMs: now });
    assert.equal(n, 1, '突发只能发 1 条');
    assert.equal(r.suppressed.length, 4, '其余进 suppressed，不丢弃记录');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('限额：muteUntil 生效', async () => {
  const state = emptyState();
  const now = Date.now();
  state.muteUntil = new Date(now + 3600_000).toISOString();
  assert.equal(canNotify(state, 's', now).ok, false);
  assert.equal(canNotify(state, 's', now).why, 'muted');
});

test('限额：10 分钟窗口过后可再发', () => {
  const state = emptyState();
  const now = Date.now();
  recordSent(state, 'a', now);
  assert.equal(canNotify(state, 'b', now + 5 * MIN).ok, false);
  assert.equal(canNotify(state, 'b', now + 11 * MIN).ok, true);
});

// ── AC5 失败必须退回「仅记录」────────────────────────────────────────

test('AC5 notify 抛错时退回仅记录：写 ERROR 日志，不重试，不中断其它候选', async () => {
  const dir = tmp();
  try {
    const logs = [];
    const logger = {
      info: (m) => logs.push(['INFO', m]),
      warn: (m) => logs.push(['WARN', m]),
      error: (m) => logs.push(['ERROR', m]),
    };
    let attempts = 0;
    const notifier = async () => { attempts++; throw new Error('wscript 不见了'); };
    const state = emptyState();
    const now = Date.now();

    const r = await dispatchCandidates(
      [{ sessionId: 'x', state: 'FAILED', reason: 'host-reported-failed', project: 'p' }],
      { state, logger, notifier, nowMs: now },
    );

    assert.equal(r.failed.length, 1, '失败必须上报');
    assert.equal(r.failed[0].error, 'wscript 不见了');
    assert.ok(logs.some(([lvl, m]) => lvl === 'ERROR' && m.includes('notify-failed')));
    const key = dedupeKey('x', 'FAILED', 'host-reported-failed');
    assert.equal(state.notified[key].delivery, 'failed');
    assert.equal(attempts, 1, '不得静默重试');

    // 下一轮：不再重发（delivery=failed 的边沿不再触发）
    await dispatchCandidates(
      [{ sessionId: 'x', state: 'FAILED', reason: 'host-reported-failed', project: 'p' }],
      { state, logger, notifier, nowMs: now + 11 * MIN },
    );
    assert.equal(attempts, 1, '失败后不得重试');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 状态文件（AC1）───────────────────────────────────────────────────

test('AC1/状态格式：写出的 JSON 含文档要求的全部字段', () => {
  const dir = tmp();
  try {
    const state = emptyState();
    state.lastJobsScanAt = '2026-10-30T21:00:00.000Z';
    state.lastProbeAt = '2026-10-30T21:00:00.000Z';
    state.lastFullScanAt = '2026-10-30T21:00:00.000Z';
    const key = dedupeKey('s', 'FAILED', 'r');
    state.notified[key] = {
      sessionId: 's', state: 'FAILED', reason: 'r',
      firstSeenAt: '2026-10-30T21:00:00.000Z', lastNotifiedAt: '2026-10-30T21:00:00.000Z',
      notifyCount: 1, ackAt: null,
    };
    recordSent(state, 's', Date.now());
    saveState(dir, state);

    const raw = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(raw.version, 1);
    for (const f of ['lastJobsScanAt', 'lastProbeAt', 'lastFullScanAt', 'notified', 'budget', 'muteUntil']) {
      assert.ok(f in raw, `缺字段 ${f}`);
    }
    const entry = raw.notified[key];
    for (const f of ['sessionId', 'state', 'reason', 'firstSeenAt', 'lastNotifiedAt', 'notifyCount', 'ackAt']) {
      assert.ok(f in entry, `notified 条目缺字段 ${f}`);
    }
    assert.equal(entry.ackAt, null);
    assert.ok('day' in raw.budget && 'sent' in raw.budget);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AC1：状态文件路径不在仓库内，可由 OVERWATCH_STATE_DIR 改道', () => {
  const custom = join(tmpdir(), 'ow-dir-check');
  assert.equal(defaultStateDir({ OVERWATCH_STATE_DIR: custom, LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }), custom);
  const real = defaultStateDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' });
  assert.ok(!real.toLowerCase().includes('projects\\overwatch'), '不得落在仓库内');
});

test('状态损坏：改名留证并从空状态起步，不静默吞', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'state.json'), '{ this is not json');
    const logs = [];
    const logger = { info: () => {}, warn: () => {}, error: (m) => logs.push(m) };
    const { state, corrupt } = loadState(dir, { logger });
    assert.equal(corrupt, true);
    assert.equal(state.notified && Object.keys(state.notified).length, 0);
    assert.ok(logs.some((m) => m.includes('corrupt')), '必须留下 ERROR 日志');
    assert.ok(!existsSync(join(dir, 'state.json')), '坏文件必须被移走');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── AC7 日志轮转 ─────────────────────────────────────────────────────

test('AC7 日志：单文件上限 1MB，超出时归档而不是覆盖', () => {
  const dir = tmp();
  try {
    const logger = createLogger(dir, { maxBytes: 2000 });
    const line = 'x'.repeat(100);
    for (let i = 0; i < 100; i++) { logger.info(line); }

    const f = join(dir, 'watch.log');
    assert.ok(existsSync(f), 'watch.log 必须存在');
    assert.ok(statSync(f).size <= 2000, `当前日志不得超过上限，实际 ${statSync(f).size}`);

    // 旧实现只留一个 watch.log.1，两天就会把更早的日志永久删掉。
    // 现在每次轮转另存带时间戳的归档，**永不覆盖**。
    const archives = readdirSync(dir).filter((n) => /^watch..+.log$/.test(n));
    assert.ok(archives.length >= 1, `必须有归档，实际目录：${readdirSync(dir).join(',')}`);
    const total = archives.reduce((a, n) => a + statSync(join(dir, n)).size, 0);
    assert.ok(total > 0, '归档必须有内容');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AC7 日志：行格式为 ISO-[LEVEL]-消息', () => {
  const dir = tmp();
  try {
    const logger = createLogger(dir);
    logger.info('probe=48ms changed=0 skipped=1');
    const line = readFileSync(join(dir, 'watch.log'), 'utf8').trim().split('\n')[0];
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \[INFO\] probe=48ms changed=0 skipped=1$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 三层轮询（AC3）───────────────────────────────────────────────────

test('AC3 L-fast：从 jobs 目录识别 failed/blocked，且不读 claude agents', () => {
  const root = tmp();
  try {
    const now = Date.now();
    const mk = (name, body) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 'state.json'), JSON.stringify(body));
    };
    // 事件时刻必须来自 firstTerminalAt / timeline / request id 三者之一。
    // 只给 updatedAt 的 fixture 现在会被判「定不了时」并 fail-closed（见下方专门用例）。
    const at = new Date(now - 60_000).toISOString();
    mk('a', { state: 'failed', sessionId: 'sa', firstTerminalAt: at, updatedAt: at, cwd: 'D:\\Projects\\X' });
    mk('b', { state: 'blocked', sessionId: 'sb', firstTerminalAt: at, updatedAt: at, cwd: 'D:\\Projects\\Y', needs: '等授权' });
    mk('c', { state: 'done', sessionId: 'sc', firstTerminalAt: at, updatedAt: at });
    mk('d', { state: 'failed', sessionId: 'sd', firstTerminalAt: new Date(now - 48 * 3600_000).toISOString() });
    mkdirSync(join(root, 'broken'), { recursive: true });
    writeFileSync(join(root, 'broken', 'state.json'), '{half');

    const r = probeJobs(root, { nowMs: now });
    const ids = r.found.map((f) => f.sessionId).sort();
    assert.deepEqual(ids, ['sa', 'sb'], '只报活跃窗口内的 failed/blocked');
    assert.equal(r.found.find((f) => f.sessionId === 'sa').state, 'FAILED');
    assert.equal(r.found.find((f) => f.sessionId === 'sb').state, 'BLOCKED');
    assert.ok(r.elapsedMs >= 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── BLOCKED 误报：事件时刻 ≠ 文件元数据时刻（2026-11-02 生产缺陷）──
//
// 旧实现拿 `job.updatedAt` 当「阻塞发生时刻」，而宿主会在启动时重写 state.json
// （补 respawnFlags / name / providerEnv），把 updatedAt 刷到当下。
// 实测 a9fa4c62：阻塞发生于 2026-10-05，updatedAt 是 2026-11-01——差 27.8 天。
// 判定器把 27 天前的 503 当新鲜阻塞报出来，还编了个 idle=916m 写进正文。

const mkJob = (root, name, body, timeline) => {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'state.json'), JSON.stringify(body));
  if (timeline) {
    writeFileSync(join(root, name, 'timeline.jsonl'),
      timeline.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
};

test('BLOCKED：27 天前的阻塞不产生候选，且记为 blocked-expired', () => {
  const root = tmp();
  try {
    const now = Date.now();
    const eventAt = new Date(now - 27.8 * 86400_000).toISOString();
    mkJob(root, 'old', {
      state: 'blocked', sessionId: 'old-sess', cwd: 'D:\\P\\hilltop',
      detail: 'API Error: 503 (request id: 202610051557008747741508268d9d6fVaOO9eq)',
      // 宿主昨天重写过这个文件——旧实现就是被这一行骗了
      updatedAt: new Date(now - 15 * 3600_000).toISOString(),
    }, [{ at: eventAt, state: 'working' }, { at: eventAt, state: 'blocked' }]);

    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 0, '27 天前的阻塞不得产生候选');
    assert.equal(r.expired.length, 1, '必须单独记一笔，否则「为什么没通知」查不出来');
    assert.equal(r.expired[0].jobId, 'old');
    assert.ok(r.expired[0].ageMs / 86400_000 > 27, `age 应约 27.8 天：${r.expired[0].ageMs}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('BLOCKED：核心用例——updatedAt 很新但事件时间很旧，判过期', () => {
  // 这就是 a9fa4c62 的形态。旧实现据此算出 idle≈15.3h 并发出通知。
  const root = tmp();
  try {
    const now = Date.parse('2026-11-02T10:00:00.000Z');
    mkJob(root, 'a9fa4c62', {
      state: 'blocked', sessionId: 'a9fa4c62-9616-4058-83be-1e613e50edab',
      cwd: 'D:\\Server\\MCServers\\Server plugin\\Hilltop Village',
      detail: 'API Error: 503 (request id: 202610051557008747741508268d9d6fVaOO9eq)',
      updatedAt: '2026-11-01T18:41:21.066Z',   // 15.3 小时前，看起来「很新鲜」
      firstTerminalAt: '2026-09-12T12:09:41.462Z',
    }, [{ at: '2026-10-05T15:53:17.254Z', state: 'working' },
        { at: '2026-10-05T15:57:02.483Z', state: 'blocked' }]);

    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 0, 'updatedAt 新不能让它变成新鲜阻塞');
    assert.equal(r.expired.length, 1);
    // 两个时间源都指向 10-05：request id 15:57:00（秒精度）比 timeline 15:57:02.483 早 2.5 秒，
    // 取更旧的 → request-id。差 2.5 秒对「27 天还是 27 天」没有影响，重要的是两者都不看 updatedAt。
    assert.equal(r.expired[0].source, 'request-id', '更旧的那条胜出');
    assert.equal(r.expired[0].atMs, Date.parse('2026-10-05T15:57:00.000Z'));
    assert.ok(r.expired[0].ageMs / 86400_000 > 27.7, `应约 27.75 天：${r.expired[0].ageMs}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('BLOCKED：6 天前的阻塞仍产生候选，idleSec 从事件时刻算', () => {
  const root = tmp();
  try {
    const now = Date.now();
    const eventAt = new Date(now - 6 * 86400_000).toISOString();
    mkJob(root, 'six', {
      state: 'blocked', sessionId: 'six-sess', cwd: 'D:\\P\\p',
      updatedAt: new Date(now - 60_000).toISOString(),   // 刚从元数据重写完
    }, [{ at: eventAt, state: 'blocked' }]);

    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 1, '6 天前的阻塞仍在 7 天窗口内');
    assert.equal(r.expired.length, 0);
    const c = r.found[0];
    assert.equal(c.state, 'BLOCKED');
    assert.ok(c.idleSec >= 6 * 86400 - 60 && c.idleSec <= 6 * 86400 + 60,
      `idleSec 必须是 6 天，不是 1 分钟：${c.idleSec}`);
    assert.equal(c.eventSource, 'timeline');
    assert.equal(c.eventAt, eventAt);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('BLOCKED：7 天边界——差 1 秒有效，过 1 秒过期', () => {
  const root = tmp();
  try {
    const now = Date.now();
    const just = new Date(now - (7 * 86400_000 - 1000)).toISOString();
    const past = new Date(now - (7 * 86400_000 + 1000)).toISOString();
    mkJob(root, 'just', { state: 'blocked', sessionId: 'a' }, [{ at: just, state: 'blocked' }]);
    mkJob(root, 'past', { state: 'blocked', sessionId: 'b' }, [{ at: past, state: 'blocked' }]);
    const r = probeJobs(root, { nowMs: now });
    assert.deepEqual(r.found.map((f) => f.sessionId), ['a']);
    assert.deepEqual(r.expired.map((e) => e.jobId), ['past']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('BLOCKED：事件时间无法确定时 fail-closed，不通知但留痕', () => {
  const root = tmp();
  try {
    const now = Date.now();
    // 只有一个被刷新的 updatedAt，没有 timeline、detail 里没有 request id、
    // 也没有 firstTerminalAt —— 旧实现会拿 updatedAt 凑数并通知。
    mkJob(root, 'undated', {
      state: 'blocked', sessionId: 'u1', cwd: 'D:\\P\\x',
      updatedAt: new Date(now - 60_000).toISOString(),
    });
    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 0, '定不了时就不打扰人');
    assert.equal(r.undated.length, 1);
    assert.equal(r.undated[0].jobId, 'undated');
    assert.equal(r.undated[0].why, 'no-event-time');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('BLOCKED：request id 可单独定时（timeline 缺失时）', () => {
  const root = tmp();
  try {
    const now = Date.parse('2026-11-02T10:00:00.000Z');
    mkJob(root, 'rid-only', {
      state: 'blocked', sessionId: 'r1',
      detail: 'API Error: 503 ... (request id: 202610051557008747741508268d9d6fVaOO9eq)',
      updatedAt: '2026-11-01T18:41:21.066Z',
    });
    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 0);
    assert.equal(r.expired.length, 1);
    assert.equal(r.expired[0].source, 'request-id');
    assert.equal(new Date(r.expired[0].atMs).toISOString(), '2026-10-05T15:57:00.000Z');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('BLOCKED：timeline 与 request id 都可用时取更旧的（只会少发不会多发）', () => {
  const root = tmp();
  try {
    const now = Date.now();
    // timeline 比 request id 早 60 秒：两者都在 7 天内，都足以让 job 有效，
    // 断言取更旧的那条——它是「事件更可能在此时发生」的保守下界。
    const ridAt = now - 3 * 86400_000;
    const tlAt = ridAt - 60_000;
    // request id 只有秒级精度，构造时把毫秒截掉，断言才不会差那 27ms
    const ridStr = new Date(Math.floor(ridAt / 1000) * 1000).toISOString().replace(/\D/g, '').slice(0, 14);
    mkJob(root, 'both', {
      state: 'blocked', sessionId: 'b1',
      detail: `x (request id: ${ridStr}abc)`,
    }, [{ at: new Date(tlAt).toISOString(), state: 'blocked' }]);
    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 1);
    assert.equal(r.found[0].eventSource, 'timeline', '更旧的那条胜出');
    assert.equal(r.found[0].eventAt, new Date(tlAt).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('requestIdTime：解析形如 20261005155700 的请求 id，非法值返回 null', () => {
  assert.equal(
    new Date(requestIdTime('(request id: 202610051557008747741508268d9d6fVaOO9eq)')).toISOString(),
    '2026-10-05T15:57:00.000Z');
  assert.equal(requestIdTime('没有时间戳的一句话'), null);
  assert.equal(requestIdTime(''), null);
  assert.equal(requestIdTime(null), null);
  // 看起来是 14 位数字但月份 13 —— Date.UTC 会滚到次年 1 月，必须挡住
  assert.equal(requestIdTime('request id: 20261305155700xxxx'), null);
});

test('timeline 解析：只认同状态记录——先 failed 后 blocked，取 blocked 那条', () => {
  const root = tmp();
  try {
    const now = Date.now();
    mkJob(root, 'mixed', { state: 'blocked', sessionId: 'm1' }, [
      { at: new Date(now - 30 * 3600_000).toISOString(), state: 'failed' },
      { at: new Date(now - 2 * 3600_000).toISOString(), state: 'blocked' },
    ]);
    const r = probeJobs(root, { nowMs: now });
    assert.equal(r.found.length, 1);
    assert.equal(r.found[0].eventSource, 'timeline');
    assert.ok(r.found[0].idleSec < 3 * 3600, '必须是最后那条 blocked，不是更早的 failed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('probeJobs：runTick 会为过期记录写 blocked-expired 日志', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    mkJob(join(claude, 'jobs'), 'stale', { state: 'blocked', sessionId: 's-old' }, [
      { at: new Date(now - 27.8 * 86400_000).toISOString(), state: 'blocked' },
    ]);
    const logs = [];
    const r = await runTick({
      dir, claudeDir: claude, nowMs: now,
      notifier: async () => { throw new Error('不该发通知'); },
      logger: { info: (m) => logs.push(m), warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    assert.equal(r.sent.length, 0);
    assert.equal(r.jobsExpired, 1);
    const line = logs.find((l) => l.startsWith('blocked-expired:'));
    assert.ok(line, `必须留下过期日志：${logs.join(' | ')}`);
    assert.ok(/blocked-expired: stale age=27\.8d/.test(line), `日志格式：${line}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('AC3 L-mid：mtime 探针不递归子目录，diff 只报变化的项目', () => {
  const root = tmp();
  try {
    mkdirSync(join(root, 'proj-a'), { recursive: true });
    mkdirSync(join(root, 'proj-b'), { recursive: true });
    // 子目录里的 jsonl 不得被算进来（递归会让 50ms 涨到 ~1s）
    mkdirSync(join(root, 'proj-a', 'sub'), { recursive: true });
    writeFileSync(join(root, 'proj-a', 'sub', 'deep.jsonl'), '{}');
    writeFileSync(join(root, 'proj-b', 'sub2.jsonl'), '{}\n');
    writeFileSync(join(root, 'proj-a', 's1.jsonl'), '{}\n');

    const p1 = probeMtime(root);
    assert.deepEqual(p1.projects.map((p) => p.project).sort(), ['proj-a', 'proj-b']);
    assert.equal(p1.projects.find((p) => p.project === 'proj-a').fileCount, 1, '不得递归');

    // 反证：只动子目录里的文件，探针必须看不见 —— 否则说明递归了
    const prev = foldProbe({}, p1);
    const future = new Date(Date.now() + 3_600_000);
    utimesSync(join(root, 'proj-a', 'sub', 'deep.jsonl'), future, future);
    assert.deepEqual(diffProbe(prev, probeMtime(root)), [], '子目录变化不得影响顶层 mtime');

    // 正证：动顶层文件必须被探测到
    utimesSync(join(root, 'proj-a', 's1.jsonl'), future, future);
    assert.deepEqual(diffProbe(prev, probeMtime(root)), ['proj-a'], '顶层变化必须被探测到');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('AC3 层调度：L-full 只在 --full 时跑，常驻路径不再全量扫描', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    let fullRuns = 0;
    let incRuns = 0;
    const scan = async ({ project }) => {
      if (project) incRuns++; else fullRuns++;
      return { sessions: [], elapsedMs: 1, exitCode: 0 };
    };
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const notifier = async () => {};

    let now = Date.now();
    await runTick({ dir, claudeDir: claude, logger, notifier, scan, nowMs: now });
    assert.equal(fullRuns, 0, '常驻首轮不再跑全量——L-fast 的探针已经覆盖全部候选来源');

    // 30 秒后：三层都没到期
    now += 30_000;
    await runTick({ dir, claudeDir: claude, logger, notifier, scan, nowMs: now });
    assert.equal(fullRuns, 0);

    // 2 分钟后：只有 L-fast 到期。它跑两个探针——jobs（过去失败过）
    // 与 sessions（此刻在等你）。两者都便宜（纯读小 JSON）。
    now += 2 * MIN;
    const s2 = await runTick({ dir, claudeDir: claude, logger, notifier, scan, nowMs: now });
    assert.deepEqual(s2.ran, ['jobs', 'waiting'], '2 分钟后应只跑 L-fast 的两个探针');
    assert.equal(fullRuns, 0);

    // 再 4 分钟（累计 6 分钟）：L-mid 到期，但没变化 → 不起增量扫描
    now += 4 * MIN;
    const s3 = await runTick({ dir, claudeDir: claude, logger, notifier, scan, nowMs: now });
    assert.ok(s3.ran.includes('probe'));
    assert.equal(incRuns, 0, '没有变化不得起增量扫描');

    // 31 分钟后：**仍然不跑全量**。这是本次改动的核心断言。
    // 旧行为是每 30 分钟烧 19–28 秒，产出恒为 0 个候选（实测三次 full=28159/21543/19106ms）。
    now += 31 * MIN;
    await runTick({ dir, claudeDir: claude, logger, notifier, scan, nowMs: now });
    assert.equal(fullRuns, 0, '常驻路径永不自动全量');

    // 但 --full 仍然可用：它是排查工具
    now += MIN;
    const s4 = await runTick({ dir, claudeDir: claude, logger, notifier, scan, nowMs: now, forceFull: true });
    assert.equal(fullRuns, 1, '--full 必须仍然执行全量');
    assert.ok(s4.ran.includes('full'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('AC3 层调度：projects 有变化时只对变化的项目跑增量', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    mkdirSync(join(claude, 'projects', 'proj-x'), { recursive: true });
    mkdirSync(join(claude, 'projects', 'proj-y'), { recursive: true });
    writeFileSync(join(claude, 'projects', 'proj-x', 'a.jsonl'), '{}\n');
    writeFileSync(join(claude, 'projects', 'proj-y', 'b.jsonl'), '{}\n');

    const scanned = [];
    const scan = async ({ project }) => {
      if (project) scanned.push(project);
      return { sessions: [], elapsedMs: 1, exitCode: 0 };
    };
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const now = Date.now();
    // 首轮（会全量扫一次）之后记下基线
    await runTick({ dir, claudeDir: claude, logger, notifier: async () => {}, scan, nowMs: now, forceFull: false });

    // 改一个项目，跳 6 分钟让 L-mid 到期
    const later = new Date(Date.now() + 60_000);
    writeFileSync(join(claude, 'projects', 'proj-x', 'a.jsonl'), '{}\n{}\n');
    // 显式把 mtime 顶到未来，避免文件系统时间精度导致探测不到
    utimesSync(join(claude, 'projects', 'proj-x', 'a.jsonl'), later, later);

    scanned.length = 0;
    await runTick({ dir, claudeDir: claude, logger, notifier: async () => {}, scan, nowMs: now + 6 * MIN });
    assert.deepEqual(scanned, ['proj-x'], '只扫变化的项目');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

// ── 候选筛选 ─────────────────────────────────────────────────────────

test('只把活跃窗口内的 FAILED/BLOCKED 转成候选（STALLED 已移除）', () => {
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const sessions = [
    { sessionId: 'a', state: 'FAILED', reason: 'r', lastActivity: iso(60_000) },
    { sessionId: 'b', state: 'STALLED', reason: 'r', lastActivity: iso(60_000) },
    { sessionId: 'c', state: 'PRODUCING', reason: 'r', lastActivity: iso(60_000) },
    { sessionId: 'd', state: 'EXPLORING', reason: 'r', lastActivity: iso(60_000) },
    { sessionId: 'e', state: 'BLOCKED', reason: 'r', lastActivity: iso(48 * 3600_000) },
    { sessionId: 'f', state: 'BLOCKED', reason: 'r', lastActivity: iso(60_000) },
  ];
  const c = candidatesFromScan(sessions, { nowMs: now });
  // STALLED（b）已从 NOTIFY_STATES 移除：它从未在真实语料里触发过。
  // 陈旧的 BLOCKED（e）超出 24h 活跃窗口。
  assert.deepEqual(c.map((x) => x.sessionId).sort(), ['a', 'f'], '只有活跃的 FAILED/BLOCKED 该通知');
});

test('STALLED 不再是可通知状态', () => {
  assert.ok(!NOTIFY_STATES.includes('STALLED'), 'STALLED 从未在真实语料触发，不该保留在通知状态里');
  assert.ok(NOTIFY_STATES.includes('FAILED'));
  assert.ok(NOTIFY_STATES.includes('BLOCKED'));
});

test('runTick 的 dry-run 会算出候选但不发通知', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'jobs', 'j1'), { recursive: true });
    writeFileSync(join(claude, 'jobs', 'j1', 'state.json'), JSON.stringify({
      state: 'failed', sessionId: 's1', firstTerminalAt: new Date(now - 60_000).toISOString(), updatedAt: new Date(now).toISOString(), cwd: 'D:\\P\\demo',
    }));
    mkdirSync(join(claude, 'projects'), { recursive: true });
    let notified = 0;
    const r = await runTick({
      dir, claudeDir: claude, nowMs: now, dryRun: true,
      notifier: async () => { notified++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    assert.equal(notified, 0, 'dry-run 不得发通知');
    assert.equal(r.sent.length, 1, 'dry-run 仍应算出 1 条候选');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('jobs 与 scan 报同一事件时只发一条 —— 现在靠键相等，不再靠限额', async () => {
  // ⚠ 2026-11-09 更正过一次，2026-11-10 又更正了一次。两次都记录在这里，
  // 因为「标题撒谎」本身就是这类测试最容易犯的错。
  //
  // 第一次（11-09）：标题叫「三层共享去重」，实测两个候选的键**不相等**
  //   （jobs 用事件时刻、scan 用 lastActivity），第二条撞上 `GLOBAL_MIN_GAP = 10min`
  //   才没发出去。于是标题改成「挡住它的是限额，不是键相等」，断言 `why==='global-10min'`。
  //
  // 第二次（11-10）：键真的统一了。`scan-sessions` 现在用 `job-event-time.mjs` 里
  //   **与 `probeJobs` 同一个解析器**算事件时刻，并在行上带出
  //   `evidenceFingerprint: 'job:<事件时刻>'`；`candidatesFromScan` 原样透传。
  //   于是第二条在 runTick 的**轮内去重**阶段就被丢掉，根本走不到派发。
  //   `why === 'global-10min'` 因此**按预期变红**——它不是回归，是修复生效的证据。
  //
  // 新断言钉住的是更强的东西：不是「限额兜住了」，而是「两条候选算出同一个键」。
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    const eventAt = new Date(now - 60_000).toISOString();
    mkdirSync(join(claude, 'jobs', 'j1'), { recursive: true });
    writeFileSync(join(claude, 'jobs', 'j1', 'state.json'), JSON.stringify({
      state: 'failed', sessionId: 'dup', firstTerminalAt: eventAt, updatedAt: new Date(now).toISOString(), cwd: 'D:\\P\\demo',
    }));
    mkdirSync(join(claude, 'projects'), { recursive: true });

    let n = 0;
    const r = await runTick({
      dir, claudeDir: claude, nowMs: now, forceFull: true,
      notifier: async () => { n++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      // 全量扫描也报同一个会话同一个 reason —— 这正是「两层都发现」的真实情况。
      // 扫描行带上与 jobs 层同源的指纹（真实 `scan-sessions` 就是这么输出的）。
      scan: async () => ({
        sessions: [{
          sessionId: 'dup', state: 'FAILED', reason: 'host-reported-failed',
          lastActivity: new Date(now).toISOString(),
          evidenceFingerprint: `job:${eventAt}`, anchorSource: 'jobs-first-terminal',
        }],
        elapsedMs: 1, exitCode: 1,
      }),
    });
    assert.equal(n, 1, '同一事件只能发一条');
    assert.equal(r.already + r.sent.length, 1);
    // 两条候选算出同一个键 → 轮内去重直接丢掉第二条。**没有一条走到限额**。
    assert.equal(r.suppressed.length, 0,
      '键相等时第二条应在轮内去重阶段消失，不该再走到派发去撞限额');
    assert.equal(dedupeKey('dup', 'FAILED', 'host-reported-failed', `job:${eventAt}`),
      dedupeKey('dup', 'FAILED', 'host-reported-failed', `job:${eventAt}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('跨层去重（端到端）：scan-sessions 输出与 probeJobs 对同一次失败算出同一个指纹', async () => {
  // 上一条测的是「候选层透传」。这条测**上游真的把指纹产出来了**——
  // 少了它，把 scan-sessions 里的 evidenceFingerprint 改成 null 也不会有人发现，
  // 因为 candidatesFromScan 会安静地退回到 activity: 前缀。
  //
  // 用同一份 jobs 目录分别跑两条路径：
  //   probeJobs  → jobs 源（watch.mjs 直读 ~/.claude/jobs）
  //   readJobs+jobToRow → scan 源（scan-sessions 自己的读取器）
  // 两条路径的指纹必须逐字相同。
  const { jobToRow, mergeJobRows } = await import('./scan-sessions.mjs');
  const claude = tmp();
  try {
    const now = Date.now();
    const eventAt = new Date(now - 90 * 60_000).toISOString();
    const jobsRoot = join(claude, 'jobs');
    mkJob(jobsRoot, 'j-cross', {
      state: 'failed', sessionId: 'sess-cross', cwd: 'D:' + String.fromCharCode(92) + 'P' + String.fromCharCode(92) + 'demo',
      firstTerminalAt: eventAt, updatedAt: new Date(now).toISOString(),
    });
    // jobs 源
    const fromJobs = probeJobs(jobsRoot, { nowMs: now }).found[0];
    assert.ok(fromJobs, 'probeJobs 必须认出这条 failed');
    // scan 源：按 scan-sessions 的真实读取路径构造（jobDir 必填，否则退化成 null）
    const rows = [];
    mergeJobRows(rows, [{
      jobId: 'j-cross', jobDir: join(jobsRoot, 'j-cross'), state: 'failed',
      sessionId: 'sess-cross', updatedAt: new Date(now).toISOString(), firstTerminalAt: eventAt,
    }], now);
    assert.equal(rows.length, 1, 'scan 侧必须补出这一行');
    const fromScanRow = rows[0];
    assert.equal(fromScanRow.evidenceFingerprint, fromJobs.evidenceFingerprint,
      `scan 侧指纹必须与 jobs 侧相同：${fromScanRow.evidenceFingerprint} vs ${fromJobs.evidenceFingerprint}`);
    // 再走一遍候选层：键也必须相同
    const sc = candidatesFromScan([fromScanRow], { nowMs: now, states: ['FAILED'] })[0];
    assert.equal(
      dedupeKey(fromJobs.sessionId, fromJobs.state, fromJobs.reason, fromJobs.evidenceFingerprint),
      dedupeKey(sc.sessionId, sc.state, sc.reason, sc.evidenceFingerprint),
      '同一次失败跨层必须同键，否则隔过 10 分钟限额就会发两条',
    );
    void jobToRow;
  } finally { rmSync(claude, { recursive: true, force: true }); }
});

test('跨层去重：scan 行必须带出宿主 waitingFor / statusUpdatedAt（缺了键就分叉）', async () => {
  // 上一条测「候选层怎么用这些字段」，这条测「扫描行到底有没有把它们带出来」。
  // 少了这条，把 `statusUpdatedAt: live?.statusUpdatedAt ?? null` 改成 null
  // 也不会有人发现——`candidatesFromScan` 会安静地退回 activity: 前缀。
  const { hostFieldsOf } = await import('./scan-sessions.mjs');
  const at = 1794264896288;
  assert.deepEqual(hostFieldsOf({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: at }),
    { waitingFor: 'permission prompt', statusUpdatedAt: at });
  // 宿主没写时间戳时必须是 null，**不能是 0**：0 是一个"有效时间"，
  // 会让退化指纹变成 host:1970-01-01T00:00:00.000Z，全机器共用一个键。
  assert.equal(hostFieldsOf({ status: 'waiting' }).statusUpdatedAt, null);
  assert.equal(hostFieldsOf(null).statusUpdatedAt, null);
  assert.equal(hostFieldsOf({ status: 'waiting', waitingFor: 42 }).waitingFor, null, '非字符串不当成 waitingFor');
});

test('跨层去重：scan 行不带指纹时，WAITING 仍与 sessions 路径同键（退化路径统一）', () => {
  // 上一条测「带了指纹」。这条测「没带」——不能因为主路径修好就假设退化路径也对。
  // 两路都必须落到 `host:<statusUpdatedAt>`，因为那是同一份宿主字段。
  const claude = tmp();
  try {
    const now = Date.parse('2026-11-08T21:39:00.000Z');
    const iso = new Date(now).toISOString();
    const row = {
      sessionId: 'sess-both', state: 'WAITING', reason: 'waiting:input needed',
      project: 'p-demo', lastActivity: iso, statusUpdatedAt: now,
    };
    const sc = candidatesFromScan([row], { nowMs: now })[0];
    const w = { sessionId: 'sess-both', state: 'WAITING', reason: 'waiting:input needed',
      evidenceFingerprint: `host:${iso}` };
    assert.equal(sc.anchorSource, 'host-time', 'scan 行带 statusUpdatedAt 时应退化到 host:');
    assert.equal(sc.evidenceFingerprint, `host:${iso}`);
    assert.equal(
      dedupeKey(w.sessionId, w.state, w.reason, w.evidenceFingerprint),
      dedupeKey(sc.sessionId, sc.state, sc.reason, sc.evidenceFingerprint),
      '两路必须同键，否则同一次等待会发两条',
    );
  } finally { rmSync(claude, { recursive: true, force: true }); }
});

test('真正测去重：同一 WAITING 事件跨两个 tick 只发一条（不靠限额）', async () => {
  // 与上一条互补：两个 tick 相隔 11 分钟（跨过 GLOBAL_MIN_GAP），每次都清空额度，
  // 于是「只发一条」只可能来自去重键相等。修复前 WAITING 候选的指纹恒为空串，
  // 这条是绿的；一旦指纹改成每轮都变的量（比如 idleSec / lastActivity），它会红。
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.parse('2026-11-08T20:10:00.000Z');
    const projectsRoot = join(claude, 'projects');
    mkdirSync(join(projectsRoot, 'p-demo'), { recursive: true });
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    writeWaitingTranscript(join(projectsRoot, 'p-demo', 'sess-dedupe.jsonl'), [{ id: 'call_ONCE' }]);
    mkSession(join(claude, 'sessions'), 1, {
      pid: 1, sessionId: 'sess-dedupe', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: 'D:\\P\\demo',
    });

    let n = 0;
    const notifier = async () => { n++; };
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const scan = async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 });

    await runTick({ dir, claudeDir: claude, nowMs: now, notifier, logger, scan });
    // 清额度：否则「只发一条」可能是限额挡的。
    // **必须把注入时钟传给 loadState**：它内部按 TTL 剪 state.notified，
    // 不传就用真实挂钟。锚点只要距真实时间超过 NOTIFIED_TTL_HOURS，条目一读就被剪掉，
    // 这条测试就会在「锚点满 24 小时」的那一刻自动翻红（实测翻红点 2026-11-10T04:10+08）。
    const st1 = loadState(dir, { nowMs: now }).state;
    st1.budget.sentLog = [];
    st1.budget.perSession = {};
    saveState(dir, st1);

    await runTick({ dir, claudeDir: claude, nowMs: now + 11 * MIN, notifier, logger, scan });
    assert.equal(n, 1, `同一次等待跨 tick 只能通知一次，实际 ${n} 次`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

// ── 防定时炸弹：时钟必须可注入 ────────────────────────────────────────

test('loadState 必须用注入的 nowMs 剪枝，不得用真实挂钟', () => {
  // 这条是缺陷 1 的最小复现，也是**反向**的那条：它不依赖「真实时间刚好走过 TTL」，
  // 把 `Date.now()` 装回去会立刻变红。
  // 背景：`pruneNotified(state.notified, Date.now())` 写死在 loadState 里，
  // 而 loadState 是 runTick 的必经路径 —— 注入时钟的契约在内部有泄漏。
  const dir = tmp();
  try {
    const now = Date.parse('2026-11-08T20:10:00.000Z');
    const iso = new Date(now).toISOString();
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      notified: {
        k: {
          sessionId: 's', state: 'WAITING', reason: 'waiting:input needed',
          firstSeenAt: iso, lastSeenAt: iso, notifyCount: 1, delivery: 'submitted',
        },
      },
      budget: { day: null, sent: 0, sentLog: [], perSession: {} },
    }));
    assert.equal(Object.keys(loadState(dir, { nowMs: now }).state.notified).length, 1,
      '注入的时钟必须生效；用真实 Date.now() 会在锚点满 24h 后把条目剪掉');
    // 同一个条目，时钟推到 25 小时后 → 必须被剪掉。证明剪枝本身没被关掉。
    assert.equal(Object.keys(loadState(dir, { nowMs: now + 25 * 3600_000 }).state.notified).length, 0,
      'TTL 之外的条目仍然必须清掉，不能为了修时钟把剪枝关了');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('防定时炸弹：锚点在 10 年后，同一 WAITING 事件仍只通知一次', async () => {
  // 一条会随挂钟走动而改变结论的测试，比一条从第一天就红的测试难排查得多。
  // 实测（docs/research/2026-11-05-dedup-test-failure.md §1）：同一条测试在
  // 「锚点 + 24h」那一刻由绿转红，没有任何代码改动。它暴露的正是未注入的时钟。
  //
  // 这里把锚点放到十年后 —— 真实挂钟永远到不了「锚点 + TTL」，
  // 两个 tick 之间也不存在任何真实时间流逝造成的剪枝。
  // 如果哪天又有人在 runTick 的调用链里写死 Date.now()，这条会在**当天**变红，
  // 而不是等到某个深夜。
  //
  // **这条挡不住什么，必须说清楚**：它挡不住「把 Date.now() 装回 loadState」——
  // 未来锚点用真实时钟剪不掉，回退了它照样绿（实测确认）。挡那件事的是上面
  // `loadState 必须用注入的 nowMs 剪枝`（锚点在过去，真实时钟一装回去就删条目）。
  // 两条的分工：那条测「时钟有没有被注入」，这条测「有没有别的挂钟泄漏
  // 在 tick 之间偷偷改动去重状态」。缺一不可。
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.parse('2036-06-01T00:00:00.000Z');
    const projectsRoot = join(claude, 'projects');
    mkdirSync(join(projectsRoot, 'p-future'), { recursive: true });
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    writeWaitingTranscript(join(projectsRoot, 'p-future', 'sess-future.jsonl'), [{ id: 'call_FUTURE' }]);
    mkSession(join(claude, 'sessions'), 1, {
      pid: 1, sessionId: 'sess-future', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: 'D:\\P\\demo',
    });

    let n = 0;
    const notifier = async () => { n++; };
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const scan = async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 });

    await runTick({ dir, claudeDir: claude, nowMs: now, notifier, logger, scan });
    const st1 = loadState(dir, { nowMs: now }).state;
    st1.budget.sentLog = [];
    st1.budget.perSession = {};
    saveState(dir, st1);
    await runTick({ dir, claudeDir: claude, nowMs: now + 11 * MIN, notifier, logger, scan });

    assert.equal(n, 1, `十年后的锚点也必须只发一条，实际 ${n} 条`);
    const st2 = loadState(dir, { nowMs: now + 11 * MIN }).state;
    assert.equal(Object.keys(st2.notified).length, 1, '去重条目必须还在——它没有真的过期');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('限额常量与规格一致', () => {
  assert.equal(__internals.PER_SESSION_MAX_24H, 2);
  assert.equal(__internals.GLOBAL_MAX_24H, 8);
  assert.equal(__internals.GLOBAL_MIN_GAP, 10 * MIN);
  // 15 秒而不是 60：实测用户抱怨「等了好一会才弹窗」，探针只要 23ms，值得。
  assert.equal(__internals.JOBS_INTERVAL, 15 * 1000);
  assert.equal(__internals.PROBE_INTERVAL, 5 * MIN);
  assert.equal(__internals.FULL_INTERVAL, 30 * MIN);
  assert.equal(__internals.LOG_MAX_BYTES, 1024 * 1024);
});

// ── 停止分类接入 ─────────────────────────────────────────────────────

/** 造一个 transcript：一轮干净结束，下一句是 task-notification（68% 的真实形态）。 */
function writeWaitingSubagent(path, sessionId) {
  const recs = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: '跑一下测试' }, permissionMode: 'default' },
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '好' }] } },
    { type: 'user', uuid: 'u2', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>done</task-notification>' } },
  ];
  writeFileSync(path, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  void sessionId;
}

test('分类：findStopPoint 定位最后一条 assistant，并切出 afterRecords', () => {
  const stop = findStopPoint([
    { type: 'user', uuid: 'u1' },
    { type: 'assistant', uuid: 'a1', message: { stop_reason: 'tool_use' } },
    { type: 'user', uuid: 'u2' },
    { type: 'assistant', uuid: 'a2', message: { stop_reason: 'tool_use' } },
    { type: 'user', uuid: 'u3' },
  ]);
  assert.equal(stop.stopRecord.uuid, 'a2', '停止点必须是最后一条 assistant');
  assert.equal(stop.afterRecords.length, 1);
  assert.equal(stop.afterRecords[0].uuid, 'u3');
  assert.equal(stop.history.length, 4, 'history 含停止点本身');
  assert.equal(findStopPoint([{ type: 'user' }]), null);
  assert.equal(findStopPoint([]), null);
});

test('分类：WAITING_SUBAGENT 被抑制，不发通知，但写进观察日志', async () => {
  const root = tmp();
  try {
    const sid = 'sess-wait';
    mkdirSync(join(root, 'projects', 'proj-a'), { recursive: true });
    mkdirSync(join(root, 'jobs', 'j1'), { recursive: true });
    const now = Date.now();
    writeFileSync(join(root, 'jobs', 'j1', 'state.json'), JSON.stringify({
      state: 'failed', sessionId: sid, updatedAt: new Date(now).toISOString(), cwd: 'D:\\Projects\\proj-a',
    }));
    writeWaitingSubagent(join(root, 'projects', 'proj-a', `${sid}.jsonl`));
    let n = 0;
    // 走 dispatchCandidates 而不是 runTick：jobs 的 failed 现在是宿主事实，
    // 按设计跳过分类门，端到端已经测不到「WAITING_SUBAGENT 被抑制」这条路径。
    // 分类器本身仍在运行（供观察日志与 P1 使用），所以要单独钉住它的行为。
    const r = await dispatchCandidates([{
      sessionId: sid, state: 'EXPLORING', reason: 'read-only', project: 'proj-a',
      idleSec: 0, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => { n++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: (c) => classifyCandidate(c, { projectsRoot: join(root, 'projects'), nowMs: now, logger: { info: () => {}, warn: () => {}, error: () => {} } }),
      observations: createObservationLog(join(root, 'state')),
    });
    assert.equal(n, 0, '等子 Agent 的停止不得发通知');
    assert.equal(r.sent.length, 0);
    assert.equal(r.suppressed.length, 1);
    assert.equal(r.suppressed[0].kind, 'WAITING_SUBAGENT');

    const raw = readFileSync(join(root, 'state', 'observations.jsonl'), 'utf8').trim().split('\n');
    assert.equal(raw.length, 1, '被抑制的也必须进观察日志');
    const o = JSON.parse(raw[0]);
    assert.equal(o.kind, 'WAITING_SUBAGENT');
    assert.equal(o.notified, false);
    assert.equal(o.why, 'waiting-subagent-suppressed');
    assert.equal(o.state, 'EXPLORING');
    for (const f of ['ts', 'sessionId', 'state', 'kind', 'autoAnswerable', 'reason', 'confidence', 'notified', 'why']) {
      assert.ok(f in o, `观察行缺字段 ${f}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('分类：UNCLASSIFIABLE 停够 5 分钟才放行（判不了就当需要注意，但先给时间）', async () => {
  const root = tmp();
  try {
    const sid = 'sess-unk';
    mkdirSync(join(root, 'projects', 'proj-b'), { recursive: true });
    const now = Date.now();
    writeFileSync(join(root, 'projects', 'proj-b', `${sid}.jsonl`), [
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: '随便一句' }] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    mkdirSync(join(root, 'jobs', 'j1'), { recursive: true });
    // 10 分钟前就失败了：过了时间门槛，必须放行
    writeFileSync(join(root, 'jobs', 'j1', 'state.json'), JSON.stringify({
      state: 'failed', sessionId: sid, firstTerminalAt: new Date(now - 600_000).toISOString(), cwd: 'D:\\Projects\\proj-b',
    }));

    let n = 0;
    await runTick({
      dir: join(root, 'state'), claudeDir: root, nowMs: now, forceFull: true,
      notifier: async () => { n++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    assert.equal(n, 1, '停了 600s 的 UNCLASSIFIABLE 必须放行');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('时间门槛：UNCLASSIFIABLE idleSec=60 抑制，why=unclassifiable-too-recent', async () => {
  const calls = [];
  const r = await dispatchCandidates(
    [{ sessionId: 'u1', state: 'STALLED', reason: 'novelty=0.8', project: 'p', idleSec: 60, evidenceFingerprint: 'fp' }],
    {
      state: emptyState(), notifier: async (x) => { calls.push(x); }, nowMs: Date.now(),
      classify: (c) => ({ ts: new Date().toISOString(), sessionId: c.sessionId, state: c.state, kind: 'UNCLASSIFIABLE', autoAnswerable: false, reason: '判不了', confidence: null, notified: false, why: 'notifyable', classify: 'ok' }),
      env: {},
    },
  );
  assert.equal(calls.length, 0, '刚停 60s 不得通知');
  assert.equal(r.suppressed.length, 1);
  assert.equal(r.suppressed[0].why, 'unclassifiable-too-recent');
  assert.equal(r.observations[0].why, 'unclassifiable-too-recent', '不得复用 unclassifiable-suppressed');
  assert.equal(r.observations[0].notified, false);
});

test('时间门槛：UNCLASSIFIABLE idleSec=600 通知', async () => {
  const calls = [];
  const r = await dispatchCandidates(
    [{ sessionId: 'u2', state: 'STALLED', reason: 'novelty=0.8', project: 'p', idleSec: 600, evidenceFingerprint: 'fp' }],
    {
      state: emptyState(), notifier: async (x) => { calls.push(x); }, nowMs: Date.now(),
      classify: (c) => ({ ts: new Date().toISOString(), sessionId: c.sessionId, state: c.state, kind: 'UNCLASSIFIABLE', autoAnswerable: false, reason: '判不了', confidence: null, notified: false, why: 'notifyable', classify: 'ok' }),
      env: {},
    },
  );
  assert.equal(calls.length, 1, '停够 600s 必须通知');
  assert.equal(r.sent.length, 1);
  assert.equal(r.observations[0].notified, true);
});

test('时间门槛：OVERWATCH_UNCLASSIFIABLE_MIN_IDLE 覆盖默认值', async () => {
  assert.equal(unclassifiableMinIdleSec({}), 300);
  assert.equal(unclassifiableMinIdleSec({ OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: '30' }), 30);
  assert.equal(unclassifiableMinIdleSec({ OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: '0' }), 0, '0 是合法值，不能退回默认');
  assert.equal(unclassifiableMinIdleSec({ OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: 'abc' }), 300, '坏值退回默认');
  assert.equal(unclassifiableMinIdleSec({ OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: '-5' }), 300);

  const mk = (idleSec) => [{ sessionId: 'e1', state: 'STALLED', reason: 'novelty=0.8', project: 'p', idleSec, evidenceFingerprint: 'fp' }];
  const classify = (c) => ({ ts: new Date().toISOString(), sessionId: c.sessionId, state: c.state, kind: 'UNCLASSIFIABLE', autoAnswerable: false, reason: '判不了', confidence: null, notified: false, why: 'notifyable', classify: 'ok' });

  // 门槛降到 30s：60s 的候选必须放行（默认 300s 下它会被挡）
  let calls = 0;
  await dispatchCandidates(mk(60), {
    state: emptyState(), notifier: async () => { calls++; }, nowMs: Date.now(), classify,
    env: { OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: '30' },
  });
  assert.equal(calls, 1, '环境变量必须生效');

  // 门槛抬到 900s：600s 的候选必须被挡
  calls = 0;
  const r = await dispatchCandidates(mk(600), {
    state: emptyState(), notifier: async () => { calls++; }, nowMs: Date.now(), classify,
    env: { OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: '900' },
  });
  assert.equal(calls, 0);
  assert.equal(r.suppressed[0].why, 'unclassifiable-too-recent');

  // 0 = 关闭门槛
  calls = 0;
  await dispatchCandidates(mk(0), {
    state: emptyState(), notifier: async () => { calls++; }, nowMs: Date.now(), classify,
    env: { OVERWATCH_UNCLASSIFIABLE_MIN_IDLE: '0' },
  });
  assert.equal(calls, 1, '门槛为 0 时不得抑制');
});

test('时间门槛：EXTERNAL_BLOCKED 等确定信号不设门槛（idleSec=10 仍通知）', async () => {
  const calls = [];
  const r = await dispatchCandidates(
    [{
      sessionId: 'b1', state: 'BLOCKED', reason: 'host-reported-blocked', project: 'p',
      idleSec: 10, needs: '等授权', evidenceFingerprint: 'fp', source: 'jobs',
    }],
    {
      state: emptyState(), notifier: async (x) => { calls.push(x); }, nowMs: Date.now(),
      classify: (c) => ({ ts: new Date().toISOString(), sessionId: c.sessionId, state: c.state, kind: 'EXTERNAL_BLOCKED', autoAnswerable: false, reason: '宿主报 blocked', confidence: 1, notified: false, why: 'notifyable', classify: 'ok' }),
      env: {},
    },
  );
  assert.equal(calls.length, 1, 'jobs 的 blocked 是确定信号，不得被时间门槛吞掉');
  assert.equal(r.sent.length, 1);
  assert.equal(tooRecentToNotify('EXTERNAL_BLOCKED', 0, 300), false);
  assert.equal(tooRecentToNotify('WAITING_APPROVAL', 0, 300), false);
  assert.equal(tooRecentToNotify('PLAN_SUBMITTED', 0, 300), false);
  assert.equal(tooRecentToNotify('UNCLASSIFIABLE', 0, 300), true);
  assert.equal(tooRecentToNotify('UNCLASSIFIABLE', null, 300), false, 'idleSec 缺失不得变成永久不通知');
});

test('时间门槛：观察日志记录 idleSec / notified / why', async () => {
  const dir = tmp();
  try {
    const obs = createObservationLog(dir);
    await dispatchCandidates(
      [{ sessionId: 'o1', state: 'STALLED', reason: 'novelty=0.8', project: 'p', idleSec: 120, evidenceFingerprint: 'fp' }],
      {
        state: emptyState(), notifier: async () => {}, nowMs: new Date('2026-10-31T05:00:00Z').getTime(),
        observations: obs, env: {},
        classify: (c) => ({ ts: '2026-10-31T05:00:00Z', sessionId: c.sessionId, state: c.state, kind: 'UNCLASSIFIABLE', autoAnswerable: false, reason: '判不了', confidence: null, notified: false, why: 'notifyable', classify: 'ok' }),
      },
    );
    const row = JSON.parse(readFileSync(join(dir, 'observations.jsonl'), 'utf8').trim());
    assert.equal(row.idleSec, 120, '观察行必须带当时的 idleSec');
    assert.equal(row.notified, false);
    assert.equal(row.why, 'unclassifiable-too-recent');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('时间门：非宿主事实的 UNCLASSIFIABLE 刚停下仍被抑制（端到端）', async () => {
  const root = tmp();
  try {
    const sid = 'sess-recent';
    mkdirSync(join(root, 'projects', 'proj-e'), { recursive: true });
    writeFileSync(join(root, 'projects', 'proj-e', `${sid}.jsonl`), [
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: '随便一句' }] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const now = Date.now();

    // 直接测 dispatchCandidates：runTick 的候选现在只来自宿主事实状态，
    // 它们按设计跳过时间门，端到端已经测不到这条路径了。
    // 时间门仍然被 watch 用于任何**将来重新引入的推断状态**，所以要单独钉住。
    const r = await dispatchCandidates([{
      sessionId: sid, state: 'EXPLORING', reason: 'read-only', project: 'proj-e',
      idleSec: 10, lastActivity: new Date(now - 10_000).toISOString(), evidenceFingerprint: '1',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: (c) => classifyCandidate(c, { projectsRoot: join(root, 'projects'), nowMs: now, logger: { info: () => {}, warn: () => {}, error: () => {} } }),
    });
    assert.equal(r.sent.length, 0, '刚停 10 秒的 UNCLASSIFIABLE 不得通知');
    assert.equal(r.suppressed[0].why, 'unclassifiable-too-recent');
    assert.equal(r.suppressed[0].idleSec, 10, 'idleSec 必须透传进抑制记录');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('宿主事实（WAITING/FAILED/BLOCKED）跳过分类门与时间门——它们是确定信号', async () => {
  const now = Date.now();
  // 分类器说什么都不该影响这三个状态。
  const hostile = () => ({
    ts: new Date(now).toISOString(), sessionId: 's', state: 'WAITING', idleSec: 0,
    kind: 'WAITING_SUBAGENT', autoAnswerable: false, reason: 'x', confidence: null,
    notified: false, classify: 'ok',
  });
  for (const st of HOST_FACT_STATES) {
    const r = await dispatchCandidates([{
      sessionId: `s-${st}`, state: st, reason: 'host', project: 'p',
      idleSec: 0, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: hostile,
    });
    assert.equal(r.sent.length, 1,
      `${st} 不该被 kind 门抑制——它是宿主写的，不是推断出来的`);
    assert.equal(r.suppressed.length, 0, `${st} 也不该被时间门抑制`);
  }
});

test('--stats：UNCLASSIFIABLE 按 idle 分桶，并标出每个桶的通知情况', () => {
  const dir = tmp();
  try {
    const log = createObservationLog(dir);
    log.append([
      { ts: '2026-10-31T01:00:00Z', sessionId: 'a', state: 'STALLED', kind: 'UNCLASSIFIABLE', idleSec: 10, notified: false, why: 'unclassifiable-too-recent' },
      { ts: '2026-10-31T01:10:00Z', sessionId: 'b', state: 'STALLED', kind: 'UNCLASSIFIABLE', idleSec: 120, notified: false, why: 'unclassifiable-too-recent' },
      { ts: '2026-10-31T01:20:00Z', sessionId: 'c', state: 'FAILED', kind: 'UNCLASSIFIABLE', idleSec: 600, notified: true, why: null },
      { ts: '2026-10-31T01:30:00Z', sessionId: 'd', state: 'STALLED', kind: 'EXTERNAL_BLOCKED', idleSec: 5, notified: true, why: null },
    ]);
    const st = observationStats(dir);
    assert.equal(st.unclassifiableIdle.total, 3);
    assert.equal(st.unclassifiableIdle.withoutIdleSec, 0);
    const b = Object.fromEntries(st.unclassifiableIdle.buckets.map((x) => [x.label, x]));
    assert.equal(b['<60s'].n, 1);
    assert.equal(b['60-300s'].n, 1);
    assert.equal(b['300-900s'].n, 1);
    assert.equal(b['>900s'].n, 0);

    const text = formatStats(st, { minIdleSec: 300 });
    assert.match(text, /UNCLASSIFIABLE 按 idle 分布（门槛 300s，共 3 条）/);
    assert.match(text, /<60s\s+1\s+33\.3%\s+（全部抑制）/);
    assert.match(text, /300-900s\s+1\s+33\.3%\s+（全部通知）/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('分类：COMPLETION_REPORT 被抑制', async () => {
  const root = tmp();
  try {
    const sid = 'sess-done';
    mkdirSync(join(root, 'projects', 'proj-c'), { recursive: true });
    const now = Date.now();
    writeFileSync(join(root, 'projects', 'proj-c', `${sid}.jsonl`), [
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: '已完成，工作区干净' }] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');

    // 直接测 dispatchCandidates 而不是 runTick。
    // 走 runTick 已经测不到分类门了：候选只能来自宿主事实状态
    // （WAITING / FAILED / BLOCKED），而这几个按设计**跳过**分类门。
    // 分类器本身仍然被 watch 调用（用于观察日志与 P1 数据），
    // 所以这条测试改为直接对一个非宿主事实候选断言分类行为。
    const r = await dispatchCandidates([{
      sessionId: sid, state: 'FAILED', reason: 'host-reported-failed', project: 'proj-c',
      idleSec: 0, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
      // 显式覆盖 state，让这条候选走分类门：HOST_FACT_STATES 之外的状态
    }].map((c) => ({ ...c, state: 'EXPLORING', reason: 'read-only' })), {
      state: emptyState(), nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: (c) => classifyCandidate(c, { projectsRoot: join(root, 'projects'), nowMs: now, logger: { info: () => {}, warn: () => {}, error: () => {} } }),
    });
    assert.equal(r.sent.length, 0, '完成汇报不催');
    assert.equal(r.suppressed[0].kind, 'COMPLETION_REPORT');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('分类失败：非宿主事实的候选找不到 transcript 时，仍按 state 通知并标 classify=error', async () => {
  const root = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(root, 'projects'), { recursive: true });

    // 宿主事实（WAITING/FAILED/BLOCKED）现在**不调用分类器**——那是对不可能有效的
    // 地方白花成本（见 dispatchCandidates 注释）。所以要测「分类失败」这条路径，
    // 必须用非宿主事实的候选，直接走 dispatchCandidates。
    let n = 0;
    const r = await dispatchCandidates([{
      sessionId: 'no-transcript', state: 'EXPLORING', reason: 'read-only', project: 'nope',
      idleSec: 0, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => { n++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: (c) => classifyCandidate(c, { projectsRoot: join(root, 'projects'), nowMs: now, logger: { info: () => {}, warn: () => {}, error: () => {} } }),
      observations: createObservationLog(join(root, 'state')),
    });
    const o = JSON.parse(readFileSync(join(root, 'state', 'observations.jsonl'), 'utf8').trim());
    assert.equal(o.classify, 'error');
    assert.equal(o.kind, 'UNCLASSIFIABLE');
    // 关键：失败不能静默变成「不发」。kind 门只拦 classify!=='error' 的，
    // 所以 error 会退回按 state 判断，最终仍然发出。
    assert.equal(n, 1, '分类失败必须保持接入前的行为：仍按 state 通知');
    assert.equal(r.sent.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('宿主事实候选不调用分类器——它对这类候选在结构上不可能有效', async () => {
  const now = Date.now();
  for (const st of HOST_FACT_STATES) {
    let called = 0;
    const r = await dispatchCandidates([{
      sessionId: `s-${st}`, state: st, reason: 'host', project: 'p',
      idleSec: 0, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: () => { called++; return { kind: 'UNCLASSIFIABLE', classify: 'error' }; },
    });
    assert.equal(called, 0, `${st} 不该调用分类器——它没有可读的停止点`);
    assert.equal(r.sent.length, 1, `${st} 仍必须通知`);
  }
});

test('分类：mtime 未变时复用缓存，不再读文件', async () => {
  const root = tmp();
  try {
    const sid = 'sess-cache';
    const p = join(root, 'proj-d');
    mkdirSync(p, { recursive: true });
    writeWaitingSubagent(join(p, `${sid}.jsonl`));
    const cache = new Map();
    const a = classifyCandidate({ sessionId: sid, state: 'STALLED', project: 'proj-d' },
      { projectsRoot: root, nowMs: Date.now(), cache });
    assert.equal(a.kind, 'WAITING_SUBAGENT');
    assert.equal(cache.size, 1, '判定结果必须入缓存');

    // 第二次命中的是同一个对象（引用相同 = 走了缓存分支，没有重新构造 verdict）
    const cachedVerdict = cache.get(join(p, `${sid}.jsonl`)).verdict;
    const b = classifyCandidate({ sessionId: sid, state: 'STALLED', project: 'proj-d' },
      { projectsRoot: root, nowMs: Date.now(), cache });
    assert.equal(cache.get(join(p, `${sid}.jsonl`)).verdict, cachedVerdict);
    assert.equal(b.kind, a.kind);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('观察日志：追加写、不覆盖，同一停止事件进程内只写一行', () => {
  const dir = tmp();
  try {
    const log = createObservationLog(dir);
    log.append({ sessionId: 's', state: 'STALLED', kind: 'WAITING_SUBAGENT', why: 'waiting-subagent-suppressed', fingerprint: '1' });
    log.append({ sessionId: 's', state: 'STALLED', kind: 'WAITING_SUBAGENT', why: 'waiting-subagent-suppressed', fingerprint: '1' });
    log.append({ sessionId: 's', state: 'STALLED', kind: 'ASKED_UNANSWERED', why: 'notifyable', fingerprint: '2' });
    const lines = readFileSync(join(dir, 'observations.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2, '重复事件不得刷行；新事件必须写');
    assert.equal(JSON.parse(lines[0]).kind, 'WAITING_SUBAGENT');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('观察日志：超限时归档而不是覆盖，一行都不丢', () => {
  const dir = tmp();
  try {
    const log = createObservationLog(dir, { maxBytes: 500 });
    const N = 40;
    for (let i = 0; i < N; i++) {
      log.append({ sessionId: `s${i}`, state: 'STALLED', kind: 'UNCLASSIFIABLE', why: 'notifyable', pad: 'x'.repeat(40) });
    }
    // 旧实现「轮转到 .1，只留一份」会永久丢掉更早的数据。这条测试真正要保证的是
    // **一条都不丢**——旧版本的名字这么写，但只检查了 .1 存在，从没验证过内容完整。
    const archived = readdirSync(dir).filter((n) => /^observations..+.jsonl$/.test(n));
    assert.ok(archived.length >= 1, '必须产生归档');
    const all = readObservationRows(dir);
    assert.equal(all.length, N, `40 条写入后必须能全部读回，实际 ${all.length}`);
    const ids = new Set(all.map((r) => r.sessionId));
    for (let i = 0; i < N; i++) assert.ok(ids.has(`s${i}`), `丢了 s${i}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--stats：分类分布、通知/抑制、按 state 交叉', () => {
  const dir = tmp();
  try {
    const log = createObservationLog(dir);
    log.append([
      { ts: '2026-10-31T01:00:00Z', sessionId: 'a', state: 'STALLED', kind: 'WAITING_SUBAGENT', notified: false },
      { ts: '2026-10-31T02:00:00Z', sessionId: 'b', state: 'STALLED', kind: 'WAITING_SUBAGENT', notified: false, x: 1 },
      { ts: '2026-10-31T03:00:00Z', sessionId: 'c', state: 'BLOCKED', kind: 'EXTERNAL_BLOCKED', notified: true, x: 2 },
      { ts: '2026-10-31T04:00:00Z', sessionId: 'd', state: 'FAILED', kind: 'UNCLASSIFIABLE', notified: true, x: 3 },
    ]);
    const st = observationStats(dir);
    assert.equal(st.total, 4);
    assert.equal(st.notified, 2);
    assert.equal(st.suppressed, 2);
    assert.equal(st.firstTs, '2026-10-31T01:00:00Z');
    assert.equal(st.kinds[0].kind, 'WAITING_SUBAGENT');
    assert.equal(st.kinds[0].n, 2);
    assert.equal(st.kinds[0].pct, 50);

    const text = formatStats(st);
    assert.match(text, /观察样本：4 条（2026-10-31 ~ 2026-10-31）/);
    assert.match(text, /WAITING_SUBAGENT\s+2\s+50\.0%/);
    assert.match(text, /通知：发了 2 条，抑制 2 条/);
    assert.match(text, /STALLED → WAITING_SUBAGENT 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readTranscriptTail：大文件只读尾部，且丢掉被截断的首行', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'big.jsonl');
    const recs = [];
    for (let i = 0; i < 2000; i++) recs.push({ i, pad: 'y'.repeat(60) });
    writeFileSync(p, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const { records, truncated } = readTranscriptTail(p, 4096);
    assert.equal(truncated, true);
    assert.ok(records.length > 0);
    assert.equal(records[records.length - 1].i, 1999, '必须读到真正的末行');
    assert.ok(records.every((r) => typeof r.i === 'number'), '首行被截断时必须丢弃');
    assert.deepEqual(readTranscriptTail(join(dir, 'missing.jsonl')).records, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 已通知条目的 TTL（防止 state.json 无限膨胀）──────────────────────
//
// 实测：跑一晚攒下 10 条已通知条目，其中一半指向已被清理的 transcript。
// 那些条目再也不会被匹配到，只会让状态文件一路变大。

test('pruneNotified 删除超过 24h 的条目', () => {
  const now = Date.now();
  const notified = {
    fresh: { firstSeenAt: new Date(now - 2 * 3600_000).toISOString() },
    stale: { firstSeenAt: new Date(now - 30 * 3600_000).toISOString() },
  };
  const r = pruneNotified(notified, now);
  assert.equal(r.removed, 1);
  assert.ok(notified.fresh, '24h 内的必须保留');
  assert.equal(notified.stale, undefined, '超期的必须删除');
});

test('pruneNotified 删除时间不可解析的坏条目', () => {
  const now = Date.now();
  const notified = {
    broken: { firstSeenAt: 'not-a-date' },
    missing: {},
    noTime: null,
  };
  const r = pruneNotified(notified, now);
  assert.equal(r.removed, 3, '坏条目一律清掉，不该永久占位');
});

test('pruneNotified 对空输入不抛', () => {
  assert.equal(pruneNotified({}, Date.now()).removed, 0);
  assert.equal(pruneNotified(null, Date.now()).removed, 0);
  assert.equal(pruneNotified(undefined, Date.now()).removed, 0);
});

test('loadState 读入时会清理过期条目', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      notified: {
        old: { firstSeenAt: new Date(now - 48 * 3600_000).toISOString(), sessionId: 'x', state: 'FAILED' },
        recent: { firstSeenAt: new Date(now - 3600_000).toISOString(), sessionId: 'y', state: 'FAILED' },
      },
      budget: { day: null, sent: 0, sentLog: [], perSession: {} },
    }));
    const { state } = loadState(dir);
    assert.equal(Object.keys(state.notified).length, 1, '只应留下未过期的');
    assert.ok(state.notified.recent, '保留的必须是 recent');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 通知标题必须让不确定性可见 ────────────────────────────────────────
//
// 回放实测 66 条通知里 64 条是 UNCLASSIFIABLE（97%）。
// 原标题是 `${state} · 项目名`，用户会以为是确认卡住了。
// Windows toast 默认只显示标题，所以分类结果必须在标题里。

test('notifyTitle：UNCLASSIFIABLE 必须明确标注「判不出类型」', () => {
  const t = notifyTitle({ state: 'STALLED', project: 'foo', kind: 'UNCLASSIFIABLE' });
  assert.ok(t.includes('判不出类型'), `标题未体现不确定性: ${t}`);
  assert.ok(!t.startsWith('STALLED'), '不能以确定的 state 开头');
});

test('notifyTitle：确定信号用各自的措辞', () => {
  // 宿主事实优先：BLOCKED 现在直接说「受阻」，不再被 kind 覆盖。
  assert.ok(notifyTitle({ state: 'BLOCKED', project: 'a', kind: 'EXTERNAL_BLOCKED' }).includes('受阻'));
  // 分类措辞仍然作用于非宿主事实的候选（将来若重新引入推断状态，这条路还在）
  assert.ok(notifyTitle({ state: 'EXPLORING', project: 'b', kind: 'WAITING_APPROVAL' }).includes('等你批准'));
  assert.ok(notifyTitle({ state: 'EXPLORING', project: 'c', kind: 'ASKED_UNANSWERED' }).includes('问了没答'));
  assert.ok(notifyTitle({ state: 'EXPLORING', project: 'd', kind: 'PLAN_SUBMITTED' }).includes('计划待批'));
});

test('notifyTitle：没有分类结果时标注「未分类」', () => {
  // FAILED 现在是宿主事实，有自己的措辞；未分类的兜底用在非宿主事实上。
  const t = notifyTitle({ state: 'EXPLORING', project: 'x', kind: null });
  assert.ok(t.includes('未分类'), `未标注未分类: ${t}`);
  assert.ok(t.includes('EXPLORING'));
});

test('notifyTitle：没有 project 时用 sessionId 前 8 位', () => {
  const t = notifyTitle({ state: 'STALLED', project: null, sessionId: 'abcdef1234567890', kind: 'UNCLASSIFIABLE' });
  assert.ok(t.includes('abcdef12'));
  assert.ok(!t.includes('null'));
});

// ── 多实例与 state.json 争用（2026-10-31 实测故障）──────────────���────

test('dry-run 不写 state.json——否则会和真身抢锁', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'jobs', 'j1'), { recursive: true });
    writeFileSync(join(claude, 'jobs', 'j1', 'state.json'), JSON.stringify({
      state: 'failed', sessionId: 's1', firstTerminalAt: new Date(now - 60_000).toISOString(), cwd: 'D:\P\demo',
    }));
    mkdirSync(join(claude, 'projects'), { recursive: true });
    await runTick({
      dir, claudeDir: claude, nowMs: now, dryRun: true,
      notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    assert.equal(existsSync(join(dir, 'state.json')), false,
      'dry-run 落盘会与真身争 rename，Windows 上抛 EPERM');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('saveState 能覆盖已存在文件，且失败时不留下 tmp 残片', () => {
  const dir = tmp();
  try {
    saveState(dir, emptyState());
    const second = emptyState();
    second.lastProbeAt = '2026-10-31T00:00:00.000Z';
    saveState(dir, second);
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).lastProbeAt,
      '2026-10-31T00:00:00.000Z');
    const { readdirSync } = process.getBuiltinModule('node:fs');
    const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftovers, [], `不该留下 tmp 文件：${leftovers}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 通知可追溯率（第一个生产指标）────────────────────────────────────

test('traceability：通知能追到宿主 failed/blocked 时算可追溯', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'watch.log'),
      '2026-10-31T01:00:00Z [INFO] notified FAILED demo kind=- key=abc session=s1\n');
    const r = traceability(dir, [{ sessionId: 's1', state: 'failed' }]);
    assert.equal(r.total, 1);
    assert.equal(r.traced, 1);
    assert.equal(r.ratio, 1);
    assert.deepEqual(r.failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('traceability：宿主没有该会话的记录 → 不可追溯（旧的 hb_gap 推断就是这样）', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'watch.log'),
      '2026-10-31T01:00:00Z [INFO] notified FAILED demo kind=- key=abc session=ghost\n');
    const r = traceability(dir, [{ sessionId: 's1', state: 'failed' }]);
    assert.equal(r.ratio, 0);
    assert.equal(r.failures.length, 1);
    assert.equal(r.failures[0].hostState, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('traceability：宿主记录为 done/stopped 不算可追溯——必须是 failed 或 blocked', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'watch.log'),
      '2026-10-31T01:00:00Z [INFO] notified FAILED demo kind=- key=abc session=s1\n');
    for (const st of ['done', 'stopped']) {
      const r = traceability(dir, [{ sessionId: 's1', state: st }]);
      assert.equal(r.ratio, 0, `state=${st} 不该被视为可追溯`);
      assert.equal(r.failures[0].hostState, st);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('traceability：没有通知时返回 ratio=null，不能算通过', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'watch.log'), '2026-10-31T01:00:00Z [INFO] tick candidates=0 sent=0\n');
    const r = traceability(dir, []);
    assert.equal(r.total, 0);
    assert.equal(r.ratio, null, '空样本必须是 null，不是 1.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readJobStates 读得出 needs/suggestedReply，坏文件不抛', () => {
  const claude = tmp();
  try {
    mkdirSync(join(claude, 'jobs', 'a'), { recursive: true });
    writeFileSync(join(claude, 'jobs', 'a', 'state.json'),
      JSON.stringify({ sessionId: 's1', state: 'blocked', needs: '选哪个？', suggestedReply: 'A' }));
    mkdirSync(join(claude, 'jobs', 'b'), { recursive: true });
    writeFileSync(join(claude, 'jobs', 'b', 'state.json'), '{not json');
    const out = readJobStates(claude);
    assert.equal(out.length, 1);
    assert.equal(out[0].state, 'blocked');
    assert.equal(out[0].needs, '选哪个？');
    assert.equal(out[0].suggestedReply, 'A');
  } finally {
    rmSync(claude, { recursive: true, force: true });
  }
});

// ── probeWaiting：宿主实时 waiting 信号 ──────────────────────────────

const mkSession = (dir, pid, obj) => writeFileSync(join(dir, `${pid}.json`), JSON.stringify(obj));

test('probeWaiting：waiting 会话被抓成候选，带 waitingFor', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    mkSession(dir, 1, {
      pid: 1, sessionId: 's-wait', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now - 5000, cwd: 'D:\\P\\demo', name: 'demo',
    });
    const r = probeWaiting(dir, { nowMs: now });
    assert.equal(r.found.length, 1);
    assert.equal(r.found[0].state, 'WAITING');
    assert.equal(r.found[0].reason, 'waiting:input needed');
    assert.equal(r.found[0].project, 'demo');
    assert.equal(r.found[0].source, 'sessions');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probeWaiting：busy / idle 不产生候选', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    for (const [i, st] of ['busy', 'idle'].entries()) {
      mkSession(dir, i + 1, { pid: i + 1, sessionId: `s${i}`, status: st, statusUpdatedAt: now });
    }
    assert.equal(probeWaiting(dir, { nowMs: now }).found.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probeWaiting：waiting 太久（超出活跃窗口）不算——20 天前的等待不是新闻', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    mkSession(dir, 1, {
      pid: 1, sessionId: 'old', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now - 20 * 86400_000,
    });
    assert.equal(probeWaiting(dir, { nowMs: now }).found.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probeWaiting：缺 waitingFor 仍算候选，reason 用兜底值', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    mkSession(dir, 1, { pid: 1, sessionId: 's', status: 'waiting', statusUpdatedAt: now });
    const r = probeWaiting(dir, { nowMs: now });
    assert.equal(r.found[0].reason, 'host-reported-waiting');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probeWaiting：坏 JSON 与无 sessionId 的文件被跳过，不抛', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    writeFileSync(join(dir, 'bad.json'), '{oops');
    mkSession(dir, 2, { pid: 2, status: 'waiting', statusUpdatedAt: now }); // 无 sessionId
    const r = probeWaiting(dir, { nowMs: now });
    assert.equal(r.found.length, 0);
    assert.ok(r.skipped >= 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probeWaiting：WAITING 在 NOTIFY_STATES 里——它是唯一会高频触发的状态', () => {
  assert.ok(NOTIFY_STATES.includes('WAITING'));
});

// ── 状态完整性：目录消失必须能被发现（DF-020）──────────────────────

test('witnessPath 是状态目录的兄弟，不是公共父目录', () => {
  const a = witnessPath('/tmp/x/Overwatch');
  const b = witnessPath('/tmp/y/Overwatch');
  assert.notEqual(a, b, '不同状态目录不得共用一个见证文件');
  assert.ok(a.startsWith('/tmp/x/Overwatch'), `见证应在目录旁边：${a}`);
});

test('checkStateIntegrity：首次运行不算丢失', () => {
  const dir = tmp();
  try {
    const r = checkStateIntegrity(dir);
    assert.equal(r.lost, false);
    assert.equal(r.firstRun, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checkStateIntegrity：见证在、state.json 没了 → 判定丢失', () => {
  const dir = tmp();
  try {
    mkdirSync(dir, { recursive: true });
    saveState(dir, emptyState());
    writeWitness(dir, { nowMs: Date.now() });
    // 模拟目录被清空
    rmSync(join(dir, 'state.json'));
    const r = checkStateIntegrity(dir);
    assert.equal(r.lost, true, '见证记录过保存，但 state.json 不见了');
    assert.ok(r.previousSaves >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('checkStateIntegrity：目录整个被删也能判定丢失（见证在目录外）', () => {
  const dir = tmp();
  try {
    mkdirSync(dir, { recursive: true });
    saveState(dir, emptyState());
    writeWitness(dir, { nowMs: Date.now() });
    rmSync(dir, { recursive: true, force: true });   // 整个目录消失，正是 10-31 的情形
    const r = checkStateIntegrity(dir);
    assert.equal(r.lost, true, '目录整个没了，见证文件仍在，必须报丢失');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('丢失时 runTick 发一条告警，且不阻止继续运行', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'projects'), { recursive: true });
    mkdirSync(dir, { recursive: true });
    saveState(dir, emptyState());
    writeWitness(dir, { nowMs: now });
    rmSync(join(dir, 'state.json'));

    const calls = [];
    const r = await runTick({
      dir, claudeDir: claude, nowMs: now,
      notifier: async (n) => { calls.push(n); },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    assert.equal(calls.length, 1, '应当发一条状态丢失告警');
    assert.ok(/丢失/.test(calls[0].title), `告警标题应说明丢失：${calls[0].title}`);
    assert.ok(r, '告警后仍要正常运行，不能退出');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('dry-run 下丢失只记日志、不发通知（试跑契约同样适用）', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'projects'), { recursive: true });
    mkdirSync(dir, { recursive: true });
    saveState(dir, emptyState());
    writeWitness(dir, { nowMs: now });
    rmSync(join(dir, 'state.json'));

    let n = 0;
    const errors = [];
    await runTick({
      dir, claudeDir: claude, nowMs: now, dryRun: true,
      notifier: async () => { n++; },
      logger: { info: () => {}, warn: () => {}, error: (m) => errors.push(m) },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    assert.equal(n, 0, 'dry-run 不得发通知');
    assert.ok(errors.some((e) => /state-lost/.test(e)), '但必须在日志里留下 state-lost');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('runTick 每次成功保存都推进见证时间——否则丢失告警会报错误的时间', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const t1 = Date.now() - 60_000;
    mkdirSync(join(claude, 'projects'), { recursive: true });
    await runTick({
      dir, claudeDir: claude, nowMs: t1,
      notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const w1 = readWitness(dir);
    assert.ok(w1, 'runTick 必须建立见证文件');
    assert.equal(w1.lastSavedAt, new Date(t1).toISOString());

    const t2 = t1 + 30_000;
    await runTick({
      dir, claudeDir: claude, nowMs: t2, forceFull: true,
      notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const w2 = readWitness(dir);
    assert.equal(w2.lastSavedAt, new Date(t2).toISOString(), '每次保存都要推进');
    assert.ok(w2.saves > w1.saves, `saves 应递增：${w1.saves} → ${w2.saves}`);
    assert.equal(w2.firstSeenAt, w1.firstSeenAt, 'firstSeenAt 不得被覆盖');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

// ── 标题必须是「正在等你」，不能被分类器降级成「判不出类型」────────

test('notifyTitle：WAITING 说「正在等你」，即使分类器给了 UNCLASSIFIABLE', () => {
  // 端到端跑真实 WAITING 候选时暴露的：分类器对 sessions/ 候选返回 UNCLASSIFIABLE，
  // 旧版先看 kind，于是把确定的等待印成了「疑似停滞（判不出类型）」。
  const t = notifyTitle({
    state: 'WAITING', reason: 'waiting:input needed', project: 'demo',
    sessionId: 'abcdef123456', kind: 'UNCLASSIFIABLE',
  });
  assert.ok(t.includes('正在等你'), `标题应说正在等你：${t}`);
  assert.ok(t.includes('input needed'), `应带上在等什么：${t}`);
  assert.ok(!t.includes('判不出类型'), '确定的等待不得被说成猜测');
  assert.ok(!t.includes('未分类'));
});

test('notifyTitle：WAITING 没有 waitingFor 时也能出完整标题', () => {
  const t = notifyTitle({ state: 'WAITING', reason: 'host-reported-waiting', project: 'demo' });
  assert.ok(t.includes('正在等你'));
  assert.ok(!t.includes('undefined'));
  assert.ok(!t.includes('waiting:'));
});

test('notifyTitle：FAILED / BLOCKED 走宿主事实措辞', () => {
  assert.ok(notifyTitle({ state: 'FAILED', project: 'x', kind: 'UNCLASSIFIABLE' }).includes('宿主报失败'));
  assert.ok(notifyTitle({ state: 'BLOCKED', project: 'x' }).includes('受阻'));
});

test('traceability：WAITING 不计入可追溯率——它是瞬时状态，事后必然查不到', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'watch.log'),
      '2026-10-31T01:00:00Z [INFO] notified WAITING demo kind=- key=k1 session=w1\n');
    // 会话现在早已 busy（用户回过话了）——若把 WAITING 计入，就会误判为不可追溯
    const r = traceability(dir, [], [{ sessionId: 'w1', status: 'busy' }]);
    assert.equal(r.total, 1);
    assert.equal(r.unverifiable, 1);
    assert.equal(r.verifiable, 0);
    assert.equal(r.ratio, null, '没有可验证样本时必须是 null，不是 0 也不是 1');
    assert.deepEqual(r.failures, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('traceability：FAILED 仍必须能追到 jobs 的 failed/blocked', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'watch.log'),
      '2026-10-31T01:00:00Z [INFO] notified FAILED demo kind=- key=k1 session=f1\n');
    assert.equal(traceability(dir, [{ sessionId: 'f1', state: 'failed' }], []).ratio, 1);
    assert.equal(traceability(dir, [{ sessionId: 'f1', state: 'done' }], []).ratio, 0);
    assert.equal(traceability(dir, [], []).ratio, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readLiveSessionStates 返回全部状态，不只是 waiting', () => {
  const root = tmp();
  try {
    mkdirSync(join(root, 'sessions'), { recursive: true });
    const now = Date.now();
    for (const [i, st] of ['busy', 'idle', 'waiting'].entries()) {
      writeFileSync(join(root, 'sessions', `${i}.json`),
        JSON.stringify({ sessionId: `s${i}`, status: st, statusUpdatedAt: now }));
    }
    const out = readLiveSessionStates(root);
    assert.equal(out.length, 3);
    assert.deepEqual(out.map((o) => o.status).sort(), ['busy', 'idle', 'waiting']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── 观察统计：区分新旧策略时期 ────────────────────────────────────────

test('--stats 标出 classify=error 的旧行，避免把两段策略混成一个分布', () => {
  const stats = {
    total: 3, firstTs: '2026-10-31T00:00:00Z', lastTs: '2026-10-31T01:00:00Z',
    kinds: [{ kind: 'UNCLASSIFIABLE', n: 3, pct: 100 }],
    notified: 0, suppressed: 3, byState: [], unclassifiableIdle: null,
    byClass: { error: 2, ok: 1 },
  };
  const out = formatStats(stats);
  assert.ok(out.includes('2 条 classify=error'), `未标出旧行：\n${out}`);
  assert.ok(out.includes('现在不调用分类器'), '应解释为什么这些行不会再产生');
});

test('--stats 在没有旧行时不打这条警告', () => {
  const stats = {
    total: 2, firstTs: '2026-10-31T00:00:00Z', lastTs: '2026-10-31T01:00:00Z',
    kinds: [{ kind: 'ASKED_UNANSWERED', n: 2, pct: 100 }],
    notified: 1, suppressed: 1, byState: [], unclassifiableIdle: null,
    byClass: { ok: 2 },
  };
  assert.ok(!formatStats(stats).includes('classify=error'));
});

test('observationStats 统计 classify 分布', () => {
  const dir = tmp();
  try {
    const log = createObservationLog(dir);
    log.append([
      { ts: '2026-10-31T01:00:00Z', sessionId: 'a', state: 'WAITING', kind: 'UNCLASSIFIABLE', classify: 'error', notified: false },
      { ts: '2026-10-31T02:00:00Z', sessionId: 'b', state: 'WAITING', kind: 'ASKED_UNANSWERED', classify: 'ok', notified: true },
    ]);
    const st = observationStats(dir);
    assert.deepEqual(st.byClass, { error: 1, ok: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 收件箱：把后台的发现交给调度侧（DF-015）────────────────────────

const mkState = (notified) => ({ version: 1, notified, budget: { sentLog: [], perSession: {} }, muteUntil: null });

test('buildInbox 只留需要人处理的状态，且排除已 ack 的', () => {
  const now = Date.now();
  const st = mkState({
    a: { sessionId: 's1', state: 'WAITING', idleSec: 10, notifyCount: 1, lastSeenAt: new Date(now).toISOString() },
    b: { sessionId: 's2', state: 'PRODUCING', idleSec: 10, notifyCount: 1, lastSeenAt: new Date(now).toISOString() },
    c: { sessionId: 's3', state: 'BLOCKED', idleSec: 10, notifyCount: 1, ackAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString() },
  });
  const out = buildInbox(st, { nowMs: now });
  assert.equal(out.length, 1, `只应剩 WAITING，实际：${out.map((o) => o.state)}`);
  assert.equal(out[0].sessionId, 's1');
});

test('buildInbox 按 idleSec 升序，刚等上的排前面', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'slow', state: 'WAITING', idleSec: 3600, notifyCount: 1, lastSeenAt: iso },
    b: { sessionId: 'fresh', state: 'WAITING', idleSec: 5, notifyCount: 1, lastSeenAt: iso },
  });
  assert.deepEqual(buildInbox(st, { nowMs: now }).map((o) => o.sessionId), ['fresh', 'slow']);
});

test('buildInbox 丢掉超过 ttl 的陈旧条目——三天前就等着的不再是新闻', () => {
  const now = Date.now();
  const st = mkState({
    old: { sessionId: 'old', state: 'WAITING', idleSec: 5, notifyCount: 1,
      lastSeenAt: new Date(now - 100 * 3600e3).toISOString() },
  });
  assert.equal(buildInbox(st, { nowMs: now, ttlHours: 72 }).length, 0);
  assert.equal(buildInbox(st, { nowMs: now, ttlHours: 200 }).length, 1);
});

test('formatInbox 逐字保留 needs / suggestedReply——§5.1 不许摘要', () => {
  const out = formatInbox([{
    sessionId: 'abcdef1234567', state: 'BLOCKED', project: 'demo',
    needs: '要我先交实测单，还是你先看四份报告？', suggestedReply: '把实测单发给我',
    idleSec: 120, notified: true,
  }]);
  assert.ok(out.includes('要我先交实测单，还是你先看四份报告？'), 'needs 必须原样出现');
  assert.ok(out.includes('把实测单发给我'), 'suggestedReply 必须原样出现');
  assert.ok(out.includes('不要改写'), '必须提醒 Agent 不要改写');
});

test('formatInbox 空收件箱明确说「不等于健康」', () => {
  const out = formatInbox([]);
  assert.ok(out.includes('收件箱：空'));
  assert.ok(out.includes('不等于健康'), '空必须与「一切正常」区分开');
});

test('buildInbox 缺 idleSec 的排最后但不丢——「不知道等了多久」不是「不用管」', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'known', state: 'WAITING', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
    b: { sessionId: 'unknown', state: 'WAITING', notifyCount: 1, lastSeenAt: iso },
  });
  const out = buildInbox(st, { nowMs: now });
  assert.equal(out.length, 2);
  assert.equal(out[1].sessionId, 'unknown');
});

// ── 收件箱必须与当前宿主状态对账（历史表 ≠ 现状表）──────────────

test('buildInbox 丢掉「历史说在等、现在已经不在了」的条目', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'gone', state: 'WAITING', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
  });
  // 宿主现在说这个会话是 busy —— 它已经回答了
  const live = [{ sessionId: 'gone', status: 'busy' }];
  assert.equal(buildInbox(st, { nowMs: now, live }).length, 0,
    'state.notified 是历史表，不能当成现状');
});

test('buildInbox 保留仍然真实在等的条目', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'still', state: 'WAITING', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
  });
  const live = [{ sessionId: 'still', status: 'waiting' }];
  const out = buildInbox(st, { nowMs: now, live });
  assert.equal(out.length, 1);
  assert.equal(out[0].stale, false);
  assert.equal(out[0].liveStatus, 'waiting');
});

test('buildInbox 没有 live 数据时标 unverified 而不是假装确定', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'x', state: 'WAITING', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
  });
  const out = buildInbox(st, { nowMs: now });   // 不传 live
  assert.equal(out.length, 1, '无 live 时不能丢弃，但也不能断言');
  assert.equal(out[0].unverified, true, '必须标出「未与宿主核对」');
});

test('buildInbox 对 FAILED/BLOCKED 也做对账：会话已不存在则是旧账', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'dead', state: 'FAILED', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
  });
  assert.equal(buildInbox(st, { nowMs: now, live: [] }).length, 0, '会话已不在 → 旧账');
  // busy 表示它已经在干活——旧失败记录已过时（2026-10-31 实测假阳性）。
  assert.equal(buildInbox(st, { nowMs: now, live: [{ sessionId: 'dead', status: 'busy' }] }).length, 0,
    'busy = 已恢复，不该再报');
  // idle 则保留：可能正是失败后停在那儿等你看。
  assert.equal(buildInbox(st, { nowMs: now, live: [{ sessionId: 'dead', status: 'idle' }] }).length, 1,
    'idle 不等于已恢复');
});

// ── 宿主事实必须写观察日志（2026-10-31 回归）────────────────────────

test('宿主事实通知时也写观察日志——跳过分类不等于跳过记录', async () => {
  // 回归来源：为了让宿主事实不调用分类器，`obs` 恒为 null，
  // 而每处记录都是 `if (obs)` 守卫 → 通知照发、观察日志一条不写。
  // 六小时里 observations.jsonl 根本没生成，我却在看 --stats 报 0 条
  // 并以为「还没有真实数据」。**记录与分类是两件事。**
  const dir = tmp();
  try {
    const now = Date.now();
    const log = createObservationLog(dir);
    const r = await dispatchCandidates([{
      sessionId: 'host-1', state: 'WAITING', reason: 'waiting:input needed', project: 'demo',
      idleSec: 30, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      // 明确给一个分类器：宿主事实不该调用它，但仍必须留下记录
      classify: () => { throw new Error('不该被调用'); },
      observations: log,
    });
    assert.equal(r.sent.length, 1);
    assert.equal(r.observations.length, 1, '必须留下一条观察记录');
    const rows = readObservationRows(dir);
    assert.equal(rows.length, 1, `observations.jsonl 必须写一行，实际 ${rows.length}`);
    assert.equal(rows[0].state, 'WAITING');
    assert.equal(rows[0].kind, 'WAITING', '宿主事实的 kind 就是它自己');
    assert.equal(rows[0].classify, 'host', '标成 host 以区别于 ok/error');
    assert.equal(rows[0].notified, true);
    assert.equal(rows[0].idleSec, 30, 'idleSec 必须留下');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('宿主事实被抑制时同样写记录，并写明为什么', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    const st = emptyState();
    // 先消耗掉当日额度，制造 budget 抑制
    st.budget.sentLog = Array.from({ length: 20 }, (_, i) => new Date(now - i * 1000).toISOString());
    const log = createObservationLog(dir);
    const r = await dispatchCandidates([{
      sessionId: 'host-2', state: 'WAITING', reason: 'waiting:input needed', project: 'demo',
      idleSec: 30, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
    }], {
      state: st, nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: null, observations: log,
    });
    assert.equal(r.sent.length, 0, '超额不得发');
    const rows = readObservationRows(dir);
    assert.equal(rows.length, 1, '被抑制的也必须留记录');
    assert.equal(rows[0].notified, false);
    assert.ok(rows[0].why && rows[0].why.startsWith('budget-'), `why 应说明原因：${rows[0].why}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('观察记录带 source 与 waitingFor——事后能分清是哪条管道的候选', async () => {
  // 没有这两个字段时，「jobs 报的 blocked」与「sessions 报的 waiting」
  // 在日志里长得一样，回看时无法判断哪条管道更准。
  const dir = tmp();
  try {
    const now = Date.now();
    await dispatchCandidates([{
      sessionId: 'x', state: 'WAITING', reason: 'waiting:input needed', project: 'demo',
      idleSec: 30, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
      source: 'sessions', waitingFor: 'input needed',
    }], {
      state: emptyState(), nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      classify: null, observations: createObservationLog(dir),
    });
    const rows = readObservationRows(dir);
    assert.equal(rows[0].source, 'sessions');
    assert.equal(rows[0].waitingFor, 'input needed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probeWaiting 的候选带上 waitingFor', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    writeFileSync(join(dir, 'a.json'), JSON.stringify({
      pid: 1, sessionId: 's1', status: 'waiting', waitingFor: 'dialog open',
      statusUpdatedAt: now, cwd: 'D:\P\demo',
    }));
    const r = probeWaiting(dir, { nowMs: now });
    assert.equal(r.found[0].waitingFor, 'dialog open');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 存活指标：进程活着 ≠ 在工作（DF-023）──────────────────────────
//
// **2026-11-24（DF-092）：这一组改成 async。** `healthCheck` 现在是异步的 ——
// 进程层要读判活端点，而同步读管道在「守护进程冻结」时会永久阻塞（实测）。
// 这里**一条断言都没改**，只加 `await`：测的还是同一件事。

test('healthCheck：刚跑过 → 健康', async () => {
  const now = Date.now();
  const r = await healthCheck({ lastJobsScanAt: new Date(now - 30_000).toISOString(),
    lastProbeAt: new Date(now - 60_000).toISOString() }, { nowMs: now });
  assert.equal(r.healthy, true);
  assert.deepEqual(r.reasons, []);
});

test('healthCheck：抓得住「进程活着但六小时没扫描」——这正是 DF-023', async () => {
  const now = Date.now();
  const old = new Date(now - 6 * 3600e3).toISOString();
  const r = await healthCheck({ lastJobsScanAt: old, lastProbeAt: old }, { nowMs: now });
  assert.equal(r.healthy, false, '六小时不动必须判不健康');
  assert.ok(r.reasons.some((x) => x.includes('jobs')));
  assert.ok(r.reasons.some((x) => x.includes('probe')));
});

test('healthCheck：超过 1 个周期但不超 3 个 → 仍算健康（单次 tick 变慢是正常的）', async () => {
  const now = Date.now();
  const r = await healthCheck({
    lastJobsScanAt: new Date(now - 30_000).toISOString(),       // 2 个周期（15s × 2）
    lastProbeAt: new Date(now - 10 * 60_000).toISOString(),     // 2 个周期（5min × 2）
  }, { nowMs: now });
  assert.equal(r.healthy, true, '2 个周期不该误报——扫描慢会把 tick 推后');
});

test('healthCheck：从未运行过 → 不健康，且说明是「从未」而不是「很久」', async () => {
  const r = await healthCheck({}, { nowMs: Date.now() });
  assert.equal(r.healthy, false);
  assert.ok(r.reasons.some((x) => x.includes('从未运行')));
});

test('formatHealth：不健康时明确区分「进程死了」与「进程卡住」', async () => {
  const now = Date.now();
  const out = formatHealth(await healthCheck({ lastJobsScanAt: new Date(now - 6 * 3600e3).toISOString(),
    lastProbeAt: new Date(now - 6 * 3600e3).toISOString() }, { nowMs: now }));
  assert.ok(out.includes('没有在工作'));
  assert.ok(out.includes('不代表进程死了'), '必须说清这不是进程崩溃，而是卡住');
});

// ── DF-102：一轮 tick 跑 200 秒时，`--health` 不许说「卡住了」 ───────────
//
// 现场（2026-11-25 实测）：守护进程 20:55:42 启动，第一个 tick 扫全量语料到
// 20:59:02 才结束 —— **200 秒**。而 jobs 层上限是 45 秒（15s × 3）。
// 这 200 秒里 `--health` 报「进程还在…但心跳已停 —— 它卡住了，重启前先看日志」。
// 判据采到了真事实（心跳确实旧），结论那一步没有重新想一遍：
// 它手上还有一条更强的证据 —— **判活端点正在应答 beat** —— 而它没用上。
//
// 锐评 2026-11-24 把这条列为「最该重做的一条」。
// 三条一起钉：进行中会说进行中、真卡死仍然说卡死、残留标记不许被认。

test('DF-102：tick 正在进行中时，不许把「心跳旧」说成「卡住了」', async () => {
  const now = Date.now();
  const r = await healthCheck({
    lastJobsScanAt: new Date(now - 200_000).toISOString(),   // 200 秒前，远超 45 秒上限
    lastProbeAt: new Date(now - 40 * 60_000).toISOString(),  // 40 分钟，也超 probe 的 15 分钟上限
    tickStartedAt: new Date(now - 198_000).toISOString(),    // 但这一轮 198 秒前就开始了
  }, { nowMs: now });
  assert.deepEqual(r.reasons, [], '正在跑的一轮不该产出任何「没在工作」的理由');
  assert.equal(r.healthy, true, 'tick 在推进 = 在工作，健康');
  // jobs 上限 45 秒、probe 上限 15 分钟 —— 两条都过期，两条都应标成进行中。
  assert.equal(r.inTick.length, 2, `jobs 与 probe 都应标成进行中，实际 ${JSON.stringify(r.inTick)}`);
});

test('DF-102：真卡死时仍然要说卡死 —— 标记不能变成免责符', async () => {
  const now = Date.now();
  // 标记停在 6 小时前，而心跳也是 6 小时前：那一轮**早就死了**，不是「正在跑」。
  const oldIso = new Date(now - 6 * 3600e3).toISOString();
  const r = await healthCheck({
    lastJobsScanAt: oldIso, lastProbeAt: oldIso, tickStartedAt: oldIso,
  }, { nowMs: now });
  assert.equal(r.healthy, false, 'tick 标记与心跳同龄 = 那一轮没跑完就死了，必须报不健康');
  assert.ok(r.reasons.some((x) => x.includes('jobs')), `理由要指出 jobs，实际 ${JSON.stringify(r.reasons)}`);
});

// ── DF-106：DF-102 的修法自己造出了一个「永久判绿」 ────────────────────
//
// 这是我自己引入的退化，而且**比原缺陷更坏**。
// `runTick` 在 tick 开头写 `tickStartedAt`，只在 tick 成功跑完后被覆盖 ——
// 于是「一轮开始 → 写标记 → 崩」留下的现场是「心跳 N 小时前 + 标记刚刚」。
// 原判据对标记**年龄没有任何上限**，健康检查就永久报「正在跑一轮，什么都别做」。
//
// 实测（修前）：心跳 3 小时前 + 标记 1 秒前 → `healthy=true`，
// 判定「正在跑一轮，已经 1 秒」，处置「什么都别做」。**进程已经死了 3 小时。**
//
// 更要命的是它正好短路了 DF-054 的检测手段：DF-054 的死法就是「死在 tick 里」
// （SIGABRT 在 scanAll 上），而那正是唯一会留下 `tickStartedAt` 的现场。

test('DF-106：标记过期的崩溃现场必须报「没有在工作」，不许永久判绿', async () => {
  const now = Date.now();
  // 崩溃现场：心跳 3 小时前，而 tick 标记停在 16 分钟前（> TICK_STALE_MS 的 15 分钟）。
  // 修前这条 `healthy` 是 true，处置是「什么都别做」。
  const r = await healthCheck({
    lastJobsScanAt: new Date(now - 3 * 3600e3).toISOString(),
    lastProbeAt: new Date(now - 3 * 3600e3).toISOString(),
    tickStartedAt: new Date(now - 16 * 60e3).toISOString(),
  }, { nowMs: now });
  assert.equal(r.healthy, false,
    '标记超过一轮的合理上限 = 那一轮没跑完就死了，必须报不健康（否则死了三小时还说「什么都别做」）');
  assert.deepEqual(r.inTick, [], '过期标记不许把任何层标成「进行中」');
  assert.ok(r.reasons.some((x) => x.includes('没有跑完')),
    `理由要说清「那一轮没有跑完」，实际 ${JSON.stringify(r.reasons)}`);
});

test('DF-106 反向：正常的长 tick 与真·刚起步的 tick 仍然要报「正在跑」', async () => {
  const now = Date.now();
  for (const [label, agoMs] of [['刚起步', 1000], ['正常长 tick（实测 200 秒）', 200_000]]) {
    const r = await healthCheck({
      lastJobsScanAt: new Date(now - 3 * 3600e3).toISOString(),
      lastProbeAt: new Date(now - 3 * 3600e3).toISOString(),
      tickStartedAt: new Date(now - agoMs).toISOString(),
    }, { nowMs: now });
    assert.equal(r.healthy, true, `${label}：标记在上限内，必须仍报「正在跑」，实际 reasons=${JSON.stringify(r.reasons)}`);
    assert.ok(r.inTick.length > 0, `${label}：应标成进行中`);
  }
});

test('DF-106：tick 跑完之后必须把标记清掉 —— 否则它是一句永久的谎话', () => {
  // 行为断言要跑一整轮 tick（含扫描），太重；这里钉源码形状：
  // `runTick` 末尾那次 `saveState(stateDir, state)` 之前必须有 `delete state.tickStartedAt`。
  // 没有它，成功的 tick 也会把「正在跑」留在盘上 —— 而成功的 tick 本该让它消失。
  const src = readFileSync(join(import.meta.dirname, 'watch.mjs'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.match(code, /delete state\.tickStartedAt;/,
    'runTick 成功后必须 delete state.tickStartedAt —— 不清就等于永久宣称「正在跑」');
});

test('DF-102：残留标记（tick 开始时刻早于该层上次推进）不许被认成「进行中」', async () => {
  const now = Date.now();
  const r = await healthCheck({
    // 心跳 100 秒前推进过 —— 说明**那一轮已经跑完了**。
    lastJobsScanAt: new Date(now - 100_000).toISOString(),
    lastProbeAt: new Date(now - 100_000).toISOString(),
    // 而标记停在 300 秒前：比心跳还早。若认它，就会把一个跑了 5 分钟的
    // 死循环说成「正在进行」—— 判据必须是时间先后，不是「有没有这个字段」。
    tickStartedAt: new Date(now - 300_000).toISOString(),
  }, { nowMs: now });
  assert.equal(r.healthy, false, '标记早于心跳 = 残留，不许当成正在跑');
  assert.deepEqual(r.inTick, [], '不该有任何层被标成进行中');
});

test('DF-102：formatHealth 在「进行中」时给出「什么都别做」，与「先看日志」明确不同', async () => {
  const now = Date.now();
  const out = formatHealth(await healthCheck({
    lastJobsScanAt: new Date(now - 200_000).toISOString(),
    lastProbeAt: new Date(now - 40 * 60_000).toISOString(),
    tickStartedAt: new Date(now - 198_000).toISOString(),
  }, { nowMs: now }));
  assert.ok(out.includes('正在跑一轮'), `要点明正在进行，实际输出：\n${out}`);
  assert.ok(out.includes('什么都别做'), `处置必须是「等」，实际：\n${out}`);
  // 不能断言「整段不含『卡住了』」——处置说明里有一句「若超时仍未推进，再按卡住了处理」，
  // 那是**条件句**，是正确内容。要钉的是「没有把它当结论」：
  // 结论行必须是「正在跑一轮」，而不是「没有在工作」。
  assert.ok(!out.includes('判定：**没有在工作**'), `不许把进行中判成没在工作：\n${out}`);
  assert.ok(!out.includes('先看日志再重启'), '进行中的处置不是「先看日志」，是「等」');
});

// ── 2026-11-12 日志轮转失败 ────────────────────────────────────────────
//
// 这组用例是**先复现、后修**的顺序写的。原始实现（`catch { /* ignore */ }` 三连）
// 在下面每一个用例里都会静默吞掉失败：日志停止、调用方不知情、`--health` 照报「运行中」。
//
// 为什么用注入的 IO 而不是真的锁文件：Windows 上 rename 失败需要另一个进程持有句柄，
// NTFS 的 chmod 不生效，杀软会改变行为。做不到稳定复现的负向测试等于没有。

/** 造一个刚好在边界上的日志文件：再多写 incoming 字节就越过 maxBytes。 */
function seedLogAtBoundary(dir, maxBytes, margin = 10) {
  const body = 'x'.repeat(maxBytes - margin);
  writeFileSync(join(dir, 'watch.log'), body, 'utf8');
  return join(dir, 'watch.log');
}

test('DFS-01 rename 失败不能让日志停止：必须继续写，且降级可见', () => {
  const dir = tmp();
  try {
    const maxBytes = 200;
    seedLogAtBoundary(dir, maxBytes);
    const faults = [];
    const logger = createLogger(dir, {
      maxBytes,
      stderr: (s) => faults.push(s),
      deps: { renameSync: () => { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; } },
    });
    logger.info('这一行必须落盘');
    const f = join(dir, 'watch.log');
    assert.ok(existsSync(f), '日志文件必须仍然存在');
    const text = readFileSync(f, 'utf8');
    assert.ok(text.includes('这一行必须落盘'), 'rename 失败后仍必须写进日志——不能静默停止');
    // 降级事实必须写进日志本身：事后看日志的人不会去看 stderr
    assert.ok(text.includes('rotate-failed'), `日志里必须留下降级痕迹，实际：${text.slice(-200)}`);
    assert.ok(faults.some((s) => s.includes('log-fault')), '必须写 stderr，不能只吞掉');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DFS-02 rename 与截断都失败 → 继续追加（超限可以，静默不行）', () => {
  const dir = tmp();
  try {
    const maxBytes = 120;
    const f = join(dir, 'watch.log');
    seedLogAtBoundary(dir, maxBytes);
    const faults = [];
    // 模拟文件被另一进程独占：rename / copy / truncate 全部失败。
    // 截断也必须失败，否则走的还是第 2 级降级，测不到第 3 级。
    const eperm = () => { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e; };
    const logger = createLogger(dir, {
      maxBytes,
      stderr: (s) => faults.push(s),
      deps: { renameSync: eperm, copyFileSync: eperm, writeFileSync: eperm },
    });
    logger.info('超限也要写下去');
    const text = readFileSync(f, 'utf8');
    assert.ok(text.includes('超限也要写下去'), '日志无限增长 > 日志静默停止');
    assert.ok(text.includes('rotate-failed-append-only'), `必须记录第三级降级，实际：${text.slice(-160)}`);
    assert.ok(faults.some((s) => s.includes('rotate-failed-append-only')), 'stderr 必须报出降级');
    const health = readLogHealth(dir);
    assert.equal(health && health.healthy, false, 'health 必须是不健康');
    assert.equal(health.kind, 'rotate-failed-append-only');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DFS-02b 第 2 级降级：先复制再截断，旧内容不能丢', () => {
  const dir = tmp();
  try {
    const maxBytes = 120;
    // 边界文件里有可辨认的旧内容，且已顶到上限（再写一行必然触发轮转）
    writeFileSync(join(dir, 'watch.log'), 'OLD-EVIDENCE-LINE\n' + 'x'.repeat(maxBytes - 20), 'utf8');
    const faults = [];
    const eperm = () => { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e; };
    const logger = createLogger(dir, {
      maxBytes,
      stderr: (s) => faults.push(s),
      deps: { renameSync: eperm },   // 只有 rename 失败；copy 与 truncate 正常
    });
    logger.info('新行');
    const copies = readdirSync(dir).filter((n) => /^watch\..+\.copy\.log$/.test(n));
    assert.equal(copies.length, 1, `必须留下副本，实际目录：${readdirSync(dir).join(',')}`);
    assert.ok(readFileSync(join(dir, copies[0]), 'utf8').includes('OLD-EVIDENCE-LINE'),
      '副本必须含旧内容——旧实现直接截断会永久丢掉它');
    assert.ok(readFileSync(join(dir, 'watch.log'), 'utf8').includes('新行'));
    const health = readLogHealth(dir);
    assert.equal(health.kind, 'rotate-failed-copied');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DFS-03 正常轮转仍然工作：归档带时间戳，新文件从第一行开始', () => {
  const dir = tmp();
  try {
    const maxBytes = 200;
    const logger = createLogger(dir, { maxBytes });
    for (let i = 0; i < 6; i++) logger.info('y'.repeat(60));
    const archives = readdirSync(dir).filter((n) => /^watch\..+\.log$/.test(n));
    assert.ok(archives.length >= 1, `必须归档，实际目录：${readdirSync(dir).join(',')}`);
    assert.ok(statSync(join(dir, 'watch.log')).size <= maxBytes + 200, '当前文件应已被轮转清空/重建');
    const health = readLogHealth(dir);
    assert.equal(health && health.healthy, true, '正常轮转必须把健康状态写成 true');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DFS-04 stat 失败（非 ENOENT）必须可见，而不是跳过轮转', () => {
  const dir = tmp();
  try {
    const faults = [];
    const logger = createLogger(dir, {
      maxBytes: 100,
      stderr: (s) => faults.push(s),
      deps: { statSync: () => { const e = new Error('EACCES: permission denied, stat'); e.code = 'EACCES'; throw e; } },
    });
    logger.info('hello');
    assert.ok(faults.some((s) => s.includes('stat-failed')),
      `stat 失败必须报出来，实际 stderr：${faults.join('|')}`);
    // 仍然要写：stat 失败只影响轮转判断，不影响能不能追加
    assert.ok(readFileSync(join(dir, 'watch.log'), 'utf8').includes('hello'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DFS-05 主文件写失败 → 落应急文件，内容不丢', () => {
  const dir = tmp();
  try {
    const faults = [];
    let calls = 0;
    const logger = createLogger(dir, {
      stderr: (s) => faults.push(s),
      deps: {
        // 第一次 append（主文件）失败，后续（应急文件）成功
        appendFileSync: (p, buf) => {
          calls++;
          if (p.endsWith('watch.log')) { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; }
          appendFileSync(p, buf);
        },
      },
    });
    logger.info('磁盘满时也不能丢');
    const em = join(dir, 'watch.log.emergency');
    assert.ok(existsSync(em), '必须有应急文件');
    assert.ok(readFileSync(em, 'utf8').includes('磁盘满时也不能丢'));
    assert.ok(faults.some((s) => s.includes('write-failed')));
    const health = readLogHealth(dir);
    assert.equal(health && health.healthy, false, 'health 必须记下不健康');
    assert.equal(health.kind, 'write-failed');
    assert.ok(calls >= 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DFS-06 healthCheck 读 log-health：日志坏了必须让 --health 报不健康', async () => {
  const now = Date.now();
  const fresh = { lastJobsScanAt: new Date(now - 10_000).toISOString(), lastProbeAt: new Date(now - 60_000).toISOString() };

  const ok = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: true, at: new Date(now).toISOString() } });
  assert.equal(ok.healthy, true);

  const bad = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: false, kind: 'write-failed', detail: 'ENOSPC', streak: 3 } });
  assert.equal(bad.healthy, false, '调度层健康 + 日志层坏了 → 整体不健康');
  assert.ok(bad.reasons.some((r) => r.startsWith('log：')), `必须把日志故障写进 reasons，实际：${bad.reasons.join('|')}`);
  assert.ok(bad.reasons.some((r) => r.includes('ENOSPC')));

  // 未传入 = 调用方不关心日志层。此时**不加这一层**，保持旧输出形状。
  // 早先版本加了一个 verified:false 的层，而 TUI 的 checklist 把它渲染成
  // 「log 从未」——把「没检查」读成「从没运行」。
  const unknown = await healthCheck(fresh, { nowMs: now });
  assert.equal(unknown.healthy, true, '未传入时不影响原有判定');
  assert.ok(!unknown.layers.some((l) => l.name === 'log'),
    '未传入时不得加日志层：TUI 会把它渲染成「log 从未」');

  // 传 null（health 文件不存在）才加层，并明说「尚无记录」
  const never = await healthCheck(fresh, { nowMs: now, logHealth: null });
  assert.ok(never.layers.some((l) => l.name === 'log' && l.verified === false));
  assert.ok(formatHealth(never).includes('尚无日志健康记录'));
});

test('DFS-07 readLogHealth：没有文件返回 null（从未坏过 ≠ 健康已确认）', () => {
  const dir = tmp();
  try {
    assert.equal(readLogHealth(dir), null);
    assert.equal(readLogHealth(null), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('buildInbox：会话已恢复正常工作（busy）时，旧的 FAILED 记录算过时', () => {
  // 2026-10-31 实测假阳性：一个会话在正常工作，jobs 里那条 failed 还在，
  // 收件箱就报「需要人处理」。jobs/state.json 是**最后一次作业的结果**，
  // 不是会话的当前状态。
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'recovered', state: 'FAILED', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
  });
  assert.equal(buildInbox(st, { nowMs: now, live: [{ sessionId: 'recovered', status: 'busy' }] }).length, 0,
    '会话已经在干活了，旧失败记录不该再打扰');
});

test('buildInbox：会话 idle 时保留 FAILED——idle 可能正是失败后停在那儿等你看', () => {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const st = mkState({
    a: { sessionId: 'parked', state: 'FAILED', idleSec: 60, notifyCount: 1, lastSeenAt: iso },
  });
  const out = buildInbox(st, { nowMs: now, live: [{ sessionId: 'parked', status: 'idle' }] });
  assert.equal(out.length, 1, 'idle 不等于已恢复');
});

// ── 没有桌面通知通道时不能静默（2026-11-01）────────────────────────

test('console 兜底通知返回正常，走成功路径而不是 delivery:failed', async () => {
  // 旧代码在非 Windows 上把 notifier 换成必抛错的函数，
  // 于是每个候选 → notify-failed → delivery:'failed' → **永不重试**。
  // 系统完全静默，只在日志留一行 ERROR。
  const now = Date.now();
  const st = emptyState();
  const out = await dispatchCandidates([{
    sessionId: 's1', state: 'WAITING', reason: 'waiting:input needed', project: 'demo',
    idleSec: 5, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
  }], {
    state: st, nowMs: now,
    // 终端兜底：不抛错，只打印
    notifier: async (n) => { assert.ok(n.title.includes('demo')); },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    classify: null,
  });
  assert.equal(out.sent.length, 1, '兜底通道也算发出去');
  assert.equal(out.failed.length, 0, '不应标记为失败');
  const rec = Object.values(st.notified)[0];
  assert.equal(rec.delivery, 'submitted', '必须是 submitted，否则永不再试');
});

test('真正发送失败时仍然标记 failed——兜底不等于掩盖故障', async () => {
  const now = Date.now();
  const st = emptyState();
  const out = await dispatchCandidates([{
    sessionId: 's2', state: 'WAITING', reason: 'waiting:input needed', project: 'demo',
    idleSec: 5, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
  }], {
    state: st, nowMs: now,
    notifier: async () => { throw new Error('通道炸了'); },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    classify: null,
  });
  assert.equal(out.failed.length, 1);
  assert.equal(Object.values(st.notified)[0].delivery, 'failed');
});

// ── 数据目录归属：两份克隆共用一个目录时不能静默（2026-11-01）──────

test('claimOwnership：首次声明不报冲突', () => {
  const dir = tmp();
  try {
    const r = claimOwnership(dir, '/repo/a', { nowMs: Date.now() });
    assert.equal(r.conflict, false);
    assert.equal(r.owner.repo, '/repo/a');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claimOwnership：另一个仓库用同一目录 → 冲突，且上一个被记下来', () => {
  // 实测：把仓库复制到临时目录跑，--health 报的是原仓库进程的数据，看起来一切正常。
  const dir = tmp();
  try {
    const now = Date.now();
    claimOwnership(dir, '/repo/a', { nowMs: now });
    const r = claimOwnership(dir, '/repo/b', { nowMs: now + 1000 });
    assert.equal(r.conflict, true, '必须报冲突');
    assert.equal(r.previous.repo, '/repo/a');
    assert.ok(r.owner.alsoUsedBy.includes('/repo/a'), '要留下是谁在抢');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claimOwnership：同一仓库重复声明不算冲突', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    claimOwnership(dir, '/repo/a', { nowMs: now });
    const r = claimOwnership(dir, '/repo/a', { nowMs: now + 1000 });
    assert.equal(r.conflict, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claimOwnership：末尾斜杠不影响判定', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    claimOwnership(dir, '/repo/a', { nowMs: now });
    assert.equal(claimOwnership(dir, '/repo/a/', { nowMs: now + 1 }).conflict, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── DF-101：单例守卫。「已经有一个在跑」必须被证实，不是被推断 ──────────
//
// 现场（2026-11-25）：本机同时跑着 9 个 watch.mjs，全写同一份 state.json。
// watch.log 每分钟 4–10 条 tick（应 4 条）；owner.json 与 proc.json 被不同进程
// 互相覆盖；`--health` 指着一个不是守护进程的 PID 做判活。
// 原来的处理是 log.warn 一句然后两份继续跑 —— 一行没人看的日志等于静默失效。
//
// 这组测试的核心是**两个方向的错误都要拦住**：
//   拦得太松 = 原来的 bug；拦得太紧 = 一个误判的 timeout 让整台机器没有监控。

/** 造一份「另一个进程正拿着这个目录」的见证。pid 用一个几乎不可能存在的值。 */
function seedWitness(dir, { pid = 999_999, nonce = 'deadbeefdeadbeefdeadbeef' , endpoint = '\\\\.\\pipe\\untildone-test-seed', startedAt = new Date(Date.now() - 60_000).toISOString() } = {}) {
  writeProcWitness(dir, { pid, startedAt, nonce, endpoint });
  return { pid, startedAt, nonce, endpoint };
}

test('DF-101：端点应答 beat 且归属一致 → 拒绝启动（这是唯一该拦的情形）', async () => {
  const dir = tmp();
  try {
    const w = seedWitness(dir);
    const r = await checkSingleton(dir, {
      probe: async () => ({ state: 'beat', frame: { nonce: w.nonce, pid: w.pid, startedMs: Date.parse(w.startedAt), beats: 7 } }),
      isAlive: () => true,
    });
    assert.equal(r.guarded, true, `端点应答了且就是它，必须拦：${JSON.stringify(r)}`);
    assert.equal(r.verdict, 'stuck');
    assert.match(r.reason, /已经有一个守护进程在跑/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-101：端点不在 + PID 也没了 → 放行（该接手）', async () => {
  const dir = tmp();
  try {
    seedWitness(dir);
    const r = await checkSingleton(dir, {
      probe: async () => ({ state: 'not-found' }),
      isAlive: () => false,
    });
    assert.equal(r.guarded, false, '上一个已经死了，必须放行，否则永远起不来');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-101：判不了（timeout/eperm）→ 放行，只留痕 —— 宁可多跑一个也不让监控停掉', async () => {
  const dir = tmp();
  try {
    seedWitness(dir);
    for (const state of ['timeout', 'eperm', 'parse-failed', 'error']) {
      const r = await checkSingleton(dir, {
        probe: async () => ({ state }),
        isAlive: () => true,   // PID 还在，但端点说不出话 —— 仍然不许拦
      });
      assert.equal(r.guarded, false, `${state} 是「判不了」，不是「确定在跑」，不许借此拦启动`);
      assert.match(r.reason, /无法确认/, `${state} 的理由要说清是判不了：${r.reason}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-101：旧版见证（没有端点）→ 不拦 —— 「号还在」不足以断言它是守护进程', async () => {
  const dir = tmp();
  try {
    writeProcWitness(dir, { pid: 999_999, nonce: null, endpoint: null });
    const r = await checkSingleton(dir, { isAlive: () => true, probe: async () => ({ state: 'not-found' }) });
    assert.equal(r.guarded, false, '旧见证只有 PID，不能据此拒绝启动');
    assert.match(r.reason, /没有判活端点/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-101：见证里的 PID 就是自己 → 放行（--once 先 claim 再检查时不许自锁）', async () => {
  const dir = tmp();
  try {
    writeProcWitness(dir, { pid: process.pid, nonce: 'x', endpoint: '\\\\.\\pipe\\self' });
    const r = await checkSingleton(dir, {
      selfPid: process.pid,
      probe: async () => ({ state: 'beat', frame: { nonce: 'x', pid: process.pid, startedMs: Date.now(), beats: 1 } }),
      isAlive: () => true,
    });
    assert.equal(r.guarded, false, '不能把自己当成「另一个守护进程」');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-101：空目录（首次运行）→ 放行', async () => {
  const dir = tmp();
  try {
    const r = await checkSingleton(dir, { probe: async () => ({ state: 'not-found' }), isAlive: () => false });
    assert.equal(r.guarded, false);
    assert.match(r.reason, /没有进程见证/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── DF-107：判活见证写不出来时，不许静默 ──────────────────────────────
//
// DF-092 把判活**全部**押在 `proc.json` 上（nonce/endpoint 是唯一入口）。
// 而写它的那条路原来**两个调用点都丢弃返回值**：
// 把 proc.json 做成目录后，`runTick` 返回 `errors: 0`、日志 5 行里 0 行提 proc。
// 也就是说，判活的依据写不出来，而没有任何人知道。

test('DF-107：proc.json 写不进时，runTick 必须报 ERROR 并进 errors，不许静默', async () => {
  const dir = tmp();
  try {
    // 把 proc.json 建成目录：writeFileSync 会 EISDIR
    mkdirSync(join(dir, 'proc.json'), { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1 }));
    const logs = [];
    const log = {
      info: (m) => logs.push(['INFO', m]),
      warn: (m) => logs.push(['WARN', m]),
      error: (m) => logs.push(['ERROR', m]),
    };
    const s = await runTick({
      dir, dryRun: true, logger: log,
      notifier: async () => {}, classify: () => null, observations: null,
    });
    assert.ok((s.errors || []).length >= 1,
      '见证写失败必须进 summary.errors —— 原来这里是 0 条');
    assert.ok(logs.some(([lvl, m]) => lvl === 'ERROR' && /proc-witness-write-failed/.test(m)),
      `必须有 ERROR 日志指出见证写失败，实际日志：${JSON.stringify(logs.map((l) => l[1].slice(0, 60)))}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-107：readProcWitnessDetailed 必须分开「不存在」与「读不出 / 坏掉」', () => {
  const dir = tmp();
  try {
    // ① 不存在 → missing
    assert.equal(readProcWitnessDetailed(dir).state, 'missing',
      '没有文件时是 missing —— 那是「首次运行 / --once」，不是故障');

    // ② 建成目录 → unreadable（**这是故障**，不是「没有」）
    mkdirSync(join(dir, 'proc.json'), { recursive: true });
    const u = readProcWitnessDetailed(dir);
    assert.equal(u.state, 'unreadable', `建成目录应判 unreadable，实际 ${u.state}`);
    assert.equal(u.code, 'EISDIR');
    rmSync(join(dir, 'proc.json'), { recursive: true, force: true });

    // ③ 写坏 JSON → corrupt
    writeFileSync(join(dir, 'proc.json'), '{ not json');
    const c = readProcWitnessDetailed(dir);
    assert.equal(c.state, 'corrupt', `坏 JSON 应判 corrupt，实际 ${c.state}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-107：--health 读到「见证读不出」时，不许说成「没有见证」', async () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, 'proc.json'), { recursive: true });
    const old = new Date(Date.now() - 3 * 3600e3).toISOString();
    const ws = readProcWitnessDetailed(dir);
    const r = await healthCheck({ lastJobsScanAt: old, lastProbeAt: old },
      { nowMs: Date.now(), procWitness: ws.witness, procWitnessState: ws });
    assert.equal(r.process.verdict, 'unverified', '读不出 = 判不了，不许说成 gone');
    assert.equal(r.process.alive, null);
    assert.match(r.process.reason, /读不出/,
      `理由要说「读不出来」，不许沿用「没有见证」那句话：\n${r.process.reason}`);
    assert.match(r.process.reason, /不要直接重启/,
      '处置要说清「先查占用，不要直接重启」——重启会掩盖它是怎么写坏的');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
// ── DF-107 读侧：写失败必须落盘，健康判据才看得见 ─────────────────────
//
// 写侧（87d3b89）只解决了「这一轮不静默」：ERROR 进日志、进 summary.errors。
// 但 `--health` 是**另一个进程**，它两个都看不到 —— 它能看到的只有磁盘。
// 于是「判活见证写不出来」在健康检查里仍然表现为「一切正常」，或拿旧见证
// 给出一个听起来很确定的结论。三条一起钉：写盘、读盘、不误伤。

/** 把一份 state 写进新临时目录，返回目录。 */
function writeBadState(dir, state) {
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  return dir;
}

test('DF-107 读侧：runTick 把见证写失败落进 state.json（--health 必须看得见）', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    // 现场与写侧那条同构：proc.json 建成目录 → writeFileSync EISDIR。
    mkdirSync(join(dir, 'proc.json'), { recursive: true });
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1 }));
    await runTick({
      dir, claudeDir: claude, dryRun: false, nowMs: Date.now(),
      notifier: async () => {}, classify: () => null, observations: null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.ok(Array.isArray(saved.lastTickErrors),
      `state.json 必须有 lastTickErrors 数组，实际：${JSON.stringify(saved.lastTickErrors)}`);
    assert.ok(saved.lastTickErrors.length >= 1,
      '见证写失败必须落盘 —— 只进日志与 summary.errors 的话，--health 看不见它');
    assert.match(saved.lastTickErrors[0].kind, /proc-witness-write-failed/);
    assert.ok(typeof saved.lastTickErrors[0].msg === 'string' && saved.lastTickErrors[0].msg.length > 0);
    // 而 healthCheck 读到它必须降级为不健康、且点名叫证写失败。
    const h = await healthCheck(saved, { nowMs: Date.now() });
    assert.equal(h.healthy, false, '见证写不进 → 健康判据必须说不出「健康」');
    assert.ok(h.reasons.some((x) => /witness/.test(x) && /没写进去/.test(x)),
      `理由要点名叫证写失败，实际：${JSON.stringify(h.reasons)}`);
    const out = formatHealth(h);
    assert.match(out, /在工作，但判活见证写不出来/,
      `心跳正常、只有见证坏了 —— 不许说成「没有在工作」：\n${out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(`${dir}.witness.json`, { force: true });
  }
});

test('DF-107 读侧：下一轮成功时清掉留痕 —— 留痕描述现状，不是历史', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    mkdirSync(join(claude, 'jobs'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      lastTickErrors: [{ kind: 'proc-witness-write-failed', at: new Date().toISOString(), msg: '旧的失败' }],
    }));
    await runTick({
      dir, claudeDir: claude, dryRun: false, nowMs: Date.now(),
      notifier: async () => {}, classify: () => null, observations: null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(saved.lastTickErrors, [],
      '这一轮见证写成功了，上一轮的留痕必须清掉 —— 不清的话一次失败会永远判不健康');
    const h = await healthCheck(saved, { nowMs: Date.now() });
    assert.equal(h.healthy, true, '见证写成功、心跳也在跑 → 必须判健康');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(`${dir}.witness.json`, { force: true });
  }
});

test('DF-107 读侧：坏 state.json 里的 lastTickErrors 不许把 --health 炸掉', async () => {
  // `loadState` 用 `{...base, ...parsed}` 合并，外来非数组值会原样进来；
  // `doctor` 更是直接 JSON.parse 后调 healthCheck，**不经过 loadState**。
  // 两处都必须校验形状 —— 否则「看不见」被换成「--health 抛 TypeError」，更坏。
  const now = Date.now();
  const fresh = {
    lastJobsScanAt: new Date(now - 30_000).toISOString(),
    lastProbeAt: new Date(now - 60_000).toISOString(),
  };
  for (const bad of ['not-an-array', 42, { msg: 'x' }, null]) {
    const dir = tmp();
    try {
      const { state } = loadState(writeBadState(dir, { ...fresh, lastTickErrors: bad }), { nowMs: now });
      assert.deepEqual(state.lastTickErrors, [],
        `loadState 必须把 ${JSON.stringify(bad)} 归成空数组，实际：${JSON.stringify(state.lastTickErrors)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    // 绕过 loadState 直接喂 —— doctor 走的就是这条路。
    await assert.doesNotReject(
      healthCheck({ ...fresh, lastTickErrors: bad }, { nowMs: now }),
      `healthCheck 拿到 ${JSON.stringify(bad)} 不许抛 —— doctor 直接 JSON.parse 后就会这么调`);
  }
  // 数组里混进坏条目：只保留形状对的，且不抛。
  const r = await healthCheck({ ...fresh, lastTickErrors: [null, 'x', { kind: 'k' }, { msg: 'ok', at: new Date(now).toISOString() }] }, { nowMs: now });
  assert.equal(r.healthy, false, '形状对的条目仍在，必须判不健康');
  assert.equal(r.reasons.filter((x) => /witness/.test(x)).length, 1, '只有一条形状对的条目该产生理由');
});

test('DF-107 读侧：proc.json 正常时 --health 仍判健康（不许误伤）', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    const w = writeProcWitness(dir, { nowMs: now }); // 真写一次，不是构造
    assert.equal(w.ok, true);
    const ws = readProcWitnessDetailed(dir);
    const h = await healthCheck({
      lastJobsScanAt: new Date(now - 30_000).toISOString(),
      lastProbeAt: new Date(now - 60_000).toISOString(),
      lastTickErrors: [],
    }, {
      nowMs: now,
      procWitness: ws.witness,
      procWitnessState: ws,
      logHealth: { healthy: true, at: new Date(now).toISOString() },
    });
    assert.equal(h.healthy, true, `健康现场不许被判坏：${JSON.stringify(h.reasons)}`);
    assert.equal(h.witnessOnly, false);
    assert.ok(!h.layers.some((l) => l.name === 'witness'), '没有留痕时不许出现 witness 层');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── DF-107 读侧 · doctor 内联路径 ─────────────────────────────────────
//
// `overwatch.mjs` 的 doctor 在进程内调 `healthCheck`，但原来只传
// `readProcWitness`（把所有失败折成 null）—— 「见证文件在、但读不出」在 doctor
// 里仍被说成「没有见证」，同一个缺陷换了个入口。这里不复制判据：跑真 doctor 真身。

const OVERWATCH = join(HERE, 'overwatch.mjs');

test('DF-107 读侧：doctor 内联路径把「见证读不出」说成读不出，不许说成「没有见证」', () => {
  const dir = tmp();
  const projects = tmp();
  try {
    mkdirSync(join(dir, 'proc.json'), { recursive: true }); // EISDIR
    const stale = new Date(Date.now() - 50 * 3600e3).toISOString();
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1, lastJobsScanAt: stale, lastProbeAt: stale, notified: {},
    }));
    // doctor 的 watcher 项可能被预算跳过 —— 给足预算；transcripts 根必须隔离（DF-111）。
    const r = spawnSync(process.execPath, [OVERWATCH, 'doctor', '--json', '--budget', '20000'], {
      encoding: 'utf8',
      env: { ...process.env, OVERWATCH_STATE_DIR: dir, CLAUDE_PROJECTS_DIR: projects },
      timeout: 30_000,
      windowsHide: true,
    });
    assert.doesNotThrow(() => JSON.parse(r.stdout), `doctor --json 必须输出合法 JSON：\n${r.stdout}\n${r.stderr}`);
    const data = JSON.parse(r.stdout);
    const step = data.steps.find((s) => s && s.id === 'watcher');
    assert.ok(step, 'doctor 必须有 watcher 那一项');
    assert.ok(step.facts.skipped == null, `watcher 项被预算跳过了，这条测不到判据：${step.facts.skipped}`);
    const raw = JSON.parse(step.facts.raw);
    assert.equal(raw.process && raw.process.verdict, 'unverified',
      `见证读不出 = 判不了，不许给别的结论：${JSON.stringify(raw.process)}`);
    assert.match(raw.process.reason, /读不出/,
      `doctor 必须说「读不出来」——原来这里说的是「没有进程见证（proc.json 缺失）」：\n${raw.process.reason}`);
    assert.equal(raw.process.witnessState, 'unreadable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(projects, { recursive: true, force: true });
  }
});

test('DF-107 读侧：doctor 的 verdict 与总结行把「见证写不出来」与「没在工作」分开', () => {
  const dir = tmp();
  const projects = tmp();
  const claudeHome = tmp();
  try {
    mkdirSync(join(dir, 'proc.json'), { recursive: true });
    const now = Date.now();
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      lastJobsScanAt: new Date(now - 30_000).toISOString(),
      lastProbeAt: new Date(now - 60_000).toISOString(),
      notified: {},
      lastTickErrors: [{ kind: 'proc-witness-write-failed', at: new Date(now - 15_000).toISOString(), msg: '判活见证写不进 X（EISDIR）' }],
    }));
    const r = spawnSync(process.execPath, [OVERWATCH, 'doctor', '--json', '--budget', '20000'], {
      encoding: 'utf8',
      env: {
        ...process.env, OVERWATCH_STATE_DIR: dir, CLAUDE_PROJECTS_DIR: projects,
        // 隔离宿主来源，免得这台机器的 jobs/sessions 影响别的项（本用例只断言 watcher 项）。
        CLAUDE_CONFIG_DIR: claudeHome,
      },
      timeout: 30_000,
      windowsHide: true,
    });
    assert.doesNotThrow(() => JSON.parse(r.stdout), `doctor --json 必须输出合法 JSON：\n${r.stdout}\n${r.stderr}`);
    const data = JSON.parse(r.stdout);
    const step = data.steps.find((s) => s && s.id === 'watcher');
    assert.ok(step && step.facts.skipped == null, `watcher 项没跑：${JSON.stringify(step && step.facts)}`);
    assert.equal(step.facts.healthy, false, '见证写不出来必须判不健康');
    assert.equal(step.facts.witnessOnly, true, 'witnessOnly 必须透传（判据不许挂在中文串上）');
    assert.match(step.facts.verdict, /判活见证写不出来/, `verdict 不许说成「没有在工作」：${step.facts.verdict}`);
    assert.match(step.text, /witness 上一轮写失败/, `人类输出要点名 witness 层：${step.text}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(projects, { recursive: true, force: true });
    rmSync(claudeHome, { recursive: true, force: true });
  }
});

test('DF-101：端点应答了但 nonce 不符（PID 被复用）→ 放行', async () => {
  const dir = tmp();
  try {
    const w = seedWitness(dir);
    const r = await checkSingleton(dir, {
      // 帧里的 nonce 是**别人**的 —— 说明这个端点不是见证里那个进程的。
      probe: async () => ({ state: 'beat', frame: { nonce: 'someone-else', pid: w.pid, startedMs: Date.parse(w.startedAt), beats: 3 } }),
      isAlive: () => true,
    });
    assert.equal(r.guarded, false, 'nonce 不符 = 不是同一个进程，不该拦');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-101 接线：守卫必须在 startWatch 里、且在**建判活端点之前**', () => {
  // 上面七条测的是 `checkSingleton` 本身。**但「它判对了」与「启动路径用它」
  // 是两件事** —— DF-096 记过这个坑：把接线拆掉，那七条仍然全绿。
  //
  // 而这里有一个**比「有没有调用」更强的约束**：位置。第一版把它放进 `runTick`，
  // 于是第二个实例 ① 先把自己的判活端点建好 ② 然后每 15 秒被拒一次、永不退出
  // （实测 `timeout 40` 杀掉，exit=124）。两条都必须被钉住。
  const src = readFileSync(join(import.meta.dirname, 'watch.mjs'), 'utf8');
  const code = src.split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
  const guardAt = code.indexOf('await checkSingleton(');
  const serverAt = code.indexOf('await startLivenessServer(');
  assert.ok(guardAt > 0, 'startWatch 里必须调 checkSingleton（守卫没接上）');
  assert.ok(serverAt > 0, '找不到 startLivenessServer 调用点，这条断言本身要更新');
  assert.ok(guardAt < serverAt,
    `守卫必须在建判活端点之前（guard@${guardAt} vs server@${serverAt}）—— `
    + '反了就会先注册端点再拒绝，一个该退出的进程不该留下监听');
  // 守卫只该出现在 startWatch：`runTick` 里来一份就会每 15 秒重试一次、永不退出。
  assert.equal(code.split('await checkSingleton(').length - 1, 1,
    'checkSingleton 只许在启动路径上调一次；放进 runTick 会让被拒的实例永不退出');
  assert.match(code, /r\.refused === 'already-running'\) process\.exitCode = 4/,
    '被拒时必须非零退出：退出码 0 会让调用方把「什么都没启动」当成成功');
});

// ── ASKED 接入轮询（2026-11-01）────────────────────────────────────

test('askedCandidates：把 asked.mjs 的结果转成候选，指纹用问题文本', () => {
  const now = Date.now();
  const cs = askedCandidates({
    found: [{ filePath: '/p/abc.jsonl', project: 'D--S-Plugin-PerfScope', kind: 'decision',
      question: '要我做这个吗？', hours: 5 }],
  }, { nowMs: now });
  assert.equal(cs.length, 1);
  assert.equal(cs[0].state, 'ASKED');
  assert.equal(cs[0].sessionId, 'abc');
  assert.equal(cs[0].project, 'PerfScope', '项目名要短，不能撑爆标题');
  assert.ok(cs[0].evidenceFingerprint.includes('要我做这个吗'), '指纹用问题文本');
});

test('askedCandidates：指纹稳定——同一问题两轮相同，不会重复通知', () => {
  const r = { found: [{ filePath: '/p/a.jsonl', project: 'X', kind: 'decision', question: '要做吗？', hours: 5 }] };
  const a = askedCandidates(r, { nowMs: 1000 })[0];
  const b = askedCandidates(r, { nowMs: 999999 })[0];
  assert.equal(a.evidenceFingerprint, b.evidenceFingerprint, '时间不该进指纹');
});

test('notifyTitle：ASKED 说「问了没答」，不是「未分类」', () => {
  const t = notifyTitle({ state: 'ASKED', project: 'demo' });
  assert.ok(t.includes('问了没答'), `应说问了没答：${t}`);
  assert.ok(!t.includes('未分类'));
});

test('ASKED 在 NOTIFY_STATES 里，但**不在** HOST_FACT_STATES 里', () => {
  assert.ok(NOTIFY_STATES.includes('ASKED'), '要能通知');
  // 2026-11-02 修正：ASKED 曾在这张表里，让它绕过了分类门与时间门，
  // 于是静默 10.5 小时的问句照样弹了通知。它是**从 transcript 推断出来的**，
  // 不是宿主写下的结论——按定义就不该和 WAITING/BLOCKED/FAILED 同组。
  assert.ok(!HOST_FACT_STATES.includes('ASKED'),
    'ASKED 是推断出来的，不能继承宿主事实的门禁豁免');
});

test('HOST_FACT_STATES 只有宿主真正写下的三个状态', () => {
  // 守的是「这张表的定义」：宿主下的结论才进来。多一个推断状态就是一次分类错误，
  // 而它的后果不是少发一条，是**绕过之后所有的门**。
  assert.deepEqual([...HOST_FACT_STATES].sort(), ['BLOCKED', 'FAILED', 'WAITING']);
  for (const inferred of ['ASKED', 'EXPLORING', 'PRODUCING', 'STALLED']) {
    assert.ok(!HOST_FACT_STATES.includes(inferred), `${inferred} 是推断的，不该豁免门禁`);
  }
});

test('回归：ASKED 不再绕过时间门与分类门', async () => {
  // 这是本次缺陷的**防复发测试**。把 ASKED 加回 HOST_FACT_STATES，这条必须变红。
  //
  // 当年它绕过的两道门：
  //   kind 门 —— 分类器说 COMPLETION_REPORT 也照发
  //   时间门 —— idleSec=0 也照发
  const now = Date.now();
  const hostile = () => ({
    ts: new Date(now).toISOString(), sessionId: 's', state: 'ASKED', idleSec: 0,
    kind: 'COMPLETION_REPORT', autoAnswerable: false, reason: 'x', confidence: null,
    notified: false, classify: 'ok', why: 'completion-report-suppressed',
  });
  const r = await dispatchCandidates([{
    sessionId: 's-asked', state: 'ASKED', reason: 'asked:decision', project: 'p',
    idleSec: 0, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
  }], {
    state: emptyState(), nowMs: now, notifier: async () => { throw new Error('不该发'); },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    classify: hostile,
  });
  assert.equal(r.sent.length, 0, 'ASKED 必须重新受分类门约束');
  assert.equal(r.suppressed.length, 1);
  assert.equal(r.suppressed[0].why, 'kind-not-notifiable');
});

test('回归：ASKED 的分类结果会被真实分类器写下来，不再标成 classify=host', async () => {
  // 观察日志把推断信号标成 'host' 会让事后复盘误判「这是宿主说的」。
  const now = Date.now();
  let seen = null;
  await dispatchCandidates([{
    sessionId: 's-asked2', state: 'ASKED', reason: 'asked:decision', project: 'p',
    idleSec: 3600, lastActivity: new Date(now).toISOString(), evidenceFingerprint: '1',
  }], {
    state: emptyState(), nowMs: now, notifier: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    classify: (c) => { seen = c.state; return { kind: 'ASKED_UNANSWERED', classify: 'ok', idleSec: 3600 }; },
  });
  assert.equal(seen, 'ASKED', 'ASKED 候选必须经过分类器——它不再是宿主事实');
});

test('ASKED 有独立额度：全局满额时仍可发，反之亦然', () => {
  const now = Date.now();
  const full = emptyState();
  full.budget.sentLog = Array.from({ length: 8 }, (_, i) => new Date(now - i * 60e3).toISOString());
  assert.equal(canNotify(full, 's', now, 'FAILED').ok, false, '全局已满');
  assert.equal(canNotify(full, 's', now, 'ASKED').ok, true, 'ASKED 不该被全局额度挤掉');

  const askedFull = emptyState();
  askedFull.budget.askedLog = Array.from({ length: 6 }, (_, i) => new Date(now - (i + 1) * 3600e3).toISOString());
  assert.equal(canNotify(askedFull, 's', now, 'ASKED').ok, false, 'ASKED 自己的额度满了');
  assert.equal(canNotify(askedFull, 's', now, 'FAILED').ok, true, 'ASKED 也不该挤掉别的');
});

test('ASKED 有最小间隔：不能一次 5 条同时炸出来', () => {
  const now = Date.now();
  const st = emptyState();
  st.budget.askedLog = [new Date(now - 60e3).toISOString()];   // 1 分钟前刚发过
  const g = canNotify(st, 's', now, 'ASKED');
  assert.equal(g.ok, false);
  assert.equal(g.why, 'asked-gap');
});

test('recordSent 把 ASKED 记进独立额度', () => {
  const now = Date.now();
  const st = emptyState();
  recordSent(st, 's', now, 'ASKED');
  assert.equal(st.budget.askedLog.length, 1);
  recordSent(st, 's', now, 'FAILED');
  assert.equal(st.budget.askedLog.length, 1, 'FAILED 不该计入 ASKED 额度');
});

test('askedCandidates：sessionId 必须是 uuid，不是完整路径', () => {
  // 实测 bug：用 split(/[\/]/) 剥目录，而真实路径里是单个反斜杠，
  // 匹配不到 → 整个绝对路径成了 sessionId，通知里直接泄露本机路径。
  const B = String.fromCharCode(92);
  const cs = askedCandidates({
    found: [{ filePath: `C:${B}Users${B}u${B}.claude${B}projects${B}proj${B}abc-123.jsonl`,
      project: 'proj', kind: 'decision', question: '要做吗？', hours: 5 }],
  });
  assert.equal(cs[0].sessionId, 'abc-123', `必须是 uuid，实际：${cs[0].sessionId}`);
  assert.ok(!cs[0].sessionId.includes(B), '不得含路径分隔符');
  assert.ok(!cs[0].sessionId.includes('Users'), '不得泄露本机目录');
});

// ── 通知修复：三个已确诊缺陷的负向测试（2026-11-09）─────────────────
//
// 这三组测试是针对**已经发生的事故**写的，不是针对实现形状写的。
// 每条都在把 bug 装回去时会变红 —— 验证记录见
// docs/research/2026-11-04-fix-notify-dedup.md §3。

/** 造一个 transcript 文件：给若干等待型 tool_use，可指定哪些已经有 tool_result。 */
function writeWaitingTranscript(path, entries) {
  const recs = [{ type: 'user', uuid: 'u0', message: { role: 'user', content: '开始' } }];
  for (const e of entries) {
    recs.push({
      type: 'assistant', uuid: 'a-' + e.id, timestamp: e.ts || '2026-11-08T20:00:00.000Z',
      message: {
        id: 'm-' + e.id, role: 'assistant', stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: e.id, name: e.name || 'AskUserQuestion', input: { questions: [] } }],
      },
    });
    if (e.closed) {
      recs.push({
        type: 'user', uuid: 'r-' + e.id,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: e.id, content: '好的' }] },
      });
    }
  }
  writeFileSync(path, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

test('缺陷2：同一会话的两次等待必须算出不同的键（<session-S> 的 4 次等待曾被一个键吞掉）', () => {
  // 回归来源：probeWaiting 的指纹恒为空串，而 reasonClass 把
  // waiting:input needed / waiting:permission prompt 压成同一个 waiting
  // → 同一会话第二次等待算出同一个键 → 永久静默（实测连续 2213 tick already=1）。
  const claude = tmp();
  try {
    const now = Date.parse('2026-11-08T20:10:00.000Z');
    const projectsRoot = join(claude, 'projects');
    const proj = join(projectsRoot, 'p-demo');
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(claude, 'sessions'), { recursive: true });

    // 第一次等待：一个未闭合的 AskUserQuestion
    writeWaitingTranscript(join(proj, 'sess-2wait.jsonl'), [
      { id: 'call_A', name: 'AskUserQuestion' },
    ]);
    mkSession(join(claude, 'sessions'), 1, {
      pid: 1, sessionId: 'sess-2wait', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: 'D:' + String.fromCharCode(92) + 'P' + String.fromCharCode(92) + 'demo',
    });
    const r1 = probeWaiting(join(claude, 'sessions'), { nowMs: now, projectsRoot });
    assert.equal(r1.found.length, 1);
    const k1 = dedupeKey(r1.found[0].sessionId, r1.found[0].state, r1.found[0].reason, r1.found[0].evidenceFingerprint);

    // 第二次等待：前一个已闭合，出现一个新的 AskUserQuestion
    writeWaitingTranscript(join(proj, 'sess-2wait.jsonl'), [
      { id: 'call_A', name: 'AskUserQuestion', closed: true },
      { id: 'call_B', name: 'AskUserQuestion' },
    ]);
    const r2 = probeWaiting(join(claude, 'sessions'), { nowMs: now + 30 * MIN, projectsRoot });
    const k2 = dedupeKey(r2.found[0].sessionId, r2.found[0].state, r2.found[0].reason, r2.found[0].evidenceFingerprint);

    assert.notEqual(k1, k2, '两次不同的等待必须得到不同的键——否则第二次等待永久静默');
    assert.equal(r1.found[0].anchorSource, 'transcript');
    assert.ok(String(r1.found[0].evidenceFingerprint).startsWith('wait:call_A'));
    assert.ok(String(r2.found[0].evidenceFingerprint).startsWith('wait:call_B'));
  } finally {
    rmSync(claude, { recursive: true, force: true });
  }
});

test('缺陷2：同一次等待反复观测必须算出同一个键（不能每轮都通知）', () => {
  const claude = tmp();
  try {
    const now = Date.parse('2026-11-08T20:10:00.000Z');
    const projectsRoot = join(claude, 'projects');
    const proj = join(projectsRoot, 'p-demo');
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    writeWaitingTranscript(join(proj, 'sess-once.jsonl'), [{ id: 'call_X', name: 'AskUserQuestion' }]);
    mkSession(join(claude, 'sessions'), 1, {
      pid: 1, sessionId: 'sess-once', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: 'D:' + String.fromCharCode(92) + 'P' + String.fromCharCode(92) + 'demo',
    });
    const a = probeWaiting(join(claude, 'sessions'), { nowMs: now, projectsRoot }).found[0];
    const b = probeWaiting(join(claude, 'sessions'), { nowMs: now + 5 * MIN, projectsRoot }).found[0];
    assert.equal(a.evidenceFingerprint, b.evidenceFingerprint, '同一次等待的锚点必须稳定');
    assert.equal(
      dedupeKey(a.sessionId, a.state, a.reason, a.evidenceFingerprint),
      dedupeKey(b.sessionId, b.state, b.reason, b.evidenceFingerprint),
    );
  } finally { rmSync(claude, { recursive: true, force: true }); }
});

test('缺陷2：两条路径（probeWaiting 与 candidatesFromScan）对同一次等待必须算出同一个键', () => {
  // 实测 F2 的完整机制：同一次等待，sessions 键 3679ed23e2930d88、scan 键 4181354ebb8ac70c，
  // 相隔 18 分钟弹了两次标题不同的通知。根因是两路指纹的源字段不同。
  const claude = tmp();
  try {
    const now = Date.parse('2026-11-08T21:39:00.000Z');
    const projectsRoot = join(claude, 'projects');
    const proj = join(projectsRoot, 'p-demo');
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    writeWaitingTranscript(join(proj, 'sess-both.jsonl'), [{ id: 'call_SAME', name: 'AskUserQuestion' }]);
    mkSession(join(claude, 'sessions'), 1, {
      pid: 1, sessionId: 'sess-both', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: 'D:' + String.fromCharCode(92) + 'P' + String.fromCharCode(92) + 'demo',
    });

    const w = probeWaiting(join(claude, 'sessions'), { nowMs: now, projectsRoot }).found[0];
    const sc = candidatesFromScan([{
      project: 'p-demo', sessionId: 'sess-both', state: 'WAITING',
      reason: 'waiting:input needed', lastActivity: new Date(now).toISOString(),
    }], { nowMs: now, projectsRoot })[0];

    assert.equal(
      dedupeKey(w.sessionId, w.state, w.reason, w.evidenceFingerprint),
      dedupeKey(sc.sessionId, sc.state, sc.reason, sc.evidenceFingerprint),
      '两条路径对同一次等待必须同键，否则同一次等待会发两条',
    );
  } finally { rmSync(claude, { recursive: true, force: true }); }
});

test('缺陷2：取不到 transcript 时退回 (sessionId, WAITING, statusUpdatedAt)，且标记来源', () => {
  // 退化路径必须可检测：候选上标 anchorSource，避免「以为修好了、实际全是退化值」。
  const dir = tmp();
  const empty = tmp();
  try {
    const now = Date.parse('2026-11-08T20:10:00.000Z');
    mkSession(dir, 1, {
      pid: 1, sessionId: 'no-transcript', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: 'D:' + String.fromCharCode(92) + 'P' + String.fromCharCode(92) + 'demo',
    });
    const r = probeWaiting(dir, { nowMs: now, projectsRoot: join(empty, 'nope') });
    assert.equal(r.found.length, 1);
    assert.equal(r.found[0].anchorSource, 'host-time', '取不到 transcript 必须标退化');
    assert.equal(r.found[0].evidenceFingerprint, 'host:' + new Date(now).toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

test('缺陷1：permission prompt 不产生通知，但必须留下观察记录', async () => {
  // 实测（n=75 个宿主翻转事件）：input needed 9/9 真、permission prompt 66/66 假。
  // permission prompt 是 requires_action 的兜底桶（66 个里 46 个卡在自己的 sleep 上）。
  const dir = tmp();
  try {
    const now = Date.now();
    let calls = 0;
    const st = emptyState();
    const r = await dispatchCandidates([{
      sessionId: 'noise', state: 'WAITING', reason: 'waiting:permission prompt',
      waitingFor: 'permission prompt', project: 'demo', idleSec: 300,
      evidenceFingerprint: 'wait:call_noise', source: 'sessions',
    }], {
      state: st, nowMs: now, notifier: async () => { calls++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      observations: createObservationLog(dir),
    });
    assert.equal(calls, 0, 'permission prompt 不得弹通知');
    assert.equal(r.sent.length, 0);
    assert.equal(r.suppressed.length, 1);
    assert.equal(r.suppressed[0].why, 'noise-bucket-permission-prompt');
    assert.equal(Object.keys(st.notified).length, 0, '不通知就不该占用去重表额度');

    const rows = readObservationRows(dir);
    assert.equal(rows.length, 1, '状态不能删掉——观测记录必须留下');
    assert.equal(rows[0].waitingFor, 'permission prompt');
    assert.equal(rows[0].notified, false);
    assert.equal(rows[0].why, 'noise-bucket-permission-prompt');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('缺陷1：input needed 的通知链路完好——不能把真阳性一起关掉', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    const st = emptyState();
    let calls = 0;
    const r = await dispatchCandidates([{
      sessionId: 'real', state: 'WAITING', reason: 'waiting:input needed',
      waitingFor: 'input needed', project: 'demo', idleSec: 10,
      evidenceFingerprint: 'wait:call_real', source: 'sessions',
    }], {
      state: st, nowMs: now,
      notifier: async (n) => { calls++; assert.ok(n.title.includes('正在等你'), '标题：' + n.title); },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(calls, 1, 'input needed 必须照常通知');
    assert.equal(r.sent.length, 1);
    assert.equal(r.suppressed.length, 0);
    assert.equal(Object.values(st.notified)[0].notifyCount, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('缺陷1：scan 路径的 waiting:permission prompt 同样被挡（候选不带 waitingFor 字段）', async () => {
  // scan-sessions 的 sessions[] 没有 waitingFor，只有 judgeState 写进 reason 的那份。
  // 只看 waitingFor 会让这道门在 scan 路径上失效 —— 而 67/72 条记录来自那条路。
  const now = Date.now();
  let calls = 0;
  const r = await dispatchCandidates([{
    sessionId: 'scan-noise', state: 'WAITING', reason: 'waiting:permission prompt',
    project: 'p-demo', idleSec: 600, evidenceFingerprint: 'job:2026-11-08T20:00:00.000Z', source: 'scan',
  }], {
    state: emptyState(), nowMs: now, notifier: async () => { calls++; },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  assert.equal(calls, 0, 'scan 路径的 permission prompt 也不得通知');
  assert.equal(r.suppressed[0].why, 'noise-bucket-permission-prompt');
});

test('缺陷3：lastSeenAt 必须随每次观测刷新（72/72 条曾是 firstSeenAt 的副本）', async () => {
  const now = Date.parse('2026-11-08T20:00:00.000Z');
  const st = emptyState();
  const cand = [{
    sessionId: 's1', state: 'WAITING', reason: 'waiting:input needed',
    project: 'demo', idleSec: 5, evidenceFingerprint: 'wait:call_1', source: 'sessions',
  }];
  await dispatchCandidates(cand, {
    state: st, nowMs: now, notifier: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const key = dedupeKey('s1', 'WAITING', 'waiting:input needed', 'wait:call_1');
  assert.equal(st.notified[key].lastSeenAt, new Date(now).toISOString());

  // 20 小时后再观测（同一次等待，键不变）→ lastSeenAt 必须推进
  const later = now + 20 * 60 * MIN;
  await dispatchCandidates(cand, {
    state: st, nowMs: later, notifier: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  assert.equal(st.notified[key].lastSeenAt, new Date(later).toISOString(), '命中路径必须刷新 lastSeenAt');
  assert.equal(st.notified[key].firstSeenAt, new Date(now).toISOString(), 'firstSeenAt 不得被覆盖');
});

test('缺陷3：持续 25 小时的等待不得在第 25 小时被重新通知', async () => {
  // 回归来源：TTL 从 firstSeenAt 算 + lastSeenAt 从不刷新 →
  // 条目在第 24 小时被 pruneNotified 清掉，同一个等待重新弹一次。
  const t0 = Date.parse('2026-11-08T00:00:00.000Z');
  const st = emptyState();
  const cand = [{
    sessionId: 'long', state: 'WAITING', reason: 'waiting:input needed',
    project: 'demo', idleSec: 5, evidenceFingerprint: 'wait:call_long', source: 'sessions',
  }];
  let calls = 0;
  for (let h = 0; h <= 25; h += 1) {
    const now = t0 + h * 60 * MIN;
    // 每一轮都模拟 loadState → pruneNotified → 派发 → saveState 的完整循环
    pruneNotified(st.notified, now);
    await dispatchCandidates(cand, {
      state: st, nowMs: now, notifier: async () => { calls++; },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    // 清额度：否则「只发一次」可能是限额挡的，而不是去重挡的
    st.budget.sentLog = [];
    st.budget.perSession = {};
  }
  assert.equal(calls, 1, '同一次等待只能通知一次，实际 ' + calls + ' 次');
});

test('缺陷3：pruneNotified 按 lastSeenAt 计时，老但仍在被看到的条目不得被清', () => {
  const now = Date.parse('2026-11-09T00:00:00.000Z');
  const notified = {
    still: {
      firstSeenAt: new Date(now - 30 * 3600_000).toISOString(),
      lastSeenAt: new Date(now - 60_000).toISOString(),
    },
    gone: {
      firstSeenAt: new Date(now - 2 * 3600_000).toISOString(),
      lastSeenAt: new Date(now - 30 * 3600_000).toISOString(),
    },
  };
  const r = pruneNotified(notified, now);
  assert.equal(r.removed, 1, '按 lastSeenAt 计时，只清真正久未出现的');
  assert.ok(notified.still, '30 小时前首次发现、但刚刚还在的条目必须保留');
  assert.equal(notified.gone, undefined);
});

// ── 空收件箱必须能分出「真的没事」与「我根本不知道」（2026-11-15）────────
//
// 实测：守护进程停了 25.4 小时，`--inbox` 说「空」并 exit 0，
// 而同一分钟 `scan-sessions --days 1` 报 4 个 BLOCKED。用户看到的是两个工具打架，
// 真相是**一个说得对（现场扫描）、一个读的是没人写的历史表**。
// 本仓库对「空 vs 坏了」分开报已经有过判据（doctor 的 exit 2 / exit 3），这里是同一件事。

test('空收件箱 + 守护进程没在跑 → 文案要说明「这个空不可信」并给替代命令', () => {
  const src = readFileSync(join(import.meta.dirname, 'watch.mjs'), 'utf8');
  // 判据必须复用 healthCheck，不许另写一份「守护进程在不在工作」。
  //
  // 这条原来钉的是**一整行参数的字面形状**：
  //   `/healthCheck\(state, \{ nowMs: Date\.now\(\), logHealth: ... procWitness: readProcWitness\(dir\) \}\)/`
  // 于是我只是把参数拆成多行（DF-107 要在中间传 `procWitnessState`），它就红了 ——
  // 而**判据一次都没被违反**。这正是 DF-090 记过的那类：
  // 正则的形状决定了代码必须怎么写，而不是它必须做什么。
  //
  // 现在钉两件**语义**，并且**锚在 `--inbox` 那一段**：
  //   ① 那一段里有一段 `healthCheck(state, {` 调用（参数怎么排、跨几行都不管）；
  //   ② 那段里传了 `procWitness` —— 不传的话进程层永远不会说话，
  //      「复用同一个判据」就只是复用了半条。
  //
  // **为什么必须锚定位置**：第一版我只写了 `/healthCheck\(state,\s*\{...\)/`，
  // 它会匹配到**文件里第一处**（`--health` 那一段）—— 于是我把 `--inbox` 那处的
  // `procWitness` 删掉做负向验证时，测试**照样绿**。又是一次 DF-096 式假绿。
  //
  // 锚点选 `const items = buildInbox(`（那个**调用**），不是 `buildInbox(`
  // —— 后者第一次出现在**函数定义**处，往后 4900 字符才到 `--inbox`。
  const inboxAt = src.indexOf('const items = buildInbox(');
  assert.ok(inboxAt > 0, '找不到 --inbox 里那次 buildInbox 调用，这条断言本身要更新');
  const inboxBlock = src.slice(inboxAt, inboxAt + 1500);
  const m = inboxBlock.match(/healthCheck\(state,\s*\{[\s\S]{0,400}?\}\s*\)/);
  assert.ok(m, '「在不在工作」只能有一个答案来源 —— --inbox 必须复用 healthCheck 判据');
  assert.match(m[0], /procWitness/, '复用判据时必须把见证传进去，否则进程层不会说话');
  assert.match(src, /这个「空」不可信/, '必须直说这个空不可信，而不是并列提一句「也可能是」');
  assert.match(src, /node scripts\/scan-sessions\.mjs --days 1/,
    '必须给出拿到真实状态的替代命令');
});

test('空收件箱但守护进程没跑 → 退出码不为 0（调用方必须能分开两种空）', () => {
  const src = readFileSync(join(import.meta.dirname, 'watch.mjs'), 'utf8');
  assert.match(src, /process\.exitCode = 3/, '环境不可信必须有自己的退出码');
  // 关键：不能又被后面的 process.exit(0) 覆盖掉 —— 那等于什么都没说
  assert.match(src, /process\.exit\(process\.exitCode \|\| 0\)/,
    '必须把 exitCode 传出去；写死 exit(0) 会覆盖上面的判断');
  assert.doesNotMatch(src, /空收件箱不是错误[^\n]*\n\s*process\.exit\(0\)/,
    '不能再用写死的 exit(0)');
});

// ── DF-028：进程死了 vs 进程卡住了（2026-11-18）────────────────────────
//
// 背景：守护进程死了 4 天没人知道，而 `--health` 只能说「未在运行」。
// 「未在运行」把两件处置完全相反的事说成同一句：
//   进程死了（被外部杀掉 / 重启后 Startup 没生效）→ 该重启
//   进程还在但卡住了（某个 tick 挂死）            → 重启前先看日志，重启会丢掉现场
//
// **判据是这个任务的核心难点，不是附属细节。** 只用 `process.kill(pid, 0)` 判存活
// 在 Windows 上会假阳性：PID 会被复用，一个死掉的 PID 可能已经被别的进程占用。
// 所以见证文件里除了 pid 还要写 `startedAt`（进程启动时刻），health 时双向核对。
//
// 判据与它的误判边界写在 `judgeProcess()` 的注释里；下面这组用例逐条钉住。
//
// ## 2026-11-24：这 5 条注入假探针（DF-090 / AC-4）
//
// 本组原先走真探针（`spawnSync('powershell', …Get-Process…StartTime)`），实测单条
// **5-9 秒** —— 而它们要证明的是 `judgeProcess` / `healthCheck` 的**分支逻辑**：
//   「探针答了而且就是它 → stuck」「对不上 → reused」「心跳停了才说话」。
// 这三件事与「探针怎么拿到那个时刻」正交。真探针只有一个可观察结果，
// 却被用来验证分支，代价是每次全量跑多花 40 秒，而且**探针一慢这组就变红** ——
// 红的是环境，不是被测逻辑，于是红警被驯化成噪音（DF-026 记的就是这件事）。
//
// **判据（AC-4 的否决条件）：把探针实现改坏，这 12 条必须仍然全绿。**
// 所以这里注入 `probe`（DF-092 之后判活证据的唯一来源），不注入判据本身：
// 分支逻辑、nonce / pid / started 三道核对、文案全部照测，只有「怎么连上端点」
// 那一层被替换。探针本身有没有真值由下面的**哨兵**单独验（它坏了会显式报红）。
//
// 曾经有一版把这 5 条写成「起真端点、真连」—— 它更快（~5ms）也更真，但**测的是探针**：
// 实测把 `probeLiveness` 改成永远返回 timeout，12 条里 5 条变红。那不是验收要求的
// 「逻辑不依赖环境」，而是把哨兵的活摊到了每一分支用例上。真端点覆盖搬去了哨兵那一节。

/** 假探针：回答一帧 beat。`frame` 里给什么，`judgeProcess` 就按什么核对。
 *
 *  形状与 `probeLiveness` 的返回值一致（`{ state, ms, frame }`），
 *  所以 `judgeProcess` 走的还是同一条代码路径 —— 被替换的只有「读管道」那一步。 */
const fakeProbe = (frame) => async () => ({ state: 'beat', ms: 1, frame });

/** 与本进程一致的见证三元组 + 一帧如实回答它的 beat。 */
function selfWitness({ startedAt = processStartedAt(), nonce = makeNonce(), endpoint = 'test-endpoint' } = {}) {
  const pid = process.pid;
  return {
    witness: { pid, startedAt, nonce, endpoint },
    probe: fakeProbe({ nonce, pid, startedAt, startedMs: Date.parse(startedAt), beats: 1 }),
  };
}

test('DF-028 负向①：PID 不存在 → 必须报「已退出」，而不是「卡住」', async () => {
  const now = Date.now();
  // 999999 在 Windows 上不存在（实测 process.kill(999999, 0) 抛 ESRCH）
  const v = await judgeProcess({ pid: 999999, startedAt: new Date(now - 3 * 86400e3).toISOString() },
    { nowMs: now });
  assert.equal(v.alive, false);
  assert.equal(v.verdict, 'gone', '「不在」与「卡住」必须分开报');
  assert.match(v.reason, /已退出/);
  assert.match(v.reason, new RegExp('999999'));
});

test('DF-028 负向②：PID 存在（用自己的 PID 模拟）→ 必须报「还在但卡住了」', async () => {
  const now = Date.now();
  // 假探针如实回答见证里的三元组 → 必须走到 stuck 分支。
  // 「帧里的 pid / nonce / started 与见证一致」这三道核对仍然照测，换掉的只有读管道那一步。
  const w = selfWitness();
  const v = await judgeProcess(w.witness, { nowMs: now, probe: w.probe });
  assert.equal(v.alive, true, '自己一定活着');
  assert.equal(v.verdict, 'stuck', '活着但心跳停了 = 卡住，不是退出');
  assert.match(v.reason, /卡住/);
  assert.match(v.reason, /先看日志/, '必须提示重启前先看现场');
  // 判据必须是「读到一个 beat」，只连上不算 —— 这一条与探针真假无关。
  assert.equal(v.state, 'beat', '判据必须是「读到一个 beat」，只连上不算');
  assert.ok(Number.isInteger(v.beats) && v.beats >= 1);
});

test('DF-028 负向③：PID 被复用（同 PID、启动时间对不上）→ 不得判成「还活着」', async () => {
  // 这是 PID 复用假阳性的核心用例。真实现场形如：
  //   守护进程 11-14 死掉，PID 31396 被别的进程拿走，health 却说「进程还在」。
  const now = Date.now();
  // 见证写成「4 天前启动」，而探针回答「持有者就是这个 PID、但今天启动」→ 差 4 天 → reused。
  const witnessStartedAt = new Date(now - 4 * 86400e3).toISOString();
  const nonce = makeNonce();
  const w = selfWitness({ nonce, startedAt: processStartedAt() });
  const v = await judgeProcess({ ...w.witness, startedAt: witnessStartedAt },
    { nowMs: now, probe: w.probe });
  assert.notEqual(v.alive, true, '启动时间对不上就不能判「活着」—— 那正是 PID 复用的形态');
  assert.equal(v.verdict, 'reused', '必须单独报「PID 被别的进程占用了」');
  assert.match(v.reason, /复用|被别的进程/);
  // 而且要说清是哪一道对不上 —— 否则用户无法判断该不该重启。
  assert.match(v.reason, /启动时刻/, `理由要点名对不上的那一道：${v.reason}`);
});

test('DF-092 负向：nonce 不匹配 → 必须判 reused（这是 PID 复用免疫的主判据）', async () => {
  // 这一条是 DF-092 的核心：判活不再靠时间容差，靠**端点名的 nonce 归属**。
  // 构造方式：探针回答的是「本进程的三元组」，但见证里写的 nonce 是另一个。
  // 那正是「PID 被复用，新进程用了它自己的 nonce」的形态。
  const now = Date.now();
  const w = selfWitness();
  const forgeNonce = makeNonce();
  assert.notEqual(forgeNonce, w.witness.nonce);
  const v = await judgeProcess({ ...w.witness, nonce: forgeNonce }, { nowMs: now, probe: w.probe });
  assert.notEqual(v.alive, true, 'nonce 对不上就不能判「活着」');
  assert.equal(v.verdict, 'reused');
  assert.match(v.reason, /nonce/, '理由必须点名 nonce 对不上（时间完全一致，只能靠归属判）');
});

test('DF-092 负向：端点关掉之后 → 不得判「还活着」（时间容差内也不行）', async () => {
  // 关键反例：见证的所有时间字段都与真实进程**完全一致**，唯一变化是端点没了。
  // 如果判据里有任何一条「PID 存在 + 时间对得上 → alive」的退路，这条就会绿。
  const now = Date.now();
  const w = selfWitness();
  // 探针回答「端点不存在」—— 那正是关闭监听之后的形态（真端点确实会这样回答，
  // 由哨兵那一节用真端点钉住）。
  const v = await judgeProcess(w.witness, {
    nowMs: now, probe: async () => ({ state: 'not-found', ms: 1 }),
  });
  assert.notEqual(v.alive, true, '端点没了就不是活着 —— PID 还在也不行');
  // 本进程自己当然还活着，所以这里必然是「号还在但说不清」那一档，而不是 gone。
  assert.equal(v.verdict, 'unknown');
  assert.equal(v.state, 'not-found');
  assert.match(v.reason, /判活端点不在了/);
});

test('DF-092 负向：端点答了但帧不是本协议 → parse-failed，不得当成 alive', async () => {
  const now = Date.now();
  const v = await judgeProcess(
    { pid: process.pid, startedAt: processStartedAt(), nonce: 'a'.repeat(24), endpoint: 'x' },
    { nowMs: now, probe: async () => ({ state: 'parse-failed', ms: 2, detail: 'garbage' }) });
  assert.equal(v.alive, null, '读不懂的帧不是「活着」');
  assert.equal(v.verdict, 'unknown');
  assert.equal(v.state, 'parse-failed');
  assert.match(v.reason, /不是本协议/);
});

test('DF-091 负向：端点连得上但读不到 beat → unresponsive，且文案说的是「超时」不是「无权限」', async () => {
  // **这一条只能注入假 probe**：要造「连得上但不回 beat」得让监听进程的主线程冻住，
  // 而冻住之后它连测试的断言也执行不了。注入是在**判据外侧**替换采证，不是放宽判据 ——
  // 采证本身（真连、真读、真超时）由 `proc-liveness.test.mjs` 用真端点覆盖。
  const now = Date.now();
  const v = await judgeProcess(
    { pid: process.pid, startedAt: processStartedAt(), nonce: 'b'.repeat(24), endpoint: 'x' },
    { nowMs: now, probe: async () => ({ state: 'timeout', ms: BEAT_TIMEOUT_MS, detail: `${BEAT_TIMEOUT_MS}ms 内没有读到 beat` }) });
  assert.equal(v.alive, null, '没有 beat 就不是活着 —— 但也不是死了');
  assert.equal(v.verdict, 'unresponsive');
  // **DF-091 的判据**：文案必须说「超时」。
  assert.match(v.reason, /没有读出 beat|超时/,
    `必须说清是超时，不能说成权限问题：${v.reason}`);
  assert.doesNotMatch(v.reason, /无权限|命令不可用/,
    '旧实现把超时说成「无权限 / 命令不可用」，那是把人往错方向送');
});

test('DF-028：没有进程见证（老版本写的 owner.json）→ unverified，不得编造死活', async () => {
  const v = await judgeProcess(null, { nowMs: Date.now() });
  assert.equal(v.verdict, 'unverified');
  assert.equal(v.alive, null, 'null 而不是 false —— 「不知道」不等于「死了」');
});

test('DF-028：心跳正常时不误报 —— 进程层只在心跳停了的时候才说话', async () => {
  const now = Date.now();
  const fresh = {
    lastJobsScanAt: new Date(now - 30_000).toISOString(),
    lastProbeAt: new Date(now - 60_000).toISOString(),
  };
  // 故意给一个必然判「gone」的见证：心跳健康时它不该出现在结论里
  const r = await healthCheck(fresh, {
    nowMs: now,
    procWitness: { pid: 999999, startedAt: new Date(now - 86400e3).toISOString() },
  });
  assert.equal(r.healthy, true, '心跳正常就是健康，进程见证不得把它拉红');
  assert.ok(!r.reasons.some((x) => /已退出|卡住/.test(x)), '心跳正常时不许报进程死活');
  assert.equal(r.process, undefined, '健康时不产出 process 结论，免得调用方误读');
});

test('DF-028：心跳停了 + 进程已退出 → 结论里说「该重启」', async () => {
  const now = Date.now();
  const stale = new Date(now - 4 * 86400e3).toISOString();
  const r = await healthCheck({ lastJobsScanAt: stale, lastProbeAt: stale }, {
    nowMs: now,
    procWitness: { pid: 999999, startedAt: stale },
  });
  assert.equal(r.healthy, false);
  assert.equal(r.process.verdict, 'gone');
  const out = formatHealth(r);
  assert.match(out, /已退出/, '输出必须直说进程不在了');
  assert.match(out, /重启/, '进程不在了处置是重启');
});

test('DF-028：心跳停了 + 进程还在 → 结论里说「卡住了，先看日志」', async () => {
  const now = Date.now();
  const w = selfWitness();
  const stale = new Date(now - 4 * 86400e3).toISOString();
  // 假探针回答见证里的三元组 → healthCheck 必须走到 proc 层并采纳 stuck；
  // 它与「探针怎么拿到那一帧」正交（AC-4）。
  const r = await healthCheck({ lastJobsScanAt: stale, lastProbeAt: stale }, {
    nowMs: now, procWitness: w.witness, judge: (wit, opts) => judgeProcess(wit, { ...opts, probe: w.probe }),
  });
  assert.equal(r.healthy, false);
  assert.equal(r.process.verdict, 'stuck');
  const out = formatHealth(r);
  assert.match(out, /卡住/);
  assert.match(out, /先看日志/, '卡住的处置是先看现场，不能直接重启');
});

test('DF-028：proc 层不得印出 NaN —— 它没有周期，套通用格式会印「上限 NaN 天」', async () => {
  const now = Date.now();
  const stale = new Date(now - 4 * 86400e3).toISOString();
  const out = formatHealth(await healthCheck({ lastJobsScanAt: stale, lastProbeAt: stale }, {
    nowMs: now,
    procWitness: { pid: 999999, startedAt: stale },
  }));
  assert.doesNotMatch(out, /NaN/, 'proc 层没有 interval / ageMs，不能被通用格式渲染');
  assert.doesNotMatch(out, /undefined/, '缺字段必须以没有那一行为准，不许印 undefined');
  // 而且 proc 只应出现一次（通用循环里应被跳过）
  assert.equal((out.match(/proc/g) || []).length, 1, 'proc 层只能渲染一次');
});

test('DF-028 写见证：claimOwnership 会带上 pid 与 startedAt，且跨调用稳定', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    // liveness 用**构造的三元组**，不起真端点：这条要验的是「claimOwnership 写进去的
    // pid / startedAt / nonce / endpoint 能被 judgeProcess 判活」，不是端点能不能听（AC-4）。
    const nonce = makeNonce();
    const live = { nonce, endpoint: 'test-endpoint', ok: true };
    const a = claimOwnership(dir, '/repo/a', { nowMs: now, liveness: live });
    assert.equal(a.owner.pid, process.pid, '见证必须记 pid');
    assert.ok(a.owner.startedAt, '见证必须记进程启动时刻');
    // 第二个 tick 不该改 startedAt —— 它描述的是**这个进程**，不是每次 tick
    const b = claimOwnership(dir, '/repo/a', { nowMs: now + 15_000, liveness: live });
    assert.equal(b.owner.startedAt, a.owner.startedAt, 'startedAt 是进程属性，不随 tick 变');
    assert.equal(b.owner.pid, a.owner.pid);
    // 且它必须能被 judgeProcess 判成 alive（假探针如实回答写进 proc.json 的三元组）
    const written = readProcWitness(dir);
    const v = await judgeProcess(written, {
      nowMs: now,
      probe: fakeProbe({ nonce: written.nonce, pid: written.pid, startedAt: written.startedAt, startedMs: Date.parse(written.startedAt), beats: 1 }),
    });
    assert.equal(v.alive, true, '写进 proc.json 的 nonce / endpoint 必须能判活');
    assert.equal(v.verdict, 'stuck');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-028 写节流：同一进程第二次 claim 不重写 owner.json（每 tick 写盘是纯浪费）', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    claimOwnership(dir, '/repo/a', { nowMs: now });
    const mtime1 = statSync(ownerPath(dir)).mtimeMs;
    // 等一小会儿让 mtime 有机会变化（Windows 文件时间精度约 1ms，但不可依赖）
    const t = Date.now(); while (Date.now() - t < 30) { /* spin */ }
    const r = claimOwnership(dir, '/repo/a', { nowMs: now + 15_000 });
    const mtime2 = statSync(ownerPath(dir)).mtimeMs;
    assert.equal(mtime2, mtime1, '同一进程重复声明不该写盘 —— 15 秒一次的 IO 没有新信息');
    assert.equal(r.written, false, '要能告诉调用方这次没写');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-028 写节流不得吞掉冲突：换了仓库必须照样落盘', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    claimOwnership(dir, '/repo/a', { nowMs: now });
    const r = claimOwnership(dir, '/repo/b', { nowMs: now + 1000 });
    assert.equal(r.conflict, true, '冲突判定不受节流影响');
    assert.equal(readOwner(dir).repo, '/repo/b', '冲突时仍要写盘 —— 覆盖是这次的结论');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-028 进程见证独立于 owner.json：owner.json 是元数据，被别的仓库覆盖后仍能判死活', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    const nonce = makeNonce();
    const live = { nonce, endpoint: 'test-endpoint', ok: true };
    writeProcWitness(dir, { pid: process.pid, nowMs: now, nonce, endpoint: live.endpoint });
    const w = readProcWitness(dir);
    assert.equal(w.pid, process.pid);
    // owner.json 被别人改写成别的仓库（同一台机器上的第二份克隆）。
    // **注意它同时会重写 proc.json**（那是它本来的职责：声明"哪个进程占着这个目录"）。
    // 所以这次调用要把同一个判活端点传进去 —— 传 null 等于"我说我没有端点"，
    // 那会把上面那份见证覆盖成"没有端点"，而这是**如实**的：
    // 一个没有监听的进程不该冒领别人的端点。下面单独钉这一条。
    claimOwnership(dir, '/other/repo', { nowMs: now, liveness: live });
    assert.equal(readProcWitness(dir).pid, process.pid, '进程见证不能被归属信息覆盖');
    const written = readProcWitness(dir);
    const v = await judgeProcess(written, {
      nowMs: now,
      probe: fakeProbe({ nonce: written.nonce, pid: written.pid, startedAt: written.startedAt, startedMs: Date.parse(written.startedAt), beats: 1 }),
    });
    assert.equal(v.alive, true, 'owner.json 被改写之后判活仍然成立（它读的是 proc.json）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-092 负向：没有判活端点的进程不得冒领别人的端点（proc.json 的 nonce 会被写成 null）', async () => {
  // 这条钉的是**如实降级的方向**：一个 `--once` 进程（跑完就退，没有监听）
  // 调 `claimOwnership` 时不该保留上一份见证里的 nonce —— 那等于宣称
  // 「我是那个端点的主人」，而它根本不在听。写 null 之后 `--health` 会说「判不了」，
  // 那是真的；保留旧 nonce 会让它读到**上一个进程**的 beat，那才是假话。
  const dir = tmp();
  try {
    const now = Date.now();
    const nonce = makeNonce();
    writeProcWitness(dir, { pid: process.pid, nowMs: now, nonce, endpoint: 'test-endpoint' });
    assert.ok(readProcWitness(dir).nonce, '前置：见证里有 nonce');
    claimOwnership(dir, '/repo/a', { nowMs: now });   // 不传 liveness = 本进程没有端点
    const w = readProcWitness(dir);
    assert.equal(w.nonce, null, '没有端点的进程必须写 null，不能留着别人的 nonce');
    assert.equal(w.endpoint, null);
    const v = await judgeProcess(w, { nowMs: now });
    assert.equal(v.verdict, 'unknown', '没有端点 → 判不了，而不是「活着」');
    assert.match(v.reason, /没有判活端点/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── DF-090/DF-092 哨兵：真探针必须有真值（唯一两条不注入假探针的用例）──
//
// 上面那 12 条现在全部注入假 `probe` —— 那是对的（它们验的是分支逻辑），但它带来一个
// 新洞：**探针实现在测试里就零覆盖了**。探针彻底坏掉，那 12 条仍然全绿。
//
// 这两条补那个洞，且分工明确：
//   1. 进程内真端点：验「管道路径 / 帧格式 / nonce / 关掉之后」这一整层真的能用；
//   2. 跨进程端到端：验 `--health` 真的连到一个活着的守护进程并给出结论。
//
// 判据只有一句：**拿不到真值就显式 fail 并说「探针超时/不可用」，不 skip。**
// skip 会让「探针坏了」与「这条测试今天没用」在报告里同形 —— 那正是本仓反复吃亏的形态。

test('DF-090 哨兵：真探针连真端点必须读到 beat —— 拿不到就 fail 并说探针不可用（不 skip）', async () => {
  // 这条是**探针实现的唯一覆盖**。它不注入 probe、不构造帧：
  // 起一个真的监听端点，用真的 `probeLiveness` 去连、去读。
  // 失败的原因只可能是探针本身（端点由本进程建，pid 与 startedAt 都是真的）。
  const nonce = makeNonce();
  const endpoint = livenessEndpoint({ nonce, stateDir: tmp(), platform: process.platform });
  const srv = await startLivenessServer({ endpoint, nonce, pid: process.pid, startedAt: processStartedAt() });
  if (!srv.ok) {
    // 端点起不来是**夹具**失败，不是探针失败 —— 也要说清楚，不许混为一谈。
    assert.fail(`判活端点没起来（${srv.error}）—— 这条用例因此没能验到探针，不是「探针没问题」`);
  }
  try {
    const t0 = Date.now();
    const r = await probeLiveness({ endpoint, nonce, timeoutMs: 10_000 });
    const ms = Date.now() - t0;
    assert.equal(r.state, 'beat',
      `真探针没能从真端点读到 beat（state=${r.state}，${ms}ms）。`
      + '这就是「探针超时/不可用」—— 不是测试数据的问题，端点与 nonce 都是真的');
    assert.ok(r.frame && r.frame.nonce === nonce, '读到的帧必须属于这个 nonce');
    assert.equal(r.frame.pid, process.pid, '帧里的 pid 必须是监听那个进程');
    assert.ok(ms < 10_000, `探针花了 ${ms}ms（AC-1 上限 10000ms）`);
  } finally { await srv.close(); }
});

test('DF-090 哨兵：端点关掉之后真探针必须报 not-found —— 不允许「连上就算活着」的退路', async () => {
  // 反例方向。它同时守住一个真实的失效形态：POSIX 的 socket 文件不随进程退出消失，
  // 若探针把「文件在」当成「进程在」，PID 复用免疫就退化成「永远活着」。
  const nonce = makeNonce();
  const endpoint = livenessEndpoint({ nonce, stateDir: tmp(), platform: process.platform });
  const srv = await startLivenessServer({ endpoint, nonce, pid: process.pid, startedAt: processStartedAt() });
  assert.equal(srv.ok, true, `判活端点没起来：${srv.error}`);
  await srv.close();
  const r = await probeLiveness({ endpoint, nonce, timeoutMs: 5000 });
  assert.notEqual(r.state, 'beat', '端点已经关掉，不许再读到 beat');
  assert.equal(r.state, 'not-found', `关掉的端点必须报 not-found，实际 ${r.state}`);
});

// ── DF-092 哨兵：跨进程端到端（`--health` 连一个真守护进程）──
//
// 这一条换一个进程：起一个**真的守护进程**（`watch.mjs` 常驻），等它写出 proc.json，
// 再在**另一个目录**里跑 `--health`，那个目录的 proc.json 是它的副本、state.json 是旧的。
//
// ## 为什么用两个目录（这条设计是被失败逼出来的）
//
// 第一版在同一目录里跑：守护进程**每 15 秒重写 state.json**，刚写旧的 `lastJobsScanAt`
// 立刻被下一轮 tick 刷新 → 心跳"正常" → `healthCheck` 根本不会走到进程层 →
// `j.process` 是 undefined，测试失败。那不是判活坏了，是**夹具在跟被测进程赛跑**。
//
// 复制 proc.json 到第二个目录之后：端点仍然是**真的**（那是跨进程的命名管道，
// 名字写死在 proc.json 里），而 state.json 由测试独占 → 心跳必然停在 4 天前。
// 于是这条同时验了「跨进程真连」与「心跳停了才说话」。
//
// 它验的是 AC-1：`--health` 在有守护进程跑着的时候，**10 秒内**返回，
// 且结论不是「判不了」。**不 skip** —— 探针坏了必须显式 fail 并说「探针超时/不可用」。

test('DF-092 哨兵：真守护进程跑着时，--health 必须 10 秒内给出进程结论（不注入假探针）', async () => {
  const daemonDir = tmp();
  const probeDir = tmp();
  const proc = spawn(process.execPath, [join(HERE, 'watch.mjs')], {
    env: { ...process.env, OVERWATCH_STATE_DIR: daemonDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    // 等 proc.json 出现且**带 endpoint** —— 那是「判活端点已就绪」的唯一凭据。
    // 等不到就 fail，不是 skip：一个跑不起来的守护进程，正是这条要抓的东西。
    const deadline = Date.now() + 30_000;
    let w = null;
    while (Date.now() < deadline) {
      w = readProcWitness(daemonDir);
      if (w && w.endpoint && w.nonce) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(w && w.endpoint && w.nonce,
      `30 秒内没等到带判活端点的 proc.json（实际：${JSON.stringify(w)}）—— `
      + '说明守护进程启动路径坏了，或者端点从未就绪');

    // 第二个目录：见证是它的副本（端点是真的），心跳是旧的（测试独占这个文件）。
    writeFileSync(join(probeDir, 'proc.json'), JSON.stringify(w, null, 2));
    const stale = new Date(Date.now() - 4 * 86400e3).toISOString();
    writeFileSync(join(probeDir, 'state.json'), JSON.stringify({
      version: 1, lastJobsScanAt: stale, lastProbeAt: stale, notified: {},
    }));

    const t0 = Date.now();
    const r = spawnSync(process.execPath, [join(HERE, 'watch.mjs'), '--health', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, OVERWATCH_STATE_DIR: probeDir },
      timeout: 30_000,
      windowsHide: true,
    });
    const ms = Date.now() - t0;
    // AC-1 的判据：10 秒内、且结论正确。10 秒不是「当前实现的耗时」而是验收上限。
    assert.ok(ms < 10_000,
      `--health 花了 ${ms}ms（AC-1 上限 10000ms）—— 守护进程跑着的时候它必须快`);
    assert.ok(r.status === 0 || r.status === 1,
      `--health 只能以 0/1 退出，实际 ${r.status}；stderr：${(r.stderr || '').slice(0, 400)}`);
    let j;
    try { j = JSON.parse(r.stdout); } catch {
      assert.fail(`--health --json 的输出不是 JSON：${(r.stdout || '').slice(0, 400)}`);
    }
    assert.ok(j.process, '心跳停了 + 有见证，proc 层必须给出结论；undefined 说明它根本没跑');
    assert.equal(j.process.verdict, 'stuck',
      `端到端必须报「卡住了」（守护进程真的在跑）。实际 ${j.process.verdict}：${j.process.reason}\n`
      + '若这里是 unknown / unresponsive，说明**判活端点这条路坏了** —— 这正是 DF-028 的现象');
    assert.match(j.process.reason, /卡住/, '文案要说清是「卡住」而不是「判不了」');
    // 跨进程的凭据：帧里的 pid 必须就是那个真的守护进程。
    assert.equal(j.process.pid, w.pid, '判活端点应答的必须是那个真守护进程');
  } finally {
    try { proc.kill(); } catch { /* 已经退出 */ }
    // 等它真的退出，否则端点还在，下一次运行会连到一个正在死的监听者上。
    await new Promise((r) => { proc.once('exit', r); setTimeout(r, 3000); });
    rmSync(daemonDir, { recursive: true, force: true });
    rmSync(probeDir, { recursive: true, force: true });
  }
});

// ── DF-097：asked 层不许占住事件循环 ──────────────────────────────────
//
// 实测：`scanAll()` 在本机 1.3 GB 语料上要 **70–72 秒**，而它是同步的 ——
// 一跑就把守护进程的事件循环整个占住（tick 间隔实测 103000ms / 97000ms，正常 15000）。
// 后果不是「慢」，是判活端点答不出 beat → `--health` 报 `unresponsive`（假告警）。
//
// 修法是把扫描放进子进程。下面三条钉住它：
//   ① 它**真的**用子进程跑，且返回结构与 `scanAll` 一致（判据没有第二份）；
//   ② 子进程失败时返回 `{__failed}` 而不是空数组（「读不到」≠「没有人在问」）；
//   ③ 注入的根与时钟真的传下去了 —— 这是它不扫真实语料的前提。
//
// 用**不存在的根**做夹具：这是「什么都没有」的正常分支，子进程约 2.5 秒返回空结果。
// **不测它扫真实语料**（那要 70 秒，且那是生产行为，不是单测该承担的）。

test('DF-097 接线：runTick 必须**调那个子进程**，不许在事件循环里直接 scanAll（这条是被一次假绿逼出来的）', () => {
  // 上面三条测的是 `runAskedScanInChild` 本身。**但「它写对了」与「runTick 用它」
  // 是两件事** —— 这正是 DF-096 记下的那个坑：把 `runTick` 改回进程内 `scanAll()`，
  // 上面三条**仍然全绿**（实测，因为它们根本不经过 runTick）。
  //
  // 所以这里钉**接线**，判据是源码里的实际调用形状：
  //   · 必须出现 `await runAskedScanInChild(` —— 它是异步的，必须 await；
  //   · 不许在 `runTick` 里直接 `scanAll(`。
  //
  // 用源码断言而不是行为断言，理由同 `空收件箱 + 守护进程没在跑 → 复用 healthCheck`
  // 那一条：在这条路径上制造「70 秒阻塞」需要一个 1.3 GB 的语料，
  // 而**能判的东西必须在测试里可判**。行为上的证据在 DF-097 的验收记录里
  // （真守护进程、150 秒连探 630 次、tick 间隔 17 秒 —— 见 tasks/dev-findings.md）。
  const src = readFileSync(join(import.meta.dirname, 'watch.mjs'), 'utf8');
  // **只查代码，不查注释** —— 注释里会提到那个旧写法（解释为什么改掉它）。
  const code = src.split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
  assert.match(code, /await runAskedScanInChild\(/,
    'runTick 必须 await 那个子进程扫描 —— 否则它仍在事件循环里跑');
  assert.doesNotMatch(code, /=\s*scanAll\(/,
    'runTick 里不许直接调 scanAll（那是同步的，会占住事件循环 70 秒）');
});

test('DF-097：asked 扫描必须走子进程，且返回结构与 scanAll 一致', async () => {
  const dir = tmp();
  try {
    const t0 = Date.now();
    const r = await runAskedScanInChild({
      root: join(dir, 'no-claude'),
      nowMs: Date.now(),
      minHours: 1,
    });
    const ms = Date.now() - t0;
    assert.ok(r, '没有拿到结果（返回 null 说明这条路径根本没跑）');
    assert.equal(r.__failed, undefined, `子进程失败了：${r && r.__failed}`);
    // 结构必须与 scanAll 一致 —— 子进程跑的就是它，不是第二份实现。
    for (const k of ['found', 'scanned', 'skipped']) {
      assert.ok(k in r, `返回结构缺 ${k} —— 判据出现了第二份`);
    }
    assert.deepEqual(r.found, [], '不存在的根必须返回空 found（不是抛，也不是编造）');
    // **必须是子进程**：真实语料 70 秒，而这里含 node 启动仍只有秒级 ——
    // 若它退化成进程内同步扫，耗时会随语料增长到分钟级（本机实测 70+ 秒）。
    // 这条不钉具体毫秒数（那会让正当的实现变化无故变红），只钉「不是分钟级」。
    assert.ok(ms < 60_000, `asked 扫描花了 ${ms}ms —— 若这是进程内同步扫，语料大时会到分钟级`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-097：注入的根真的传下去了 —— 不传就会去扫真实语料（那正是「同一轮两个时钟」的来源）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-asked-root-'));
  try {
    // 造一个小语料：一个项目、一份 transcript，结尾是问题。
    const proj = join(dir, 'claude', 'projects', 'slug-a');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, 'sess-1.jsonl'), [
      JSON.stringify({ type: 'user', origin: { kind: 'human' }, timestamp: new Date(Date.now() - 3 * 3600e3).toISOString(), message: { role: 'user', content: '开始' } }),
      JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now() - 3 * 3600e3 + 60e3).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: '你要我改哪一个文件？' }] } }),
    ].join('\n') + '\n');
    const r = await runAskedScanInChild({
      root: join(dir, 'claude'),
      nowMs: Date.now(),
      minHours: 1,
    });
    assert.equal(r.__failed, undefined, `子进程失败：${r && r.__failed}`);
    // 若根没传下去，子进程会扫真实语料（那里有几百份 transcript），scanned 会是几百；
    // 传下去了就只扫这一个小语料。
    assert.ok(r.scanned >= 0, 'scanned 必须是个数');
    assert.ok(r.scanned < 50,
      `scanned=${r.scanned} 说明子进程扫的不是注入的那个根（它去读了真实语料）`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-097 负向：子进程跑不成时返回 __failed，不许返回空数组（「读不到」≠「没有人在问」）', async () => {
  // 造一个必然起不来的子进程：nodePath 指向不存在的可执行文件。
  const r = await runAskedScanInChild({
    root: '/nonexistent-ow-probe',
    nowMs: Date.now(),
    nodePath: '/definitely-not-a-node-binary',
  });
  assert.ok(r && typeof r === 'object', '必须返回一个对象（不许抛到调用方）');
  assert.ok(r.__failed, `子进程起不来时必须带 __failed，实际：${JSON.stringify(r).slice(0, 120)}`);
  // **这是最关键的一条**：返回空数组会让调用方推进 lastAskedScanAt，
  // 于是「这次没读到」被记成「这次读到了、确实是空的」，下一次重试要再等一个 changed。
  assert.equal(r.found, undefined, '失败时不许带一个空的 found —— 那会被当成「没有人在问」');
});

test('DF-069：log-health 陈旧必须判不健康 —— 否则守护进程死后它永久报绿', async () => {
  // 实测形态：`log-health.json` 每 60 秒重写一次；守护进程 SIGABRT 死后
  // 最后一份永远是 `healthy: true`（logger 来不及写 false），而旧代码只判
  // `healthy === true`、从不看 `at`，于是死后 41 小时还在打 `✓ log 正常`。
  const now = Date.now();
  const fresh = { lastJobsScanAt: new Date(now - 10_000).toISOString(), lastProbeAt: new Date(now - 60_000).toISOString() };

  // 新鲜的绿记录：仍然健康（不能因为加了这道判据就把正常情况判坏）
  const okFresh = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: true, at: new Date(now).toISOString() } });
  assert.equal(okFresh.healthy, true, '新鲜的健康记录不该被判不健康');

  // 41 小时前的绿记录：必须报不健康，且理由要点名「未更新」
  const oldAt = new Date(now - 41 * 3600 * 1000).toISOString();
  const stale = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: true, at: oldAt } });
  assert.equal(stale.healthy, false, '陈旧的健康记录必须判不健康 —— 它只说明「上次自报是绿的」');
  assert.ok(stale.reasons.some((r) => /未更新/.test(r)),
    `理由里必须说「未更新」，实际：${stale.reasons.join('|')}`);
  const logLayer = stale.layers.find((l) => l.name === 'log');
  assert.equal(logLayer.stale, true);
  assert.ok(logLayer.ageMs > 0 && logLayer.limit > 0, '要么给 ageMs 与 limit，读者才能自己算');

  // 边界：刚好在限内 / 刚好在线外
  const limit = logLayer.limit;
  const justIn = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: true, at: new Date(now - limit + 1000).toISOString() } });
  assert.equal(justIn.healthy, true, '刚好在上限内应判健康');
  const justOut = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: true, at: new Date(now - limit - 1000).toISOString() } });
  assert.equal(justOut.healthy, false, '刚好越界应判不健康');

  // `at` 缺失/不可解析时，不许当成新鲜放过
  const noAt = await healthCheck(fresh, { nowMs: now, logHealth: { healthy: true } });
  assert.equal(noAt.healthy, true, '没有 at 时无法判陈旧 —— 保持原判（不新增误报），但 ageMs 为 null 可被读者识别');
  assert.equal(noAt.layers.find((l) => l.name === 'log').ageMs, null);
});

test('DF-099：见证里缺 startedAt 时，端点正常应答 ≠ 判成 reused', async () => {
  // **这是锐评 2026-11-24 抓到的一个由本轮修复引入的退化。**
  //
  // 原代码写的是 `startDiff = timeComparable ? |差| : Infinity`，
  // 而判决条件里有 `startDiff > toleranceMs` —— **Infinity 恒大于任何容差**。
  // 于是：一个正在应答 beat 的活进程，只因 proc.json 里 `startedAt` 缺失/不可解析，
  // 就被判 `alive:false / verdict:'reused'`，处置文字是「进程已退出，直接重启」。
  //
  // 讽刺的是生成 `why` 文案时特意写了 `startDiff !== Infinity` 来避免打印 Infinity
  // —— **守卫了消息，没守卫结论**。
  //
  // 正确语义：时间对不上是**冗余旁证**，端点归属（nonce + pid）才是主判据
  // （见 `proc-liveness.mjs` 头注释：主判据从时间容差换成端点归属）。
  // 时间拿不到 → 这道旁证不成立，但**不能说它证伪**。
  const now = Date.now();
  const w = selfWitness();
  const noTime = { ...w.witness, startedAt: null };
  const v = await judgeProcess(noTime, { nowMs: now, probe: w.probe });
  assert.notEqual(v.alive, false,
    `缺 startedAt 就被判成「已退出」—— 而端点正在应答。实测修复前：alive=false, verdict=reused。`
    + ` 实际：${JSON.stringify({ alive: v.alive, verdict: v.verdict })}`);
  assert.notEqual(v.verdict, 'reused',
    '时间不可判 ≠ PID 被复用。缺 startedAt 时不能给出这个确定的结论');
  // 端点在应答、只是心跳停了 → 诚实答案是「活着但卡住」（或至少不是「死了」）
  assert.equal(v.verdict, 'stuck', `应该判 stuck（端点在应答），实际 ${v.verdict}`);
});

test('DF-099 反向：时间可判且差太多时，仍然要判 reused（别为了修上一条而削弱判据）', async () => {
  // 上一条的修法很容易做过头 —— 比如干脆不判时间。那会让「PID 被复用」漏检。
  // 这条钉住反方向：时间拿得到、且差得远 → 必须 reused。
  const now = Date.now();
  const w = selfWitness();
  const stale = { ...w.witness, startedAt: new Date(now - 4 * 86400e3).toISOString() };
  const v = await judgeProcess(stale, { nowMs: now, probe: w.probe });
  assert.equal(v.alive, false, '启动时刻差 4 天，必须判「不是这个进程」');
  assert.equal(v.verdict, 'reused',
    `时间对得上才该放过；差 4 天必须 reused，实际 ${v.verdict}`);
});

// ── DF-018：抑制记录、回访与抑制错误率（2026-12-12 补的真实负向用例）─────
//
// 验收结论：原修法只有「--stats 字段有没有」的人工观察，撤回修法没有任何测试变红。
// 下面三条把机制的三段各自钉住，任何一段被撤回，对应测试红：
//   ① dispatchCandidates 把被时间门抑制的候选写进 state.suppressionLog；
//   ② runTick 到期回访并写 revisit.stillWaiting（探针必须真的读到 sessions 目录）；
//   ③ observationStats / formatStats 从 state.json 算出并打印 suppressionErrorRate。

test('DF-018 · 被时间门抑制的候选写入 state.suppressionLog（candidateId / at / why / sessionId / state / kind）', async () => {
  const state = emptyState();
  const now = Date.now();
  const classify = () => ({ kind: 'UNCLASSIFIABLE', classify: 'ok', idleSec: 10, sessionId: 's1' });
  const r = await dispatchCandidates(
    [{ sessionId: 's1', state: 'STOPPED', reason: 'novelty=0.1', idleSec: 10, project: 'p' }],
    { state, classify, nowMs: now, notifier: async () => { throw new Error('不该发通知'); }, unclassifiableMinIdle: 300 },
  );
  assert.equal(r.sent.length, 0, '候选应当被时间门抑制（本用例前提）');
  assert.equal(state.suppressionLog.length, 1, '被抑制的候选没有写进 suppressionLog —— DF-018 的记录段被撤回了');
  const e = state.suppressionLog[0];
  assert.equal(e.sessionId, 's1');
  assert.equal(e.state, 'STOPPED');
  assert.equal(e.kind, 'UNCLASSIFIABLE');
  assert.equal(e.why, 'unclassifiable-too-recent');
  assert.equal(e.candidateId, 's1|STOPPED|novelty=0.1');
  assert.equal(e.at, new Date(now).toISOString());
});

test('DF-018 · runTick 对超过门槛的抑制记录回访，写 revisit.stillWaiting（真探 sessions 目录）', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    // 两个会话：一个仍在等待；一个已经不在等（sessions 里对应记录不是 waiting）。
    writeFileSync(join(claude, 'sessions', 'w1.json'), JSON.stringify({
      sessionId: 'sess-still', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: '/tmp/proj',
    }));
    writeFileSync(join(claude, 'sessions', 'w2.json'), JSON.stringify({
      sessionId: 'sess-gone', status: 'running', statusUpdatedAt: now, cwd: '/tmp/proj',
    }));
    mkdirSync(dir, { recursive: true });
    const seeded = emptyState();
    seeded.suppressionLog = [
      { candidateId: 'sess-still|STOPPED|r1', at: new Date(now - 10 * MIN).toISOString(), why: 'unclassifiable-too-recent', sessionId: 'sess-still', state: 'STOPPED', kind: 'UNCLASSIFIABLE' },
      { candidateId: 'sess-gone|STOPPED|r2', at: new Date(now - 10 * MIN).toISOString(), why: 'unclassifiable-too-recent', sessionId: 'sess-gone', state: 'STOPPED', kind: 'UNCLASSIFIABLE' },
      { candidateId: 'sess-young|STOPPED|r3', at: new Date(now - MIN).toISOString(), why: 'unclassifiable-too-recent', sessionId: 'sess-young', state: 'STOPPED', kind: 'UNCLASSIFIABLE' },
    ];
    saveState(dir, seeded);
    await runTick({
      dir, claudeDir: claude, nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    const still = saved.suppressionLog.find((e) => e.sessionId === 'sess-still');
    const gone = saved.suppressionLog.find((e) => e.sessionId === 'sess-gone');
    const young = saved.suppressionLog.find((e) => e.sessionId === 'sess-young');
    assert.ok(still && still.revisit, '到期的抑制记录没有 revisit —— 回访段被撤回了');
    assert.equal(still.revisit.stillWaiting, true,
      '回访读不到仍在等待的会话 —— 探针路径不对（上一版拼的路径永远不存在，回访全记成「不再等待」）');
    assert.equal(still.revisit.state, 'WAITING');
    assert.ok(gone && gone.revisit, '不在等的会话也要有 revisit（判成 false 是结论，不是没回访）');
    assert.equal(gone.revisit.stillWaiting, false);
    assert.equal(young.revisit, undefined, '未到门槛的抑制记录不许提前回访（5 分钟门槛被撤回了？）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  }
});

test('DF-018 · observationStats 从 state.json 算 suppressionErrorRate，formatStats 打印（--stats 字段）', () => {
  const dir = tmp();
  try {
    // 观察日志至少一行：observationStats 在无行时提前返回，指标保持 null。
    writeFileSync(join(dir, 'observations.jsonl'), JSON.stringify({
      ts: new Date().toISOString(), sessionId: 's', state: 'STOPPED', kind: 'UNCLASSIFIABLE', idleSec: 10, notified: false,
    }) + '\n');
    saveState(dir, {
      ...emptyState(),
      suppressionLog: [
        { candidateId: 'a', at: new Date().toISOString(), why: 'unclassifiable-too-recent', sessionId: 's1', state: 'STOPPED', kind: 'UNCLASSIFIABLE', revisit: { at: new Date().toISOString(), stillWaiting: true, state: 'WAITING' } },
        { candidateId: 'b', at: new Date().toISOString(), why: 'unclassifiable-too-recent', sessionId: 's2', state: 'STOPPED', kind: 'UNCLASSIFIABLE', revisit: { at: new Date().toISOString(), stillWaiting: false, state: 'UNKNOWN' } },
        { candidateId: 'c', at: new Date().toISOString(), why: 'unclassifiable-too-recent', sessionId: 's3', state: 'STOPPED', kind: 'UNCLASSIFIABLE' },
      ],
    });
    const st = observationStats(dir);
    assert.equal(st.suppressionTotal, 3, 'suppressionTotal 没读到 —— 指标段被撤回了');
    assert.equal(st.suppressionRevisited, 2, 'suppressionRevisited 没读到');
    assert.equal(st.suppressionErrorRate, 0.5, 'suppressionErrorRate 应为 1/2');
    const text = formatStats(st, { minIdleSec: 300 });
    assert.match(text, /抑制错误率：50\.0%（2 条回访中 1 条仍在等待，共 3 条被抑制）/,
      '--stats 没有打印抑制错误率');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── DF-054：崩溃现场记录与 state-lost 检测（2026-12-12 补的真实负向用例）──
//
// 验收结论：原修法的两个监听器引用了作用域里不存在的 `state`（ReferenceError 被
// 自己的 catch 吞掉），state-lost 检测引用了不存在的 `stateDir`（同样被吞）——
// 「记录现场」「通知」「state-lost」三件事一件都没发生过，而台账只有人工观察。
// 下面四条把可测的部分钉死：记录形状 / 外来文件校验 / state-lost 判定 / 透传。

test('DF-054 · recordCrash：写 lastCrash、最新在前、最多 5 条、字符串异常也能记', () => {
  const state = emptyState();
  for (let i = 0; i < 7; i++) {
    recordCrash(state, new Error(`boom-${i}`), { nowMs: Date.now() + i });
  }
  assert.equal(state.lastCrash.length, 5, 'lastCrash 超过 5 条没有截断');
  assert.equal(state.lastCrash[0].message, 'boom-6', '最新一条必须在前');
  assert.match(state.lastCrash[0].stack, /boom-6/);
  assert.ok(state.lastCrash[0].at, 'at 必须是 ISO 时间');
  assert.ok(Array.isArray(state.lastCrash[0].stateSnapshot.notifiedKeys));
  assert.equal(typeof state.lastCrash[0].stateSnapshot.budgetSent, 'number');
  const s2 = emptyState();
  recordCrash(s2, 'plain-string-failure');
  assert.equal(s2.lastCrash[0].message, 'plain-string-failure', '非 Error 的 rejection 理由也要能记');
  assert.equal(s2.lastCrash[0].stack, null);
});

test('DF-054 · loadState 校验外来 lastCrash / suppressionLog（非数组置空、超 5 条截断）——坏文件不许把 --health 炸掉', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      lastCrash: 'not-an-array', suppressionLog: { bad: true }, notified: {}, budget: { sentLog: [], perSession: {} },
    }));
    const { state } = loadState(dir, { nowMs: Date.now() });
    assert.deepEqual(state.lastCrash, [], '非数组 lastCrash 必须被置空（否则 --health 迭代它会抛）');
    assert.deepEqual(state.suppressionLog, [], '非数组 suppressionLog 必须被置空');
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      lastCrash: Array.from({ length: 9 }, (_, i) => ({ at: `t${i}`, message: 'm' })), notified: {}, budget: {},
    }));
    const s2 = loadState(dir, { nowMs: Date.now() }).state;
    assert.equal(s2.lastCrash.length, 5, 'loadState 没有把外来 lastCrash 截断到 5 条');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-054 · healthCheck（传 stateDir）检测 state-lost：见证有保存但 state.json 不在 → stateLost=true 且 formatHealth 说得出', async () => {
  const dir = tmp();
  try {
    // 先真写一次见证（saves >= 1），不建 state.json —— 正是「状态目录被清空」的现场。
    writeWitness(dir, { nowMs: Date.now() });
    const w = readWitness(dir);
    assert.ok(w && w.saves > 0, '见证没写成功 —— 夹具前提失效');
    const r = await healthCheck({}, { nowMs: Date.now(), stateDir: dir });
    assert.equal(r.stateLost, true, 'state-lost 没被检出（stateDir 没传进 healthCheck，或被 catch 吞了）');
    assert.match(formatHealth(r), /状态目录丢失（state-lost）/, 'formatHealth 说不出 state-lost');
    // 对照：state.json 在 → 不算丢失。
    saveState(dir, emptyState());
    const r2 = await healthCheck({}, { nowMs: Date.now(), stateDir: dir });
    assert.equal(r2.stateLost, false, 'state.json 存在却仍报丢失 —— 判据过宽');
    // 对照：不传 stateDir 的调用方（旧签名兼容）→ 不检测、也不许抛。
    const r3 = await healthCheck({}, { nowMs: Date.now() });
    assert.equal(r3.stateLost, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-054 · healthCheck 透传 lastCrash（崩溃现场在 --health 输出里可见）且不负责通知', async () => {
  const crash = { at: new Date().toISOString(), message: 'SIGABRT 现场', stack: null };
  const r = await healthCheck({ lastCrash: [crash] }, { nowMs: Date.now() });
  assert.deepEqual(r.lastCrash, [crash], 'lastCrash 没有透传 —— 崩溃现场在 --health 里不可见');
  assert.equal(r.notificationSent, undefined, 'healthCheck 是只读判据，不该承担通知（通知在崩溃兜底与输出层）');
});

// ── DF-125：suppressionLog / lastCrash 元素级校验（2026-12-13 补的真实负向用例）──
//
// 现场（M2）：state.json 写入 `suppressionLog: [null]` → runTick 的回访循环对
// `entry.revisit` 解引用抛 `TypeError: Cannot read properties of null (reading 'revisit')`，
// 而抛点在终态 `saveState` **之前** —— 坏条目原样驻留 state.json，
// `startWatch` 的 per-tick catch 把它吞成 tick-failed，于是每一轮都死在同一个地方，
// 直到人工修文件。正是 DF-054 注释里警告的「死在 tick 里」死法。
//
// 下面钉三处：loadState 的元素过滤（主修）、回访循环守卫（防御纵深）、
// observationStats 的同类守卫。把 loadState 的元素过滤撤回，第一条必须红。

test('DF-125 · state.json 的 suppressionLog 含 null → runTick 不抛、坏条目被清理、state.json 被重写', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    writeFileSync(join(claude, 'sessions', 'w1.json'), JSON.stringify({
      sessionId: 'sess-still', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: '/tmp/proj',
    }));
    mkdirSync(dir, { recursive: true });
    // 直接写盘，模拟外来 state.json：数组里混进 null（手改 / 旧版本 / 写了一半）。
    const seeded = emptyState();
    seeded.suppressionLog = [
      null,
      { candidateId: 'sess-still|STOPPED|r1', at: new Date(now - 10 * MIN).toISOString(), why: 'unclassifiable-too-recent', sessionId: 'sess-still', state: 'STOPPED', kind: 'UNCLASSIFIABLE' },
    ];
    writeFileSync(join(dir, 'state.json'), JSON.stringify(seeded));

    // 修前：这一行抛 TypeError（reading 'revisit'），测试直接失败。
    await runTick({
      dir, claudeDir: claude, nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });

    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(saved.suppressionLog.length, 1,
      `坏条目没有被清理：${JSON.stringify(saved.suppressionLog)}`);
    assert.equal(saved.suppressionLog[0].sessionId, 'sess-still');
    assert.ok(saved.suppressionLog[0].revisit, '有效条目没有回访 —— 坏条目不许连坐正常回访');
    assert.equal(saved.suppressionLog[0].revisit.stillWaiting, true);
    // 终态 saveState 生效的证据：它会先删掉 tickStartedAt（DF-106）；
    // 若 tick 死在回访循环，文件还是 tick 开头那份，tickStartedAt 还在。
    assert.equal(saved.tickStartedAt, undefined,
      '终态 saveState 没有执行 —— state.json 仍是「tick 开头」那份坏文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('DF-125 · state.json 的 lastCrash 含 null → loadState 置空、runTick 后 state.json 的 lastCrash 为 []', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...emptyState(), lastCrash: [null] }));
    const before = loadState(dir, { nowMs: Date.now() }).state;
    assert.deepEqual(before.lastCrash, [], 'loadState 没有过滤 lastCrash 里的 null 元素');
    await runTick({
      dir, claudeDir: claude, nowMs: Date.now(), notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(saved.lastCrash, [], 'state.json 里的 lastCrash 仍带坏条目');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('DF-125 · observationStats 对 suppressionLog 里的 null / 非对象元素不抛、计数只算对象条目', () => {
  const dir = tmp();
  try {
    // observationStats 在无行时提前返回，指标保持 null —— 先写一行观察记录。
    writeFileSync(join(dir, 'observations.jsonl'), JSON.stringify({
      ts: new Date().toISOString(), sessionId: 's', state: 'STOPPED', kind: 'UNCLASSIFIABLE', idleSec: 10, notified: false,
    }) + '\n');
    // 绕过 loadState 直接写盘 —— observationStats 自己 JSON.parse，看的正是这种文件。
    saveState(dir, {
      ...emptyState(),
      suppressionLog: [
        null,
        { candidateId: 'a', at: new Date().toISOString(), why: 'unclassifiable-too-recent', sessionId: 's1', state: 'STOPPED', kind: 'UNCLASSIFIABLE', revisit: { at: new Date().toISOString(), stillWaiting: true, state: 'WAITING' } },
        'garbage',
      ],
    });
    // 修前：null 的 entry.revisit 抛 TypeError，被外层 catch 吞掉，指标静默归零。
    const st = observationStats(dir);
    assert.equal(st.suppressionTotal, 1, 'suppressionTotal 必须只计对象条目');
    assert.equal(st.suppressionRevisited, 1);
    assert.equal(st.suppressionErrorRate, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── DF-125 同类：budget 的元素/值形状（2026-12-14 补的真实负向用例）──
//
// 现场（M2）：state.json 写 `{"budget":{"perSession":{"sess-1":"garbage"}}}` 或
// `{"budget":{"askedLog":"garbage"}}` → `canNotify` 的 `within()` 直接对值调
// `.filter`，抛 `list.filter is not a function`；抛点在终态 `saveState` 之前，
// 坏值原样驻留 state.json，于是每一轮 tick 都死在同一个地方（DF-125 的永久失败
// 形态，不是崩一次）。`loadState` 原先只验了 `perSession` 是对象，没验各值；
// `askedLog` 则完全没进校验。下面两条把 loadState 的清洗与 runTick 的存活一起钉住：
// 撤回 loadState 校验，第一条断言即红（且 runTick 抛）。

test('DF-125 · state.json 的 budget.perSession 值是字符串 → runTick 不抛、坏键被清理、state.json 被重写', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    // 真等待会话：让候选真的流到 canNotify 的 within()，复现红队实测的抛点。
    writeFileSync(join(claude, 'sessions', 'w1.json'), JSON.stringify({
      sessionId: 'sess-1', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: '/tmp/proj',
    }));
    mkdirSync(dir, { recursive: true });
    const seeded = emptyState();
    seeded.budget.perSession = { 'sess-1': 'garbage' };
    writeFileSync(join(dir, 'state.json'), JSON.stringify(seeded));

    // loadState 必须先剔除坏键 —— 撤回这条清洗，本断言直接红。
    const before = loadState(dir, { nowMs: now }).state;
    assert.equal('sess-1' in before.budget.perSession, false,
      `loadState 没有剔除 perSession 里的非数组值：${JSON.stringify(before.budget.perSession)}`);

    // 修前：canNotify 的 within() 对 'garbage' 调 .filter → 抛
    // 'list.filter is not a function'，抛点在 saveState 之前 → 永久失败。
    await runTick({
      dir, claudeDir: claude, nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });

    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.ok(Array.isArray(saved.budget.perSession['sess-1']),
      `state.json 的 perSession['sess-1'] 不是数组：${JSON.stringify(saved.budget.perSession)}`);
    // 终态 saveState 生效的证据（DF-106）：死在 tick 里时 tickStartedAt 会驻留。
    assert.equal(saved.tickStartedAt, undefined,
      '终态 saveState 没有执行 —— state.json 仍是「tick 开头」那份坏文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('DF-125 · state.json 的 budget.askedLog 是字符串 → runTick 不抛、坏值置空、state.json 被重写', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    writeFileSync(join(claude, 'sessions', 'w1.json'), JSON.stringify({
      sessionId: 'sess-1', status: 'waiting', waitingFor: 'input needed',
      statusUpdatedAt: now, cwd: '/tmp/proj',
    }));
    mkdirSync(dir, { recursive: true });
    const seeded = emptyState();
    seeded.budget.askedLog = 'garbage';
    writeFileSync(join(dir, 'state.json'), JSON.stringify(seeded));

    // loadState 必须把非数组 askedLog 置空 —— 撤回这条清洗，本断言直接红。
    const before = loadState(dir, { nowMs: now }).state;
    assert.deepEqual(before.budget.askedLog, [],
      `loadState 没有把非数组 askedLog 置空：${JSON.stringify(before.budget.askedLog)}`);

    // 修前：canNotify 无条件先算 askedLog（与 kind 无关），'garbage' 上 .filter 抛。
    await runTick({
      dir, claudeDir: claude, nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });

    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(saved.budget.askedLog, [],
      `state.json 的 askedLog 仍是坏值：${JSON.stringify(saved.budget.askedLog)}`);
    assert.equal(saved.tickStartedAt, undefined,
      '终态 saveState 没有执行 —— state.json 仍是「tick 开头」那份坏文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

test('DF-125 · canNotify / recordSent 直传坏 budget 不抛（防御纵深：不依赖 loadState 已清洗）', () => {
  const now = Date.now();
  // 新状态必须有 askedLog 字段（与 sentLog / perSession 同位置）——
  // 少了它，recordSent('ASKED') 每次都要走「不存在 → 临时补空数组」的分支，
  // 而 state.json 的 budget 形状也就与文档对不上。
  assert.deepEqual(emptyState().budget.askedLog, [],
    'emptyState 的 budget 必须带 askedLog: []');
  // 直传绕开 loadState —— 导出函数必须自己守住形状，否则测试/未来调用方
  // 一个非数组值就换来 'list.filter is not a function'（DF-125 永久失败）。
  const bad = () => ({ version: 1, notified: {}, muteUntil: null, budget: { sentLog: 'garbage', perSession: { s: 'garbage' }, askedLog: 'garbage' } });
  assert.doesNotThrow(() => canNotify(bad(), 's', now, 'ASKED'));
  assert.doesNotThrow(() => canNotify(bad(), 's', now, 'FAILED'));
  assert.equal(canNotify(bad(), 's', now, 'FAILED').ok, true, '坏 budget 应当被当成空额度，而不是挡住通知');
  const st = bad();
  assert.doesNotThrow(() => recordSent(st, 's', now, 'ASKED'));
  assert.ok(Array.isArray(st.budget.sentLog));
  assert.ok(Array.isArray(st.budget.perSession.s));
  assert.ok(Array.isArray(st.budget.askedLog));
});

// ── F5：--health 的 stateDir 接线端到端（2026-12-13 补）──
//
// 「判对了≠用上了」：healthCheck 的 state-lost 判定在 DF-054 已修对，但
// `--health` 调用点漏传 `stateDir` 时**没有任何测试会红**（复评红队实测：
// 从 watch.mjs 删掉 `stateDir: dir` 后 216 条 watch 测试全绿，而端到端
// stateLost 从 true 变 false）。这条用真子进程钉住 CLI 接线本身。

test('F5 接线 · --health 端到端：见证有保存但无 state.json → 退出码非 0 且输出「状态目录丢失（state-lost）」', () => {
  const dir = tmp();
  try {
    // 见证文件显示 saves >= 1，但目录里没有 state.json —— 状态目录被清空的现场。
    writeWitness(dir, { nowMs: Date.now() });
    const w = readWitness(dir);
    assert.ok(w && w.saves > 0, '见证没写成功 —— 夹具前提失效');
    const r = spawnSync(process.execPath, [join(HERE, 'watch.mjs'), '--health'], {
      encoding: 'utf8',
      env: { ...process.env, OVERWATCH_STATE_DIR: dir },
      timeout: 30_000,
      windowsHide: true,
    });
    assert.notEqual(r.status, 0,
      `--health 必须非零退出（实际 ${r.status}）\nstdout: ${(r.stdout || '').slice(0, 800)}\nstderr: ${(r.stderr || '').slice(0, 800)}`);
    assert.match(r.stdout, /状态目录丢失（state-lost）/,
      `--health 输出没有说 state-lost —— 调用点可能漏传了 stateDir：\n${(r.stdout || '').slice(0, 1200)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});

// ── F6：回访探测提到循环外（2026-12-13）──
//
// 旧写法对每条到期记录各调一次 probeWaiting（500 条到期 × 33 个会话文件
// 实测 3717ms/tick）。同一 tick 内 root / nowMs / projectsRoot 都是常量，
// 探测结果必然相同 —— 提到循环外算一次。行为不变：每条到期记录仍有 revisit。

test('F6 · 500 条到期抑制记录的 tick 正常完成，每条都有 revisit（探测复用后的行为冒烟）', async () => {
  const dir = tmp();
  const claude = tmp();
  try {
    const now = Date.now();
    mkdirSync(join(claude, 'sessions'), { recursive: true });
    mkdirSync(join(claude, 'projects'), { recursive: true });
    // 33 个会话文件，模拟复评实测的规模。
    for (let i = 0; i < 33; i++) {
      writeFileSync(join(claude, 'sessions', `s${i}.json`), JSON.stringify({
        sessionId: `sess-${i}`, status: i % 2 === 0 ? 'waiting' : 'running',
        waitingFor: 'x', statusUpdatedAt: now, cwd: '/tmp/proj',
      }));
    }
    const seeded = emptyState();
    seeded.suppressionLog = Array.from({ length: 500 }, (_, i) => ({
      candidateId: `sess-${i % 33}|STOPPED|r${i}`,
      at: new Date(now - 10 * MIN).toISOString(),
      why: 'unclassifiable-too-recent',
      sessionId: `sess-${i % 33}`,
      state: 'STOPPED',
      kind: 'UNCLASSIFIABLE',
    }));
    saveState(dir, seeded);
    const t0 = Date.now();
    await runTick({
      dir, claudeDir: claude, nowMs: now, notifier: async () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      scan: async () => ({ sessions: [], elapsedMs: 1, exitCode: 0 }),
    });
    const elapsed = Date.now() - t0;
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(saved.suppressionLog.length, 500);
    assert.equal(saved.suppressionLog.filter((e) => e && e.revisit).length, 500,
      '不是每条到期记录都写了 revisit');
    assert.equal(saved.suppressionLog[0].revisit.stillWaiting, true, '复用的探测结果必须仍然正确');
    console.log(`[F6 smoke] 500 条到期 × 33 会话文件 tick 耗时 ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
    rmSync(witnessPath(dir), { force: true });
  }
});
