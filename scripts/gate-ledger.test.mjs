// checkLedger 台账判据的回归测试（DF-122）：**把台账写坏，门必须红**。
//
// ## 守的是什么
//
// `checkLedger()` 在 DF-122 之前只认 `\[([a-z]+)\]`：`[partially fixed]`（带空格）
// 与 `[bogus-state]`（带连字符）一条都匹配不上 —— 72 条台账里 2 条真实债务完全
// 隐形，而屏幕是绿的。修后的判据分两层：
//
//   · **判据一（标题格式）**：每个 `^### DF-` 标题必须形如 `DF-三位数字 [枚举状态]`，
//     否则红 —— 格式不合的标题会被枚举校验、open 计数、README 对账**全部静默跳过**，
//     「静默少数」正是 2026-11-21 付过学费的洞（DF-043/DF-070 隐形）。
//   · **判据二（开放条目的状态行）**：状态属于开放类（open / triaged / scheduled /
//     partially fixed）的条目，正文必须有 `**状态**：` 行，否则红。
//     已收口条目（fixed / wontfix）豁免 —— 给 98 条历史条目补零信息状态行是
//     用格式噪声换绿灯。
//
// ## 为什么用最小台账夹具、不读真实台账
//
// 真实台账随工作流每天在动（新增条目、状态翻转）。拿它当输入的测试会随数据漂移
// 而 flaky —— 「断言它此刻有 open 项」明天可能就不成立。所以这里在临时目录里
// 造**最小**的 `tasks/dev-findings.md`，每个用例只包含判定它所需要的那几行。
// 判据本体不复制：测试把台账写坏后**真跑硬门子进程**，让门自己说话。

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');

/** 整仓临时副本（排除表与 dispatch-coverage.test.mjs 同一份），
 *  再放进一份**最小合规台账**作为每个用例的起点。 */
function fixture(ledgerText) {
  const dir = mkdtempSync(join(tmpdir(), 'ow-ledger-'));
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
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'tasks', 'dev-findings.md'), ledgerText);
  // accepted-deviations.md 缺席时 checkLedger 静默跳过那一半（两份台账各自判），
  // 本文件只造判据需要的 dev-findings —— 但**不能让它静默**：显式放一份空表。
  writeFileSync(join(dir, 'tasks', 'accepted-deviations.md'), '# 已接受的偏差\n\n（测试夹具，无条目）\n');
  return dir;
}

function runGate(dir) {
  const r = spawnSync(process.execPath, [join(dir, 'scripts', 'check-structure.mjs')], {
    cwd: dir, encoding: 'utf8', timeout: 180000,
  });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** 只取违规一节的行（提示一节同形，不切开会把提示当违规）。 */
function violationLines(out) {
  const head = out.indexOf('项违规');
  if (head < 0) return [];
  const end = out.indexOf('\n— ');
  return out.slice(head, end < 0 ? undefined : end)
    .split('\n').filter((l) => /^ {2}\[/.test(l));
}

const LEDGER_VIOL = (out) => violationLines(out).filter((l) => /dev-findings\.md/.test(l));

/** 一份最小合规台账：一条已收口（无状态行，豁免）+ 一条开放（有状态行）。 */
const GOOD_LEDGER = [
  '# 范围外发现台账',
  '',
  '## 状态枚举',
  '',
  '| 状态 | 含义 |',
  '|---|---|',
  '| `open` | 已登记，未处理 |',
  '',
  '---',
  '',
  '### DF-001 [fixed] 修完的旧债',
  '',
  '- **证据**：实测过。',
  '',
  '### DF-002 [open] 还欠着的债',
  '',
  '- **证据**：实测过。',
  '- **状态**：open',
  '',
].join('\n');

// ── 对照组：合规台账必须不在这条检查上报红 ─────────────────────────────

test('台账判据 · 对照组：合规的最小台账不产生 dev-findings 违规', () => {
  const dir = fixture(GOOD_LEDGER);
  try {
    const res = runGate(dir);
    assert.deepEqual(LEDGER_VIOL(res.out), [],
      `合规台账被报了违规 —— 判据太宽：\n${LEDGER_VIOL(res.out).join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 判据一：标题格式 ──────────────────────────────────────────────────

test('台账判据 · 标题编号后带字（DF-021 旧形态）→ 必须红', () => {
  const dir = fixture(GOOD_LEDGER.replace(
    '### DF-002 [open] 还欠着的债',
    '### DF-002 的残留风险 [open] 还欠着的债',
  ));
  try {
    const res = runGate(dir);
    const viol = LEDGER_VIOL(res.out);
    assert.ok(viol.some((l) => /标题不合格式/.test(l)),
      `编号后带字的标题没被点名 —— 格式判据失效：\n${viol.join('\n')}`);
    assert.ok(res.status !== 0, '台账标题不合规时门必须非零退出');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('台账判据 · 完全没有 [状态] 段（DF-069 旧形态）→ 必须红', () => {
  const dir = fixture(GOOD_LEDGER.replace(
    '### DF-002 [open] 还欠着的债',
    '### DF-002 修了：还欠着的债',
  ));
  try {
    const res = runGate(dir);
    const viol = LEDGER_VIOL(res.out);
    assert.ok(viol.some((l) => /标题不合格式/.test(l)),
      `没有 [状态] 段的标题没被点名：\n${viol.join('\n')}`);
    assert.ok(res.status !== 0, '台账标题不合规时门必须非零退出');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('台账判据 · 状态不在枚举内（[bogus-state]，带连字符的旧漏洞）→ 必须红', () => {
  const dir = fixture(GOOD_LEDGER.replace(
    '### DF-002 [open] 还欠着的债',
    '### DF-002 [bogus-state] 还欠着的债',
  ));
  try {
    const res = runGate(dir);
    const viol = LEDGER_VIOL(res.out);
    assert.ok(viol.some((l) => /不在枚举内/.test(l)),
      `带连字符的非法状态没被点名（旧窄正则的洞，DF-059 记过）：\n${viol.join('\n')}`);
    assert.ok(res.status !== 0, '非法状态必须让门非零退出');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('台账判据 · [partially fixed]（带空格）必须在枚举内且计入开放类', () => {
  // 这是 DF-043/DF-070 的真实状态：旧窄正则看不见它，修后它必须被**看见**
  // 且作为开放类要求状态行 —— 少一个状态行就红，证明它真的进了判据。
  // （不能带 `- **状态**：open` 的正文：那会先撞上「状态不一致」另一条判据。）
  const dir = fixture(GOOD_LEDGER
    .replace('### DF-002 [open] 还欠着的债', '### DF-002 [partially fixed] 修了一半的债')
    .replace('- **状态**：open\n', ''));
  try {
    const res = runGate(dir);
    const viol = LEDGER_VIOL(res.out);
    // 标题格式本身合规（枚举状态含空格），但开放类缺 `**状态**` 行 → 红。
    assert.ok(viol.some((l) => /DF-002.*开放类/.test(l) && /状态/.test(l)),
      `partially fixed 没被当开放类要求状态行 —— 它又隐形了：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 判据二：开放条目的状态行 ──────────────────────────────────────────

test('台账判据 · 开放条目正文没有 **状态** 行 → 必须红', () => {
  const dir = fixture(GOOD_LEDGER.replace('- **状态**：open\n', ''));
  try {
    const res = runGate(dir);
    const viol = LEDGER_VIOL(res.out);
    assert.ok(viol.some((l) => /DF-002.*开放类/.test(l) && /状态/.test(l)),
      `开放条目缺状态行没被点名：\n${viol.join('\n')}`);
    assert.ok(res.status !== 0, '开放条目缺状态行必须让门非零退出');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('台账判据 · 标题与正文状态行互相矛盾 → 必须红', () => {
  const dir = fixture(GOOD_LEDGER.replace('- **状态**：open', '- **状态**：fixed'));
  try {
    const res = runGate(dir);
    const viol = LEDGER_VIOL(res.out);
    assert.ok(viol.some((l) => /状态不一致/.test(l)),
      `标题 [open] 正文 fixed 的矛盾没被点名：\n${viol.join('\n')}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 已收口条目豁免（「新债严、旧债宽」的另一半）────────────────────────

test('台账判据 · fixed 条目没有状态行不红（旧债宽，不拿格式噪声换绿灯）', () => {
  const dir = fixture(GOOD_LEDGER);
  try {
    const res = runGate(dir);
    assert.ok(!violationLines(res.out).some((l) => /DF-001/.test(l)),
      `已收口条目被要求状态行 —— 豁免失效：\n${res.out}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
