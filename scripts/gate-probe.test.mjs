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
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');

/** 整仓临时副本（与 dispatch-coverage.test.mjs 同一份排除表：不带 .git /
 *  dist / node_modules / tasks/runs / 点开头的临时目录）。 */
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
      if (/\/\.(mkbefore|tmp)/.test(r) || /\.tmp\./.test(r)) return false;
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
