// checkClaimedNumbers 论据数字对账的回归测试（DF-109 最小版）。
//
// ## 守的是什么
//
// README / 台账里当**论据**用的数字（「共 N 条 finding」「+ N 个测试文件」）曾
// 没有任何机制核它 —— DF-109 记了同一形态重复四次，每一次都是事后人工发现。
// 机制本体（`scanClaimedNumbers`）：声明（`CLAIMS`）→ 取数（`stopHookStats` /
// `findingsStats` / `countFiles`）→ 比对；三种结果三种处置：
//
//   · 数字对不上 → `failures` → 门**红**；
//   · 数据源不在盘上（干净 clone 没有 gitignore 掉的运行台账）→ `unavailable`
//     → 门打「本轮判不了」，**不计入通过**；
//   · 声明在文件里匹配不到（措辞改了）→ `misses` → 提示。
//     「判不了」不等于「没有」；「没匹配到」也不能静默。
//
// ## 为什么用临时夹具目录、不读真实 README
//
// 真实 README 的数字随每轮工作流漂（本轮就漂了 findings / scripts / testFiles
// 三组）。拿它当输入的测试要么 flaky、要么把当前漂移固化成预期。所以除端到端
// 那条外，每个用例在临时目录里造**最小**输入：一份只含被测声明那几句话的
// README + 一份两三条目的小台账。`CLAIMS` 是本仓的声明清单（模块级数据，不随
// 夹具变），夹具只提供「让它能算」的数据源。
//
// 断言一律**按声明 id** 定位，不做「零 failures」的全局断言：一份没造全
// 全部声明的夹具里，别的声明落进 misses（提示，不是红）是它的正常分支。

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CLAIMS, scanClaimedNumbers, findingsStats, stopHookStats, countFiles,
} from './check-claimed-numbers.mjs';
import { CHECK_NAMES } from './check-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** gateChecks 量的真实值。经由被测模块的同一取数路径，不在测试里手数。 */
const gateChecksCount = () => CHECK_NAMES.length;

/** 最小夹具项目：README 一句 finding 声明 + 台账 2 条（1 fixed + 1 open 带状态行）。
 *  `tasks/runs/stop-hook/` 刻意**不建** —— stop-hook 声明走 unavailable 路径，
 *  那本身就是要覆盖的用例 (c)。 */
function makeFixture({ readmeFinding = '共 **2** 条 finding' } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'ow-claimed-'));
  writeFileSync(join(d, 'README.md'), [
    '# demo',
    '',
    `${readmeFinding}。其中 1 条 \`[fixed\``,
    '',
  ].join('\n'));
  mkdirSync(join(d, 'tasks'), { recursive: true });
  writeFileSync(join(d, 'tasks', 'dev-findings.md'), [
    '### DF-001 [fixed] 修完的',
    '',
    '- 证据：有。',
    '',
    '### DF-002 [open] 欠着的',
    '',
    '- 证据：有。',
    '- **状态**：open',
    '',
  ].join('\n'));
  return d;
}

const byId = (r, id) => ({
  failure: r.failures.find((f) => f.id === id),
  unavailable: r.unavailable.find((u) => u.id === id),
  miss: r.misses.find((m) => m.id === id),
});

// ── 0. 夹具自身：取数函数的口径 ───────────────────────────────────────

test('取数 · findingsStats 口径与 README 复算命令一致（严格标题 + 枚举分状态）', () => {
  const d = makeFixture();
  try {
    const s = findingsStats(d);
    assert.deepEqual(s, { total: 2, open: 1, triaged: 0, scheduled: 0, fixed: 1, wontfix: 0, partiallyFixed: 0 });
    // 「判不了」不等于「没有」：台账不在盘上必须返回 null，不是 0。
    rmSync(join(d, 'tasks', 'dev-findings.md'));
    assert.equal(findingsStats(d), null, '台账不在盘上应返回 null（判不了），不是 0（没有）');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('取数 · stopHookStats 数据源不在盘上返回 null（干净 clone 的正常分支）', () => {
  const d = makeFixture();
  try {
    assert.equal(stopHookStats(d), null);
    // 建了目录（空）之后是真数据源：0 条记录是合法值，不是 null。
    mkdirSync(join(d, 'tasks', 'runs', 'stop-hook'), { recursive: true });
    const s = stopHookStats(d);
    assert.ok(s && s.files === 0 && s.total === 0, '空目录应是 0 条记录的合法数据源');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('取数 · countFiles 目录不在盘上返回 null；后缀过滤只数文件不递归', () => {
  const d = makeFixture();
  try {
    assert.equal(countFiles(join(d, 'scripts'), { suffix: '.mjs' }), null);
    mkdirSync(join(d, 'scripts'), { recursive: true });
    writeFileSync(join(d, 'scripts', 'a.mjs'), '');
    writeFileSync(join(d, 'scripts', 'a.test.mjs'), '');
    mkdirSync(join(d, 'scripts', 'sub'));                 // 目录不算
    writeFileSync(join(d, 'scripts', 'sub', 'b.mjs'), ''); // 不递归
    assert.equal(countFiles(join(d, 'scripts'), { suffix: '.mjs' }), 2);
    assert.equal(countFiles(join(d, 'scripts'), { suffix: '.mjs', excludeSuffix: '.test.mjs' }), 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('取数 · CLAIMS 覆盖九个量，每条声明的形状完整（id / file / quantity / re / groups）', () => {
  // 九个量各自至少一条声明 —— 数量变化时这条先红，逼人确认新量有取数路径。
  const quantities = new Set(CLAIMS.map((c) => c.quantity));
  assert.deepEqual([...quantities].sort(),
    ['adrs', 'findings', 'gateChecks', 'planPremises', 'roles', 'scripts', 'specs', 'stopHook', 'testFiles']);
  for (const c of CLAIMS) {
    assert.ok(c.id && c.file && c.quantity && c.re instanceof RegExp && Array.isArray(c.groups),
      `声明 "${c.id || '(无 id)'}" 形状不完整：${JSON.stringify(Object.keys(c))}`);
  }
});

// ── (a) 数字与实测不符 → failures（门据此红）──────────────────────────

test('论据对账 · README 写 5 条、实测 2 条 → findings-total 落进 failures（红）', async () => {
  const d = makeFixture({ readmeFinding: '共 **5** 条 finding' });
  try {
    const r = await scanClaimedNumbers(d);
    const hit = byId(r, 'findings-total');
    assert.ok(hit.failure, `没报 failures：${JSON.stringify(r.failures)}`);
    assert.equal(hit.failure.claimed, 5);
    assert.equal(hit.failure.actual, 2);
    // 红的行号必须可定位（修文档的人要能跳到那一行）。
    assert.ok(hit.failure.line >= 1, `行号不可用：${hit.failure.line}`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('论据对账 · 分状态数字对不上（fixed/open）→ findings-split-1 落进 failures', async () => {
  // 声明正则的字面形状：`N 条 `[fixed]`、**N 条 `[open]`**`（反引号与粗体都在原文里）。
  const d = makeFixture({ readmeFinding: '共 **2** 条 finding。其中 1 条 `[fixed]`、**5 条 `[open]`**' });
  try {
    const r = await scanClaimedNumbers(d);
    const hit = byId(r, 'findings-split-1');
    assert.ok(hit.failure, `没报 failures：${JSON.stringify(r.failures)}`);
    // fixed 位对（1）、open 位错（5 vs 实测 1）。
    assert.equal(hit.failure.field, 'open');
    assert.equal(hit.failure.claimed, 5);
    assert.equal(hit.failure.actual, 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ── (b) 数字一致 → 不进 failures（门据此绿）───────────────────────────

test('论据对账 · README 与实测一致 → findings 声明全部不在 failures', async () => {
  const d = makeFixture();
  try {
    const r = await scanClaimedNumbers(d);
    const bad = r.failures.filter((f) => f.id.startsWith('findings'));
    assert.deepEqual(bad, [],
      `数字一致却报了 failures：${JSON.stringify(bad)}`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ── (a2) 2026-12-12 扩绑的三个量的负向与 unavailable ──────────────────
//
// specs / adrs（目录计数）与 gateChecks（CHECK_NAMES.length）是 2026-12-12
// 扩绑的三个量（README 规模行的「N 份规格 / N 份 ADR / N 条结构硬门」与
// README-EN 的同表）。每条新声明都要与旧声明同标准：改错数字必须红，
// 数据源不在必须 unavailable 而不是红。

test('扩绑 · 目录计数量（specs/adrs）：README 写错 → 落进 failures；目录不在 → unavailable', async () => {
  const d = makeFixture();
  try {
    // 最小夹具没建 docs/spec/ 与 docs/adr/：取数返回 null → unavailable。
    // 这就是「干净 clone 判不了」的同型分支，先断言它不误报为红。
    let r = await scanClaimedNumbers(d);
    for (const id of ['specs-readme', 'specs-en', 'adrs-readme', 'adrs-en']) {
      const hit = byId(r, id);
      assert.ok(hit.unavailable, `"${id}" 目录不在盘上应落 unavailable：`
        + `failures=${JSON.stringify(r.failures.filter((f) => f.id === id))}`);
      assert.match(hit.unavailable.why, /不在盘上|判不了/, `"${id}" 的 why 必须写明原因`);
      assert.ok(!hit.failure, `"${id}" 数据源缺失却被当红 —— 「判不了」不等于「没有」`);
    }
    // 建出目录后数据源就位：README 写 15、实际 3 → 红，且 actual 是实测值。
    mkdirSync(join(d, 'docs', 'spec'), { recursive: true });
    writeFileSync(join(d, 'docs', 'spec', 'a.md'), '');
    writeFileSync(join(d, 'docs', 'spec', 'b.md'), '');
    writeFileSync(join(d, 'docs', 'spec', 'c.md'), '');
    mkdirSync(join(d, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(d, 'docs', 'adr', '0001-x.md'), '');
    // README 现在要同时含两类声明的句子（中文版取 specs-readme / adrs-readme）。
    writeFileSync(join(d, 'README.md'), readFileSync(join(d, 'README.md'), 'utf8')
      + '\n> 31 条结构硬门 · 13 份角色定义 · 15 份规格 · 5 份 ADR。\n');
    r = await scanClaimedNumbers(d);
    const specHit = byId(r, 'specs-readme');
    assert.ok(specHit.failure, `specs-readme 数字错了却没红：${JSON.stringify(r.failures)}`);
    assert.equal(specHit.failure.claimed, 15);
    assert.equal(specHit.failure.actual, 3);
    const adrHit = byId(r, 'adrs-readme');
    assert.ok(adrHit.failure, `adrs-readme 数字错了却没红：${JSON.stringify(r.failures)}`);
    assert.equal(adrHit.failure.claimed, 5);
    assert.equal(adrHit.failure.actual, 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('扩绑 · 目录计数量只数 .md 且互不串目录（spec 目录里的 .txt 不算，adr 目录不影响 spec）', () => {
  const d = makeFixture();
  try {
    mkdirSync(join(d, 'docs', 'spec'), { recursive: true });
    writeFileSync(join(d, 'docs', 'spec', 'a.md'), '');
    writeFileSync(join(d, 'docs', 'spec', 'note.txt'), '');      // 非 .md 不算
    mkdirSync(join(d, 'docs', 'spec', 'sub'));                   // 目录不算
    writeFileSync(join(d, 'docs', 'spec', 'sub', 'b.md'), '');   // 不递归
    mkdirSync(join(d, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(d, 'docs', 'adr', '0001-x.md'), '');
    assert.equal(countFiles(join(d, 'docs', 'spec'), { suffix: '.md' }), 1);
    assert.equal(countFiles(join(d, 'docs', 'adr'), { suffix: '.md' }), 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('扩绑 · gateChecks：CHECK_NAMES 是常量取数，README 写错必红、写对必绿', async () => {
  const d = makeFixture();
  try {
    // gateChecks 不读盘：无论夹具里有没有那个目录它都判得了。
    // 夹具 README 先没有这句话 → miss（判据失去输入的提示分支）。
    let r = await scanClaimedNumbers(d);
    assert.ok(byId(r, 'gate-readme').miss, 'gate-readme 在没有该句子的 README 上应落 misses');
    // 写上正确的句子（数量用真实 CHECK_NAMES.length）→ 不进 failures。
    const n = gateChecksCount();
    writeFileSync(join(d, 'README.md'), readFileSync(join(d, 'README.md'), 'utf8')
      + `\n> ${n} 条结构硬门 · 13 份角色定义 · 15 份规格 · 5 份 ADR。\n`);
    r = await scanClaimedNumbers(d);
    assert.ok(!byId(r, 'gate-readme').failure,
      `写对了还红：${JSON.stringify(r.failures.filter((f) => f.id === 'gate-readme'))}`);
    assert.ok(!byId(r, 'gate-readme').miss, '写对了不该再落 misses');
    // 改错一位 → 红，claimed/actual 都锚在真实值上。
    const wrong = n === 0 ? 1 : n - 1;
    writeFileSync(join(d, 'README.md'), readFileSync(join(d, 'README.md'), 'utf8')
      .replace(`${n} 条结构硬门`, `${wrong} 条结构硬门`));
    r = await scanClaimedNumbers(d);
    const hit = byId(r, 'gate-readme');
    assert.ok(hit.failure, `gateChecks 改成 ${wrong} 后必须红：${JSON.stringify(r.failures)}`);
    assert.equal(hit.failure.claimed, wrong);
    assert.equal(hit.failure.actual, n);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('扩绑 · 端到端（真门子进程）：README-EN 的 "N spec documents" 改错 → 硬门红并点名 specs-en', () => {
  // 与旧端到端用例同型，但锚在新绑的量与英文文件上：verifyClaimedNumbers 的
  // 「N 项检查」判据只扫中文清单，README-EN 的规格份数只有本机制在核。
  const REPO = join(HERE, '..');
  const dir = mkdtempSync(join(tmpdir(), 'ow-claimed-e2e2-'));
  try {
    cpSync(REPO, dir, {
      recursive: true,
      filter: (src) => {
        const r = src.slice(REPO.length).replace(/\\/g, '/');
        if (!r) return true;
        if (r === '/.git' || /^\/\.git\//.test(r)) return false;
        if (r.startsWith('/dist') || r.startsWith('/node_modules')) return false;
        if (r.startsWith('/tasks/runs')) return false;
        if (r.startsWith('/.scratch')) return false;
        const seg = r.split('/')[1] || '';
        if (r.split('/').length > 2 && seg.startsWith('.')
          && seg !== '.github' && seg !== '.claude' && seg !== '.untildone') return false;
        if (/\/\.(mkbefore|tmp)/.test(r) || /\.tmp\./.test(r)) return false;
        return true;
      },
    });
    const en = join(dir, 'README-EN.md');
    const text = readFileSync(en, 'utf8');
    const m = text.match(/(\d+) spec documents/);
    if (!m) {
      assert.fail('本仓 README-EN 里找不到「N spec documents」声明 —— CLAIMS 与 README-EN 脱节了，先对齐声明');
    }
    const n = Number(m[1]);
    const wrong = n === 0 ? 1 : n - 1;
    writeFileSync(en, text.replace(m[0], `${wrong} spec documents`));
    const r = spawnSync(process.execPath, [join(dir, 'scripts', 'check-structure.mjs')], {
      cwd: dir, encoding: 'utf8', timeout: 180000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    assert.notEqual(r.status, 0,
      `spec documents 改成 ${wrong} 后门应当红，实际 exit ${r.status}\n${out.slice(-2000)}`);
    assert.match(out, new RegExp(`声称 specs = ${wrong}`),
      `违规里没有「声称 specs = ${wrong}」—— 门汇总丢了被改的那条：\n${out}`);
    assert.match(out, /specs-en/, '违规里没有点名声明 id');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (c) 数据源缺失 → unavailable，不计通过 ────────────────────────────

test('论据对账 · 数据源不在盘上（stop-hook 台账被 gitignore）→ unavailable，不进 failures', async () => {
  const d = makeFixture();
  try {
    const r = await scanClaimedNumbers(d);
    const stop = CLAIMS.filter((c) => c.quantity === 'stopHook');
    assert.ok(stop.length >= 5, 'CLAIMS 里应有成组的 stopHook 声明（本用例前提）');
    for (const c of stop) {
      const hit = byId(r, c.id);
      assert.ok(hit.unavailable, `stopHook 声明 "${c.id}" 没落进 unavailable：`
        + `failures=${JSON.stringify(r.failures.filter((f) => f.id === c.id))}`);
      assert.match(hit.unavailable.why, /不在盘上|判不了/, 'unavailable 必须写明为什么判不了');
      assert.ok(!hit.failure, `"${c.id}" 数据源缺失却被当红 —— 「判不了」不等于「没有」`);
    }
    // unavailable 与 failures 是两个互斥的桶：同一声明不能同时在两边。
    const ids = new Set(r.unavailable.map((u) => u.id));
    for (const f of r.failures) assert.ok(!ids.has(f.id), `${f.id} 同时在两个桶里`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ── (d) 措辞漂移 → misses（提示，不静默）──────────────────────────────

test('论据对账 · 措辞改了导致声明匹配不到 → misses（判据不许静默失去输入）', async () => {
  const d = makeFixture({ readmeFinding: '一共五条问题记录' });
  try {
    const r = await scanClaimedNumbers(d);
    const hit = byId(r, 'findings-total');
    assert.ok(hit.miss, `没落进 misses：${JSON.stringify(r.misses)}`);
    assert.ok(!hit.failure, '匹配不到不该被当成「数字对不上」的红');
    assert.match(hit.miss.why, /没有匹配到/, 'miss 必须说明是什么断了');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ── (e) 端到端：门把 failures 翻成红 ─────────────────────────────────

test('论据对账 · 端到端：README 的 findings 总数故意改错 → 硬门报红并点名声明 id', () => {
  // 门把 `scanClaimedNumbers().failures` 逐条翻译成 `fail()`；这一条在**整仓副本**
  // 里真跑硬门验证那次翻译。不用最小夹具：check-structure.mjs 的 ROOT 是
  // process.cwd()，且它 import 整个 scripts 依赖闭包 —— 最小项目到不了这一步。
  // 副本继承本仓 README，基线数字可能漂 —— 判据锚在「改错之后出现新错值」，
  // 与基线无关。
  const REPO = join(HERE, '..');
  const dir = mkdtempSync(join(tmpdir(), 'ow-claimed-e2e-'));
  try {
    cpSync(REPO, dir, {
      recursive: true,
      filter: (src) => {
        const r = src.slice(REPO.length).replace(/\\/g, '/');
        if (!r) return true;
        if (r === '/.git' || /^\/\.git\//.test(r)) return false;
        if (r.startsWith('/dist') || r.startsWith('/node_modules')) return false;
        if (r.startsWith('/tasks/runs')) return false;
        if (r.startsWith('/.scratch')) return false;
        const seg = r.split('/')[1] || '';
        if (r.split('/').length > 2 && seg.startsWith('.')
          && seg !== '.github' && seg !== '.claude' && seg !== '.untildone') return false;
        if (/\/\.(mkbefore|tmp)/.test(r) || /\.tmp\./.test(r)) return false;
        return true;
      },
    });
    const readme = join(dir, 'README.md');
    const text = readFileSync(readme, 'utf8');
    const m = text.match(/共 \*\*(\d+)\*\* 条 finding/);
    if (!m) {
      // 本仓 README 改掉了这句措辞时，这条端到端没有对象 —— 显式失败并说明，
      // 不静默跳过（CLAIMS 与 README 脱节本身就是门该抓的事）。
      assert.fail('本仓 README 里找不到「共 N 条 finding」声明 —— CLAIMS 与 README 脱节了，先对齐声明');
    }
    const n = Number(m[1]);
    const wrong = n === 0 ? 1 : n - 1;   // 一个与当前值不同的数
    writeFileSync(readme, text.replace(m[0], `共 **${wrong}** 条 finding`));
    const r = spawnSync(process.execPath, [join(dir, 'scripts', 'check-structure.mjs')], {
      cwd: dir, encoding: 'utf8', timeout: 180000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    assert.notEqual(r.status, 0,
      `findings 数字改成 ${wrong} 后门应当红，实际 exit ${r.status}\n${out.slice(-2000)}`);
    assert.match(out, new RegExp(`声称 total = ${wrong}`),
      `违规里没有「声称 total = ${wrong}」—— 门汇总丢了被改的那条：\n${out}`);
    assert.match(out, /findings-total/, '违规里没有点名声明 id');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (f) planPremises mutation：README 的 "8 项前提事实" 改为 7 → 硬门红并点名 plan-eight-items-readme

test('扩绑 · planPremises mutation：README "N 项前提事实" 改错 → 硬门红并点名 plan-eight-items-readme', async () => {
  const REPO = join(HERE, '..');
  const dir = mkdtempSync(join(tmpdir(), 'ow-claimed-e2e3-'));
  try {
    cpSync(REPO, dir, {
      recursive: true,
      filter: (src) => {
        const r = src.slice(REPO.length).replace(/\\/g, '/');
        if (!r) return true;
        if (r === '/.git' || /^\/\.git\//.test(r)) return false;
        if (r.startsWith('/dist') || r.startsWith('/node_modules')) return false;
        if (r.startsWith('/tasks/runs')) return false;
        if (r.startsWith('/.scratch')) return false;
        const seg = r.split('/')[1] || '';
        if (r.split('/').length > 2 && seg.startsWith('.')
          && seg !== '.github' && seg !== '.claude' && seg !== '.untildone') return false;
        if (/\/\.(mkbefore|tmp)/.test(r) || /\.tmp\./.test(r)) return false;
        return true;
      },
    });
    const readme = join(dir, 'README.md');
    const text = readFileSync(readme, 'utf8');
    const m = text.match(/(\d+) 项前提事实/);
    if (!m) {
      assert.fail('本仓 README 里找不到「N 项前提事实」声明 —— CLAIMS 与 README 脱节了，先对齐声明');
    }
    const n = Number(m[1]);
    const wrong = n === 0 ? 1 : n - 1;   // 一个与当前值不同的数（8 -> 7）
    writeFileSync(readme, text.replace(m[0], `${wrong} 项前提事实`));
    const r = spawnSync(process.execPath, [join(dir, 'scripts', 'check-structure.mjs')], {
      cwd: dir, encoding: 'utf8', timeout: 180000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    assert.notEqual(r.status, 0,
      `planPremises 改成 ${wrong} 后门应当红，实际 exit ${r.status}\n${out.slice(-2000)}`);
    assert.match(out, new RegExp(`声称 planPremises = ${wrong}`),
      `违规里没有「声称 planPremises = ${wrong}」—— 门汇总丢了被改的那条：\n${out}`);
    assert.match(out, /plan-eight-items-readme/, '违规里没有点名声明 id');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 同理：README-EN 的 "N prerequisite facts" 改错 → 硬门红并点名 plan-eight-items-readme-en

test('扩绑 · planPremises mutation：README-EN "N prerequisite facts" 改错 → 硬门红并点名 plan-eight-items-readme-en', async () => {
  const REPO = join(HERE, '..');
  const dir = mkdtempSync(join(tmpdir(), 'ow-claimed-e2e4-'));
  try {
    cpSync(REPO, dir, {
      recursive: true,
      filter: (src) => {
        const r = src.slice(REPO.length).replace(/\\/g, '/');
        if (!r) return true;
        if (r === '/.git' || /^\/\.git\//.test(r)) return false;
        if (r.startsWith('/dist') || r.startsWith('/node_modules')) return false;
        if (r.startsWith('/tasks/runs')) return false;
        if (r.startsWith('/.scratch')) return false;
        const seg = r.split('/')[1] || '';
        if (r.split('/').length > 2 && seg.startsWith('.')
          && seg !== '.github' && seg !== '.claude' && seg !== '.untildone') return false;
        if (/\/\.(mkbefore|tmp)/.test(r) || /\.tmp\./.test(r)) return false;
        return true;
      },
    });
    const en = join(dir, 'README-EN.md');
    const text = readFileSync(en, 'utf8');
    const m = text.match(/(\d+) prerequisite facts/);
    if (!m) {
      assert.fail('本仓 README-EN 里找不到「N prerequisite facts」声明 —— CLAIMS 与 README-EN 脱节了，先对齐声明');
    }
    const n = Number(m[1]);
    const wrong = n === 0 ? 1 : n - 1;   // 一个与当前值不同的数（8 -> 7）
    writeFileSync(en, text.replace(m[0], `${wrong} prerequisite facts`));
    const r = spawnSync(process.execPath, [join(dir, 'scripts', 'check-structure.mjs')], {
      cwd: dir, encoding: 'utf8', timeout: 180000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    assert.notEqual(r.status, 0,
      `planPremises (EN) 改成 ${wrong} 后门应当红，实际 exit ${r.status}\n${out.slice(-2000)}`);
    assert.match(out, new RegExp(`声称 planPremises = ${wrong}`),
      `违规里没有「声称 planPremises = ${wrong}」—— 门汇总丢了被改的那条：\n${out}`);
    assert.match(out, /plan-eight-items-readme-en/, '违规里没有点名声明 id');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (g) planPremises 的两条结构性证据：按 root 取数 + 同义形状全绑 ──────────
//
// 2026-12-12 验收实测抓到的两个缺口：
//   1. compute 忽略传入的 root，直接 import 检查器旁边的 overwatch.mjs ——
//      副本永远读本仓的 8，副本自己的 PLAN 从未被核对；
//   2. README L88「查 8 项前提 ·」、L498「8 项前提自检」、CAPABILITIES L17、
//      GUIDE L44、README-EN L92/L380 的同义形状没绑，改错不产生任何违规。

test('取数 · planPremises 按传入 root 取数（读副本自己的 PLAN，不是模块旁本仓的）', async () => {
  const d = makeFixture();
  try {
    mkdirSync(join(d, 'scripts'), { recursive: true });
    writeFileSync(join(d, 'scripts', 'overwatch.mjs'), [
      'export const PLAN = [',
      "  { id: 'a', what: 'x' },",
      "  { id: 'b', what: 'y' },",
      '];',
      '',
    ].join('\n'));
    writeFileSync(join(d, 'README.md'), readFileSync(join(d, 'README.md'), 'utf8') + '\n8 项前提事实。\n');
    const r = await scanClaimedNumbers(d);
    const hit = byId(r, 'plan-eight-items-readme');
    assert.ok(hit.failure, `夹具 PLAN 只有 2 项而 README 写 8 —— 必须红：${JSON.stringify(r.failures)}`);
    assert.equal(hit.failure.claimed, 8);
    assert.equal(hit.failure.actual, 2,
      'actual 必须来自传入 root 的 overwatch.mjs（2 项）—— 读到 8 说明 compute 又去 import 模块旁的本仓文件了');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('扩绑 · planPremises 的全部同义形状：每处写错都各自落进 failures（六文件八声明）', async () => {
  const d = makeFixture();
  try {
    mkdirSync(join(d, 'scripts'), { recursive: true });
    const planRows = Array.from({ length: 8 }, (_, i) => `  { id: 'p${i}', what: 'x' },`);
    writeFileSync(join(d, 'scripts', 'overwatch.mjs'),
      ['export const PLAN = [', ...planRows, '];', ''].join('\n'));
    // 中文侧三种形状 + 英文侧三种形状 + CAPABILITIES/GUIDE 各一处，数字全部写错（7）。
    writeFileSync(join(d, 'README.md'), [
      '# demo',
      '',
      '查 7 项前提 · 预算 1000ms',
      '唯一入口 / 7 项前提自检',
      '7 项前提事实。',
      '',
    ].join('\n'));
    writeFileSync(join(d, 'README-EN.md'), [
      'overwatch doctor · 7 prerequisites · budget 1000ms',
      'Single entry point / 7-prerequisite self-check',
      'reports 7 prerequisite facts',
      '',
    ].join('\n'));
    mkdirSync(join(d, 'docs'), { recursive: true });
    writeFileSync(join(d, 'docs', 'CAPABILITIES.md'), '7 项前提事实，每行只说读到什么\n');
    writeFileSync(join(d, 'docs', 'GUIDE.md'), '一秒内报告 7 项前提事实——Node 版本\n');

    const r = await scanClaimedNumbers(d);
    const ids = [
      'plan-eight-items-readme', 'plan-eight-items-readme-query', 'plan-eight-items-readme-selfcheck',
      'plan-eight-items-readme-en', 'plan-eight-items-readme-en-query', 'plan-eight-items-readme-en-selfcheck',
      'plan-eight-items-capabilities', 'plan-eight-items-guide',
    ];
    for (const id of ids) {
      const hit = byId(r, id);
      assert.ok(hit.failure, `"${id}" 写错却没红：${JSON.stringify(r.failures.filter((f) => f.id === id))}`);
      assert.equal(hit.failure.claimed, 7, `"${id}" 的 claimed 应为 7`);
      assert.equal(hit.failure.actual, 8, `"${id}" 的 actual 应为 8（夹具 PLAN 的项数）`);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});
