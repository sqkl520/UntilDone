// checkImportable 探针机制的回归测试（DF-122）：**把机制改坏，门必须红**。
//
// ## 为什么必须以「改源码 + 跑子进程」的形式存在
//
// `checkImportable()` 守的是「每个可调用的导出都被真的调用一次、任何异常都是失败」。
// 判据对象是本仓源码，不是可构造的输入 —— 要验它，唯一诚实的办法是把源码改回
// 旧形态，再跑一次真身，断言红。复制判据自己再比一遍 = 自证，本仓栽过好几次
// （dispatch-coverage.test.mjs 的头注释记了同一批 DF-039/040/042）。
//
// ## DF-122 修的是什么（本文件四个用例的来源）
//
// 旧机制有两个洞，都是「覆盖了但结论被扔掉」：
//   · `eval("[" + src + "]")` 给每个实参列表**多包一层数组**：`'[a, b]'`（两个实参）
//     变成 `[[a, b]]`（一个实参）。JS 不查 arity，函数「没炸」就成了通过的假象 ——
//     618 条探针里 442 条的 arity 全是假的。
//   · `catch` 只认 ReferenceError，其余异常静默放过；异步 rejection 直接
//     `await r.catch(() => {})`，**连 catch 块都进不去**。「函数在任何输入下都炸」
//     与「函数工作正常」在屏幕上同形。
//
// 新语义：值 = 实参列表本身（`v(...a)`），同步抛与异步 rejection 都记 failures，
// 唯一豁免 = `PROBE_THROW_ALLOW` 逐条登记（且必须打印）。
//
// 每个用例的形态与 dispatch-coverage.test.mjs 相同：复制仓库 → 改坏 → 跑门 →
// 断言非零退出**且输出点名那条**。只断言非零退出不够：门可能红在与本用例
// 无关的原因上。

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');

/** 整仓临时副本（与 dispatch-coverage.test.mjs 同一份排除表：不带 .git /
 *  dist / node_modules / tasks/runs / 点开头的临时目录）。
 *
 *  **刻意不做文档数字同步**：本文件的用例一律只锚定「与它自己的对象有关的那一行
 *  违规」，不假设副本整体是绿的（README 的论据数字随工作流漂是常态，那些红与
 *  探针机制无关）。2026-12-12 验收抓过反例：跨文件 import
 *  `dispatch-coverage.test.mjs` 的 sync 函数来把副本刷绿 —— 那会让被 import 的
 *  文件里的 3 条用例在 gate-probe 的进程里**再注册一遍**（注册数 2195 / 执行数
 *  2198 的裂口就是这么来的）。测试文件之间不互相 import。 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ow-probe-'));
  cpSync(REPO, dir, {
    recursive: true,
    filter: (src) => {
      const r = src.slice(REPO.length).replace(/\\/g, '/');
      if (!r) return true;
      // 精确匹配 `/.git` 目录，不排 `/.github`（那会让副本缺 validate.yml，
      // 门红在与本用例无关的地方 —— dispatch-coverage.test.mjs 的原注记过）。
      if (r === '/.git' || /^\/\.git\//.test(r)) return false;
      if (r.startsWith('/dist') || r.startsWith('/node_modules')) return false;
      if (r.startsWith('/tasks/runs')) return false;
      if (r.startsWith('/.scratch')) return false;
      const seg = r.split('/')[1] || '';
      if (r.split('/').length > 2 && seg.startsWith('.')
        && seg !== '.github' && seg !== '.claude' && seg !== '.untildone') return false;
      // 匹配目录段 `.tmp/` 或 `.mkbefore/`（必须后跟 / 或字符串结尾）
      if (/\/\.(mkbefore|tmp)(?:\/|$)/.test(r)) return false;
      if (/\.tmp\./.test(r)) return false;
      // scripts/ 下点开头的文件一律是**瞬态变异副本**（compose 测试的
      // `.tmp-neg-*.mjs` 等）：整仓复制与并发测试的创建/删除会竞态 ——
      // cpSync 的 stat 可能对着已被删除的文件跑，报 ENOENT（2026-12-12 CI 实测
      // `.tmp-neg-compose-l1-<pid>.mjs`）。点开头文件不属于仓库组成部分（DF-123），
      // 不进副本；本文件的 O1 用例是在复制**之后**才注入 `.tmp-neg-*` 的，不受影响。
      if (r.startsWith('/scripts/') && /\/\.[^/]*$/.test(r)) return false;
      return true;
    },
  });
  return dir;
}

function runGate(dir) {
  const r = spawnSync(process.execPath, [join(dir, 'scripts', 'check-structure.mjs')], {
    cwd: dir, encoding: 'utf8', timeout: 180000,
  });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** 断言「非零退出 + 输出点名」。只看退出码会让无关的红蒙混过关。 */
function assertRed(res, needle, label) {
  assert.notEqual(res.status, 0, `${label}：门应当非零退出，实际 exit ${res.status}\n${res.out}`);
  assert.match(res.out, needle, `${label}：输出里没有点名它\n${res.out}`);
}

/** 只取违规一节的行。提示（⚠）一节同样以两空格+方括号开头 ——
 *  不切开会把「导出未登记」这类提示当成违规（本文件自己的用例踩过）。 */
function violationLines(out) {
  const head = out.indexOf('项违规');
  if (head < 0) return [];
  const end = out.indexOf('\n— ');
  return out.slice(head, end < 0 ? undefined : end)
    .split('\n').filter((l) => /^ {2}\[/.test(l));
}

const GATE = join('scripts', 'check-structure.mjs');
const readGate = (dir) => readFileSync(join(dir, GATE), 'utf8');
const writeGate = (dir, text) => writeFileSync(join(dir, GATE), text);

// ── (a) arity 回归：旧的双层包裹必须红 ─────────────────────────────────

test('探针机制 · 把求值改回旧的双层包裹 eval("["+src+"]") → 门必须红（arity 假象回归）', () => {
  const dir = fixture();
  try {
    const before = readGate(dir);
    // 旧语义：`'[]'` 收到 `[[ ]]`，`'[a, b]'` 收到 `[[a, b]]` —— 参数数量全错，
    // 却因 JS 不查 arity 而「通过」。
    const anchor = "'    try { a = eval(src); } catch (e) {',";
    const broken = before.replace(
      anchor,
      "'    try { a = eval(\"[\" + src + \"]\"); } catch (e) {',",
    );
    assert.notEqual(broken, before, '没有匹配到求值行 —— 本用例的前提失效了');
    writeGate(dir, broken);

    const res = runGate(dir);
    // 门会以「import 或调用导出函数时失败」汇总探针 failures。旧语义下探针不再
    // 全部「不炸」：实参被多包一层后，一批签名敏感的导出（formatReport /
    // ledgerPath / makeNonce / fillDispatchTemplate）当场 TypeError —— 那正是
    // 「442 条 arity 全是假的」第一次被看见的形态。
    const viol = violationLines(res.out);
    assert.ok(viol.some((l) => /import 或调用导出函数时失败/.test(l)),
      `双层包裹没有让探针失败 —— arity 假象回来了（门看不出参数错了）：\n${viol.join('\n')}`);
    assert.ok(viol.some((l) => /TypeError/.test(l)),
      `失败里没有具体的 TypeError —— 汇总丢了细节：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (b) 同步 throw 回归：吞 TypeError 必须红，且要点名模块:导出 ────────

test('探针机制 · 夹具导出同步 throw TypeError → 门必须红并点名（吞错回归）', () => {
  const dir = fixture();
  try {
    // 造一个「调用即炸」的夹具：新的纯函数模块 + 一个 `throw TypeError` 的导出，
    // 探针参数取最小可构造输入（零实参）。名字用夹具专属前缀，避免撞真模块。
    writeFileSync(join(dir, 'scripts', 'zz-probe-fixture.mjs'), [
      '// @gate-test-fixture（checkScriptReachability 会跳过带此行自声明的文件）',
      '// 探针机制的测试夹具：一个「调用即炸」的导出。仅存在于测试副本。',
      'export function boomFixture() { throw new TypeError("boom-fixture: 炸给你看"); }',
    ].join('\n'));
    // PROBE_ARGS 是扁平表：按导出名命中所有模块，零实参即可。
    const before = readGate(dir);
    const anchor = "  renderPng: '[]',";
    const patched = before.replace(
      anchor,
      `  renderPng: '[]',\n  boomFixture: '[]',`,
    );
    assert.notEqual(patched, before, '没有匹配到 PROBE_ARGS 表尾 —— 本用例的前提失效了');
    writeGate(dir, patched);

    const res = runGate(dir);
    assertRed(res, /TypeError.*boom-fixture/, '同步 throw');
    // 必须点名模块与导出（failures 记的是 `[文件, "导出: 类型: 消息"]`，门汇总时
    // 以 `文件 → 消息` 打印）。
    assert.match(res.out, /zz-probe-fixture\.mjs/, '没有点名夹具模块');
    assert.match(res.out, /boomFixture/, '没有点名导出名');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (c) 异步 rejection 回归 ────────────────────────────────────────────

test('探针机制 · 夹具导出返回 rejected Promise → 门必须红（rejection 丢弃回归）', () => {
  const dir = fixture();
  try {
    // 旧机制 `await r.catch(() => {})` 让 rejection 连 catch 块都进不去。
    // 机制本体已经包了 try/catch await，这里验证它真的在抓异步路径。
    writeFileSync(join(dir, 'scripts', 'zz-probe-reject.mjs'), [
      '// @gate-test-fixture（checkScriptReachability 会跳过带此行自声明的文件）',
      '// 探针机制的测试夹具：一个「调用即 reject」的导出。仅存在于测试副本。',
      'export function rejectFixture() {',
      '  return Promise.reject(new TypeError("reject-fixture: 异步炸给你看"));',
      '}',
    ].join('\n'));
    const before = readGate(dir);
    const anchor = "  renderPng: '[]',";
    const patched = before.replace(
      anchor,
      `  renderPng: '[]',\n  rejectFixture: '[]',`,
    );
    assert.notEqual(patched, before, '没有匹配到 PROBE_ARGS 表尾 —— 本用例的前提失效了');
    writeGate(dir, patched);

    const res = runGate(dir);
    assertRed(res, /reject-fixture/, '异步 rejection');
    assert.match(res.out, /zz-probe-reject\.mjs/, '没有点名夹具模块');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (d) PROBE_THROW_ALLOW：豁免条目要打印，且不进 failures ─────────────

test('探针机制 · PROBE_THROW_ALLOW 豁免的条目不进 failures 但必须打印', () => {
  const dir = fixture();
  try {
    // 同一个「调用即炸」的夹具，这次登记进豁免表：它**不产生违规行**，
    // 但豁免本身要打一条提示 —— 豁免不可见 = 另一种静默。
    // 判据用「违规行里有没有点名夹具」而不是「门整体绿不绿」：副本的基线可能
    // 因为与探针无关的数字对账而红（测试文件数随夹具漂），那不是本用例的对象。
    writeFileSync(join(dir, 'scripts', 'zz-probe-allow.mjs'), [
      '// @gate-test-fixture（checkScriptReachability 会跳过带此行自声明的文件）',
      '// 探针机制的测试夹具：豁免路径用的「调用即炸」导出。仅存在于测试副本。',
      'export function allowFixture() { throw new TypeError("allow-fixture: 登记过所以豁免"); }',
    ].join('\n'));
    let before = readGate(dir);
    const probeAnchor = "  renderPng: '[]',";
    before = before.replace(probeAnchor, `  renderPng: '[]',\n  allowFixture: '[]',`);
    // PROBE_THROW_ALLOW 当前是空表：往里塞一条登记。
    const allowAnchor = 'const PROBE_THROW_ALLOW = Object.freeze({\n});';
    before = before.replace(allowAnchor,
      'const PROBE_THROW_ALLOW = Object.freeze({\n'
      + "  'zz-probe-allow:allowFixture': '抛是它的正确行为（测试夹具，豁免路径验证）',\n});");
    writeGate(dir, before);

    const res = runGate(dir);
    // 豁免不进 failures：违规一节里**不得**出现点名夹具的那一行
    // （`[scripts/zz-probe-allow.mjs] … TypeError …`）。豁免的打印在「⚠ 提示」一节，
    // 同样含这条消息 —— 所以判据必须锚在违规一节上，不能全文搜。
    const viol = violationLines(res.out);
    assert.ok(!viol.some((l) => /zz-probe-allow|allow-fixture/.test(l)),
      `豁免条目出现在违规输出里 —— 豁免失效：\n${viol.join('\n')}`);
    // 但豁免本身必须可见（提示，不阻塞）。
    assert.match(res.out, /被 PROBE_THROW_ALLOW 豁免/,
      '豁免条目没有被打印 —— 不可见的豁免是另一种静默：\n' + res.out.slice(-1200));
    assert.match(res.out, /zz-probe-allow:allowFixture/, '打印里没有点名豁免的模块:导出');
    // 反向对照（负向证据的另一半）：同一份副本、同一个炸法，只是**不登记**豁免时
    // 必须红且点名 —— 证明上面的「不进 failures」是因为豁免表，不是门看不见炸。
    const beforeAllow = readGate(dir);
    const stripped = beforeAllow.replace(/const PROBE_THROW_ALLOW = Object\.freeze\(\{[\s\S]*?\}\);/,
      'const PROBE_THROW_ALLOW = Object.freeze({\n});');
    assert.notEqual(stripped, beforeAllow, '没匹配到豁免表 —— 本用例的前提失效了');
    writeGate(dir, stripped);
    const res2 = runGate(dir);
    assert.notEqual(res2.status, 0, `撤销豁免后门应当非零退出，实际 exit ${res2.status}`);
    const viol2 = violationLines(res2.out);
    assert.ok(viol2.some((l) => /zz-probe-allow|allow-fixture/.test(l)),
      `撤销豁免后违规里没有点名夹具：\n${viol2.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (e) writeMarker 探针沙箱化（2026-12-12，T2）────────────────────────

/** 把 writeMarker 探针改回**字符串路径参数、且不在 SANDBOX_ARGS** 的旧形态。
 *
 *  缺陷原样（2026-12-11 实录）：`PROBE_ARGS.writeMarker` 喂
 *  `/nonexistent-ow-probe/.claude/.ow-read-done` —— 路径是**字符串实参**，
 *  env 强制机制（只覆盖对象参数上的 `env` 键）拦不住它，`writeMarker` 内部
 *  `mkdirSync(dirname, recursive)` 每次跑门都在进程当前盘的盘根重建该目录。
 *
 *  副本里用**相对路径**的 canary（与缺陷同构：字符串、不走 env 强制、不落
 *  `_sandbox`）：门子进程的 cwd 是副本根，相对路径就落进副本内 —— 可断言、
 *  自动清理，不需要碰任何盘根。canary 名字点开头，避免被任何扫描误当内容。 */
const CANARY = '.pwg-escape-canary';

test('writeMarker 探针 · 字符串路径参数（不在 SANDBOX_ARGS）会写出沙箱 —— 旧缺陷以可见形态回归', () => {
  const dir = fixture();
  try {
    const before = readGate(dir);
    // 从 SANDBOX_ARGS 摘除 writeMarker（它有写副作用，移出沙箱表 = 失去表位保证），
    // 再在 PROBE_ARGS 里以旧形态登记 —— 用相对 canary 路径。
    const sandboxAnchor = '  writeMarker: \'[_join(_sandbox, "pwg", ".claude", ".ow-read-done"), { sessionId: "probe" }]\',';
    const probed = before.replace(sandboxAnchor, '')
      .replace("  renderPng: '[]',", `  renderPng: '[]',\n  writeMarker: '["${CANARY}/.claude/.ow-read-done", { sessionId: "probe" }]',`);
    assert.notEqual(probed, before, '没有匹配到 SANDBOX_ARGS 的 writeMarker 行 —— 本用例的前提失效了');
    writeGate(dir, probed);

    const res = runGate(dir);
    // 探针本身不炸（writeMarker 对可写路径返回 data）—— 这正是旧缺陷的形态：
    // 门照常跑完，而盘上多了一个门自己写的文件。判据不是门整体绿不绿（副本
    // 可能因为与本用例无关的数字对账而红，见用例 (d) 的注），是两件事：
    //   · 违规一节里没有 writeMarker 探针的失败（探针真的跑成了，不是没跑）；
    //   · canary 落在沙箱外（副本根），证明字符串路径参数写穿了 env 强制。
    const viol = violationLines(res.out);
    assert.ok(!viol.some((l) => /writeMarker|pwg-escape-canary/.test(l) && /失败/.test(l)),
      `writeMarker 探针在旧形态下没有跑成 —— 无法证明「写了沙箱外」：\n${viol.join('\n')}\n${res.out.slice(-800)}`);
    assert.ok(existsSync(join(dir, CANARY, '.claude', '.ow-read-done')),
      `canary 没有落盘 —— 相对路径参数没有写出门的沙箱，前提不成立\n${res.out.slice(-800)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('writeMarker 探针 · 登记在 SANDBOX_ARGS（现行为）时不落 canary —— 表位保证的正向对照', () => {
  const dir = fixture();
  try {
    // 未改动的副本：writeMarker 在 SANDBOX_ARGS 里，探针写进 mkdtemp 的沙箱
    // （探针进程退出时自删）。副本内不应出现 canary，也不应在副本里留下任何
    // .ow-read-done（唯一的写路径在沙箱里）。
    const src = readGate(dir);
    assert.match(src, /writeMarker: '\[_join\(_sandbox,/,
      'writeMarker 不在 SANDBOX_ARGS —— 沙箱化被移除了，本用例守的表位没了');
    const res = runGate(dir);
    assert.ok(!existsSync(join(dir, CANARY)), '副本里出现了 canary —— 探针写出了沙箱');
    // 门整体红绿不进判据（副本可能因与本用例无关的数字对账而红），
    // 但探针失败必须没有：探针炸了的话「没写 canary」是假证据。
    const viol = violationLines(res.out);
    assert.ok(!viol.some((l) => /writeMarker/.test(l) && /失败/.test(l)),
      `writeMarker 探针在现行为下失败 —— 正向对照失效：\n${viol.join('\n')}\n${res.out.slice(-800)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (g) O1 checkSyntax/checkImportable 跳过 .tmp-neg-* 瞬态文件 ──────────────

/** 注入 .tmp-neg-halfwrite.mjs（半写、语法错）→ 修前 checkSyntax 红、修后 checkSyntax/checkImportable 不再因 .tmp-neg-* 红 */
test('O1 · 注入 .tmp-neg-halfwrite.mjs（语法错）→ 修前 checkSyntax 红、修后 checkSyntax/checkImportable 不再因 .tmp-neg-* 红', () => {
  const dir = fixture();
  try {
    // 写入半写脚本（语法错误：缺右花括号）
    writeFileSync(join(dir, 'scripts', '.tmp-neg-halfwrite.mjs'), 'export function foo() {');

    // 先跑原版门（未应用修复）确认红
    // 我们通过在副本里回退修复来模拟修前状态
    let gateSrc = readGate(dir);
    // 回退 checkSyntax 的过滤逻辑（DF-123 点口径）→ 还原成不跳点文件的旧版
    const checkSyntaxAnchor = "    .filter((f) => (f.endsWith('.mjs') || f.endsWith('.js')) && !f.startsWith('.'));";
    const checkSyntaxOriginal = "    .filter((f) => f.endsWith('.mjs') || f.endsWith('.js'));";
    gateSrc = gateSrc.replace(checkSyntaxAnchor, checkSyntaxOriginal);
    // 回退 checkImportable 的过滤逻辑
    const checkImportableAnchor = "    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !CLI_SCRIPTS.has(f) && !f.startsWith('.'));";
    const checkImportableOriginal = "    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !CLI_SCRIPTS.has(f));";
    gateSrc = gateSrc.replace(checkImportableAnchor, checkImportableOriginal);
    writeGate(dir, gateSrc);

    const resBefore = runGate(dir);
    assert.notEqual(resBefore.status, 0, `修前门应当非零退出（checkSyntax 应红），实际 exit ${resBefore.status}`);
    // 修前必须能看到针对 .tmp-neg-halfwrite.mjs 的 checkSyntax 失败
    const violBefore = violationLines(resBefore.out);
    assert.ok(violBefore.some((l) => l.includes('.tmp-neg-halfwrite.mjs') && /checkSyntax|无法被 Node 解析|语法错误/.test(l)),
      `修前违规里未点名 .tmp-neg-halfwrite.mjs 的 checkSyntax 失败：\n${violBefore.join('\n')}`);

    // 再跑修复后的门 —— 从 REPO 读取原版已修复的 check-structure.mjs
    // 判据：checkSyntax 和 checkImportable 不再因 .tmp-neg-halfwrite.mjs 而红
    // 其它违规（如数字对账）不计入本用例的判据
    writeGate(dir, readFileSync(join(REPO, GATE), 'utf8'));
    const resAfter = runGate(dir);
    const violAfter = violationLines(resAfter.out);
    assert.ok(!violAfter.some((l) => l.includes('.tmp-neg-halfwrite.mjs') && /checkSyntax|checkImportable|无法被 Node 解析|import.*失败/.test(l)),
      `修后 checkSyntax/checkImportable 仍因 .tmp-neg-halfwrite.mjs 红：\n${violAfter.join('\n')}\n${resAfter.out.slice(-800)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** 注入 .tmp-neg-999.mjs（完整但无意义）→ 修前 checkImportable 红、修后 checkImportable 不再因 .tmp-neg-* 红 */
test('O1 · 注入 .tmp-neg-999.mjs（完整但无导出）→ 修前 checkImportable 红、修后 checkImportable 不再因 .tmp-neg-* 红', () => {
  const dir = fixture();
  try {
    // 写入完整但无意义的脚本（有导出且探针有登记，调用即抛错）
    writeFileSync(join(dir, 'scripts', '.tmp-neg-999.mjs'), [
      '// 测试夹具：一个「调用即炸」的导出。仅存在于测试副本。',
      'export function tmpNeg999Fixture() { throw new TypeError("tmp-neg-999-fixture: 炸给你看"); }',
    ].join('\n'));

    // 先跑原版门（未应用修复）确认红 - 回退 checkImportable 过滤
    let gateSrc = readGate(dir);
    // 当前固定代码把点口径合进了同一个 filter，回退时把它拆掉
    const checkImportableAnchor = "    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !CLI_SCRIPTS.has(f) && !f.startsWith('.'));";
    const checkImportableOriginal = "    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !CLI_SCRIPTS.has(f));";
    gateSrc = gateSrc.replace(checkImportableAnchor, checkImportableOriginal);

    // 同时在 PROBE_ARGS 里登记该导出，零实参即可
    const probeAnchor = "  renderPng: '[]',";
    gateSrc = gateSrc.replace(probeAnchor, `  renderPng: '[]',\n  tmpNeg999Fixture: '[]',`);
    writeGate(dir, gateSrc);

    const resBefore = runGate(dir);
    assert.notEqual(resBefore.status, 0, `修前门应当非零退出（checkImportable 应红），实际 exit ${resBefore.status}`);
    // 修前必须能看到针对 .tmp-neg-999.mjs 的 checkImportable 失败
    const violBefore = violationLines(resBefore.out);
    const hasTmpNeg999Before = violBefore.some((l) => l.includes('.tmp-neg-999.mjs') && /import.*失败|导出函数时失败|import:|TypeError.*tmp-neg-999-fixture/.test(l));
    assert.ok(hasTmpNeg999Before,
      `修前违规里未点名 .tmp-neg-999.mjs 的 checkImportable 失败：\n${violBefore.join('\n')}`);

    // 再跑修复后的门 —— 从 REPO 读取原版已修复的 check-structure.mjs
    // 判据：checkImportable 不再因 .tmp-neg-999.mjs 而红
    // 其它违规不计入本用例的判据
    writeGate(dir, readFileSync(join(REPO, GATE), 'utf8'));
    const resAfter = runGate(dir);
    const violAfter = violationLines(resAfter.out);
    assert.ok(!violAfter.some((l) => l.includes('.tmp-neg-999.mjs') && /checkImportable|import.*失败|导出函数时失败/.test(l)),
      `修后 checkImportable 仍因 .tmp-neg-999.mjs 红：\n${violAfter.join('\n')}\n${resAfter.out.slice(-800)}`);
    // 同一口径的第四处（2026-12-12 验收保留意见）：checkUnregisteredExports 也必须
    // 跳过点开头的瞬态副本 —— 否则 .tmp-neg-999.mjs 的导出会在「⚠ 提示」里被点名
    // 「未登记」。输出里**任何位置**都不该再出现这个文件名。
    assert.ok(!resAfter.out.includes('.tmp-neg-999.mjs'),
      `修后输出仍点名 .tmp-neg-999.mjs（checkUnregisteredExports 没同步口径）：\n${resAfter.out.slice(-1500)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** git archive 解包副本：天然非 git（无 .git），`gitIgnoresPrivateDir()` 问 git
 *  得 status 128 → 回落展开判据。与 fixture()（cpSync 复制）的区别：形态更接近
 *  「发布包」，且 `tasks/runs` 只带 .gitkeep（archive 里的真实内容）。
 *
 *  **archive 的是 HEAD，被判的是工作树**：解包后把被测的两份源码（硬门本体与
 *  它的形状配置模块）从工作树盖进去 —— 本用例守的是**未提交的修改**，archive
 *  里没有它们。`.untildone/checks.json` 同盖，让副本跑的也是现行配置。 */
function archiveFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ow-probe-arch-'));
  const tar = spawnSync('git', ['archive', 'HEAD'], { cwd: REPO, maxBuffer: 1 << 28 });
  assert.equal(tar.status, 0, `git archive 失败：${tar.stderr && tar.stderr.toString()}`);
  const untar = spawnSync('tar', ['-x', '-C', dir], { input: tar.stdout });
  assert.equal(untar.status, 0, `tar 解包失败：${untar.stderr && untar.stderr.toString()}`);
  for (const f of ['check-structure.mjs', 'check-config.mjs']) {
    cpSync(join(REPO, 'scripts', f), join(dir, 'scripts', f));
  }
  cpSync(join(REPO, '.untildone', 'checks.json'), join(dir, '.untildone', 'checks.json'));
  return dir;
}

test('DF-115 · 非 git 副本里 .gitignore 完好时，tasks/runs 不再误报「未排除」（回落判据展开 glob）', () => {
  const dir = archiveFixture();
  try {
    // archive 里 tasks/runs 只有 .gitkeep（gitignore 生效过的痕迹），判据对象在盘上。
    assert.ok(existsSync(join(dir, 'tasks', 'runs', '.gitkeep')), '副本缺 tasks/runs/.gitkeep —— 夹具前提失效');
    assert.ok(!existsSync(join(dir, '.git')), '副本带着 .git —— archiveFixture 失效，测的就不是非 git 回落了');
    const res = runGate(dir);
    const viol = violationLines(res.out);
    assert.ok(!viol.some((l) => /\[tasks\/runs\]/.test(l)),
      `非 git 副本仍误报 tasks/runs —— 回落判据没展开 glob：\n${viol.join('\n')}\n${res.out.slice(-800)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DF-115 · 非 git 副本里种真 gitignore 违规（删规则 + 真台账文件）→ 门仍要红（不许修成全放行）', () => {
  const dir = archiveFixture();
  try {
    // 负向的一半：把 `tasks/runs/*` 与 `!tasks/runs/.gitkeep` 两条规则删掉，
    // 再放一个真实台账文件 —— 回落判据必须报出「未排除」，与 git 回路同判。
    const gi = join(dir, '.gitignore');
    writeFileSync(gi, readFileSync(gi, 'utf8')
      .replace(/^tasks\/runs\/\*\r?\n/m, '')
      .replace(/^!tasks\/runs\/\.gitkeep\r?\n/m, ''));
    assert.ok(!/^tasks\/runs\/\*$/m.test(readFileSync(gi, 'utf8')), '规则没删掉 —— 夹具前提失效');
    mkdirSync(join(dir, 'tasks', 'runs', 'x', 'ledgers'), { recursive: true });
    writeFileSync(join(dir, 'tasks', 'runs', 'x', 'ledgers', 'a.json'), '{"fake":"ledger"}\n');

    const res = runGate(dir);
    const viol = violationLines(res.out);
    assert.ok(viol.some((l) => /\[tasks\/runs\] 私有路径未在 \.gitignore 中排除/.test(l)),
      `种了真 gitignore 违规门却没红（回落判据被修成了放行）：\n${viol.join('\n')}\n${res.out.slice(-800)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (g) compileGitignoreRule 前导 / 锚定根语义（O2，单元级，从源码抽取）────
//
// 为什么不用「跑整门、看 exit code」：
//   · 门的 exit code 混进了与 gitignore 无关的违规（文档数字漂移），断言
//     `status === 0` 的用例在基线一漂就红，红了也说不清是谁的错 —— 2026-12-12
//     验收实测这三条就是这么全红的；
//   · 旧版所谓「负向」用例把 anchored 改成 false 后**仍断言门 exit 0** ——
//     行为坏没坏它都不看，证明不了锚定语义。
// 这两个函数是纯函数（输入 → 正则），从门源码里**抽取**（不是复制实现）后可以
// 直接钉住语义；负向用例把 anchored 改坏，断言行为真的翻转。

/** 从 check-structure.mjs 源码文本里抽出 globSegToRe 与 compileGitignoreRule。
 *  门本体 import 即执行全部门禁，没法直接 import；抽取锚在函数名与顶格 `}` 上，
 *  源码结构一改这里会以「前提失效」的形式红，而不是静默抽到半截。 */
function loadGitignoreRules(srcText) {
  const grab = (name) => {
    const start = srcText.indexOf(`function ${name}`);
    assert.ok(start >= 0, `源码里找不到 ${name} —— 抽取判据失效`);
    const end = srcText.indexOf('\n}', start);
    assert.ok(end > start, `${name} 的函数体边界（顶格 }）没找到 —— 抽取判据失效`);
    return srcText.slice(start, end + 2);
  };
  const code = `${grab('globSegToRe')}\n${grab('compileGitignoreRule')}\nreturn { compileGitignoreRule };`;
  return new Function(code)();
}

test('O2 · /rootonly.txt 锚定根：只匹配根层级，不递归子目录（与 git check-ignore 同判）', () => {
  const { compileGitignoreRule } = loadGitignoreRules(readFileSync(join(REPO, GATE), 'utf8'));
  const rooted = compileGitignoreRule('/rootonly.txt');
  assert.equal(rooted.test('rootonly.txt'), true, '/rootonly.txt 必须命中根级的 rootonly.txt');
  assert.equal(rooted.test('a/rootonly.txt'), false,
    '/rootonly.txt 不得命中子目录的 a/rootonly.txt（git check-ignore 答 NOT）');
  const unrooted = compileGitignoreRule('rootonly.txt');
  assert.equal(unrooted.test('rootonly.txt'), true, 'rootonly.txt（无前导 /）命中根级');
  assert.equal(unrooted.test('a/rootonly.txt'), true, 'rootonly.txt（无前导 /）按 git 语义命中任意层');
  const dist = compileGitignoreRule('/dist/');
  assert.equal(dist.dirOnly, true, '/dist/ 是目录规则');
  assert.equal(dist.test('dist'), true, '/dist/ 命中根级目录本身');
  assert.equal(dist.test('dist/x.mjs'), true, '/dist/ 命中根级目录里的内容');
  assert.equal(dist.test('a/dist'), false, '/dist/ 不得命中子目录同名目录');
  // F3（2026-12-13）：**非锚定**目录规则 `dist/` 必须命中任意层的同名目录 ——
  // git check-ignore 实测如此（临时仓 + core.excludesFile= 清空验证过）。
  const distAny = compileGitignoreRule('dist/');
  assert.equal(distAny.dirOnly, true, 'dist/ 是目录规则');
  assert.equal(distAny.test('dist'), true, 'dist/ 命中根级目录本身');
  assert.equal(distAny.test('dist/x'), true, 'dist/ 命中根级目录里的内容');
  assert.equal(distAny.test('a/dist'), true, 'dist/ 按 git 语义命中任意层同名目录（a/dist）');
  assert.equal(distAny.test('a/b/dist/x'), true, 'dist/ 命中任意层同名目录里的内容（a/b/dist/x）');
  assert.equal(distAny.test('adist'), false, 'dist/ 不得命中段内同名前缀（adist）');
  const logs = compileGitignoreRule('*.log');
  assert.equal(logs.test('a/b/c.log'), true, '*.log 命中任意层');
  const keep = compileGitignoreRule('!keep.txt');
  assert.equal(keep.negate, true, '! 前缀必须置 negate');
});

test('O2 负向 · 把 anchored 改坏 → /rootonly.txt 误判忽略 a/rootonly.txt（锚定语义真被验证）', () => {
  const src = readFileSync(join(REPO, GATE), 'utf8');
  // 复现**旧实现**的写法：去前导 `/` 之后与无前导规则同解（这正是被修掉的缺陷）。
  // 只把 anchored 置 false 是不够的 —— 路径还带着 `/`，正则一条也匹配不到，
  // 行为不会翻转，负向用例就抓不住回退（第一版负向用例这么错过）。
  const anchor = "  const anchored = r.startsWith('/');\n  if (anchored) r = r.slice(1);";
  const broken = src.replace(anchor,
    "  const anchored = false; // 故意破坏锚定\n  if (r.startsWith('/')) r = r.slice(1);");
  assert.notEqual(broken, src, '没有匹配到 anchored 判定 —— 本负向用例的前提失效');
  const { compileGitignoreRule: compileBroken } = loadGitignoreRules(broken);
  // 行为确实翻转：这正是上一个用例断言为 false 的那一格。若恢复逻辑被改回
  // 「去掉前导 / 后与无前导同解」，上一个用例红；若它被短路，这一条红。
  // 两条合起来才把锚定语义钉死。
  assert.equal(compileBroken('/rootonly.txt').test('a/rootonly.txt'), true,
    '破坏锚定后 /rootonly.txt 仍不命中 a/rootonly.txt —— 负向用例抓不住回退');
});

// ── (g2) F3：目录规则的 git 权威矩阵（2026-12-13）───────────────────────
//
// 非锚定目录规则 `dist/` 在 git 里命中**任意层**的同名目录（dist、dist/x、
// a/dist、a/b/dist/x），锚定 `/dist/` 只命中根层。用真实临时 git 仓问
// `git check-ignore` 作权威 —— 但两个坑必须显式规避（2026-12-13 本机实测）：
//   · 全局 excludesFile 会注入幽灵命中（本机全局 ignore 含
//     `**/.claude/settings.local.json`），必须 `-c core.excludesFile=` 清空；
//   · `--no-index` 下不存在的目录对 `dist/` 答 NO —— 目录类路径必须先 mkdir 建出。
//
// 只覆盖本仓 22 条规则的形状；`?` / `[...]` 仍不展开（既有注释口径）。取反规则
// （`!tasks/runs/.gitkeep`）与其配对规则按整文件顺序单独验 —— 单条隔离会失真。

/** 单条规则 × 一组路径：临时 git 仓 + check-ignore 对照 compileGitignoreRule。 */
function assertRuleAgainstGit(rule, paths, label) {
  const dir = mkdtempSync(join(tmpdir(), 'ow-gitrule-'));
  try {
    spawnSync('git', ['init', '-q', '.'], { cwd: dir });
    writeFileSync(join(dir, '.gitignore'), rule + '\n');
    for (const p of paths) {
      const segs = p.split('/');
      // 建出每一级父目录与路径本身（路径按目录建：目录规则的判据对象是目录；
      // 文件规则对「同名目录」的命中与对文件一致 —— 上面实测过）。
      for (let i = 1; i <= segs.length; i++) {
        mkdirSync(join(dir, ...segs.slice(0, i)), { recursive: true });
      }
    }
    const r = spawnSync('git', ['-c', 'core.excludesFile=', 'check-ignore', '--stdin'], {
      cwd: dir, input: paths.join('\n') + '\n', encoding: 'utf8',
    });
    assert.equal(r.status, 0, `${label}：git check-ignore 用法失败：${r.stderr}`);
    const gitYes = new Set((r.stdout || '').split('\n').filter(Boolean));
    const compiler = loadGitignoreRules(readFileSync(join(REPO, GATE), 'utf8')).compileGitignoreRule;
    const c = compiler(rule);
    for (const p of paths) {
      assert.equal(c.test(p), gitYes.has(p),
        `${label}：规则 ${JSON.stringify(rule)} 对路径 ${p} 与 git 不同判`
        + `（git=${gitYes.has(p)}，编译判据=${c.test(p)}）`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('F3 · 非锚定目录规则与锚定目录规则：git 权威矩阵逐规则同判', () => {
  // 本仓 `.gitignore` 全部 21 条非取反规则 × 各自的合成路径集（取反的一条
  // 与其配对规则按整文件顺序在下一个用例单独验）。规则表是 `.gitignore` 的
  // 形状快照 —— 新增规则时这里不会自动跟上，但新增规则本身有 `.gitignore`
  // 的改动可见；本用例守的是「已声明形状与 git 同判」。
  const RULE_PATHS = [
    ['.claude/settings.local.json', ['.claude/settings.local.json', 'a/.claude/settings.local.json']],
    ['CLAUDE.local.md', ['CLAUDE.local.md', 'a/CLAUDE.local.md']],
    ['*.local.md', ['x.local.md', 'a/b.local.md', 'x.local.md.bak']],
    ['local/', ['local', 'local/x', 'a/local', 'a/local/x', 'alocal']],
    ['tasks/runs/*', ['tasks/runs/x', 'tasks/runs/.gitkeep', 'a/tasks/runs/x']],
    ['.claude/.ow-*', ['.claude/.ow-gate-secret', '.claude/.ow-x', 'a/.claude/.ow-x', '.claude/x']],
    ['node_modules/', ['node_modules', 'node_modules/x', 'a/node_modules', 'a/node_modules/x']],
    ['*.log', ['x.log', 'a/b.log', 'x.logx']],
    ['tmp/', ['tmp', 'tmp/x', 'a/tmp', 'a/tmp/x', 'tmpx']],
    ['.tmp-analysis/', ['.tmp-analysis', '.tmp-analysis/x', 'a/.tmp-analysis', 'a/.tmp-analysis/x']],
    ['.tmp-*', ['.tmp-qa.json', 'a/.tmp-qa.json', '.tmp-analysis2']],
    ['.scratch/', ['.scratch', '.scratch/x', 'a/.scratch', 'a/.scratch/x']],
    ['.DS_Store', ['.DS_Store', 'a/.DS_Store']],
    ['Thumbs.db', ['Thumbs.db', 'a/Thumbs.db']],
    ['docs/research/2026-11-02-host-interfaces.md', ['docs/research/2026-11-02-host-interfaces.md', 'a/docs/research/2026-11-02-host-interfaces.md']],
    ['docs/research/2026-11-02-path-a-ipc.md', ['docs/research/2026-11-02-path-a-ipc.md']],
    ['docs/research/2026-11-02-path-a-recount.md', ['docs/research/2026-11-02-path-a-recount.md']],
    ['docs/research/2026-11-02-path-b-gateway.md', ['docs/research/2026-11-02-path-b-gateway.md']],
    ['docs/research/2026-11-02-path-b-recount.md', ['docs/research/2026-11-02-path-b-recount.md']],
    ['scripts/install/start-watch.vbs', ['scripts/install/start-watch.vbs', 'a/scripts/install/start-watch.vbs']],
    ['dist/', ['dist', 'dist/x', 'a/dist', 'a/dist/x', 'a/b/dist/x', 'adist']],
  ];
  // 与 .gitignore 的对账：规则表必须覆盖全部非取反规则（漏一条要红 —— 否则
  // 「矩阵只跑了一半」与「全部同判」同形）。
  const repoRules = readFileSync(join(REPO, '.gitignore'), 'utf8')
    .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const nonNegated = repoRules.filter((r) => !r.startsWith('!'));
  assert.deepEqual(RULE_PATHS.map(([r]) => r).sort(), [...nonNegated].sort(),
    '.gitignore 的规则集与 F3 矩阵的规则表不一致 —— 新增/删除规则时请同步本用例');
  for (const [rule, paths] of RULE_PATHS) {
    assertRuleAgainstGit(rule, paths, rule);
  }
});

test('F3 · 取反规则按整文件顺序验：!tasks/runs/.gitkeep 在 tasks/runs/* 之后把占位文件救回来', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ow-gitrule-neg-'));
  try {
    spawnSync('git', ['init', '-q', '.'], { cwd: dir });
    const rules = ['tasks/runs/*', '!tasks/runs/.gitkeep'];
    writeFileSync(join(dir, '.gitignore'), rules.join('\n') + '\n');
    mkdirSync(join(dir, 'tasks', 'runs'), { recursive: true });
    writeFileSync(join(dir, 'tasks', 'runs', '.gitkeep'), '');
    writeFileSync(join(dir, 'tasks', 'runs', 'x.json'), '');
    const paths = ['tasks/runs/x.json', 'tasks/runs/.gitkeep'];
    const r = spawnSync('git', ['-c', 'core.excludesFile=', 'check-ignore', '--stdin'], {
      cwd: dir, input: paths.join('\n') + '\n', encoding: 'utf8',
    });
    assert.equal(r.status, 0, `git check-ignore 用法失败：${r.stderr}`);
    const gitYes = new Set((r.stdout || '').split('\n').filter(Boolean));
    // 与门一致：从后往前找第一条命中的规则，取反则返回 false。
    const compiler = loadGitignoreRules(readFileSync(join(REPO, GATE), 'utf8')).compileGitignoreRule;
    const compiled = rules.map(compiler);
    const ours = (p) => {
      for (let i = compiled.length - 1; i >= 0; i--) {
        if (compiled[i].test(p)) return !compiled[i].negate;
      }
      return false;
    };
    for (const p of paths) {
      assert.equal(ours(p), gitYes.has(p),
        `取反顺序对 ${p} 与 git 不同判（git=${gitYes.has(p)}，判据=${ours(p)}）`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F3 有牙 · 把 dirOnly 分支换回旧式前缀匹配 → a/dist 不再命中（新语义真被验证）', () => {
  const src = readFileSync(join(REPO, GATE), 'utf8');
  // 旧实现：p === r || p.startsWith(r + '/') —— 非锚定 dist/ 对 a/dist 答 false。
  // 精确替换新加的段级分支断言块。
  const anchor = '    if (!anchored && !r.includes(\'/\')) {\n'
    + '      return { negate, dirOnly, test: (p) => p.split(\'/\').some((seg) => re.test(seg)) };\n'
    + '    }';
  assert.ok(src.includes(anchor), '没有匹配到 F3 的段级分支 —— 本负向用例的前提失效');
  const broken = src.replace(anchor, '    // 故意回退：段级匹配缺失');
  const { compileGitignoreRule: compileBroken } = loadGitignoreRules(broken);
  assert.equal(compileBroken('dist/').test('a/dist'), false,
    '回退后 dist/ 仍命中 a/dist —— 负向用例抓不住回退');
  assert.equal(compileBroken('dist/').test('dist'), true,
    '回退后 dist/ 不再命中根级 dist —— 回退形态与旧实现不一致');
});

// ── (h) O3 checkDocConstants export const 检测（2026-12-12）────────────────────

/** 验证 checkDocConstants 能识别 export const 形态的常量。
 *
 *  旧正则 ^const ([A-Z][A-Z0-9_]{2,}) = 不匹配 export const。
 *  新正则 ^(export\s+)?const\s+([A-Z_][A-Z0-9_]{2,})\s*=\s*(\d[\d_]*) 匹配两种形态，
 *  且把键名存为无 export 前缀的常量名（如 export const MAX_BLOCKS = 6 → MAX_BLOCKS）。
 *
 *  负向验证：把 README 里的 MAX_BLOCKS = 6 改成 MAX_BLOCKS = 7 → 门必须红并点名 consts。 */
test('O3 · checkDocConstants 识别 export const 形态；README 数字改错 → 门红点名 consts', () => {
  const dir = fixture();
  try {
    // 1) 正向：副本里的 MAX_BLOCKS (stop-verify-hook.mjs:91) 是 export const，
    //    README 第 214 行写 `MAX_BLOCKS = 6` → checkDocConstants 应该匹配上且通过
    let res = runGate(dir);
    const viol = violationLines(res.out);
    assert.ok(!viol.some((l) => /MAX_BLOCKS/.test(l)),
      `export const MAX_BLOCKS 被误报为不一致（新正则没生效）：\n${viol.join('\n')}\n${res.out.slice(-800)}`);

    // 2) 负向：把 README 第 214 行的 `MAX_BLOCKS = 6` 改成 `MAX_BLOCKS = 7`
    const readme = join(dir, 'README.md');
    const readmeText = readFileSync(readme, 'utf8');
    const before = readmeText.replace('`MAX_BLOCKS = 6`', '`MAX_BLOCKS = 7`');
    assert.notEqual(before, readmeText, '没匹配到 README 第 214 行 MAX_BLOCKS —— 夹具前提失效');
    writeFileSync(readme, before);

    res = runGate(dir);
    const viol2 = violationLines(res.out);
    assert.ok(viol2.some((l) => /MAX_BLOCKS = 7/.test(l) && /而 .*stop-verify-hook\.mjs 里是 6/.test(l)),
      `README MAX_BLOCKS 改错后门未红点名 consts 不一致：\n${viol2.join('\n')}\n${res.out.slice(-800)}`);

    // 3) 恢复 README → 门回绿（仅对 docConstants 这项；其它项可能因副本基线红不计入）
    const restored = before.replace('`MAX_BLOCKS = 7`', '`MAX_BLOCKS = 6`');
    writeFileSync(readme, restored);
    res = runGate(dir);
    const viol3 = violationLines(res.out);
    assert.ok(!viol3.some((l) => /MAX_BLOCKS/.test(l) && /而 .*stop-verify-hook\.mjs 里是/.test(l)),
      `恢复 README 后 MAX_BLOCKS 仍报 consts 不一致：\n${viol3.join('\n')}\n${res.out.slice(-800)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (i) DF-061：checkDocCommands 的扫描范围 = LIVING_DOCS ∪ 所有 SKILL.md ──

test('DF-061 · README（LIVING_DOCS）里不存在的 --flag 与第二份 SKILL 的坏命令都必须被抓到', () => {
  const dir = fixture();
  try {
    // 半 1：LIVING_DOCS（README）里的 --flag 校验。DF-061 的修复曾把 LIVING_DOCS
    // 整段**换成**只扫 SKILL —— README 里不存在的参数从此没人抓
    // （2026-12-12 验收实测：HEAD 的门报「不支持的参数」，只扫 SKILL 的版本不报）。
    const readme = join(dir, 'README.md');
    writeFileSync(readme, readFileSync(readme, 'utf8') + '\nnode scripts/watch.mjs --no-such-flag-qa\n');
    // 半 2：第二份 SKILL.md —— DF-061 的原病（加了没人管）。
    mkdirSync(join(dir, '.claude', 'skills', 'hotfix-qa'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'hotfix-qa', 'SKILL.md'), [
      '# hotfix-qa（测试夹具：第二份 SKILL）',
      '',
      'node scripts/this-does-not-exist-qa.mjs --bogus-qa',
      '',
    ].join('\n'));

    const res = runGate(dir);
    const viol = violationLines(res.out);
    assert.ok(viol.some((l) => l.includes('[README.md]') && l.includes('--no-such-flag-qa')),
      `README 里的未知参数没被 checkDocCommands 抓到 —— LIVING_DOCS 扫描被 SKILL 扫描替换掉了：\n${viol.join('\n')}`);
    assert.ok(viol.some((l) => l.includes('hotfix-qa') && l.includes('this-does-not-exist-qa.mjs')),
      `第二份 SKILL.md 的坏命令没被 checkDocCommands 抓到 —— 只扫 LIVING_DOCS 的老病回来了：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (i2) M1：wiring 判据只对调度入口成立（2026-12-13）───────────────────
//
// M1（PR #3 的回归）：`checkInboxWiring` / `checkPromptWiring` 被改成对
// `discoverSkillFiles()` 的全部 SKILL 无条件套用「调度入口必须引用 asked.mjs /
// validate-run.mjs / --health / --inbox / compose-agent-prompt / --context-from」，
// 一个只做局部修复的良性第二技能因此被系统性误红（实测 6 条违规）。
//
// 判据收回到：`CFG.skillPath` ∪ 显式自声明 dispatch 角色（任意一行 trim 后
// 严格等于 `<!-- untildone:dispatch-role -->`）。DF-061 的 checkDocCommands
// 本体**不**收窄 —— 见下面第二个用例。

const DISPATCH_MARK = '<!-- untildone:dispatch-role -->';

/** 只取点名某个 SKILL 路径的违规行。全局 exit 0 不作断言：
 *  副本基线可能因与本用例无关的数字对账而红（文件头注释的既有口径）。 */
const namedViolations = (out, needle) => violationLines(out).filter((l) => l.includes(needle));

test('M1 · 良性第二技能不承担调度 → 零条 wiring 违规点名它（修前 6 条全指向它）', () => {
  const dir = fixture();
  try {
    mkdirSync(join(dir, '.claude', 'skills', 'hotfix'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'hotfix', 'SKILL.md'),
      '# hotfix\n\n处理紧急修复的最小技能，不涉及后台监控。\n');
    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/hotfix/SKILL.md');
    assert.equal(named.length, 0,
      `良性第二技能被 wiring 判据误红（M1 回归）：\n${named.join('\n')}\n${res.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 负向对偶一 · 同技能写坏命令 → checkDocCommands 仍红并点名（DF-061 本体不许缩）', () => {
  const dir = fixture();
  try {
    mkdirSync(join(dir, '.claude', 'skills', 'hotfix'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'hotfix', 'SKILL.md'),
      '# hotfix\n\n处理紧急修复的最小技能，不涉及后台监控。\n\n'
      + 'node scripts/this-does-not-exist-qa.mjs --bogus-qa\n');
    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/hotfix/SKILL.md');
    assert.ok(named.some((l) => l.includes('this-does-not-exist-qa.mjs')),
      `良性技能里的坏命令没被 checkDocCommands 抓到（扫描范围跟着 wiring 缩了）：\n${named.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 负向对偶二 · 自声明 dispatch 的第二技能缺 wiring → 6 条违规点名它', () => {
  const dir = fixture();
  try {
    mkdirSync(join(dir, '.claude', 'skills', 'hotfix-dispatch'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'hotfix-dispatch', 'SKILL.md'),
      `# hotfix-dispatch\n\n${DISPATCH_MARK}\n\n处理紧急修复的最小技能。\n`);
    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/hotfix-dispatch/SKILL.md');
    for (const needle of ['asked.mjs', 'validate-run.mjs', '--health', '--inbox',
      'compose-agent-prompt', '--context-from']) {
      assert.ok(named.some((l) => l.includes(needle)),
        `自声明 dispatch 的技能缺 ${needle} 时没有被点名：\n${named.join('\n')}`);
    }
    assert.equal(named.length, 6,
      `自声明 dispatch 的技能应有 6 条 wiring 违规，实际 ${named.length} 条：\n${named.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 保住 oversight · 调度入口（CFG.skillPath）移掉 asked.mjs 仍红并点名', () => {
  const dir = fixture();
  try {
    const skill = join(dir, '.claude', 'skills', 'oversight', 'SKILL.md');
    const text = readFileSync(skill, 'utf8');
    const broken = text.split('asked.mjs').join('asked-removed-qa');
    assert.notEqual(broken, text, '没有在 oversight/SKILL.md 里找到 asked.mjs —— 夹具前提失效');
    writeFileSync(skill, broken);
    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/oversight/SKILL.md');
    assert.ok(named.some((l) => l.includes('asked.mjs')),
      `调度入口移掉 asked.mjs 后没有被点名：\n${named.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 有牙 · 把两个 wiring 检查改回 discoverSkillFiles() → 良性技能用例变红；恢复后回绿', () => {
  const dir = fixture();
  try {
    // 撤回形态：判据范围回到「全部 SKILL」—— 这正是 PR #3 引入的回归。
    const gatePath = join(dir, GATE);
    const original = readFileSync(gatePath, 'utf8');
    const anchor = '  const skillFiles = dispatchSkillFiles();\n  for (const skillPath of skillFiles) {';
    const count = original.split(anchor).length - 1;
    assert.equal(count, 2, `应当恰好有两个 check 使用 dispatchSkillFiles()，实际 ${count} —— 本负向用例前提失效`);
    writeFileSync(gatePath, original.split(anchor).join(
      '  const skillFiles = discoverSkillFiles();\n  for (const skillPath of skillFiles) {'));
    mkdirSync(join(dir, '.claude', 'skills', 'hotfix'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'hotfix', 'SKILL.md'),
      '# hotfix\n\n处理紧急修复的最小技能，不涉及后台监控。\n');
    let res = runGate(dir);
    let named = namedViolations(res.out, '.claude/skills/hotfix/SKILL.md');
    assert.ok(named.length >= 1,
      `撤回 M1 后良性技能没有变红 —— 正向用例抓不住回退：\n${named.join('\n')}`);

    // 恢复修法：同一副本、同一技能，必须回到零条。
    writeFileSync(gatePath, original);
    res = runGate(dir);
    named = namedViolations(res.out, '.claude/skills/hotfix/SKILL.md');
    assert.equal(named.length, 0,
      `恢复修法后良性技能仍被点名：\n${named.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (i2b) M1 残余：调度入口不得因字符串比较形状被静默排除（2026-12-13）──
//
// 批判路实测（2026-12-13）：`dispatchSkillFiles()` 若只用
// `relOf(abs) === CFG.skillPath` 字符串全等识别调度入口，两种情形会让入口
// 被整个排除、wiring 判据一条不跑、门 exit 0：
//   · Windows 大小写不敏感：skillPath 写 `Oversight`、磁盘是 `oversight` ——
//     join(ROOT, skillPath) 读得到真文件，但发现集里的磁盘名与配置不等；
//   · skillPath 位于 `.claude/skills/` 之外：discoverSkillFiles() 扫不到它。
// 同一棵树上 8de25bb 的门都会红（它直接 join(ROOT, skillPath) 读）。
// 修法：种子路径 `join(ROOT, CFG.skillPath)` 按物理路径并入扫描集合。

/** 把副本里的 dispatchSkillFiles 整体换回「仅字符串全等」的旧形态。 */
function revertDispatchSeeding(dir) {
  const gatePath = join(dir, GATE);
  const src = readFileSync(gatePath, 'utf8');
  const start = src.indexOf('function dispatchSkillFiles');
  assert.ok(start >= 0, '源码里找不到 dispatchSkillFiles —— 本负向用例前提失效');
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, 'dispatchSkillFiles 的函数体边界（顶格 }）没找到 —— 本负向用例前提失效');
  const old = [
    'function dispatchSkillFiles() {',
    '  return discoverSkillFiles().filter((abs) => {',
    '    if (relOf(abs) === CFG.skillPath) return true;',
    "    let t = '';",
    "    try { t = readFileSync(abs, 'utf8'); } catch { return false; }",
    '    return t.split(\'\\n\').some((line) => line.trim() === DISPATCH_ROLE_LINE);',
    '  });',
    '}',
  ].join('\n');
  writeFileSync(gatePath, src.slice(0, start) + old + src.slice(end + 2));
  return src;
}

test('M1 残余 · skillPath 大小写与磁盘不一致（Windows 不敏感 / Linux 回退）：入口移掉 asked.mjs 仍红', () => {
  const dir = fixture();
  try {
    const cfgPath = join(dir, '.untildone', 'checks.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.skillPath = '.claude/skills/Oversight/SKILL.md';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const skill = join(dir, '.claude', 'skills', 'oversight', 'SKILL.md');
    const text = readFileSync(skill, 'utf8');
    const broken = text.split('asked.mjs').join('asked-removed-qa');
    assert.notEqual(broken, text, '没有在 oversight/SKILL.md 里找到 asked.mjs —— 夹具前提失效');
    writeFileSync(skill, broken);

    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/oversight/SKILL.md');
    assert.ok(named.some((l) => l.includes('asked.mjs')),
      `大小写不一致的 skillPath 把调度入口排除在 wiring 之外（M1 残余回归）：\n${named.join('\n')}\n${res.out.slice(-1200)}`);

    // 有牙：同一副本把种子并入逻辑撤回（仅字符串全等）→ 同一夹具必须静默。
    // 断言「门真的跑出了一个裁决」——否则撤回形态若直接语法崩，下面的「没点名」
    // 会因为根本没产出违规而假通过。
    const original = revertDispatchSeeding(dir);
    const resOld = runGate(dir);
    assert.match(resOld.out, /项违规|全部通过/, `撤回种子并入后的门没有产出裁决（可能崩溃）：\n${resOld.out.slice(-800)}`);
    const namedOld = namedViolations(resOld.out, '.claude/skills/oversight/SKILL.md');
    assert.ok(!namedOld.some((l) => l.includes('asked.mjs')),
      `撤回种子并入后大小写夹具仍被点名 —— 正向用例抓不住回退：\n${namedOld.join('\n')}`);
    // 恢复修法后回红，证明是修法本身在承重。
    writeFileSync(join(dir, GATE), original);
    const resBack = runGate(dir);
    assert.ok(namedViolations(resBack.out, '.claude/skills/oversight/SKILL.md').some((l) => l.includes('asked.mjs')),
      `恢复种子并入后大小写夹具没有回红：\n${resBack.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 残余 · skillPath 在 .claude/skills 之外：入口移掉 asked.mjs 仍红（8de25bb 的行为）', () => {
  const dir = fixture();
  try {
    const cfgPath = join(dir, '.untildone', 'checks.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.skillPath = 'skills/oversight/SKILL.md';
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    mkdirSync(join(dir, 'skills', 'oversight'), { recursive: true });
    const text = readFileSync(join(dir, '.claude', 'skills', 'oversight', 'SKILL.md'), 'utf8');
    const broken = text.split('asked.mjs').join('asked-removed-qa');
    assert.notEqual(broken, text, '没有在 oversight/SKILL.md 里找到 asked.mjs —— 夹具前提失效');
    writeFileSync(join(dir, 'skills', 'oversight', 'SKILL.md'), broken);

    const res = runGate(dir);
    const named = namedViolations(res.out, 'skills/oversight/SKILL.md');
    assert.ok(named.some((l) => l.includes('asked.mjs')),
      `.claude/skills 之外的调度入口被排除在 wiring 之外（M1 残余回归）：\n${named.join('\n')}\n${res.out.slice(-1200)}`);

    // 有牙：撤种子并入 → 同一夹具静默；恢复后回红。
    const original = revertDispatchSeeding(dir);
    const resOld = runGate(dir);
    assert.match(resOld.out, /项违规|全部通过/, `撤回种子并入后的门没有产出裁决（可能崩溃）：\n${resOld.out.slice(-800)}`);
    const namedOld = namedViolations(resOld.out, 'skills/oversight/SKILL.md');
    assert.ok(!namedOld.some((l) => l.includes('asked.mjs')),
      `撤回种子并入后外目录夹具仍被点名 —— 正向用例抓不住回退：\n${namedOld.join('\n')}`);
    writeFileSync(join(dir, GATE), original);
    const resBack = runGate(dir);
    assert.ok(namedViolations(resBack.out, 'skills/oversight/SKILL.md').some((l) => l.includes('asked.mjs')),
      `恢复种子并入后外目录夹具没有回红：\n${resBack.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (i2c) M1 残余：roster 目录不是调度判据的盲区（2026-12-14）───────────
//
// 红队实测（2026-12-14）：`discoverSkillFiles()` 按原意排除 `roster/`，于是
// `.claude/skills/roster/wrapper/SKILL.md` 里写 `<!-- untildone:dispatch-role -->`
// 自声明调度入口、缺 asked.mjs，6 条 wiring 判据一条都不跑、门 exit 0。
// 同一技能里写坏命令也不会被 checkDocCommands 抓（roster 排除对两者都生效）——
// 修法选 (a)：只把 roster 下**含标记行**的 SKILL 并入 dispatchSkillFiles()；
// 非 dispatch 的 roster 技能不受 wiring 判据，checkDocCommands 的 roster 排除不变。

/** 把副本里 dispatchSkillFiles() 的 roster 并入整段删掉（保留种子并入逻辑），
 *  用于验证「roster 盲区」用例有牙：撤回后同一夹具必须静默。 */
function revertRosterInclusion(dir) {
  const gatePath = join(dir, GATE);
  const src = readFileSync(gatePath, 'utf8');
  const start = src.indexOf("  const rosterRoot = join(ROOT, '.claude', 'skills', 'roster');");
  assert.ok(start >= 0, '源码里找不到 roster 并入段 —— 本负向用例前提失效');
  const endMark = '    walkRoster(rosterRoot);\n  }\n';
  const end = src.indexOf(endMark, start);
  assert.ok(end > start, 'roster 并入段的结尾没找到 —— 本负向用例前提失效');
  writeFileSync(gatePath, src.slice(0, start) + src.slice(end + endMark.length));
  return src;
}

test('M1 残余 · roster 下自声明 dispatch 的技能缺 wiring → 6 条违规点名它（修前静默放行）', () => {
  const dir = fixture();
  try {
    mkdirSync(join(dir, '.claude', 'skills', 'roster', 'wrapper'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'roster', 'wrapper', 'SKILL.md'),
      `# wrapper\n\n${DISPATCH_MARK}\n\n调度入口候选技能。\n`);
    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/roster/wrapper/SKILL.md');
    for (const needle of ['asked.mjs', 'validate-run.mjs', '--health', '--inbox',
      'compose-agent-prompt', '--context-from']) {
      assert.ok(named.some((l) => l.includes(needle)),
        `roster 下自声明 dispatch 的技能缺 ${needle} 时没有被点名（roster 盲区）：\n${named.join('\n')}\n${res.out.slice(-1200)}`);
    }
    assert.equal(named.length, 6,
      `roster 下自声明 dispatch 的技能应有 6 条 wiring 违规，实际 ${named.length} 条：\n${named.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 残余 · roster 下良性技能（无标记行）→ 零条 wiring 违规点名它', () => {
  const dir = fixture();
  try {
    mkdirSync(join(dir, '.claude', 'skills', 'roster', 'benign'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'roster', 'benign', 'SKILL.md'),
      '# benign\n\n良性候选技能，不涉及调度。\n');
    const res = runGate(dir);
    const named = namedViolations(res.out, '.claude/skills/roster/benign/SKILL.md');
    assert.equal(named.length, 0,
      `良性 roster 技能被 wiring 判据误红：\n${named.join('\n')}\n${res.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M1 残余有牙 · 撤回 roster 并入 → roster 下自声明 dispatch 的夹具静默；恢复后回红', () => {
  const dir = fixture();
  try {
    mkdirSync(join(dir, '.claude', 'skills', 'roster', 'wrapper'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'roster', 'wrapper', 'SKILL.md'),
      `# wrapper\n\n${DISPATCH_MARK}\n\n调度入口候选技能。\n`);

    const original = revertRosterInclusion(dir);
    const resOld = runGate(dir);
    assert.match(resOld.out, /项违规|全部通过/, `撤回 roster 并入后的门没有产出裁决（可能崩溃）：\n${resOld.out.slice(-800)}`);
    const namedOld = namedViolations(resOld.out, '.claude/skills/roster/wrapper/SKILL.md');
    assert.equal(namedOld.length, 0,
      `撤回 roster 并入后 roster 夹具仍被点名 —— 正向用例抓不住回退：\n${namedOld.join('\n')}`);

    writeFileSync(join(dir, GATE), original);
    const resBack = runGate(dir);
    assert.equal(namedViolations(resBack.out, '.claude/skills/roster/wrapper/SKILL.md').length, 6,
      `恢复 roster 并入后 roster 夹具没有回红 6 条：\n${resBack.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (i3) F1/F2：checkDocConstants 收表口径（2026-12-13）──────────────────

/** 往副本 README 里追加一行声明，跑门，返回违反 checkDocConstants 的行。
 *  副本用完由调用方删除（每个 claim 一个独立副本，互不污染）。 */
function gateWithDocClaim(extra) {
  const dir = fixture();
  const readme = join(dir, 'README.md');
  writeFileSync(readme, readFileSync(readme, 'utf8') + '\n' + extra + '\n');
  const res = runGate(dir);
  const viol = violationLines(res.out).filter((l) => l.includes('[README.md]') && /而 scripts\//.test(l));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, res, viol, cleanup };
}

test('F1 · 表达式/小数/歧义键：活文档写任意值零违规（修前 DAY=86400000 红「是 24」）', () => {
  // DAY / HOUR 是表达式（24 * HOUR、60 * MINUTE）：旧表截成前缀数字 24 / 60。
  // STALL_THRESHOLD 是小数 0.2：旧表截成 0 —— 注意文档声明正则本身只匹配整数
  // 声明（`X = 0.2` 根本不进扫描），所以用整数声明 `= 5` 才真正走到「源码是小数
  // 0.2、文档写 5」这条分支（修前红「里是 0」，修后按小数跳过、仅 ⚠）。
  // MAX_READ_BYTES 两个文件各有一份表达式（前缀 256 与 4 不同）：歧义键应整键跳过。
  for (const claim of ['`DAY = 86400000`', '`HOUR = 60`', '`STALL_THRESHOLD = 5`', '`MAX_READ_BYTES = 1`']) {
    const { dir, res, viol, cleanup } = gateWithDocClaim(claim);
    try {
      assert.equal(viol.length, 0,
        `${claim} 被 checkDocConstants 误判（表达式/小数/歧义键应跳过）：\n${viol.join('\n')}\n${res.out.slice(-1200)}`);
    } finally { cleanup(); }
  }
});

test('F1 · 纯字面量绑定不回归：README 的 MAX_BLOCKS = 6 改 7 → 门红并点名 stop-verify-hook.mjs', () => {
  const dir = fixture();
  try {
    const readme = join(dir, 'README.md');
    const text = readFileSync(readme, 'utf8');
    const broken = text.replace('`MAX_BLOCKS = 6`', '`MAX_BLOCKS = 7`');
    assert.notEqual(broken, text, '没匹配到 README 里的 MAX_BLOCKS = 6 —— 夹具前提失效');
    writeFileSync(readme, broken);
    const res = runGate(dir);
    const viol = violationLines(res.out).filter((l) => l.includes('[README.md]') && /MAX_BLOCKS/.test(l));
    assert.ok(viol.some((l) => /MAX_BLOCKS = 7/.test(l) && /stop-verify-hook\.mjs 里是 6/.test(l)),
      `README MAX_BLOCKS 改错后门未红点名 stop-verify-hook.mjs：\n${viol.join('\n')}\n${res.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F1 有牙 · 把收表正则换回旧的前缀形态 → DAY=86400000 变红（正向用例抓得住回退）', () => {
  const dir = fixture();
  try {
    // 旧形态：LITERAL_RE 只取数字前缀，尾部不再要求干净 —— 表达式/小数重新入表。
    const gatePath = join(dir, GATE);
    const src = readFileSync(gatePath, 'utf8');
    const anchor = '  const LITERAL_RE = /^(\\d[\\d_]*)(\\s*;\\s*(?:\\/\\/[^\\n]*)?|\\s*(?:\\/\\/[^\\n]*)?)$/;';
    assert.ok(src.includes(anchor), '没有匹配到 LITERAL_RE —— 本负向用例前提失效');
    writeFileSync(gatePath, src.replace(anchor, '  const LITERAL_RE = /^(\\d[\\d_]*)/;'));
    const readme = join(dir, 'README.md');
    writeFileSync(readme, readFileSync(readme, 'utf8') + '\n`DAY = 86400000`\n');
    const res = runGate(dir);
    const viol = violationLines(res.out).filter((l) => l.includes('[README.md]') && /DAY/.test(l));
    assert.ok(viol.some((l) => /DAY = 86400000/.test(l) && /watch\.mjs 里是 24/.test(l)),
      `撤回 F1 收表口径后 DAY=86400000 没有变红 —— 正向用例抓不住回退：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F2 · scripts/ 下的点文件不参与常量对照（.tmp-neg-shadow.mjs 的键不被读）', () => {
  const dir = fixture();
  try {
    // 唯一键 QA_SHADOW_KEY 只在点文件里声明；README 写一个假值。
    // 若点文件被读入表（F2 修前），README 会被判「与 .tmp-neg-shadow.mjs 不一致」而红。
    writeFileSync(join(dir, 'scripts', '.tmp-neg-shadow.mjs'),
      'export const QA_SHADOW_KEY = 111;\nexport const MAX_BLOCKS = 999;\n');
    const readme = join(dir, 'README.md');
    writeFileSync(readme, readFileSync(readme, 'utf8') + '\n`QA_SHADOW_KEY = 222`\n');
    const res = runGate(dir);
    const viol = violationLines(res.out);
    assert.ok(!viol.some((l) => l.includes('QA_SHADOW_KEY')),
      `点文件被 checkDocConstants 读入表（F2 回归）：\n${viol.join('\n')}\n${res.out.slice(-1200)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('F2 有牙 · 去掉点文件过滤 → QA_SHADOW_KEY 的假值红回来（正向用例抓得住回退）', () => {
  const dir = fixture();
  try {
    const gatePath = join(dir, GATE);
    const src = readFileSync(gatePath, 'utf8');
    const anchor = 'for (const f of readdirSync(dir).filter((x) => x.endsWith(\'.mjs\') && !x.endsWith(\'.test.mjs\') && !x.startsWith(\'.\'))) {';
    assert.ok(src.includes(anchor), '没有匹配到 checkDocConstants 的文件过滤 —— 本负向用例前提失效');
    writeFileSync(gatePath, src.replace(anchor,
      'for (const f of readdirSync(dir).filter((x) => x.endsWith(\'.mjs\') && !x.endsWith(\'.test.mjs\'))) {'));
    writeFileSync(join(dir, 'scripts', '.tmp-neg-shadow.mjs'),
      'export const QA_SHADOW_KEY = 111;\nexport const MAX_BLOCKS = 999;\n');
    const readme = join(dir, 'README.md');
    writeFileSync(readme, readFileSync(readme, 'utf8') + '\n`QA_SHADOW_KEY = 222`\n');
    const res = runGate(dir);
    const viol = violationLines(res.out).filter((l) => l.includes('QA_SHADOW_KEY'));
    assert.ok(viol.length >= 1,
      `撤回 F2 点过滤后 QA_SHADOW_KEY 没有变红 —— 正向用例抓不住回退：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (j) DF-067：脚本可达性 —— 真孤儿点名 + 测试夹具自声明放行 ─────────────

test('DF-067 · 无入口引用/无 import 的孤儿脚本 → 门红点名；带 @gate-test-fixture 自声明 → 不点名', () => {
  const dir = fixture();
  try {
    const orphan = join(dir, 'scripts', 'qa-orphan-fixture.mjs');
    writeFileSync(orphan, '// 没有入口引用、没有被任何模块 import 的脚本\nexport const QA_ORPHAN = 1;\n');
    let res = runGate(dir);
    let viol = violationLines(res.out);
    assert.ok(viol.some((l) => l.includes('qa-orphan-fixture.mjs') && l.includes('真孤儿')),
      `孤儿脚本没有被 checkScriptReachability 点名：\n${viol.join('\n')}`);
    // 正向对照：同一文件加一行自声明 → 不再是本检查的对象。
    // 自声明是显式的、可 grep 的口子（与 checkAgentReachability 的
    // `dispatched-by: other` 同类），测试夹具靠它把「仅存在于副本」讲清楚。
    writeFileSync(orphan, '// @gate-test-fixture（仅存在于测试副本）\nexport const QA_ORPHAN = 1;\n');
    res = runGate(dir);
    viol = violationLines(res.out);
    assert.ok(!viol.some((l) => l.includes('qa-orphan-fixture.mjs') && l.includes('真孤儿')),
      `带 @gate-test-fixture 自声明的夹具仍被当孤儿：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── (k) F4：动态 import 也算「被 import」（2026-12-13）────────────────────
//
// 旧判据只认静态 `from './x.mjs'`。本仓 watch.mjs 用 `await import('./notify.mjs')`
// 加载模块 —— 一个「只被动态 import、不在任何入口文本出现」的模块会被误判真孤儿。

test('F4 · 只被动态 import 的模块不判真孤儿；真孤儿仍红（撤回动态识别则红）', () => {
  const dir = fixture();
  try {
    // 父子夹具：父带 @gate-test-fixture（它不是真孤儿），child 只被父动态 import。
    writeFileSync(join(dir, 'scripts', 'qa-dyn-parent.mjs'), [
      '// @gate-test-fixture（仅存在于测试副本）',
      'export async function loadChild() { return import("./qa-dyn-child.mjs"); }',
    ].join('\n'));
    writeFileSync(join(dir, 'scripts', 'qa-dyn-child.mjs'),
      'export const QA_DYN_CHILD = 1;\n');
    let res = runGate(dir);
    let viol = violationLines(res.out);
    assert.ok(!viol.some((l) => l.includes('qa-dyn-child.mjs') && l.includes('真孤儿')),
      `只被动态 import 的模块被误判真孤儿（F4 回归）：\n${viol.join('\n')}`);

    // 有牙：在副本里把动态正则撤回（只留静态），同一夹具必须变红。
    const gatePath = join(dir, GATE);
    let src = readFileSync(gatePath, 'utf8');
    const dynAnchor = "  const dynamicImportRe = /import\\s*\\(\\s*['\"]\\.\\/([A-Za-z0-9_.-]+)\\.mjs['\"]\\s*\\)/g;\n";
    assert.ok(src.includes(dynAnchor), '没有匹配到 dynamicImportRe 行 —— 本负向用例的前提失效');
    src = src.replace(dynAnchor, '');
    // 对应收集循环里的第二条 matchAll 也要摘掉（只摘定义会让代码引用未定义变量直接炸，
    // 那是语法/引用错误而不是「动态识别被撤回」的干净回退）。
    const dynLoop = "      for (const m of src.matchAll(dynamicImportRe)) {\n        importedModules.add(m[1] + '.mjs');\n      }\n";
    assert.ok(src.includes(dynLoop), '没有匹配到动态 import 收集循环 —— 本负向用例的前提失效');
    src = src.replace(dynLoop, '');
    writeFileSync(gatePath, src);
    res = runGate(dir);
    viol = violationLines(res.out);
    assert.ok(viol.some((l) => l.includes('qa-dyn-child.mjs') && l.includes('真孤儿')),
      `撤回动态 import 识别后 child 没有被判真孤儿 —— 正向用例抓不住回退：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
