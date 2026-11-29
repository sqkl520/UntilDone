#!/usr/bin/env node
/**
 * state-model.test.mjs — 四态判定的回归测试。
 *
 * 用 node --test 运行：node --test scripts/state-model.test.mjs
 * 零依赖，只用 node:test 与 node:assert。
 *
 * 这些测试锁住的是 docs/spec/state-model.md 里的判据。
 * 如果某条测试红了，先改规格再改代码——不要为了让测试变绿而放宽阈值。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBash,
  signatureOf,
  noveltyOf,
  isPersistentChange,
  heartbeatThreshold,
  judgeState,
  parseJsonl,
  SUBAGENT_READ_BYTES,
  deltaFieldOf,
  tailWindowOf,
} from './scan-sessions.mjs';
const MIN = 60_000;
const now = Date.now();
const callAt = (cmd, ts) => ({
  name: 'Bash',
  sig: signatureOf('Bash', { command: cmd }),
  persistent: isPersistentChange('Bash', { command: cmd }),
  ts,
});

// ── §3.3 Bash 归一化 ───────────────────────────────────────────────────

test('归一化：数字字面量不产生新签名', () => {
  assert.equal(
    normalizeBash('git log --oneline -20').digest,
    normalizeBash('git log --oneline -5').digest,
  );
});

test('归一化：绝对路径不产生新签名', () => {
  assert.equal(
    normalizeBash('node D:/a/b/script.mjs --x').digest,
    normalizeBash('node D:/c/d/script.mjs --x').digest,
  );
});

test('归一化：动词不同则签名不同', () => {
  assert.notEqual(normalizeBash('git status').digest, normalizeBash('npm test').digest);
});

// ── §3.4 持久化变更 ────────────────────────────────────────────────────

test('只读命令不算持久化变更', () => {
  for (const cmd of ['ls -la', 'git status', 'git diff', 'cat a.txt', 'grep x y', 'git log']) {
    assert.equal(isPersistentChange('Bash', { command: cmd }), false, cmd);
  }
});

test('写入命令算持久化变更', () => {
  for (const cmd of ['git commit -m x', 'npm install', 'mvn package', 'rm -rf x', 'mkdir d']) {
    assert.equal(isPersistentChange('Bash', { command: cmd }), true, cmd);
  }
});

test('输出重定向算持久化变更，但流重定向不算', () => {
  assert.equal(isPersistentChange('Bash', { command: 'echo hi > b.txt' }), true);
  assert.equal(isPersistentChange('Bash', { command: 'cmd 2>&1' }), false, '2>&1 不是写文件');
  assert.equal(isPersistentChange('Bash', { command: 'cmd >&2' }), false);
});

test('Write 与 Edit 一律算持久化变更', () => {
  assert.equal(isPersistentChange('Write', {}), true);
  assert.equal(isPersistentChange('Edit', {}), true);
  assert.equal(isPersistentChange('Read', {}), false);
});

// ── §3.5 novelty ───────────────────────────────────────────────────────

test('完全重复的调用 novelty 趋近 0', () => {
  const calls = Array.from({ length: 10 }, () => callAt('git status', now));
  assert.ok(noveltyOf(calls) < 0.2, `novelty=${noveltyOf(calls)}`);
});

test('完全不同的调用 novelty 为 1', () => {
  const cmds = ['ls', 'git status', 'npm run build', 'node a.mjs', 'cat x'];
  const calls = cmds.map((c) => callAt(c, now));
  assert.equal(noveltyOf(calls), 1);
});

test('空窗口返回 null 而不是 0', () => {
  assert.equal(noveltyOf([]), null, '空窗口不能伪造出一个分数');
});

test('单工具重复的 novelty 是 1/n，不是 0', () => {
  // 防御：如果有人把加权公式改成不含权重归一化，这条会红
  const calls = Array.from({ length: 4 }, () => callAt('git status', now));
  const n = noveltyOf(calls);
  assert.ok(Math.abs(n - 0.25) < 1e-9, `expected 0.25, got ${n}`);
});

// ── §4.2 自适应心跳阈值 ────────────────────────────────────────────────

test('样本不足时不返回阈值', () => {
  assert.equal(heartbeatThreshold([1000, 2000, 3000]), null);
});

test('阈值随会话自身分布自适应，且被夹在 [120s, 900s]', () => {
  const fast = Array.from({ length: 40 }, () => 10_000);           // 全 10s
  assert.equal(heartbeatThreshold(fast), 120_000, '下限 120s');

  const slow = Array.from({ length: 40 }, () => 3_000_000);        // 全 50min
  assert.equal(heartbeatThreshold(slow), 900_000, '上限 900s');
});

test('长间隔但未超过自适应阈值的会话不判 FAILED', () => {
  // 该会话历史上每隔 400s 才调用一次 → p95 约 400s → 180s 的间隔不该判死
  const t0 = now - 60 * MIN;
  const calls = [];
  for (let i = 0; i < 30; i++) calls.push(callAt('ls', t0 + i * 400_000));
  const gaps = [];
  for (let i = 1; i < calls.length; i++) gaps.push(calls[i].ts - calls[i - 1].ts);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.notEqual(v.state, 'FAILED', `被误判为 FAILED：${v.reason}`);
});

// ── §2 状态互斥 ────────────────────────────────────────────────────────

test('纯探索（大量只读 Bash）判 EXPLORING，不判 PRODUCING', () => {
  // 这是原始设计稿的致命缺陷：ls/grep/git status 都是 Bash，会被判 PRODUCING
  const calls = [];
  for (let i = 0; i < 30; i++) {
    calls.push(callAt(`cat file${i}.txt`, now - (30 - i) * 1000));
  }
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.equal(v.state, 'EXPLORING', `reason=${v.reason}`);
});

test('窗口内有 Write 判 PRODUCING', () => {
  const calls = [];
  for (let i = 0; i < 30; i++) calls.push(callAt(`cat f${i}.txt`, now - (30 - i) * 1000));
  calls.push({
    name: 'Write', sig: signatureOf('Write', { file_path: '/a' }),
    persistent: true, ts: now,
  });
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.equal(v.state, 'PRODUCING');
});

test('连续重复读同一文件判 STALLED', () => {
  const calls = [];
  const sig = signatureOf('Read', { file_path: '/a.ts', offset: 0, limit: 100 });
  const start = now - 60_000;
  for (let i = 0; i < 80; i++) {
    calls.push({ name: 'Read', sig, persistent: false, ts: start + i * 500 });
  }
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.equal(v.state, 'STALLED', `reason=${v.reason}`);
});

test('冷启动（不足一窗）只可能判 EXPLORING', () => {
  const calls = [callAt('ls', now), callAt('ls', now), callAt('ls', now)];
  const v = judgeState({ calls, gapsMs: [0, 0], sessionState: undefined });
  assert.equal(v.state, 'EXPLORING');
});

test('宿主明确报 failed 时判 FAILED，优先于其他分支', () => {
  const calls = [callAt('ls', now)];
  const v = judgeState({ calls, gapsMs: [], sessionState: 'failed' });
  assert.equal(v.state, 'FAILED');
  assert.equal(v.reason, 'host-reported-failed');
});

// ── 休眠与误判防御 ────────────────────────────────────────────────────

test('长时间无活动的会话判休眠，不判 FAILED', () => {
  // 实测反例：某会话空闲 72h，末次间隔 515s > p95 120s，被误判 FAILED
  const t0 = now - 80 * 3600_000;
  const calls = [];
  for (let i = 0; i < 30; i++) calls.push(callAt('ls', t0 + i * 400_000));
  const gaps = [];
  for (let i = 1; i < calls.length; i++) gaps.push(calls[i].ts - calls[i - 1].ts);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.equal(v.state, 'EXPLORING');
  assert.equal(v.reason, 'dormant');
  assert.equal(v.liveness, 'stale');
});

test('归一化在病态输入上是线性的（防回溯爆炸回归）', () => {
  // 曾经的 bug：/(["'])(?:\\.|(?!\1).){40,}\1/ 在 ' + 连续反斜杠上 90 秒不返回
  const BS = String.fromCharCode(92);
  const pathological = [
    "'" + BS.repeat(400),
    "'" + (BS + "'").repeat(200),
    'cat "' + ('a' + BS).repeat(200),
    'grep -rn "' + 'x'.repeat(5000) + '" d/',
  ];
  for (const s of pathological) {
    const t = process.hrtime.bigint();
    normalizeBash(s);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(ms < 100, `归一化 ${s.length} 字符耗时 ${ms.toFixed(0)}ms，疑似回溯爆炸`);
  }
});

test('长字符串字面量被替换但不影响短参数', () => {
  assert.equal(
    normalizeBash('grep -rn "' + 'x'.repeat(100) + '" d/').digest,
    normalizeBash('grep -rn "' + 'y'.repeat(100) + '" d/').digest,
    '长字符串内容不同应归一到同一签名',
  );
  // 带引号的短参数必须保留：若 minLen 被误调成 1，这条会红
  assert.notEqual(
    normalizeBash('git log --grep "fix"').digest,
    normalizeBash('git log --grep "feat"').digest,
    '带引号的短参数不应被吞掉',
  );
  assert.notEqual(
    normalizeBash("node -e 'import a'").digest,
    normalizeBash("node -e 'import b'").digest,
    '单引号短参数同理',
  );
});

test('宿主权威失败信号不被休眠闸门降级', () => {
  // 验收 r2 发现的顺序倒置：休眠分支曾排在 host-failed 之前
  const t0 = now - 120 * 3600_000;                       // 2 小时前
  const calls = [];
  for (let i = 0; i < 30; i++) calls.push(callAt('ls', t0 + i * 400_000));
  const gaps = [];
  for (let i = 1; i < calls.length; i++) gaps.push(calls[i].ts - calls[i - 1].ts);
  const v = judgeState({ calls, gapsMs: gaps, sessionState: 'failed' });
  assert.equal(v.state, 'FAILED', '宿主说 failed 就是 failed，不管多久以前');
  assert.equal(v.reason, 'host-reported-failed');
});

// ── 宿主 blocked 态（DF-006 引入） ────────────────────────────────────

test('宿主报 blocked 时单独成态，不混进 EXPLORING', () => {
  const calls = [];
  for (let i = 0; i < 30; i++) calls.push(callAt(`cat f${i}.txt`, now - (30 - i) * 1000));
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  const v = judgeState({ calls, gapsMs: gaps, sessionState: 'blocked' });
  assert.equal(v.state, 'BLOCKED', '在等输入的会话不能显示成还在探索');
  assert.equal(v.reason, 'host-reported-blocked');
});

test('blocked 优先于休眠：等输入 2 小时仍是 BLOCKED', () => {
  const t0 = now - 120 * 3600_000;
  const calls = [];
  for (let i = 0; i < 30; i++) calls.push(callAt('ls', t0 + i * 400_000));
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  const v = judgeState({ calls, gapsMs: gaps, sessionState: 'blocked' });
  assert.equal(v.state, 'BLOCKED');
});

test('failed 优先于 blocked（同时存在时以失败为准）', () => {
  const calls = [callAt('ls', now)];
  assert.equal(judgeState({ calls, gapsMs: [], sessionState: 'failed' }).state, 'FAILED');
});

// ── 权重重估（DF-003）────────────────────────────────────────────────

test('recalibrateWeights 把计数归一化成权重', async () => {
  const { recalibrateWeights } = await import('./scan-sessions.mjs');
  const r = recalibrateWeights({ Bash: 60, Read: 20, Edit: 10, Grep: 5, Write: 3, Agent: 1, Glob: 1 });
  assert.ok(Math.abs(r.weights.Bash - 0.60) < 1e-9, `Bash=${r.weights.Bash}`);
  assert.ok(Math.abs(r.weights.Read - 0.20) < 1e-9);
  assert.equal(r.total, 100);
});

test('recalibrateWeights 处理表外工具并报告占比', async () => {
  const { recalibrateWeights } = await import('./scan-sessions.mjs');
  const r = recalibrateWeights({ Bash: 50, Read: 25, Unknown1: 15, Unknown2: 10 });
  assert.ok(r.otherPct > 20, `表外占比应被算出来：${r.otherPct}`);
  assert.ok(Math.abs(r.weights.Bash - 0.50) < 1e-9, '归一化分母应是全部调用而非已知工具');
});

test('recalibrateWeights 空输入返回 null 而不是全零', async () => {
  const { recalibrateWeights } = await import('./scan-sessions.mjs');
  assert.equal(recalibrateWeights({}), null);
});

// ── 大间隔不再推断 FAILED（2026-10-31 回退）───────────────────────────
//
// 全语料实测：大间隔（>600s）之后 3390 次里 3390 次恢复，误报率 100%。
// 真实通知样本 3/3 也是误报（一条通知后 49 秒就恢复）。
// 判据已删除，这些测试锁住「不会被误判」。

/** 造一串调用：前 39 次每次隔 1 秒，最后一次隔 gapSec 秒。
 *
 *  为什么是 39 而不是 19：p95 取的是第 95 百分位。39 个 1 秒 + 1 个大值，
 *  p95 仍落在 1 秒（clamp 后 120 秒），大值才对得上「超过 p95」。
 *  用 19 个时，20 个 gap 里第 19 位就是大值，p95 会跟着涨到 600，
 *  判据变成 600 > 600 = false，测不出任何东西。 */
function callsWithFinalGap(gapSec, { now = Date.now(), idleSec = 0 } = {}) {
  const calls = [];
  const tail = now - idleSec * 1000;
  for (let i = 0; i < 40; i++) {
    calls.push(callAt('ls', tail - gapSec * 1000 - (40 - i) * 1000));
  }
  calls.push(callAt('ls', tail));
  return calls;
}

test('大间隔不判 FAILED —— 它只说明歇了一会儿', () => {
  // 末次间隔 600 秒，停够 120 秒。删除前这条会判 FAILED。
  // idle 必须 > threshold(120s) + HB_CONFIRM_MS(60s) = 180s，否则旧判据也不会触发，测不出东西
  const calls = callsWithFinalGap(600, { idleSec: 300 });
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  assert.ok(Math.max(...gaps) >= 600_000, `构造必须有 >=600 秒间隔，实际 ${Math.max(...gaps)}`);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.notEqual(v.state, 'FAILED', `大间隔被误判为 FAILED：${v.reason}`);
});

test('大间隔 + 停够一小时落 dormant，不是 FAILED', () => {
  const calls = callsWithFinalGap(900, { idleSec: 4000 });
  const gaps = calls.slice(1).map((c, i) => c.ts - calls[i].ts);
  const v = judgeState({ calls, gapsMs: gaps });
  assert.notEqual(v.state, 'FAILED');
  assert.equal(v.state, 'EXPLORING');
  assert.equal(v.reason, 'dormant');
});

test('FAILED 只来自宿主明确报错', () => {
  const calls = [callAt('ls', Date.now())];
  assert.equal(judgeState({ calls, gapsMs: [] }).state, 'EXPLORING', '无宿主信号时不该 FAILED');
  assert.equal(judgeState({ calls, gapsMs: [], sessionState: 'failed' }).state, 'FAILED');
});

// ── WAITING：宿主实时状态（2026-10-31 逆向 claude.exe 2.1.270 得到）──────

test('宿主报 waiting → WAITING，且不被 dormant 盖掉', () => {
  // 这是真实故障的复现：该会话 idle 23 天，status=waiting, waitingFor=input needed，
  // 却因为 idleMs > DORMANT_MS 被判成 EXPLORING/dormant。
  const now = Date.now();
  const calls = [{ ts: now - 23 * 86400_000, name: 'Read', sig: 'read|a', persistent: false }];
  const r = judgeState({ sessionState: 'waiting', waitingFor: 'input needed', calls, gapsMs: [], now });
  assert.equal(r.state, 'WAITING', 'waiting 必须优先于 dormant——它在等你，不是在睡觉');
  assert.equal(r.reason, 'waiting:input needed');
});

test('waitingFor 缺失时仍判 WAITING，reason 用兜底值', () => {
  const r = judgeState({ sessionState: 'waiting', waitingFor: null, calls: [], gapsMs: [], now: Date.now() });
  assert.equal(r.state, 'WAITING');
  assert.equal(r.reason, 'host-reported-waiting');
});

test('waiting 的各种 waitingFor 都原样带进 reason', () => {
  for (const w of ['input needed', 'dialog open', 'worker request', 'sandbox request', 'goal proposal']) {
    const r = judgeState({ sessionState: 'waiting', waitingFor: w, calls: [], gapsMs: [], now: Date.now() });
    assert.equal(r.state, 'WAITING');
    assert.equal(r.reason, `waiting:${w}`);
  }
});

test('FAILED 与 BLOCKED 优先于 WAITING（严重度排序）', () => {
  const now = Date.now();
  assert.equal(judgeState({ sessionState: 'failed', waitingFor: 'input needed', calls: [], gapsMs: [], now }).state, 'FAILED');
  assert.equal(judgeState({ sessionState: 'blocked', waitingFor: 'input needed', calls: [], gapsMs: [], now }).state, 'BLOCKED');
});

// ── normalizeBash：性能与正确性（2026-11-01）──────────────────────

test('normalizeBash 把引号内的长串归一化掉（长度不影响签名）', () => {
  // ── 这条测试换过两次判据，两次都是因为它原来测不出自己声称的东西 ──────
  //
  // **第一版（← 到 2026-11-29）**：`large < small * 6`，单次墙钟比值。
  //   CI 上红过（run 46246299891）。但它是「判据不稳定」，不是「代码坏了」。
  //
  // **第二版（我当场的修法）**：改为 5 轮中位数 + 阈值放宽到 12。
  //   然后我做负向验证——把逐字符拼接注入回去，**测试照样绿**。
  //   继续查下去发现更糟的事：真 O(n²) 与线性在 32 倍长度下的比值是
  //   **8.2 vs 11.9** —— V8 的 rope 优化让墙钟**根本无法**区分两者。
  //   也就是说这条测试**从设计上就不可能可靠**：无论阈值取 6 还是 12，
  //   它都不是在测复杂度，是在测「这次 GC 有没有撞上」。
  //
  // **第三版（当前）**：测一个**确定性的语义属性** ——
  //   引号内的长串必须被替换成 `<str>`，所以「同一逻辑内容、不同 padding 长度」
  //   必须得到**同一个签名**。这个断言没有时间、没有阈值、跑一万次结果一样。
  //   它守的才是 `stripLongStrings` 存在的理由：novelty 不能因为 padding 长度而变。
  //   （实测：200 与 6400 字符 → digest 都是 `81baba1b8c65`；未修复时二者不同。）
  const mk = (n) => 'cd "' + 'x'.repeat(n) + '" && echo done';
  const a = normalizeBash(mk(200));
  const b = normalizeBash(mk(6400));
  assert.equal(b.digest, a.digest,
    `引号内 200 与 6400 字符应得到同一签名（长串被替换成 <str>），实际 `
    + `${a.digest} vs ${b.digest} —— novelty 会因为 padding 长度而变`);
  assert.equal(b.verb, a.verb);
  // 反向：引号**外**的长文本不是字符串字面量，**不该**被替换掉。
  // 这条防的是「为了修上一条而把替换范围放大」——那会让两段真的不同的命令同签名。
  const o1 = normalizeBash('echo ' + 'x'.repeat(200) + ' done');
  const o2 = normalizeBash('echo ' + 'x'.repeat(6400) + ' done');
  assert.notEqual(o1.digest, o2.digest,
    '引号外的长文本不是字符串字面量，不该被归一化掉 —— 否则真实不同的命令会同签名');
});
test('normalizeBash 对未闭合引号不吞后续内容', () => {
  const r = normalizeBash('echo "unclosed && ls -la');
  assert.ok(r.verb.length > 0, '不该返回空 verb');
});

test('normalizeBash 处理反斜杠转义不越界', () => {
  const B = String.fromCharCode(92);
  const r = normalizeBash(`echo "${B}"${B}"${B}${B}" tail`);
  assert.ok(typeof r.verb === 'string');
  assert.ok(typeof r.digest === 'string' && r.digest.length > 0);
});

test('normalizeBash 空输入与纯空白', () => {
  assert.equal(normalizeBash('').verb, '');
  assert.ok(normalizeBash('   ').digest.length > 0);
});

// ── 子 agent 读取上限（2026-11-01）────────────────────────────────

test('parseJsonl 按 maxBytes 只读尾部，512KB 覆盖远超 400 条记录', async () => {
  // 实测语料：主 transcript 1.2GB，子 agent 5.2GB / 3518 个文件。
  // 每会话最多展开 100 个子文件，若每个读 4MB，最坏 400MB/会话。
  // 子 agent 只贡献最近 MAX_CALLS_PER_SESSION 条调用，512KB 就够。
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = fs.mkdtempSync(join(tmpdir(), 'ow-pj-'));
  try {
    const lines = [];
    for (let i = 0; i < 3000; i++) {
      lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date(1700000000000 + i * 1000).toISOString(),
        message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `/f${i}`, pad: 'x'.repeat(200) } }] } }));
    }
    const f = join(dir, 'a.jsonl');
    fs.writeFileSync(f, lines.join('\n') + '\n');
    assert.ok(fs.statSync(f).size > 512 * 1024);

    const big = parseJsonl(f);                       // 默认 4MB：读全部
    const small = parseJsonl(f, SUBAGENT_READ_BYTES);// 子 agent：512KB
    assert.ok(small.records.length >= 400,
      `512KB 应覆盖至少 400 条，实际 ${small.records.length}`);
    assert.ok(small.records.length < big.records.length,
      '小上限应确实少读一些');
    assert.equal(small.badLines, 0, '截断首行必须被丢弃，不能算坏行');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── delta 接到行上（2026-11-16）─────────────────────────────────────
//
// 这一节的五条用例都是**负向**用例：每条都对应一个「传错就误指控」的分支，
// 回退任意一处修复都会让它们变红。逐条理由写在断言旁边。
//
// 为什么测 `deltaFieldOf` 而不是跑一遍 CLI：CLI 要把 4MB 临时 transcript 摆到
// `~/.claude/projects` 下面，测试就变成了依赖本机语料的测试。这里直接喂记录。

const assistantRec = (blocks, extra = {}) => ({
  type: 'assistant', message: { role: 'assistant', content: blocks }, ...extra,
});
const textBlock = (t) => ({ type: 'text', text: t });
const toolUseBlock = (name, input, id = 'w1') => ({ type: 'tool_use', name, input, id });
const resultRec = (id, isError = false) => ({
  type: 'user',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...(isError ? { is_error: true } : {}) }],
  },
});
const humanRec = (t) => ({
  type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: t },
});

test('delta 负向 1：窗口截断 + 窗口内无真人记录 → NO_DELTA/unknown，绝不是 UNGROUNDED', async () => {
  // 这是本次最贵的一个分支。`computeDelta` 的边界判定是
  //   H >= 0 ? 'human' : (windowTruncated ? 'unknown' : 'whole-file')
  // 实际截断过却传 windowTruncated=false：一个本轮起点落在窗口外的会话 H = -1，
  // 会被当成整份文件就是本轮，窗口里别人的改动全算成「本轮」→ UNGROUNDED。
  // 那不是少报，是**冤枉一个没写错东西的会话**。
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = fs.mkdtempSync(join(tmpdir(), 'ow-delta-'));
  try {
    const lines = [JSON.stringify(humanRec('把那个模块的导出修一下'))];
    // 填充到远超读取上限：把真人消息推出窗口。
    for (let i = 0; i < 300; i++) {
      lines.push(JSON.stringify(assistantRec([textBlock(`第 ${i} 步说明，` + 'x'.repeat(120))])));
    }
    // 窗口内（靠近尾部）的一次成功写入，末尾文本**不提**这个文件。
    lines.push(JSON.stringify(assistantRec([toolUseBlock('Write', { file_path: 'D:/proj/some-module.mjs' }, 'w2')])));
    lines.push(JSON.stringify(resultRec('w2')));
    lines.push(JSON.stringify(assistantRec([textBlock('都处理好了，没什么要你做的。')])));
    const f = join(dir, 'big.jsonl');
    fs.writeFileSync(f, lines.join('\n') + '\n');
    assert.ok(fs.statSync(f).size > 4096, '构造出的文件必须超过读取上限，否则这条用例测不到截断');

    const parsed = parseJsonl(f, 4096);
    assert.equal(parsed.truncated, true, '先确认读取层确实标了截断');
    const { tail, truncated } = tailWindowOf(parsed, 1200);
    assert.equal(truncated, true);

    const d = deltaFieldOf({ mainTail: tail, mainTailTruncated: truncated });
    assert.ok(d, '尾部是 assistant 文本、没有未执行 tool_use，应当有 delta');
    assert.equal(d.verdict, 'NO_DELTA',
      '边界不可判 + 一条都没引用 → 只能落 NO_DELTA。判 UNGROUNDED 就是拿一个判不了的边界去指控');
    assert.equal(d.attribution, 'unknown');
    assert.equal(d.boundary, 'unknown');
    assert.ok(d.considered.length > 0, '窗口内那次 Write 必须在 considered 里，否则这条用例是空转');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 截断有**两条**来源，必须分别守。上面那条只覆盖了「文件超过 maxBytes」。
// 第二条是「文件不大，但我们只要末尾 n 条」—— 它同样是截断，同样会让 boundary 落到
// whole-file，同样把一个判不了的边界变成一次指控。只测第一条的话，回退
// `records.length > tail.length` 那一半，测试是绿的。
test('delta 负向 1b：文件没超上限、但只取末尾 n 条，也必须报截断', async () => {
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = fs.mkdtempSync(join(tmpdir(), 'ow-delta-tail-'));
  try {
    // 1500 条记录，文件很小（远不到 4MB），真人消息在第 1 条 —— 切走末尾 1200 条后它就没了。
    const lines = [JSON.stringify(humanRec('把那个模块的导出修一下'))];
    for (let i = 0; i < 1498; i++) {
      lines.push(JSON.stringify(assistantRec([textBlock(`第 ${i} 步。`)])));
    }
    lines.push(JSON.stringify(assistantRec([textBlock('都处理好了。')])));
    const f = join(dir, 'small-but-long.jsonl');
    fs.writeFileSync(f, lines.join('\n') + '\n');

    const full = parseJsonl(f, 4 * 1024 * 1024);
    assert.equal(full.truncated, false, '前提：这个文件没有超读取上限');
    assert.ok(full.records.length > 1200, '前提：记录数要超过尾部窗口，否则这条用例测不到第二类截断');

    const { tail, truncated } = tailWindowOf(full, 1200);
    assert.ok(tail.length <= 1200);
    assert.equal(truncated, true,
      '文件没超上限 ≠ 没截断。丢了 300 条记录也是截断，不报就会让 boundary 落到 whole-file');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('delta 负向 2：parseJsonl 喂超长文件必须报 truncated；小文件不得谎报', async () => {
  // 若 truncated 恒为 false（或恒为 true），负向 1 那条就变成了对一个常量的断言。
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = fs.mkdtempSync(join(tmpdir(), 'ow-trunc-'));
  try {
    const one = JSON.stringify(assistantRec([toolUseBlock('Read', { file_path: '/x' })]));
    const small = join(dir, 'small.jsonl');
    fs.writeFileSync(small, one + '\n');
    assert.equal(parseJsonl(small).truncated, false, '小于上限的文件是整份读的，报截断会让边界永远不可判');

    const big = join(dir, 'big.jsonl');
    fs.writeFileSync(big, Array(500).fill(one).join('\n') + '\n');
    const parsed = parseJsonl(big, 1024);
    assert.equal(parsed.truncated, true, '按偏移读了尾巴就必须说出来');
    assert.ok(parsed.records.length > 0 && parsed.records.length < 500);

    // 不存在的文件：既没读也没截断，不能报 true。
    assert.equal(parseJsonl(join(dir, 'nope.jsonl')).truncated, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('delta 负向 3：成功的 Write + 文本不提它 → UNGROUNDED', () => {
  // 这条守的是「它到底说了没有」这个判据本身。若它恒为 GROUNDED，
  // 负向 1 断言 NO_DELTA 就毫无信息量。
  const records = [
    humanRec('改一下渲染'),
    assistantRec([toolUseBlock('Write', { file_path: 'scripts/render.mjs' }, 'w3')]),
    resultRec('w3'),
    assistantRec([textBlock('都弄完了。')]),
  ];
  const d = deltaFieldOf({ mainTail: records, mainTailTruncated: false });
  assert.equal(d.verdict, 'UNGROUNDED');
  assert.equal(d.boundary, 'human', '窗口内有人类消息，边界必须锚在人上');
  assert.deepEqual(d.considered, ['scripts/render.mjs']);
  assert.deepEqual(d.hits, []);
});

test('delta 负向 4：末条是 assistant error 记录 → EXEMPT（没机会写，不是没写）', () => {
  const records = [
    humanRec('跑一下测试'),
    assistantRec([toolUseBlock('Write', { file_path: 'a.mjs' }, 'w4')]),
    resultRec('w4'),
    assistantRec([textBlock('好')], { error: 'authentication_failed', isApiErrorMessage: true }),
  ];
  const d = deltaFieldOf({ mainTail: records, mainTailTruncated: false });
  assert.equal(d.verdict, 'EXEMPT', '把「没机会」混进「没写」，比例就变成了假指标');
  assert.equal(d.attribution, 'harness');
  assert.equal(d.boundary, 'error-stop');
});

test('delta 负向 5：还在干活（尾部有未执行 tool_use）→ 不给 delta', () => {
  // `stop-signals.mjs:396`：「还在干活的会话没有『交还』这件事，给它一个 delta 是造数」。
  const records = [
    humanRec('继续'),
    assistantRec([toolUseBlock('Write', { file_path: 'a.mjs' }, 'w5')]),
    resultRec('w5'),
    assistantRec([toolUseBlock('Bash', { command: 'npm test' }, 'b5')]),   // 没有 result
  ];
  assert.equal(deltaFieldOf({ mainTail: records, mainTailTruncated: false }), null);
  assert.equal(deltaFieldOf({}), null, '空输入也必须安全返回 null');
});

test('delta 的 token 截断要说出来：超过 40 条置 consideredTruncated', () => {
  const records = [humanRec('批量改')];
  for (let i = 0; i < 45; i++) {
    records.push(assistantRec([toolUseBlock('Write', { file_path: `D:/p/f${i}.mjs` }, `w${i}`)]));
    records.push(resultRec(`w${i}`));
  }
  // 末尾文本引用全部 45 个，避免被判 UNGROUNDED（这条只测截断标志）
  records.push(assistantRec([textBlock(Array.from({ length: 45 }, (_, i) => `D:/p/f${i}.mjs`).join(' '))]));
  const d = deltaFieldOf({ mainTail: records, mainTailTruncated: false });
  assert.equal(d.considered.length, 40, '最多 40 条');
  assert.equal(d.hits.length, 40);
  assert.equal(d.consideredTruncated, true, '只列了 40 条却不说，会被读成「只有 40 条」');
  assert.ok(d.considered.every((t) => typeof t === 'string' && t.length <= 121));
});
