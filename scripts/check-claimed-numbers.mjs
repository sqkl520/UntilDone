#!/usr/bin/env node
/**
 * check-claimed-numbers.mjs — 「论据数字」与产生它的计算绑定（DF-109 的最小版）。
 *
 * ## 它守的是什么
 *
 * README / 台账里作为**论据**出现的实测数字（「362 条台账」「121 条 finding」
 * 「58 个测试文件」）从来没有机制核它们。DF-109 记了同一个形态重复四次
 * （DF-034 / DF-038 / DF-052 与本轮 README 的 needs 分布），**每一次都是事后
 * 人工发现，没有一次是被硬门抓住的**。而本仓已经证明「数字对账」这件事可行：
 * `checkTestCount` 与 `checkDispatchCoverage` 各自对一种数字做了对账。
 *
 * ## 判据的形状：声明 → 计算 → 比对
 *
 *   · **声明**：`CLAIMS` 是**本仓库的**论据清单（文件 + 正则 + 取哪个捕获组）。
 *   · **计算**：`stopHookStats()` / `findingsStats()` / `countFiles()` 是取数函数，
 *     口径写在每个函数上方，并且与 README 里给出的复算命令**逐字一致**。
 *   · **比对**：`scanClaimedNumbers(root)` 把两者对上；对不上就报违规。
 *
 * ## 为什么清单在代码里、而不是做成通用规则（DF-046 那一类错）
 *
 * 「哪些数字算论据」是**本仓库的判断**，不是任何项目的合格线：别人的 README 里
 * 「58 个测试文件」可能只是一句描述，不欠我们一条可复算命令。所以这张表是数据，
 * 不假装成通用判据；机制（正则捕获 + 取数函数 + 比对）才是可复用的部分。
 * 别的项目要用，替换 `CLAIMS` 即可 —— 与 `check-config.mjs` 的 `DEFAULTS`
 * 同一个思路：代码里的现状就是本仓库的现状，别人写一份自己的。
 *
 * ## 「判不了」与「没有」必须分开
 *
 *   · 数据源不在盘上（干净 clone 没有 `tasks/runs/stop-hook/`，它被 gitignore）
 *     → `unavailable`，由门打印成「本轮没跑」，**不**计入通过；
 *   · 数据源在盘上但数字对不上 → `failures`，红。
 * 把前者当后者会让 CI 在干净 clone 上永远红；把前者当通过就是本仓最反对的
 * 那种「静默跳过看起来和通过一样」。
 *
 * ## 没覆盖什么（如实记）
 *
 * 覆盖 9 个量：stop-hook 台账、finding 计数、测试文件数、生产脚本数、角色定义数、
 * 规格份数（docs/spec/）、ADR 份数（docs/adr/）、结构硬门检查条数（CHECK_NAMES）、
 * 8 项前提事实（overwatch.mjs 的 PLAN 数组长度）。
 * README 里其它数字**有意不绑**：
 *
 *   · 「N 条回归测试」—— 已有 `checkTestCount` 专项对账（它数的是真实注册，
 *     比本机制能拿到的口径更硬）；
 *   · 「174 份 .md / 174 .md files」（check-links 命令样例的注释）—— 它是
 *     命令**当场会重新打印**的输出，且在非 git 副本里 `markdownFiles` 的目录
 *     回落只覆盖已知目录（157 ≠ 174）：绑它会让所有 git archive 副本形态的
 *     验证工作流吃一条恒红的假阳性（与 DF-115 记的回落缺陷同类）。
 *     `checkDocCommands` 已核这条命令的脚本与参数真实存在。
 *   · 「1 个调度 skill」—— `skillPath` 已被硬门直接核存在与形状，数量再绑
 *     一层是重复建设；
 *   · 日期、耗时、doctor 样例输出里的语料数字（「81 个项目」「509 份 .jsonl」）
 *     —— 随本机状态漂，不是产品常量。
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHECK_NAMES } from './check-config.mjs';

/** 台账标题里的合法状态。与 `check-structure.mjs` 的 `checkLedger()` 同一枚举。 */
const FINDING_ENUM = ['open', 'triaged', 'scheduled', 'fixed', 'wontfix', 'partially fixed'];

/**
 * stop-hook 判定记录（口径 A：仓库内可复算的那几份 jsonl）。
 *
 * 口径与 README「口径 A」一节给出的复算命令**逐字一致**：
 *   · `total` 数**非空行**（命令在 try 之外先 `total++`，坏行也算一条记录）；
 *   · `outcome` / `mode` / `project.kind` 只统计**能解析**的行；
 *   · `mode` 缺失 = 记录里没有 `mode` 字段（老格式）。
 *
 * 数据源是 `tasks/runs/stop-hook/*.jsonl` —— 它被 gitignore（含会话 ID），
 * 干净 clone 里不存在。那种情况下返回 `null`（判不了），不是 0（没有）。
 */
export function stopHookStats(root) {
  const dir = join(root, 'tasks', 'runs', 'stop-hook');
  if (!existsSync(dir)) return null;
  let files = 0;
  let total = 0;
  const outcome = Object.create(null);
  const mode = Object.create(null);
  let kindUnknown = 0;
  let kindMissing = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    files++;
    let text;
    try { text = readFileSync(join(dir, f), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      total++; // 与 README 的命令一致：非空行先计数，解析失败也算一条记录
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const k = o.outcome || '(none)';
      outcome[k] = (outcome[k] || 0) + 1;
      const m = o.mode || '(none)';
      mode[m] = (mode[m] || 0) + 1;
      const kind = o.project && typeof o.project === 'object' ? o.project.kind : undefined;
      if (kind === undefined || kind === null) kindMissing++;
      else if (kind === 'unknown') kindUnknown++;
    }
  }
  return {
    files,
    total,
    allowed: outcome.allowed || 0,
    blocked: outcome.blocked || 0,
    observedOnly: outcome['observed-only'] || 0,
    modeBlock: mode.block || 0,
    modeOff: mode.off || 0,
    modeMissing: mode['(none)'] || 0,
    kindUnknown,
    kindMissing,
  };
}

/**
 * `tasks/dev-findings.md` 的条目计数。
 *
 * 口径与 README 的复算命令 `grep -cE '^### DF-[0-9]{3} \['` 一致：
 * `total` 数**严格标题**（`### DF-三位数字 [状态]`），不合格式的标题不计入 ——
 * 它们由 `check-structure.mjs` 的 `checkLedger()` 单独报红（格式不合规的标题
 * 既不会被这里看见，也不该被「总数」掩盖）。
 *
 * 分状态计数只认枚举内的状态；枚举外的状态同样由 `checkLedger()` 报红。
 */
export function findingsStats(root) {
  const p = join(root, 'tasks', 'dev-findings.md');
  if (!existsSync(p)) return null;
  let text;
  try { text = readFileSync(p, 'utf8'); } catch { return null; }
  const out = { total: 0, open: 0, triaged: 0, scheduled: 0, fixed: 0, wontfix: 0, partiallyFixed: 0 };
  for (const m of text.matchAll(/^### DF-\d{3} \[([^\]]+)\]/gm)) {
    out.total++;
    const st = m[1];
    if (!FINDING_ENUM.includes(st)) continue;
    if (st === 'partially fixed') out.partiallyFixed++;
    else out[st]++;
  }
  return out;
}

/**
 * 目录里满足后缀条件的文件数。目录不存在 → `null`（判不了）。
 * 只数**文件**，不递归 —— 这几处论据数字都是单层目录的计数。
 *
 * 点开头的文件一律不数（DF-123 的第二层收口，2026-12-12）：测试并发跑会把
 * 瞬态变异副本（`.tmp-neg-*.mjs`）落进 `scripts/`，测试进程被杀时 `finally`
 * 不执行，残留必现；`.gitignore` 只兜 git 不兜门 —— 残留会让 `scripts` /
 * `testFiles` 等计数当场 +1，四条声明红且**不点名原因**。点文件不是任何
 * 论据口径的组成部分（生产脚本、测试文件、角色定义、规格、ADR 全是正常名），
 * 跳过它让瞬态残留只降计数而不翻红。
 */
export function countFiles(dir, { suffix, excludeSuffix = null } = {}) {
  if (!dir || !existsSync(dir)) return null;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (f.startsWith('.')) continue;
    if (suffix && !f.endsWith(suffix)) continue;
    if (excludeSuffix && f.endsWith(excludeSuffix)) continue;
    try { if (!statSync(join(dir, f)).isFile()) continue; } catch { continue; }
    n++;
  }
  return n;
}

/** 论据量 → 取数函数。`missing` 是数据源不在盘上时打印的「为什么判不了」。 */
const QUANTITIES = {
  stopHook: {
    compute: stopHookStats,
    missing: 'tasks/runs/stop-hook/ 不在盘上（运行台账被 gitignore，干净 clone 里没有）—— 这几个数字本轮判不了',
  },
  findings: {
    compute: findingsStats,
    missing: 'tasks/dev-findings.md 不在盘上 —— 判不了',
  },
  testFiles: {
    compute: (root) => countFiles(join(root, 'scripts'), { suffix: '.test.mjs' }),
    missing: 'scripts/ 不在盘上 —— 判不了',
  },
  scripts: {
    compute: (root) => countFiles(join(root, 'scripts'), { suffix: '.mjs', excludeSuffix: '.test.mjs' }),
    missing: 'scripts/ 不在盘上 —— 判不了',
  },
  roles: {
    compute: (root) => countFiles(join(root, '.claude', 'agents'), { suffix: '.md' }),
    missing: '.claude/agents/ 不在盘上 —— 判不了',
  },
  // docs/spec/ 的 .md 计数。README「15 份规格」的口径：`docs/spec/` 整个目录就是
  // 「现行规格」这一个类（docs/README.md「四类文档」表把它单列），目录里不会有
  // 别的东西，所以「目录里的 .md 数」=「规格份数」。目录不在 → null（判不了）。
  specs: {
    compute: (root) => countFiles(join(root, 'docs', 'spec'), { suffix: '.md' }),
    missing: 'docs/spec/ 不在盘上 —— 判不了',
  },
  // docs/adr/ 的 .md 计数，口径同上（docs/README.md「四类文档」表单列的一类）。
  adrs: {
    compute: (root) => countFiles(join(root, 'docs', 'adr'), { suffix: '.md' }),
    missing: 'docs/adr/ 不在盘上 —— 判不了',
  },
  // 结构硬门的检查条数。来源是 `check-config.mjs` 的 `CHECK_NAMES`（配置的对外契约，
  // `disabledChecks` 的合法取值都在里面），**不是数源码里的检查函数** —— 手数会漂。
  // README-EN 的两处「31 checks」与 README「31 条结构硬门」此前没有任何机制核
  // （`checkDocConstants` 的「N 项检查」判据只扫中文文件清单，且「条结构硬门」
  // 这个措辞不在它的正则里）。不读盘，任何环境下都判得了。
  gateChecks: {
    compute: () => CHECK_NAMES.length,
    missing: 'check-config.mjs 不在盘上，CHECK_NAMES 读不出来 —— 判不了',
  },
  // 8 项前提事实（PLAN 数组长度）。来源是**传入 root 下**的 `scripts/overwatch.mjs`
  // 导出的 `PLAN` 常量数组。必须按 root 取数（而不是 import 本模块旁边的文件）：
  // scanClaimedNumbers 会被对临时副本跑（dispatch-coverage / gate-claimed 的夹具），
  // 副本自己的 PLAN 才是它该核对的对象；import 模块旁的版本会让副本永远读本仓的 8。
  planPremises: {
    compute: async (root) => {
      const p = join(root, 'scripts', 'overwatch.mjs');
      if (!existsSync(p)) return null;
      const mod = await import(pathToFileURL(p).href);
      return Array.isArray(mod.PLAN) ? mod.PLAN.length : null;
    },
    missing: 'scripts/overwatch.mjs 不在盘上或 PLAN 导出读不出来 —— 判不了',
  },
};

/**
 * **本仓库的**论据清单。每条 = 一个文件里的一个（或一族）数字声明。
 *
 *   · `re` 必须有 `g` 标志（`matchAll` 的要求；`scanClaimedNumbers` 会补）；
 *   · `groups` 与捕获组一一对应（第 i 项对应第 i+1 个捕获组）；
 *   · 交替式正则（`a|b|c`）每次命中只填其中一组，其余为 `undefined` —— 比对时跳过；
 *   · `section` 可选：先把文本缩到某一节里再匹配（口径 A / 口径 B 两张表数字不同，
 *     而口径 B 是**历史值、明确不可复算**，只核对口径 A）。
 *
 * 新增一条声明 = 承认「这个数字是论据，必须可复算」。如果某句话改了措辞导致
 * 匹配不到，门会打一条提示（`misses`），`gate-claimed.test.mjs` 里的
 * 「本仓每条声明都还能命中」那条测试会红 —— 判据不会静默失去输入。
 */
export const CLAIMS = Object.freeze([
  // ── stop-hook 判定记录：口径 A（仓库内可复算）────────────────────────
  {
    id: 'stop-hook-files-total',
    file: 'README.md',
    quantity: 'stopHook',
    // 原句带粗体标记：`**只有仓库内那 8 个 jsonl 还能复算**：362 条`。
    re: /只有仓库内那 (\d+) 个 jsonl 还能复算\*{0,2}：(\d+) 条/g,
    groups: ['files', 'total'],
  },
  {
    id: 'stop-hook-blocked-inline',
    file: 'README.md',
    quantity: 'stopHook',
    re: /可复算的 (\d+) 条台账里 `outcome:"blocked"` (\d+) 条/g,
    groups: ['total', 'blocked'],
  },
  {
    id: 'stop-hook-kind',
    file: 'README.md',
    quantity: 'stopHook',
    re: /(\d+) 条里 (\d+) 条是 `unknown`、\s*(\d+) 条缺失/g,
    groups: ['total', 'kindUnknown', 'kindMissing'],
  },
  {
    id: 'stop-hook-kind-capabilities',
    file: 'docs/CAPABILITIES.md',
    quantity: 'stopHook',
    re: /（(\d+) 条中 (\d+) 条 `unknown`、(\d+) 条缺失）/g,
    groups: ['total', 'kindUnknown', 'kindMissing'],
  },
  {
    id: 'stop-hook-en',
    file: 'README-EN.md',
    quantity: 'stopHook',
    re: /(\d+) of the (\d+) reproducible ledger verdicts/g,
    groups: ['blocked', 'total'],
  },
  {
    // 口径 A 的表体。口径 B 的 439 是历史值（含已丢失的本机台账），
    // README 已明确写它「不可复算」—— 它不在本声明的范围内。
    id: 'stop-hook-table',
    file: 'README.md',
    quantity: 'stopHook',
    section: /\*\*口径 A：仓库内可复算[\s\S]*?(?=\*\*口径 B)/,
    re: /\| 总判定记录 \| \*\*(\d+)\*\* \||\| `outcome: allowed`（放行） \| \*\*(\d+)\*\* \||\| `outcome: blocked`（真拦） \| \*\*(\d+)\*\* \||\| `outcome: observed-only`（闸没开，只观察） \| (\d+) \||\| `mode: block`（闸真的开着） \| (\d+) \||\| `mode: off`（闸关着，只记账） \| (\d+) \||\| `mode` 缺失（老格式，2026-11-18 之前） \| (\d+) \|/g,
    groups: ['total', 'allowed', 'blocked', 'observedOnly', 'modeBlock', 'modeOff', 'modeMissing'],
  },

  // ── 台账条目计数（README / README-EN 的「规模」段）──────────────────
  {
    id: 'findings-total',
    file: 'README.md',
    quantity: 'findings',
    re: /共 \*\*(\d+)\*\* 条 finding/g,
    groups: ['total'],
  },
  {
    id: 'findings-split-1',
    file: 'README.md',
    quantity: 'findings',
    re: /(\d+) 条 `\[fixed\]`、\*\*(\d+) 条 `\[open\]`\*\*/g,
    groups: ['fixed', 'open'],
  },
  {
    id: 'findings-split-2',
    file: 'README.md',
    quantity: 'findings',
    re: /(\d+) 条 `\[wontfix\]`、(\d+) 条 `\[partially fixed\]`、(\d+) 条 `\[triaged\]`/g,
    groups: ['wontfix', 'partiallyFixed', 'triaged'],
  },
  {
    id: 'findings-en-total',
    file: 'README-EN.md',
    quantity: 'findings',
    re: /holds \*\*(\d+)\*\* findings/g,
    groups: ['total'],
  },
  {
    id: 'findings-en-split-1',
    file: 'README-EN.md',
    quantity: 'findings',
    re: /(\d+) `\[fixed\]`, \*\*(\d+) `\[open\]`\*\*/g,
    groups: ['fixed', 'open'],
  },
  {
    id: 'findings-en-split-2',
    file: 'README-EN.md',
    quantity: 'findings',
    re: /(\d+) `\[wontfix\]`, (\d+) `\[partially fixed\]`, (\d+) `\[triaged\]`/g,
    groups: ['wontfix', 'partiallyFixed', 'triaged'],
  },

  // ── 测试文件数 ──────────────────────────────────────────────────────
  {
    id: 'test-files-readme-size',
    file: 'README.md',
    quantity: 'testFiles',
    re: /\+ (\d+) 个测试文件/g,
    groups: ['testFiles'],
  },
  {
    id: 'test-files-readme-progress',
    file: 'README.md',
    quantity: 'testFiles',
    re: /· (\d+) 个测试文件 ·/g,
    groups: ['testFiles'],
  },
  {
    id: 'test-files-readme-run',
    file: 'README.md',
    quantity: 'testFiles',
    re: /全量回归：(\d+) 个文件/g,
    groups: ['testFiles'],
  },
  {
    id: 'test-files-en-size',
    file: 'README-EN.md',
    quantity: 'testFiles',
    re: /\+ (\d+) test files/g,
    groups: ['testFiles'],
  },
  {
    id: 'test-files-en-progress',
    file: 'README-EN.md',
    quantity: 'testFiles',
    re: /· (\d+) test files ·/g,
    groups: ['testFiles'],
  },
  {
    id: 'test-files-en-run',
    file: 'README-EN.md',
    quantity: 'testFiles',
    re: /full regression: (\d+) files/g,
    groups: ['testFiles'],
  },

  // ── 生产脚本数 ──────────────────────────────────────────────────────
  {
    id: 'scripts-readme',
    file: 'README.md',
    quantity: 'scripts',
    re: /(\d+) 个生产脚本/g,
    groups: ['scripts'],
  },
  {
    id: 'scripts-en',
    file: 'README-EN.md',
    quantity: 'scripts',
    re: /(\d+) production scripts/g,
    groups: ['scripts'],
  },

  // ── 角色定义数 ──────────────────────────────────────────────────────
  {
    id: 'roles-readme',
    file: 'README.md',
    quantity: 'roles',
    re: /(\d+) 份角色定义/g,
    groups: ['roles'],
  },
  {
    id: 'roles-en',
    file: 'README-EN.md',
    quantity: 'roles',
    re: /(\d+) role definitions/g,
    groups: ['roles'],
  },
  // 「角色」一行的另一处声明（README 技术栈表 L182 / README-EN 同表）。
  // 措辞不同（「份 markdown 定义」），数量是同一个取数路径，漏了它这条句子
  // 就还在裸奔。
  {
    id: 'roles-readme-table',
    file: 'README.md',
    quantity: 'roles',
    re: /(\d+) 份 markdown 定义/g,
    groups: ['roles'],
  },
  {
    id: 'roles-en-table',
    file: 'README-EN.md',
    quantity: 'roles',
    re: /(\d+) markdown role definitions/g,
    groups: ['roles'],
  },

  // ── 规格份数（docs/spec/）───────────────────────────────────────────
  {
    id: 'specs-readme',
    file: 'README.md',
    quantity: 'specs',
    re: /(\d+) 份规格/g,
    groups: ['specs'],
  },
  {
    id: 'specs-en',
    file: 'README-EN.md',
    quantity: 'specs',
    re: /(\d+) spec documents/g,
    groups: ['specs'],
  },

  // ── ADR 份数（docs/adr/）────────────────────────────────────────────
  {
    id: 'adrs-readme',
    file: 'README.md',
    quantity: 'adrs',
    re: /(\d+) 份 ADR/g,
    groups: ['adrs'],
  },
  {
    id: 'adrs-en',
    file: 'README-EN.md',
    quantity: 'adrs',
    re: /(\d+) ADRs/g,
    groups: ['adrs'],
  },

  // ── 结构硬门检查条数（CHECK_NAMES.length）───────────────────────────
  // README L68/L525 的「N 项检查」已有 `checkDocConstants` 的「N 项检查」判据
  // 对账；这里绑的是它没扫到的两处形状：README 规模行的「N 条结构硬门」与
  // README-EN 的「N structural gate checks」（LIVE 清单不含 README-EN）。
  {
    id: 'gate-readme',
    file: 'README.md',
    quantity: 'gateChecks',
    re: /(\d+) 条结构硬门/g,
    groups: ['gateChecks'],
  },
  {
    id: 'gate-en',
    file: 'README-EN.md',
    quantity: 'gateChecks',
    re: /(\d+) structural gate checks/g,
    groups: ['gateChecks'],
  },
  // README-EN 剩下的两处「N checks」裸数（锐评点名：同一数字中文绑、英文不绑）。
  // 两处形状各实测唯一（2026-12-12）：L71「31 checks (…」是能力清单行，
  // L407「structural gate: 31 checks,」是命令样例注释 —— 用完整形状锚定，
  // 不用裸 `\d+ checks`（那会撞进正文任何「N checks」的普通英语）。
  {
    id: 'gate-en-list',
    file: 'README-EN.md',
    quantity: 'gateChecks',
    re: /(\d+) checks \(test-count reconciliation/g,
    groups: ['gateChecks'],
  },
  {
    id: 'gate-en-cmd',
    file: 'README-EN.md',
    quantity: 'gateChecks',
    re: /structural gate: (\d+) checks, green only/g,
    groups: ['gateChecks'],
  },

  // ── 8 项前提事实（planPremises）─────────────────────────────────────────
  // 数据源为传入 root 的 overwatch.mjs 中 `PLAN` 常量数组的长度（固定 8 项）。
  // 覆盖面（2026-12-12 验收抓补：只绑「N 项前提事实」时，README L88 的
  // 「查 8 项前提 ·」改成 7 不产生任何违规 —— 同一句事实的同义形状也要绑）：
  //   README      L66「N 项前提事实」/ L88「查 N 项前提 ·」/ L498「N 项前提自检」
  //   README-EN   L69「N prerequisite facts」/ L92「· N prerequisites ·」/ L380「N-prerequisite self-check」
  //   CAPABILITIES L17「N 项前提事实」  GUIDE L44「N 项前提事实」
  {
    id: 'plan-eight-items-readme',
    file: 'README.md',
    quantity: 'planPremises',
    re: /(\d+) 项前提事实/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-readme-query',
    file: 'README.md',
    quantity: 'planPremises',
    re: /查 (\d+) 项前提 ·/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-readme-selfcheck',
    file: 'README.md',
    quantity: 'planPremises',
    re: /(\d+) 项前提自检/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-readme-en',
    file: 'README-EN.md',
    quantity: 'planPremises',
    re: /(\d+) prerequisite facts/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-readme-en-query',
    file: 'README-EN.md',
    quantity: 'planPremises',
    re: /· (\d+) prerequisites ·/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-readme-en-selfcheck',
    file: 'README-EN.md',
    quantity: 'planPremises',
    re: /(\d+)-prerequisite self-check/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-capabilities',
    file: 'docs/CAPABILITIES.md',
    quantity: 'planPremises',
    re: /(\d+) 项前提事实/g,
    groups: ['planPremises'],
  },
  {
    id: 'plan-eight-items-guide',
    file: 'docs/GUIDE.md',
    quantity: 'planPremises',
    re: /(\d+) 项前提事实/g,
    groups: ['planPremises'],
  },
]);

/** 带 `g` 标志的正则副本（`matchAll` 要求；调用方写的正则不带 `g` 也不会静默失效）。 */
const withGlobal = (re) => (re.flags.includes('g') ? re : new RegExp(re.source, `${re.flags}g`));

/**
 * 把声明、取数与比对跑一遍。纯读盘、不写盘。
 *
 * @param {string} root 仓库根（绝对路径）
 * @returns {Promise<{
 *   failures: {id:string, file:string, line:number, field:string, claimed:number, actual:number}[],
 *   unavailable: {id:string, why:string}[],
 *   misses: {id:string, why:string}[],
 * }>} `failures` = 数字对不上（红）；`unavailable` = 数据源不在盘上（本轮没跑）；
 *    `misses` = 声明在文件里匹配不到（措辞变了，判据失去输入 —— 提示，不阻塞）。
 */
export async function scanClaimedNumbers(root) {
  const failures = [];
  const unavailable = [];
  const misses = [];
  const cache = new Map();

  const statsOf = async (quantity) => {
    if (!cache.has(quantity)) {
      const q = QUANTITIES[quantity];
      let v;
      try { v = await q.compute(root); } catch (e) { v = { __error: String((e && e.message) || e) }; }
      cache.set(quantity, v);
    }
    return cache.get(quantity);
  };

  for (const claim of CLAIMS) {
    const p = join(root, claim.file);
    if (!existsSync(p)) {
      unavailable.push({ id: claim.id, why: `${claim.file} 不在盘上 —— 判不了` });
      continue;
    }
    let text;
    try { text = readFileSync(p, 'utf8'); } catch (e) {
      unavailable.push({ id: claim.id, why: `${claim.file} 读不出来（${(e && e.message) || e}）` });
      continue;
    }
    const stats = await statsOf(claim.quantity);
    // `null` = 数据源不在盘上（判不了）；`0` 是合法值（目录在、里面没有匹配的文件）。
    if (stats === null || stats === undefined) {
      unavailable.push({ id: claim.id, why: QUANTITIES[claim.quantity].missing });
      continue;
    }
    if (typeof stats === 'object' && stats.__error) {
      failures.push({ id: claim.id, file: claim.file, line: 0, field: claim.quantity, claimed: NaN, actual: NaN });
      continue;
    }

    let hay = text;
    let offset = 0;
    if (claim.section) {
      const sm = text.match(claim.section);
      if (!sm) {
        misses.push({ id: claim.id, why: `${claim.file} 里找不到这条声明所在的小节锚点` });
        continue;
      }
      hay = sm[0];
      offset = sm.index;
    }

    let matched = false;
    for (const m of hay.matchAll(withGlobal(claim.re))) {
      matched = true;
      claim.groups.forEach((field, i) => {
        const raw = m[i + 1];
        // 交替式正则每次命中只填一组；没填的组跳过（它不是本次声明的对象）。
        if (raw === undefined) return;
        const claimed = Number(raw);
        // 取数函数返回两种形态：整数量（testFiles / scripts / roles）直接比；
        // 统计对象（stopHook / findings）按字段名取。
        const actual = typeof stats === 'number' ? stats : stats[field];
        if (claimed !== actual) {
          const line = text.slice(0, offset + m.index).split('\n').length;
          failures.push({ id: claim.id, file: claim.file, line, field, claimed, actual });
        }
      });
    }
    if (!matched) {
      misses.push({ id: claim.id, why: `${claim.file} 里没有匹配到「${claim.id}」这条声明（措辞改了？）` });
    }
  }

  return { failures, unavailable, misses };
}
