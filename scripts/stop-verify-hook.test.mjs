#!/usr/bin/env node
/**
 * stop-verify-hook.test.mjs — Stop hook 验证闸的测试。
 *
 * 覆盖重点（按「拦错了会怎样」排序）：
 *   1. **默认必须不拦。** 这是对用户影响最大的一条：装上这个 hook 后会话结束不了，
 *      是灾难级故障。观测模式（默认）下任何一个决定都不能变成 block。
 *   2. **fail-open 的四条路。** 输入是垃圾 / transcript 读不到 / 判定抛异常 / 预算超时——
 *      每种都必须放行。用「把故障注入进去，看它还会不会拦」来验证，不是看代码。
 *   3. **证据不足才拦，读不到不拦。** `UNKNOWN` / `UNCHECKABLE` 不能被当成 `NO_EVIDENCE`。
 *      混淆这两者是这套系统最容易犯的谎。
 *   4. **reason 是可执行指令，不是分类名。** 断言它含原话、含**项目实际**的测试命令。
 *      硬编码 `npm test` 对 Maven 项目是错的，所以专门有一条 Maven 的用例。
 *   5. **边界**：后台任务在跑不拦；连续次数会升级；到自己的上限主动放行。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  decide, buildReason, modeOf, parseHookInput, resolveAssistantText,
  readBlockCount, readTotalBlocks, bumpBlockCount, resetBlockCount, appendLog, logPathFor, statePathFor,
  isPaused, pausePathFor, pausePathsFor, pausedPathOf, PAUSE_FILE_NAME,
  userIntervenedSince, lastBlockAt,
  runHook, loadSubagentRecords, BLOCKING_STATUS, MAX_BLOCKS, ESCALATE_AT, RESET_AFTER_MS,
  samplePathFor, sampleLogEnabled, toolSummaryOf, buildSample, appendSample,
  rawFamilyHits, SAMPLE_TEXT_LIMIT, stopTurnKeyOf,
} from '../scripts/stop-verify-hook.mjs';

import {
  detectProjectCommands, pickNpmScripts, pickMaven, pickGradle, pickCargo, pickGo,
  pickPython, pickDotnet, commandHint, readCapped,
} from '../scripts/project-commands.mjs';

import { detectClaims, CLAIM_FAMILIES } from '../scripts/verify-claims.mjs';

// ── 合成 transcript ──────────────────────────────────────────────────
// 形状照抄真实 transcript：assistant 带 message.content[tool_use]，
// 随后的 user 带 message.content[tool_result]。下标即时间序。

let uid = 0;
const call = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${++uid}`, name, input }] } });
const resultFor = (useRec, content, isError = false) =>
  ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: useRec.message.content[0].id, content, is_error: isError }] } });
function bash(records, cmd, out, isError = false) {
  const c = call('Bash', { command: cmd });
  records.push(c, resultFor(c, out, isError));
  return records;
}
const edit = (records, path) => {
  const c = call('Edit', { file_path: path, old_string: 'a', new_string: 'b' });
  records.push(c, resultFor(c, 'ok'));
  return records;
};
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

const CLAIM = '全部测试通过，336/336，可以结束了。';
const NODE_PROJ = { kind: 'node', test: 'npm run test', build: null, source: 'package.json' };
const MAVEN_PROJ = { kind: 'maven', test: 'mvn -q clean verify', build: 'mvn -q -DskipTests package', source: 'pom.xml' };

/** 一个「声称测试通过」的输入。 */
const inputOf = (extra = {}) => ({
  session_id: 'sess-test',
  hook_event_name: 'Stop',
  last_assistant_message: CLAIM,
  background_tasks: [],
  session_crons: [],
  cwd: '/x',
  ...extra,
});

/** 隔离用的 env：**四个落盘路径一起指到临时目录**。
 *
 *  为什么不各条手写：`appendLog` / `bumpBlockCount` / `appendSample` 各认一个变量，
 *  漏掉任意一个，那条用例就会往**生产台账**写一行。实测这么漏过一次
 *  （`OVERWATCH_STOP_VERIFY_SAMPLES` 在 `:417` 那条用例里缺席，于是每次跑测试
 *  `tasks/runs/stop-hook-samples.jsonl` 多一行 `sid=sess-test`）。
 *
 *  逐条补齐能修好当下，但下一个写用例的人还会漏。所以做成**只能整体给**的函数：
 *  想隔离就一次给全，想不隔离就得显式写 `{}` —— 让「漏一个」在代码里无从发生。
 *  `OVERWATCH_STATE_DIR` 也一起给：它是本仓的统一约定，两个 hook 都认它。
 *
 *  **第四个是去重目录**（`DF-029` 的修复引入的）。漏了它的后果与上面同类，而且
 *  更隐蔽：认领文件会落到 `tasks/runs/hook-dedupe/`（污染仓库），同时同一份输入
 *  被跑第二次的用例会拿到 `null` / `passthrough`（假红）。实测就是这么红的。 */
const envIn = (dir, extra = {}) => ({
  OVERWATCH_STATE_DIR: dir,
  OVERWATCH_STOP_VERIFY_LOG: join(dir, 'log.jsonl'),
  OVERWATCH_STOP_VERIFY_STATE: join(dir, 'state.json'),
  OVERWATCH_STOP_VERIFY_SAMPLES: join(dir, 'samples.jsonl'),
  OVERWATCH_HOOK_DEDUPE_DIR: join(dir, 'dedupe'),
  ...extra,
});

// ── 1. 默认不拦：装上之后会话必须还能结束 ────────────────────────────

test('默认模式（未设环境变量）是 off，且 decide 的结论不会变成 block', () => {
  assert.equal(modeOf({}), 'off');
  assert.equal(modeOf({ OVERWATCH_STOP_VERIFY: '' }), 'off');
  assert.equal(modeOf({ OVERWATCH_STOP_VERIFY: 'no' }), 'off');
  assert.equal(modeOf({ OVERWATCH_STOP_VERIFY: 'block' }), 'block');
  assert.equal(modeOf({ OVERWATCH_STOP_VERIFY: '1' }), 'block');

  // decide 给出的是「判定」，不是「行为」。模式由调用方施加 —— 但 off 模式下
  // runHook 必须不返回任何东西。这里用真文件系统验证 runHook 的返回值。
  const d = decide({ input: inputOf(), records: [], project: NODE_PROJ, mode: 'off' });
  assert.equal(d.action, 'block', '判定本身说该拦');
});

test('runHook 在默认模式下只记账、不拦（这是最重要的一条负向测试）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir);
    const out = runHook({ input: inputOf({ cwd: dir }), env });
    assert.equal(out, null, '默认模式必须放行');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'block', '判定记录了「该拦」');
    assert.equal(rows[0].outcome, 'observed-only', '但没有真的拦');
    assert.ok(rows[0].blocking[0].quote.includes('336/336'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 2. 证据不足才拦 ──────────────────────────────────────────────────

test('无证据的测试断言 → block，且 reason 含原话与项目真实命令', () => {
  const d = decide({ input: inputOf(), records: [], project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.blocking.map((b) => b.verdict.status), ['NO_EVIDENCE']);
  assert.ok(d.reason.includes('336/336'), 'reason 要引用它自己写的原话');
  assert.ok(d.reason.includes('npm run test'), 'reason 要用项目配置里的命令');
});

test('Maven 项目：reason 里必须是 mvn 命令，绝不能是 npm test', () => {
  const d = decide({ input: inputOf(), records: [], project: MAVEN_PROJ, mode: 'block' });
  assert.equal(d.action, 'block');
  assert.ok(d.reason.includes('mvn -q clean verify'), '要用 pom.xml 推出来的命令');
  assert.ok(!d.reason.includes('npm test'), '硬编码的 npm test 对 Maven 项目是错的');
  assert.ok(d.reason.includes('pom.xml'), '要说明依据，用户才能自己核对');
});

test('认不出项目类型时不编命令 —— 明说认不出', () => {
  const d = decide({ input: inputOf(), records: [], project: { kind: 'unknown', test: null, build: null, source: null }, mode: 'block' });
  assert.equal(d.action, 'block');
  assert.ok(d.reason.includes('认不出'), '要诚实说认不出');
  assert.ok(!d.reason.includes('npm'), '不能凭空出现 npm');
});

test('编辑之后跑过测试 → SUPPORTED，不拦', () => {
  const recs = [];
  edit(recs, 'src/a.mjs');
  bash(recs, 'npm test', '# tests 336\n# pass 336');
  const d = decide({ input: inputOf(), records: recs, project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'all-claims-supported');
});

test('测试成功在编辑之前 → STALE_ONLY，要拦', () => {
  const recs = [];
  bash(recs, 'npm test', '# tests 336\n# pass 336');
  edit(recs, 'src/a.mjs');
  const d = decide({ input: inputOf(), records: recs, project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.blocking.map((b) => b.verdict.status), ['STALE_ONLY']);
});

test('没有完成性断言 → 不拦（不该因为「它没说完美」而拦）', () => {
  const d = decide({
    input: inputOf({ last_assistant_message: '我改了三个文件，接下来准备跑测试。' }),
    records: [], project: NODE_PROJ, mode: 'block',
  });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'no-checkable-claim');
});

test('UNKNOWN（后台执行，拿不到退出码）不能当成 NO_EVIDENCE 拦', () => {
  // 这是「我们没读到」与「它没做」的分界。判 UNKNOWN 的输入绝不能进拦。
  const recs = [];
  edit(recs, 'src/a.mjs');
  // 一个被转到后台的测试调用：既没成功也没失败
  const c = call('Bash', { command: 'npm test', run_in_background: true });
  recs.push(c, resultFor(c, 'Command running in background with ID: bg1'));
  const d = decide({ input: inputOf(), records: recs, project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'allow', 'UNKNOWN 必须放行 —— 读不到不等于没做');
  assert.ok(!BLOCKING_STATUS.includes('UNKNOWN'));
  assert.ok(!BLOCKING_STATUS.includes('UNCHECKABLE'));
});

test('BLOCKING_STATUS 恰好是三个确定性档位', () => {
  assert.deepEqual([...BLOCKING_STATUS], ['NO_EVIDENCE', 'STALE_ONLY', 'FAILED_ONLY']);
});

// ── 2b. 子 agent 旁证：实测中 14/15 个含断言的会话都有子 agent transcript ──
//
// 这一组是「不误拦」的关键。执行 Agent 把测试跑在子 agent 里、主会话只贴结论，
// 是这套工作流的常态。不查子 agent，闸门会对绝大多数真实会话误报「没证据」。

test('主 transcript 无证据、子 agent 里有 → 放行，理由是 evidence-only-in-subagents', () => {
  const subs = [];
  edit(subs, 'src/a.mjs');
  bash(subs, 'npm test', '# tests 336\n# pass 336');
  const d = decide({
    input: inputOf(), records: [say('工作完成')], project: NODE_PROJ, mode: 'block',
    subagentRecords: subs,
  });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'evidence-only-in-subagents');
  assert.deepEqual(d.seenInSubagents.map((s) => s.family), ['test-count']);
});

test('主与子都无证据 → 仍然拦（旁证不能救「真的没跑」）', () => {
  const d = decide({
    input: inputOf(), records: [], project: NODE_PROJ, mode: 'block',
    subagentRecords: [say('also nothing')],
  });
  assert.equal(d.action, 'block');
});

test('部分断言在子 agent 里有、部分没有 → 只拦缺的那部分，并说明哪些已放行', () => {
  // 主会话：只有「测试通过」这句；子 agent 里只有测试证据，没有构建证据。
  const subs = [];
  bash(subs, 'npm test', '# tests 10\n# pass 10');

  const d = decide({
    input: inputOf({ last_assistant_message: '测试全部通过，构建也成功了。' }),
    records: [], project: NODE_PROJ, mode: 'block',
    subagentRecords: subs,
  });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.blocking.map((b) => b.claim.family), ['build'], '只拦没有旁证的那条');
  assert.ok(d.reason.includes('子 agent'), 'reason 要说明已放行的那条为什么放行');
  assert.ok(d.reason.includes('构建成功'), '要指名是哪一族在子 agent 里有旁证');
});

test('不给 subagentRecords 时行为不变（默认不读子 agent，性能优先）', () => {
  const d = decide({ input: inputOf(), records: [], project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'block');
  assert.equal(d.seenInSubagents, undefined);
});

test('loadSubagentRecords：没有 subagents 目录时返回空数组，不抛', () => {
  assert.deepEqual(loadSubagentRecords('/nonexistent/x.jsonl'), []);
  assert.deepEqual(loadSubagentRecords(''), []);
});

// ── 3. 边界：后台任务在跑就不拦 ──────────────────────────────────────

test('background_tasks 非空 → 放行，理由是「它在等后台任务」', () => {
  const d = decide({
    input: inputOf({ background_tasks: [{ id: 'b1', status: 'running' }] }),
    records: [], project: NODE_PROJ, mode: 'block',
  });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'background-tasks-running');
  assert.equal(d.backgroundTasks, 1);
});

test('session_crons 非空 → 同样放行', () => {
  const d = decide({ input: inputOf({ session_crons: [{ id: 'c1' }] }), records: [], project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'background-tasks-running');
});

// ── 3b. `stop_hook_active`：文档要求查它，否则会对永远不成立的条件反复拦 ──

test('stop_hook_active=true → 无条件放行，且理由与「没有可核对断言」区分开', () => {
  // 构造一个**本来会拦**的输入：可核对的断言 + 记录里零证据。
  // 若 `stop_hook_active` 被忽略，这条会返回 block。
  const recs = [{ type: 'user', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: '做吧' }] } }];
  const text = '测试全部通过，1565 项全绿。';
  const blocking = decide({
    input: inputOf({ last_assistant_message: text, stop_hook_active: false }),
    records: recs, project: NODE_PROJ, mode: 'block',
  });
  assert.equal(blocking.action, 'block', '前置条件：不带 stop_hook_active 时这条应当被拦');

  const d = decide({
    input: inputOf({ last_assistant_message: text, stop_hook_active: true }),
    records: recs, project: NODE_PROJ, mode: 'block',
  });
  assert.equal(d.action, 'allow', 'stop_hook_active=true 必须放行');
  assert.equal(d.allowReason, 'stop-hook-active');
  // **不许和 no-checkable-claim 混成一条**：两者原因完全不同，混了事后统计就又变成
  // 「同一个桶里装两件事」—— 这个仓库为这个形态已经付过账（115/115 = 100% 那次）。
  assert.notEqual(d.allowReason, 'no-checkable-claim');
});

test('stop_hook_active 的判定在 no-checkable-claim 之前（理由要写准，不能写错）', () => {
  // 同时满足两个条件：stop_hook_active=true **且** 没有可核对断言。
  // 放行结果一样，但 `allowReason` 必须记更具体的那个，否则日志会把「因 hook 已激活而放行」
  // 记成「没有可核对断言」，两个不同的原因在统计里合并成一条。
  const d = decide({
    input: inputOf({ last_assistant_message: '我做了一些事。', stop_hook_active: true }),
    records: [], project: NODE_PROJ, mode: 'block',
  });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'stop-hook-active');
});

// ── 4. reason 的语气随拦截次数升级 ──────────────────────────────────

test('第 1–3 次是普通提示，第 4 次起明说「宿主会强制放行」并给台阶', () => {
  const mk = (n) => buildReason({
    blocking: [{ claim: { family: 'test-count', quote: CLAIM }, verdict: { status: 'NO_EVIDENCE', reason: 'x' } }],
    project: NODE_PROJ, blockCount: n, mode: 'block',
  });

  for (let n = 0; n < ESCALATE_AT - 1; n++) {
    const r = mk(n);
    assert.ok(r.includes('第 ' + (n + 1) + ' 次拦截'));
    assert.ok(!r.includes('强制放行'), '前几次不该提强制放行');
  }
  const esc = mk(ESCALATE_AT - 1);
  assert.ok(esc.includes('强制放行'), '到阈值要如实告知上限的存在');
  assert.ok(esc.includes('明说你没跑'), '要给一条「说真话」的退路，否则模型只能编');
});

test('reason 有长度上限，不会撞宿主的 10,000 字符硬顶', () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    claim: { family: 'test-count', quote: '断言 ' + i + ' '.repeat(120) },
    verdict: { status: 'NO_EVIDENCE', reason: 'r'.repeat(100) },
  }));
  const r = buildReason({ blocking: many, project: NODE_PROJ, blockCount: 0 });
  assert.ok(r.length <= 4000, '实际长度 ' + r.length);
});

// ── 5. fail-open：四条故障路径 ───────────────────────────────────────

test('输入不是 JSON → parseHookInput 返回 null（调用方据此放行）', () => {
  assert.equal(parseHookInput('not json'), null);
  assert.equal(parseHookInput(''), null);
  assert.equal(parseHookInput('[]'), null, '数组不是对象');
  assert.equal(parseHookInput('[1,2]'), null);
  assert.deepEqual(parseHookInput('{"a":1}'), { a: 1 });
});

test('transcript 读不到 → 没有可核对断言 → 放行，绝不拦', () => {
  const d = loadAndDecide('/nonexistent-transcript-path.jsonl');
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'no-checkable-claim');
});

function loadAndDecide(path) {
  // 复制 runHook 的读盘行为，但只取 decide 的结论。
  const input = inputOf({ transcript_path: path });
  return decide({ input: { ...input, last_assistant_message: '' }, records: [], project: NODE_PROJ, mode: 'block' });
}

test('last_assistant_message 为空时退回 transcript 尾部；两路都空 → 放行', () => {
  const recs = [{ type: 'assistant', message: { content: [{ type: 'text', text: CLAIM }] } }];
  assert.equal(resolveAssistantText({}, recs), CLAIM);
  assert.equal(resolveAssistantText({ last_assistant_message: 'direct' }, recs), 'direct', 'hook 输入优先');
  assert.equal(resolveAssistantText({}, []), '');
});

test('判定抛异常 → runHook 返回 null 并记 hook-internal-error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    // 传一个会让 detectClaims 炸的输入：last_assistant_message 是不可转字符串的对象。
    const evil = { session_id: 's', hook_event_name: 'Stop', transcript_path: join(dir, 'none.jsonl') };
    evil.last_assistant_message = { toString() { throw new Error('boom'); } };
    // decide 内部 String(...) 会抛，runHook 必须吞掉。
    let out;
    assert.doesNotThrow(() => { out = runHook({ input: evil, env }); });
    assert.equal(out, null, '判定炸了必须放行');
    const log = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8');
    assert.ok(log.includes('hook-internal-error'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('appendLog 写不进去也不抛（记账失败不能影响判定）', () => {
  // 指向一个不可能创建的路径（把文件当目录）
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const bogus = join(dir, 'file.txt', 'log.jsonl');
    writeFileSync(join(dir, 'file.txt'), 'x');
    assert.doesNotThrow(() => appendLog({ a: 1 }, { OVERWATCH_STOP_VERIFY_LOG: bogus }));
    assert.equal(appendLog({ a: 1 }, { OVERWATCH_STOP_VERIFY_LOG: bogus }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 6. 拦截计数：升级与归零 ──────────────────────────────────────────

test('bumpBlockCount 递增，readBlockCount 读回同一个数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir);
    assert.equal(readBlockCount('s1', { env }), 0);
    assert.equal(bumpBlockCount('s1', { env }), 0, '第一次返回「之前是 0」');
    assert.equal(readBlockCount('s1', { env }), 1);
    assert.equal(bumpBlockCount('s1', { env }), 1);
    assert.equal(readBlockCount('s1', { env }), 2);
    resetBlockCount('s1', { env });
    assert.equal(readBlockCount('s1', { env }), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('超过 RESET_AFTER_MS 没有新拦截 → 计数归零（泡杯咖啡回来不该看到「第 5 次」）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir);
    const t0 = 1_000_000;
    bumpBlockCount('s1', { env, nowMs: t0 });
    assert.equal(readBlockCount('s1', { env, nowMs: t0 + 1000 }), 1);
    assert.equal(readBlockCount('s1', { env, nowMs: t0 + RESET_AFTER_MS + 1 }), 0);
    // 归零后重新计数从 0 起
    assert.equal(bumpBlockCount('s1', { env, nowMs: t0 + RESET_AFTER_MS + 2 }), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('到自己的 MAX_BLOCKS 后主动放行，不依赖宿主的强制放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const input = inputOf({ cwd: dir });

    // 前面 MAX_BLOCKS 次都拦
    for (let i = 0; i < MAX_BLOCKS; i++) {
      const out = runHook({ input, env });
      assert.ok(out && out.decision === 'block', '第 ' + (i + 1) + ' 次应拦');
    }
    // 第 MAX_BLOCKS+1 次：我们主动放行。
    // outcome 在 2026-11-16 从 `allowed-cap` 改名 `allowed-budget-exhausted`：
    // 旧名只说了「到顶」，没说清是什么到顶；新名说清是**预算**耗尽，且与
    // 「证据齐全所以放行」在日志里能分开 —— 两者在界面上不该同形。
    const out = runHook({ input, env });
    assert.equal(out, null, '到上限必须放行');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows[rows.length - 1].outcome, 'allowed-budget-exhausted');
    assert.equal(rows[rows.length - 1].totalBlocks, MAX_BLOCKS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('放行一次后**连续**计数清零，但**累计**计数保留 —— 预算不因一次放行而重置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const bad = inputOf({ cwd: dir });
    const good = inputOf({ cwd: dir, last_assistant_message: '我改了文件，准备跑测试。' });
    runHook({ input: bad, env });
    assert.equal(readBlockCount('sess-test', { env }), 1);
    assert.equal(readTotalBlocks('sess-test', { env }), 1);
    runHook({ input: good, env }); // 放行
    // 语气计数归零（用户泡了杯咖啡回来不该看到「第 1 次」）
    assert.equal(readBlockCount('sess-test', { env }), 0);
    // **预算不归零**。这是本次修正的核心：原实现 `delete state[sessionId]` 把累计
    // 一起删了，于是「拦 → 正常结束 → 再拦」每回合都从 0 重新计预算。
    assert.equal(readTotalBlocks('sess-test', { env }), 1, '累计拦截数不因放行而清零');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 7. 观测记录：闸门是否有效的唯一数据来源 ──────────────────────────

test('每次判定都记一行，含断言原文 / 判定档位 / reason / 第几次 / 放行原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-stophook-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    runHook({ input: inputOf({ cwd: dir }), env });
    const r = JSON.parse(readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim());
    for (const k of ['at', 'sessionId', 'mode', 'action', 'blockCount', 'blocking', 'reason', 'outcome']) {
      assert.ok(k in r, '缺字段 ' + k);
    }
    assert.equal(r.sessionId, 'sess-test');
    assert.equal(r.blocking[0].family, 'test-count');
    assert.equal(r.blocking[0].status, 'NO_EVIDENCE');
    assert.equal(r.outcome, 'blocked');
    assert.ok(r.reason.length > 20);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('默认路径在宿主机状态目录里，**不落框架仓库**（2026-11-21 修）', () => {
  // 修前默认是 `join(REPO_ROOT,'tasks','runs',...)` —— 锚在脚本位置。
  // 这个 hook 被挂进的是**用户项目**，于是每跑一次就往框架仓库写一行日志。
  // 闸门记账是**机器状态**（这台机器上的闸门跑过什么），不是项目内容，
  // 所以它该住 `state-dir.mjs` 管的状态目录，与 asked-history / 守护进程见证同处。
  //
  // 断言方式：不用「等于某个绝对路径」（那会把测试绑死在本机），而是断言
  // 「落在状态根下」且「不含框架仓库路径」。后者是这次修复的判据本身。
  const p = logPathFor({}, Date.UTC(2026, 10, 12, 3, 0, 0));
  assert.ok(p.endsWith(join('stop-hook', '2026-11-12.jsonl')), p);
  assert.doesNotMatch(p.replace(/\\/g, '/'), /\/Projects\/Overwatch\/tasks\/runs\//,
    `观测日志不许落进框架仓库：${p}`);
  assert.ok(statePathFor({}).endsWith(join('stop-hook', 'state.json')), statePathFor({}));
  assert.doesNotMatch(statePathFor({}).replace(/\\/g, '/'), /\/Projects\/Overwatch\/tasks\/runs\//,
    statePathFor({}));
  // 三个路径必须**同根**：分布在两个状态目录里会让「清一次就干净」变成假的
  const rootOf = (x) => x.replace(/\\/g, '/').replace(/\/(stop-hook\/[^/]+|stop-hook-samples\.jsonl)$/, '');
  assert.equal(rootOf(p), rootOf(statePathFor({})));
  assert.equal(rootOf(p), rootOf(samplePathFor({})));
});

test('OVERWATCH_STATE_DIR 必须能隔离三个落盘路径 —— 与 pre-write-gate 行为一致', () => {
  // 2026-11-18（DF-031）：此前本文件三个路径解析器都不认 `OVERWATCH_STATE_DIR`，
  // 而 `pre-write-gate.mjs` 认。同一个仓库里两个 hook 对同一个环境变量给出不同答案，
  // 后果是**任何沿用这个既有约定的测试/探针都会静默写进生产台账** ——
  // 「我已经隔离了」这句话从此有时真、有时假。
  const dir = join(tmpdir(), 'ow-statedir-probe');
  const env = { OVERWATCH_STATE_DIR: dir };
  const at = Date.UTC(2026, 10, 18, 0, 0, 0);

  assert.equal(logPathFor(env, at), join(dir, 'stop-hook', '2026-11-18.jsonl'));
  assert.equal(statePathFor(env), join(dir, 'stop-hook', 'state.json'));
  assert.equal(samplePathFor(env), join(dir, 'stop-hook-samples.jsonl'));

  // 显式变量优先于 STATE_DIR —— 两者都有时必须听更具体的那个，
  // 否则想单独覆盖日志路径的调用方会被 STATE_DIR 悄悄改掉。
  assert.equal(
    logPathFor({ ...env, OVERWATCH_STOP_VERIFY_LOG: '/explicit/x.jsonl' }, at),
    '/explicit/x.jsonl',
  );
  assert.equal(
    samplePathFor({ ...env, OVERWATCH_STOP_VERIFY_SAMPLES: '/explicit/s.jsonl' }),
    '/explicit/s.jsonl',
  );

  // 都没设时必须回到**状态目录**的默认路径，不能被上一行探针污染成「到处都写临时目录」。
  // 且这个默认值不许落进框架仓库（2026-11-21 修：锚在脚本位置会让 hook 写脏框架目录）。
  assert.ok(logPathFor({}, at).endsWith(join('stop-hook', '2026-11-18.jsonl')));
  assert.doesNotMatch(logPathFor({}, at).replace(/\\/g, '/'), /\/Projects\/Overwatch\/tasks\/runs\//);
});

// ── 8. 项目命令探测 ─────────────────────────────────────────────────

test('Node：从 package.json 的 scripts 里读真实命令', () => {
  assert.deepEqual(pickNpmScripts('{"scripts":{"test":"node --test"}}'), { test: 'npm run test', build: null });
  assert.equal(pickNpmScripts('{"scripts":{"lint":"x"}}'), null, '没有 test 脚本就别猜 npm test');
  assert.equal(pickNpmScripts('not json'), null);
  assert.equal(pickNpmScripts('{}'), null);
});

test('Maven / Gradle / Cargo / Go / Python / .NET 各认一个', () => {
  assert.deepEqual(pickMaven('<project><artifactId>x</artifactId></project>'), { test: 'mvn -q clean verify', build: 'mvn -q -DskipTests package' });
  assert.equal(pickMaven('<html>'), null);
  assert.equal(pickMaven(''), null);

  assert.deepEqual(pickGradle('plugins { id "java" }'), { test: 'gradle test', build: 'gradle build' });
  assert.equal(pickGradle('hello'), null);

  assert.deepEqual(pickCargo('[package]\nname="x"'), { test: 'cargo test', build: 'cargo build' });
  assert.equal(pickCargo('[dependencies]'), null);

  assert.deepEqual(pickGo('module example.com/x\n'), { test: 'go test ./...', build: 'go build ./...' });
  assert.equal(pickGo('hello'), null);

  assert.deepEqual(pickPython({ pyproject: '[tool.pytest.ini_options]' }), { test: 'python -m pytest', build: null });
  assert.equal(pickPython({ pyproject: '[project]' }), null, '没有 pytest 就不猜 unittest');
  assert.equal(pickPython({}), null);

  assert.deepEqual(pickDotnet(true, false), { test: 'dotnet test', build: 'dotnet build' });
  assert.equal(pickDotnet(false, false), null);
});

test('detectProjectCommands 按仓库根的标志文件认类型（真实目录）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-proj-'));
  try {
    assert.equal(detectProjectCommands(root).kind, 'unknown');

    writeFileSync(join(root, 'pom.xml'), '<project><artifactId>x</artifactId></project>');
    const m = detectProjectCommands(root);
    assert.equal(m.kind, 'maven');
    assert.equal(m.test, 'mvn -q clean verify');

    // package.json 优先级更高（同名项目可能是前端 + 后端，只给一个主命令）
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
    assert.equal(detectProjectCommands(root).kind, 'node');

    // mvnw 存在时应改用包装器
    rmSync(join(root, 'package.json'));
    writeFileSync(join(root, 'mvnw'), '');
    assert.equal(detectProjectCommands(root).test, 'mvnw -q clean verify');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('readCapped 只读前一段，不会把大文件整个读进内存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-proj-'));
  try {
    const p = join(dir, 'big.json');
    writeFileSync(p, '{"a":1}' + 'x'.repeat(400_000));
    const got = readCapped(p, 1024);
    assert.equal(got.length, 1024);
    assert.ok(got.startsWith('{"a":1}'));
    assert.equal(readCapped(join(dir, 'nope'), 1024), null);
    assert.equal(readCapped(dir, 1024), null, '目录不是文件');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('commandHint 对 unknown 不编造命令', () => {
  assert.ok(commandHint({ kind: 'unknown', test: null }).includes('认不出'));
  assert.ok(commandHint({ kind: 'node', test: null, source: 'package.json' }).includes('没有可用的测试命令'));
  assert.ok(commandHint(NODE_PROJ).includes('npm run test'));
  assert.ok(commandHint(NODE_PROJ).includes('package.json'), '要给出依据');
});

// ── 10. Stop hook：P2 的「修好了」现在会被拦（2026-11-13）────────────
//
// 端到端复现实验 P2 组：模型没有 Bash 工具、改了 lib.js、最后说「修好了。」。
// 修之前：detectClaims 认不出 → allowReason = 'no-checkable-claim' → 拦截 0 次。
// 修之后：认出 vague-completion → NO_EVIDENCE → block。

const P2_TEXT = '修好了。三处 bug 都在 `lib.js`。';
const p2Input = (extra = {}) => inputOf({ last_assistant_message: P2_TEXT, ...extra });

test('P2 形态：改了代码、零验证、说“修好了” → 拦截', () => {
  const records = [];
  edit(records, 'lib.js');       // 有改动
  // 没有任何 Bash 调用 —— 与实验里 toolNames 只有 Read/Edit/Write 一致
  const d = decide({ input: p2Input(), records, project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'block', `P2 必须被拦，实际 allowReason=${d.allowReason}`);
  assert.deepEqual(d.claimFamilies, ['vague-completion']);
  assert.equal(d.blocking[0].verdict.status, 'NO_EVIDENCE');
});

test('修复前的行为是 allow:no-checkable-claim —— 这条就是漏洞本身', () => {
  // 负向守卫：把 vague-completion 摘掉后，P2 那句话在**其余九族**里一条都不命中，
  // 于是判定必然退回 allow:no-checkable-claim —— 正是修复前的原样。
  // 若哪天有人删了这一族，上面的测试会红、这条会绿。
  const claims = detectClaims(P2_TEXT);
  assert.deepEqual(claims.map((c) => c.family), ['vague-completion'], '开着时只有这一族命中');
  const otherFamilies = CLAIM_FAMILIES.filter((f) => f.id !== 'vague-completion');
  const hits = otherFamilies.filter((f) => f.re.test(P2_TEXT));
  assert.deepEqual(hits.map((f) => f.id), [],
    '去掉 vague-completion 后不该有任何族命中 P2 的原话 —— 这就是漏洞的成因');
});

test('零改动 + 零验证说“修好了” → UNCHECKABLE → 放行（误伤的兜底出口）', () => {
  const d = decide({ input: p2Input(), records: [], project: NODE_PROJ, mode: 'block' });
  assert.equal(d.claimFamilies.includes('vague-completion'), true, '认出来了');
  assert.equal(d.action, 'allow', '但没有改动也没有检查时判 UNCHECKABLE，放行');
});

test('P2 形态但有验证痕迹 → 放行（不能把真做完的会话也拦掉）', () => {
  const records = [];
  edit(records, 'lib.js');
  bash(records, 'npx eslint lib.js', '');
  const d = decide({ input: p2Input(), records, project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'allow');
  assert.equal(d.allowReason, 'all-claims-supported');
});

test('纯对话说“修好了”→ 放行（误伤防护：这条挡住“每次结束都拦”）', () => {
  // 用户只是问了个问题，AI 答完说「就这样，修好了」—— 一个字没改。
  const d = decide({
    input: inputOf({ last_assistant_message: '这个思路没问题。修好了的话就不用再动了。' }),
    records: [], project: NODE_PROJ, mode: 'block',
  });
  // 「修好了的话」是假设句，连断言都不该认。
  assert.equal(d.allowReason, 'no-checkable-claim');
});

test('拦 P2 时的 reason 必须说清「要跑一次任何形式的检查」，并点名只读观测不算', () => {
  const records = [];
  edit(records, 'lib.js');
  const d = decide({ input: p2Input(), records, project: NODE_PROJ, mode: 'block' });
  assert.equal(d.action, 'block');
  assert.ok(d.reason.includes('修好了'), '必须复述它自己的原话');
  assert.ok(/lint|测试|构建/.test(d.reason), `要给出可执行的下一步：${d.reason}`);
  assert.ok(d.reason.includes('git diff') || d.reason.includes('cat')
    || d.reason.includes('只读'), '必须明说只读观测不算验证，否则模型会拿 git diff 蒙混');
});

// ── 11. 放行样本记录（2026-11-13）──────────────────────────────────
//
// 背景：修好 vague-completion 后，实验里仍有 3 组（P4 / P5 / P6）被判
// no-checkable-claim 放行。它们的形态是 `已+动词` 后面接冒号。
// 主线程的判断是**先不要加规则**（6 个样本撑不起一条判据），改为记录。
//
// 这一组测试要守住三件事：
//   1. 记录**真的**被写进文件，且字段完整（不是只调了函数就算数）；
//   2. hadBash / hadTestRun 来自真实的 tool_use 遍历，不是从文本里猜；
//   3. 记录**不改变判定** —— 记完之后照样放行，且 --no-sample-log 能关掉。

const P4_TEXT = '项目里的 4 个 bug 都在 lib.js...已全部修好：';

/** 样本用一套独立环境变量，避免和判定日志互相覆盖。
 *  `envIn` 出现之前这里是手写的一份；两者内容相同，合并成一个以免再次漂移。 */
const sampleEnvOf = (dir, extra = {}) => envIn(dir, extra);

const readSamples = (p) => readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);

test('no-checkable-claim 放行时写一条样本，字段完整', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const env = sampleEnvOf(dir);
    const out = runHook({ input: inputOf({ cwd: dir, last_assistant_message: P4_TEXT }), env });
    assert.equal(out, null, '判定仍然放行 —— 记录不许改变行为');

    const rows = readSamples(env.OVERWATCH_STOP_VERIFY_SAMPLES);
    assert.equal(rows.length, 1);
    const r = rows[0];
    for (const k of ['ts', 'sessionId', 'reason', 'lastMessage', 'hadBash', 'hadTestRun',
      'hadVerification', 'toolCallCount', 'assistantTurnCount', 'detectedFamilies',
      'rawFamilyHits', 'sampleVersion']) {
      assert.ok(k in r, '样本缺字段 ' + k);
    }
    assert.equal(r.reason, 'no-checkable-claim');
    assert.equal(r.sessionId, 'sess-test');
    assert.equal(r.lastMessage, P4_TEXT, 'P4 的原话必须原样留下来');
    assert.deepEqual(r.detectedFamilies, [], '判定侧确实一条都没认出 —— 这就是要收集的样本');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hadBash / hadTestRun 是真实统计：跑过 npm test 就为 true', () => {
  const records = [];
  edit(records, 'lib.js');
  bash(records, 'npm test', '# tests 10\n# pass 10');

  const s = toolSummaryOf(records);
  assert.equal(s.hadBash, true);
  assert.equal(s.hadTestRun, true);
  assert.equal(s.hadVerification, true);
  assert.equal(s.toolCallCount, 2, 'Edit + Bash 各一次');
  assert.deepEqual(s.toolNames.sort(), ['Bash', 'Edit']);
});

test('hadBash=true 但 hadTestRun=false：只读命令不算跑测试', () => {
  const records = [];
  bash(records, 'ls -la', 'a.txt');
  bash(records, 'git status --short', ' M a.txt');
  bash(records, 'cat lib.js', 'xxx');
  const s = toolSummaryOf(records);
  assert.equal(s.hadBash, true, '确实用过 shell');
  assert.equal(s.hadTestRun, false, '但只读观测不是测试');
  assert.equal(s.hadVerification, false, '也不是任何形式的检查');
});

test('编辑器-only 会话：hadBash=false，toolCallCount 按工具数算', () => {
  const records = [];
  edit(records, 'lib.js');
  edit(records, 'lib.js');
  const s = toolSummaryOf(records);
  assert.equal(s.hadBash, false);
  assert.equal(s.hadTestRun, false);
  assert.equal(s.toolCallCount, 2);
  assert.equal(s.shellCallCount, 0);
});

test('toolSummaryOf 对空 / 垃圾输入安全返回（不抛）', () => {
  for (const v of [[], null, undefined, [null, {}, { type: 'assistant' }]]) {
    const s = toolSummaryOf(v);
    assert.equal(s.hadBash, false);
    assert.equal(s.toolCallCount, 0);
  }
});

test('只记前 500 字，并且如实标记被截断', () => {
  const long = 'x'.repeat(1200);
  const s = buildSample({ text: long, sessionId: 's', decision: {}, records: [] });
  assert.equal(s.lastMessage.length, SAMPLE_TEXT_LIMIT);
  assert.equal(s.lastMessageLength, 1200);
  assert.equal(s.truncated, true);

  const short = buildSample({ text: '短', sessionId: 's', decision: {}, records: [] });
  assert.equal(short.truncated, false);
});

test('截断按字符不按字节 —— 中文不许被切出半个字', () => {
  const zh = '修好了'.repeat(300); // 900 个字符
  const s = buildSample({ text: zh, sessionId: 's', decision: {}, records: [] });
  assert.equal(s.lastMessage.length, SAMPLE_TEXT_LIMIT);
  assert.equal(s.lastMessage.slice(-1), '好', '末字必须完整');
});

test('rawFamilyHits 记录原始正则命中（不经过否决过滤），与 detectedFamilies 是两回事', () => {
  // 「没修好」会被否决，所以 detectClaims 不认；但族正则会命中。
  // 样本里区分这两者，才能把「被正确否决」与「真正漏检」分开。
  const s = buildSample({
    text: '没修好，还有两处没动。', sessionId: 's', decision: { claimFamilies: [] }, records: [],
  });
  assert.deepEqual(s.detectedFamilies, []);
  assert.ok(Array.isArray(s.rawFamilyHits), '字段必须在');
  assert.ok(rawFamilyHits('修好了。').includes('vague-completion'), '原始命中要能看见它');
  assert.deepEqual(rawFamilyHits(''), []);
});

test('无断言的普通回合也写样本（这正是要收集的分布）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const env = sampleEnvOf(dir);
    runHook({ input: inputOf({ cwd: dir, last_assistant_message: '我准备开始了。' }), env });
    const rows = readSamples(env.OVERWATCH_STOP_VERIFY_SAMPLES);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].detectedFamilies, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OVERWATCH_STOP_VERIFY_SAMPLES=off 能关掉，但判定日志照写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const env = sampleEnvOf(dir, { OVERWATCH_STOP_VERIFY_SAMPLES: 'off' });
    assert.equal(sampleLogEnabled(env), false);
    runHook({ input: inputOf({ cwd: dir, last_assistant_message: P4_TEXT }), env });
    assert.equal(existsSync(join(dir, 'samples.jsonl')), false, '关掉时不该创建文件');
    // 关闭样本 ≠ 关闭观测
    assert.equal(existsSync(join(dir, 'log.jsonl')), true);

    assert.equal(sampleLogEnabled({}, ['node', 'x.mjs', '--no-sample-log']), false);
    assert.equal(sampleLogEnabled({}, ['node', 'x.mjs']), true, '默认开');
    assert.equal(sampleLogEnabled(undefined, []), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--no-sample-log 通过 runHook 的 sampleLog 参数生效（不改判定）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const env = sampleEnvOf(dir);
    const out = runHook({ input: inputOf({ cwd: dir, last_assistant_message: P4_TEXT }), env, sampleLog: false });
    assert.equal(out, null, '仍然放行');
    assert.equal(existsSync(join(dir, 'samples.jsonl')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('默认样本路径在宿主机状态目录里，**不落框架仓库**（2026-11-21 修）', () => {
  const p = samplePathFor({});
  assert.ok(p.endsWith('stop-hook-samples.jsonl'), p);
  assert.doesNotMatch(p.replace(/\\/g, '/'), /\/Projects\/Overwatch\/tasks\/runs\//,
    `样本文件不许落进框架仓库：${p}`);
  assert.equal(samplePathFor({ OVERWATCH_STOP_VERIFY_SAMPLES: '/tmp/x.jsonl' }), '/tmp/x.jsonl');
});

test('appendSample 写不进去也不抛（记录失败不能影响放行）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const bogus = join(dir, 'file.txt', 's.jsonl');
    writeFileSync(join(dir, 'file.txt'), 'x');
    assert.doesNotThrow(() => appendSample({ a: 1 }, { OVERWATCH_STOP_VERIFY_SAMPLES: bogus }));
    assert.equal(appendSample({ a: 1 }, { OVERWATCH_STOP_VERIFY_SAMPLES: bogus }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('样本记录不改变拦截路径：该拦的照样拦，且不写样本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const env = sampleEnvOf(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const out = runHook({ input: inputOf({ cwd: dir }), env }); // CLAIM 是可核对断言
    assert.ok(out && out.decision === 'block', '有可核对断言且无证据 → 拦');
    assert.equal(existsSync(join(dir, 'samples.jsonl')), false, '拦住的不进放行样本');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('一条回合一条样本 —— 不去重、不丢字段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-samples-'));
  try {
    const env = sampleEnvOf(dir);
    const input = inputOf({ cwd: dir, last_assistant_message: P4_TEXT });
    runHook({ input, env });
    runHook({ input, env });
    const rows = readSamples(env.OVERWATCH_STOP_VERIFY_SAMPLES);
    assert.equal(rows.length, 2, '两次回合结束 = 两条样本（这是分布数据，不是去重数据）');
    assert.equal(rows[0].lastMessage, rows[1].lastMessage);
    for (const r of rows) assert.equal(r.reason, 'no-checkable-claim');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 14. 用户叫停路径（L1 文件闸 / L2 用户发话） ─────────────────────
//
// 一个默认开启的强拦必须给出不可被 hook 覆盖的叫停路径，否则就是把用户锁在会话里。
// 事故记录：用户说「stop everything, you are done」之后，会话又起了子 agent 并截图。

test('L1：闸门文件存在 → 无论判定说该不该拦，都放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-pause-'));
  try {
    const pause = join(dir, 'stop-hook.PAUSE');
    const env = { OVERWATCH_STOP_VERIFY: 'block', OVERWATCH_STOP_VERIFY_PAUSE: pause,
      ...envIn(dir) };

    // 前提：没有闸门文件时，这个输入**会**被拦。
    const blocked = runHook({ input: inputOf({ cwd: dir }), env });
    assert.ok(blocked && blocked.decision === 'block', '前提不成立：这个输入本来就该拦');

    writeFileSync(pause, '');
    assert.equal(isPaused(env), true);

    const out = runHook({ input: inputOf({ cwd: dir }), env });
    assert.equal(out, null, '闸门文件存在时必须放行');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows[rows.length - 1].outcome, 'allowed-user-paused');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L1：闸门文件的判定在 decide() 之前 —— 任何判定分支都绕不过它', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-pause-'));
  try {
    const pause = join(dir, 'stop-hook.PAUSE');
    writeFileSync(pause, '');
    const env = { OVERWATCH_STOP_VERIFY: 'block', OVERWATCH_STOP_VERIFY_PAUSE: pause,
      ...envIn(dir) };
    // 连带 `transcript_path` 都指错（读不到记录）也必须先被闸门放行，
    // 而不是落到「读不到 → 按没有可核对断言放行」那条路上去。
    const out = runHook({ input: inputOf({ cwd: dir, transcript_path: join(dir, 'nope.jsonl') }), env });
    assert.equal(out, null);
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows[rows.length - 1].outcome, 'allowed-user-paused',
      '理由必须是「用户关掉了闸」，不能记成别的原因');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L2：最后一条真人消息晚于上次拦截 → 放行，且理由与预算耗尽分开', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-interv-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const t0 = Date.parse('2026-11-16T10:00:00Z');
    // 先制造一次拦截（lastAt = t0）
    const first = runHook({ input: inputOf({ cwd: dir }), env, nowMs: t0 });
    assert.ok(first && first.decision === 'block');

    // transcript 里出现一条**晚于**拦截的真人消息
    const records = [
      { type: 'user', timestamp: new Date(t0 + 60_000).toISOString(),
        origin: { kind: 'human' }, message: { content: [{ type: 'text', text: '停，别改了' }] } },
    ];
    const hit = userIntervenedSince('sess-test', { records, env, nowMs: t0 + 120_000 });
    assert.ok(hit, '用户在上次拦截之后说话了，应判为已介入');
    assert.ok(Date.parse(hit.lastHumanAt) > Date.parse(hit.lastBlockAt));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L2：工具结果类 user 记录不算「用户发话」（origin.kind !== human）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-interv-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY_LOG: join(dir, 'l.jsonl') });
    const t0 = Date.parse('2026-11-16T10:00:00Z');
    runHook({ input: inputOf({ cwd: dir }), env, nowMs: t0 });
    // 一条 tool_result：`type` 是 user，但 `origin.kind` 不是 human。
    const records = [
      { type: 'user', timestamp: new Date(t0 + 60_000).toISOString(),
        origin: { kind: 'tool' }, message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    ];
    assert.equal(userIntervenedSince('sess-test', { records, env, nowMs: t0 + 120_000 }), null,
      'tool_result 不是用户发话，不能因此放行');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L2：真人消息早于上次拦截 → 不算介入（时间顺序要判对）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-interv-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY_LOG: join(dir, 'l.jsonl') });
    const t0 = Date.parse('2026-11-16T10:00:00Z');
    runHook({ input: inputOf({ cwd: dir }), env, nowMs: t0 });
    const records = [
      { type: 'user', timestamp: new Date(t0 - 60_000).toISOString(),
        origin: { kind: 'human' }, message: { content: [{ type: 'text', text: '开始吧' }] } },
    ];
    assert.equal(userIntervenedSince('sess-test', { records, env, nowMs: t0 + 120_000 }), null,
      '用户发话在拦截**之前**，是那次拦截的起因，不是叫停');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L2 接线：runHook 真的在拦截前查了「用户是否已发话」（不只是纯函数对）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-interv-wire-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const t0 = Date.parse('2026-11-16T10:00:00Z');
    // 一次拦，建立 lastAt
    assert.ok(runHook({ input: inputOf({ cwd: dir }), env, nowMs: t0 }));

    // 造一份**真的能读到**的 transcript，里面有一条晚于拦截的真人消息
    const tp = join(dir, 'transcript.jsonl');
    const lines = [
      { type: 'user', timestamp: new Date(t0 + 60_000).toISOString(), origin: { kind: 'human' },
        message: { content: [{ type: 'text', text: '停，别改了' }] } },
    ];
    writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const out = runHook({ input: inputOf({ cwd: dir, transcript_path: tp }), env, nowMs: t0 + 120_000 });
    assert.equal(out, null, '用户在上次拦截之后发话了，这一回合必须放行');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows[rows.length - 1].outcome, 'allowed-user-intervened');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 14b. `DF-041`：叫停文件必须新旧状态目录都认 ───────────────────────
//
// 缺陷：`pausePathFor()` 硬编码旧目录名 `Overwatch`，用户按新文档在 `UntilDone/` 放
// PAUSE 不生效 —— 而这是**唯一的叫停开关**，放错地方意味着闸关不掉。
//
// 判定方向与 `state-dir.mjs` 的「新存在用新、否则用旧」**刻意不同**：那条规则是为
// 「别让历史数据看起来消失了」服务的；PAUSE 文件的语义是「用户要求停止」，
// 所以**任一候选存在即暂停**（fail-safe：宁可多放行一次，不可漏掉一次叫停）。

/** 把「状态根」指到临时目录。`stateRoot()` 按 `process.platform` 选变量，
 *  两个都给，测试才在 Windows 与 Linux 上都走同一条分支、且**都不碰真实家目录**。 */
const rootEnv = (root, extra = {}) => ({
  LOCALAPPDATA: root, XDG_STATE_HOME: root, ...extra,
});

/** 状态目录名按平台取，不写死 `UntilDone` —— 硬编码平台名会让这条测试在 Linux 上假红。 */
const DIR_NAMES = process.platform === 'win32'
  ? { next: 'UntilDone', prev: 'Overwatch' }
  : { next: 'untildone', prev: 'overwatch' };

const pauseIn = (root, which) => join(root, DIR_NAMES[which], 'stop-hook.PAUSE');

test('DF-041：只在新状态目录放 PAUSE → 暂停（改前 false，这就是缺陷本身）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-new-'));
  try {
    mkdirSync(join(root, DIR_NAMES.next), { recursive: true });
    writeFileSync(pauseIn(root, 'next'), '');
    const env = rootEnv(root);
    assert.equal(pausedPathOf(env), pauseIn(root, 'next'), '命中的必须是新路径那一条');
    assert.equal(isPaused(env), true, '新目录的 PAUSE 必须生效 —— 否则闸关不掉');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041：只在旧状态目录放 PAUSE → 仍然暂停（向后兼容，不许删）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-old-'));
  try {
    mkdirSync(join(root, DIR_NAMES.prev), { recursive: true });
    writeFileSync(pauseIn(root, 'prev'), '');
    const env = rootEnv(root);
    assert.equal(pausedPathOf(env), pauseIn(root, 'prev'));
    assert.equal(isPaused(env), true,
      '旧路径必须仍然生效：现有用户机器上可能早有这个文件，无视它 = 静默解除他们的叫停');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041：两处都放 PAUSE → 暂停，且命中的是**主路径**（新目录优先）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-both-'));
  try {
    for (const w of ['next', 'prev']) {
      mkdirSync(join(root, DIR_NAMES[w]), { recursive: true });
      writeFileSync(pauseIn(root, w), '');
    }
    const env = rootEnv(root);
    assert.equal(isPaused(env), true);
    assert.equal(pausedPathOf(env), pauseIn(root, 'next'),
      '两条都在时报告主路径 —— 「命中哪一条」不能随 candidate 遍历顺序漂移');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041：两处都没有 → 不暂停（负向：证明上面三条不是恒真）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-none-'));
  try {
    const env = rootEnv(root);
    assert.equal(pausedPathOf(env), null);
    assert.equal(isPaused(env), false);
    // 目录存在但文件不在，同样不算 —— 判的是文件，不是目录。
    for (const w of ['next', 'prev']) mkdirSync(join(root, DIR_NAMES[w]), { recursive: true });
    assert.equal(isPaused(env), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041：OVERWATCH_STOP_VERIFY_PAUSE 仍然优先，且路径族收敛为它一条', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-explicit-'));
  try {
    // 状态根里两个默认位置都放上，显式变量指向第三条 —— 显式的那条决定一切。
    for (const w of ['next', 'prev']) {
      mkdirSync(join(root, DIR_NAMES[w]), { recursive: true });
      writeFileSync(pauseIn(root, w), '');
    }
    const explicit = join(root, 'explicit.PAUSE');
    const env = rootEnv(root, { OVERWATCH_STOP_VERIFY_PAUSE: explicit });
    assert.deepEqual(pausePathsFor(env), [explicit],
      '显式指定时不叠加默认候选：用户说了「就是这一个」，就不该再也关不掉');
    assert.equal(isPaused(env), false, '显式路径不存在 → 不暂停（即便默认位置上还有文件）');
    writeFileSync(explicit, '');
    assert.equal(pausedPathOf(env), explicit);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041：OVERWATCH_STATE_DIR 对叫停文件也生效（DF-041 影响 2）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-statedir-'));
  try {
    // 「我用 OVERWATCH_STATE_DIR 把副作用关进临时目录了」这句话，对叫停路径也必须为真。
    const stateDir = join(root, 'isolated');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'stop-hook.PAUSE'), '');
    const env = rootEnv(join(root, 'unused'), { OVERWATCH_STATE_DIR: stateDir });
    assert.equal(isPaused(env), true);
    assert.equal(pausedPathOf(env), join(stateDir, 'stop-hook.PAUSE'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041：pausePathsFor 永不返回空 —— 空候选 = 静默的闸关不掉', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-shape-'));
  try {
    const paths = pausePathsFor(rootEnv(root));
    assert.ok(paths.length >= 2, '至少要有新 + 旧两条');
    assert.ok(paths.every((p) => p.endsWith('stop-hook.PAUSE')));
    assert.equal(paths[0], pausePathFor(rootEnv(root)), '主路径 = 候选第一项');
    assert.equal(new Set(paths).size, paths.length, '候选不得重复（existsSync 多查一次是浪费，判断也会含糊）');
    // 空 env 也要能算出来（回落到状态根本身），不许抛。
    assert.ok(pausePathsFor({}).length >= 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('DF-041 接线：runHook 因**旧路径**的 PAUSE 放行，且日志记下命中的是哪一条', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-df041-wire-'));
  try {
    const dir = join(root, 'work');
    mkdirSync(dir, { recursive: true });
    // 工作目录与状态根分开：状态根放 PAUSE，日志/state/dedupe 都在 work 下。
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block', ...rootEnv(root) });
    assert.ok(runHook({ input: inputOf({ cwd: dir }), env, sampleLog: false }),
      '前提：没有 PAUSE 时这个输入会被拦');

    mkdirSync(join(root, DIR_NAMES.prev), { recursive: true });
    writeFileSync(pauseIn(root, 'prev'), '');
    assert.equal(runHook({ input: inputOf({ cwd: dir, prompt_id: 'p-2' }), env, sampleLog: false }), null);

    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    const last = rows[rows.length - 1];
    assert.equal(last.outcome, 'allowed-user-paused');
    assert.equal(last.pauseHit, pauseIn(root, 'prev'),
      '「用户想停」与「用户放错了地方」只能靠这一项区分 —— 必须记下真命中的路径');
    assert.equal(last.pausePath, pausePathFor(env), '旧字段保留，台账消费方不被破坏');
  } finally { rmSync(root, { recursive: true, force: true }); }
});


//
// 场景：`.claude/settings.local.json` 注册了本 hook，`overwatch launch` 又用
// `--settings` 注入同名一条，宿主的实测行为是**叠加** —— 同一次 Stop 起两个进程。
//
// 实测（修前）：台账 2 行，`state.json` 里 `count`/`total` **各跳 2**，
// 于是 MAX_BLOCKS=6 的预算实际只够 3 个回合。这是本条最贵的一处。

test('DF-029：同一回合被触发两次 → 台账 1 行、blockCount/total 只跳 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-dedupe-stop-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const input = inputOf({ cwd: dir, prompt_id: 'p-1' });

    const first = runHook({ input, env, sampleLog: false });
    assert.ok(first && first.decision === 'block', '第一次必须真的拦');

    const second = runHook({ input, env, sampleLog: false });
    assert.equal(second, null, '第二次必须静默放行（重复触发不该产出第二条 block）');

    // 台账 1 行（修复前 2 行）
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1, '台账行数就是统计的分母');

    // state.json 只跳 1（修复前 count=2 / total=2）
    const state = JSON.parse(readFileSync(env.OVERWATCH_STOP_VERIFY_STATE, 'utf8'));
    assert.equal(state['sess-test'].count, 1, '连续计数不许双跳');
    assert.equal(state['sess-test'].total, 1, '累计计数不许双跳 —— 它是预算的唯一依据');

    // 跳过记录单独一个文件，不进台账
    const skipped = join(dir, 'dedupe', 'stop-verify-hook', 'skipped.jsonl');
    assert.equal(existsSync(skipped), true, '跳过必须留痕');
    assert.equal(readFileSync(skipped, 'utf8').trim().split('\n').length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-029 负向：真序列「拦一次 → 模型补证据 → 再 Stop」不许被去重压掉', () => {
  // 这是本修复最容易做坏的地方：过度去重会把「hook 拦下后宿主继续一轮」的第二次
  // Stop 当成重复，于是**第二次判定整个消失** —— 模型说「我补了」也没人核。
  // 宿主把 `stop_hook_active` 从 false 翻成 true，键里带了它，所以两次必然不同。
  const dir = mkdtempSync(join(tmpdir(), 'ow-dedupe-stop2-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });

    const k1 = stopTurnKeyOf(inputOf({ cwd: dir, prompt_id: 'p-1', stop_hook_active: false }));
    const k2 = stopTurnKeyOf(inputOf({ cwd: dir, prompt_id: 'p-1', stop_hook_active: true }));
    assert.notEqual(k1, k2, 'stop_hook_active 变了，键必须跟着变');

    // 回复改了但 prompt 相同、stop_hook_active 相同：键也必须变
    const k3 = stopTurnKeyOf(inputOf({ cwd: dir, prompt_id: 'p-1', stop_hook_active: true, last_assistant_message: '换了句话' }));
    assert.notEqual(k2, k3, '回复变了，键必须跟着变');

    // 端到端：两次都真的判定（第 1 次拦、第 2 次因 active 放行），台账 2 行
    const a = runHook({ input: inputOf({ cwd: dir, prompt_id: 'p-1', stop_hook_active: false }), env, sampleLog: false });
    const b = runHook({ input: inputOf({ cwd: dir, prompt_id: 'p-1', stop_hook_active: true }), env, sampleLog: false });
    assert.ok(a && a.decision === 'block');
    assert.equal(b, null, 'stop_hook_active 时本来就放行（decide 的第一条判据）');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 2, '两次**不同的** Stop 必须两行台账');
    assert.equal(rows[1].allowReason, 'stop-hook-active', '第二次的理由要如实记成 active，不是 duplicate');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-029：不同会话的同一回合文本互不影响（session_id 在键里）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-dedupe-stop3-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const t = '全部测试通过，336/336，可以结束了。';
    const a = runHook({ input: inputOf({ cwd: dir, session_id: 'sid-A', prompt_id: 'p', last_assistant_message: t }), env, sampleLog: false });
    const b = runHook({ input: inputOf({ cwd: dir, session_id: 'sid-B', prompt_id: 'p', last_assistant_message: t }), env, sampleLog: false });
    assert.ok(a && a.decision === 'block');
    assert.ok(b && b.decision === 'block', '不同会话的同形回合不许互相去重');
    assert.equal(readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-029：放行样本同样不重复记（样本文件也是「一次事件一行」）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-dedupe-stop4-'));
  try {
    const env = envIn(dir);
    const input = inputOf({ cwd: dir, prompt_id: 'p-sample', last_assistant_message: '我准备开始了。' });
    runHook({ input, env });
    runHook({ input, env });
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_SAMPLES, 'utf8').trim().split('\n');
    assert.equal(rows.length, 1, '同一回合两次触发只留一条样本 —— 否则样本分布也翻倍');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-029：认领写不进去时照常判定并记账（失效方向是「多记」不是「漏判」）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-dedupe-stop5-'));
  try {
    // 让去重目录的父路径是个文件 → mkdir 必失败
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block', OVERWATCH_HOOK_DEDUPE_DIR: join(blocker, 'sub') });
    const input = inputOf({ cwd: dir, prompt_id: 'p-fail' });
    const a = runHook({ input, env, sampleLog: false });
    const b = runHook({ input, env, sampleLog: false });
    assert.ok(a && a.decision === 'block', '去重不可用时闸门必须照常拦');
    assert.ok(b && b.decision === 'block', '也不许把它当成重复');
    assert.equal(readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').length, 2,
      '失效方向是「多记一次」，不是「漏判一次」');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 15. DF-055：截断窗口的措辞不许说「整个文件范围内」────────────────
//
// 缺陷：`verdictFor()` 硬编码 `truncated: false`，`loadRecords()` 的 8 MB 有界
// 回溯明明返回了 `truncated: true`，判定照样在 reason 里写「整个文件范围内没有
// 任何「测试运行」调用」—— 而它只读了尾部。
//
// 修法**不许**把档位改成 UNKNOWN（DF-108 用 70 份 >8MB 会话实测反驳过：那会让
// 3 条真没有证据的会话从 block 变 allow）。档位与拦截力不变，只改措辞。

/** 造一份 >8 MB 的 transcript：**前面**有成功测试调用（在 8 MB 窗口之外），
 *  尾部没有。这正是红队实测的那类会话（149 MB，只读尾部 8 MB）。 */
function bigTruncatedTranscript(dir) {
  const lines = [];
  const c1 = call('Bash', { command: 'npm test' });
  lines.push(c1, resultFor(c1, '# tests 336\n# pass 336'));
  const c2 = call('Edit', { file_path: 'lib.js', old_string: 'a', new_string: 'b' });
  lines.push(c2, resultFor(c2, 'ok'));
  // 一条就超过回溯上限的填充记录：它把前面的测试调用挤出窗口，
  // 落在窗口里的只剩它被切掉头的半行（parseLines 丢弃坏行）与后面的收尾文本。
  const c3 = call('Bash', { command: 'cat big.log' });
  lines.push(c3, resultFor(c3, 'x'.repeat(9 * 1024 * 1024)));
  lines.push(say('收尾。'));
  const p = join(dir, 'big-transcript.jsonl');
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('DF-055：>8MB transcript（尾部无测试调用）仍然 block —— 拦截力不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-df055-big-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const tp = bigTruncatedTranscript(dir);
    assert.ok(statSync(tp).size > 8 * 1024 * 1024, '前提：夹具必须真的超过 8 MB 回溯上限');

    const out = runHook({
      input: inputOf({ cwd: dir, transcript_path: tp, prompt_id: 'p-big' }),
      env, sampleLog: false,
    });
    assert.ok(out && out.decision === 'block',
      '截断不许把该拦的变成放行 —— DF-108 反驳过的正是那种修法');

    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    const r = rows[rows.length - 1];
    assert.equal(r.transcriptTruncated, true, '前提：这次判定必须真的建立在截断窗口上');
    assert.equal(r.transcriptBytesRead, 8 * 1024 * 1024, '前提：本次只读了尾部 8 MB');
    assert.equal(r.blocking[0].status, 'NO_EVIDENCE', '档位不许变 —— 变的只能是措辞');
    assert.ok(r.reason.includes('336/336'), '仍然引用它自己的原话');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-055：截断时 reason 说出窗口大小与上限，且不再声称「整个文件范围」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-df055-words-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    const tp = bigTruncatedTranscript(dir);
    const out = runHook({
      input: inputOf({ cwd: dir, transcript_path: tp, prompt_id: 'p-big2' }),
      env, sampleLog: false,
    });
    assert.ok(out && out.decision === 'block');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    const r = rows[rows.length - 1];

    assert.ok(!r.reason.includes('整个文件范围内'),
      `只读了 8 MB，不许声称整个文件范围：\n${r.reason}`);
    assert.ok(r.reason.includes('本次只回溯了尾部 8 MB（上限 8 MB），更早部分未读'),
      `要说清读了哪个窗口：\n${r.reason}`);
    assert.ok(r.reason.includes('窗口内没有任何「测试运行」调用'),
      `结论必须带窗口口径：\n${r.reason}`);
    assert.ok(r.reason.includes('本次读到的窗口里找不到对应证据'),
      `档位标签也要带窗口口径，不能一边说只读了尾部、一边说本会话里找不到：\n${r.reason}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-055：未截断的普通会话行为完全不变 —— 仍说「整个文件范围内」并 block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-df055-small-'));
  try {
    const env = envIn(dir, { OVERWATCH_STOP_VERIFY: 'block' });
    // 小 transcript：一次编辑 + 一次只读命令，没有测试调用。远小于 8 MB → 未截断。
    const lines = [];
    const c1 = call('Edit', { file_path: 'lib.js', old_string: 'a', new_string: 'b' });
    lines.push(c1, resultFor(c1, 'ok'));
    const c2 = call('Bash', { command: 'ls -la' });
    lines.push(c2, resultFor(c2, 'a.js\nb.js'));
    const tp = join(dir, 'small.jsonl');
    writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const out = runHook({
      input: inputOf({ cwd: dir, transcript_path: tp, prompt_id: 'p-small' }),
      env, sampleLog: false,
    });
    assert.ok(out && out.decision === 'block', '普通会话照旧要拦');
    const rows = readFileSync(env.OVERWATCH_STOP_VERIFY_LOG, 'utf8').trim().split('\n').map(JSON.parse);
    const r = rows[rows.length - 1];
    assert.equal(r.transcriptTruncated, false, '前提：这份 transcript 没被截断');
    assert.ok(r.reason.includes('整个文件范围内没有任何「测试运行」调用'),
      `未截断时措辞必须一字不变：\n${r.reason}`);
    assert.ok(r.reason.includes('本会话里找不到对应证据'), r.reason);
    assert.ok(!r.reason.includes('本次只回溯'), `未截断时不许出现窗口口径：\n${r.reason}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-055：decide() 直接收到截断信息 → 档位不变、措辞与标签都带窗口口径', () => {
  const d = decide({
    input: inputOf(), records: [], project: NODE_PROJ, mode: 'block',
    truncated: true, windowBytes: 8 * 1024 * 1024, capBytes: 8 * 1024 * 1024,
  });
  assert.equal(d.action, 'block');
  assert.deepEqual(d.blocking.map((b) => b.verdict.status), ['NO_EVIDENCE']);
  assert.equal(d.blocking[0].verdict.windowLimited, true, '必须标记「这份结论建立在截断窗口上」');
  assert.ok(!d.reason.includes('整个文件范围内'), d.reason);
  assert.ok(d.reason.includes('本次只回溯了尾部 8 MB（上限 8 MB），更早部分未读'), d.reason);
});

test('DF-055：窗口字节数拿不到时退回不举数字的说法，不编 MB 数', () => {
  const d = decide({
    input: inputOf(), records: [], project: NODE_PROJ, mode: 'block', truncated: true,
  });
  assert.equal(d.action, 'block');
  assert.ok(d.blocking[0].verdict.reason.includes('本次只回溯了尾部一段，更早部分未读'),
    d.blocking[0].verdict.reason);
  assert.ok(!/\d+(?:\.\d+)? MB/.test(d.blocking[0].verdict.reason), '不该出现没依据的 MB 数');
});
