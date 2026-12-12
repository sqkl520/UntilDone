#!/usr/bin/env node
/**
 * overwatch.mjs — 这个应用的**唯一入口**。
 *
 * 为什么需要它（不是又一个脚本）：陌生人首次运行审计
 * （`docs/research/2026-11-14-stranger-first-run-audit.md`）实测了四个真卡点，
 * 其中三个的成因是同一个 —— **没有一个地方回答「我装对了没有」**：
 *
 *   1. 干净 clone 上不知道第一条命令该跑什么；
 *   2. 测试命令在 cmd.exe/PowerShell + Node 20 下报「文件找不到」，而没人告诉他自己的
 *      Node 够不够（真实下限：用工具 18.20.4，跑测试 20.16.0 —— 见
 *      `docs/research/2026-11-14-portability-audit.md` §1.1）；
 *   3. 首跑 TUI 第一屏是「✗ 监视未在跑 · 先修这个」，而这七个字在
 *      README / GUIDE / CAPABILITIES 里 0 命中。
 *
 * 所以本文件的产出不是「更多功能」，是**一句可核对的前提陈述**。
 *
 * ── 首屏的四条硬规则（每条都有对应测试，见 overwatch.test.mjs）─────────────
 *
 * 1. **PLAN 先行**：第一行说清查什么、几项、预算多少毫秒。不许先打结果再解释。
 * 2. **每项带耗时**：用户知道卡在哪一项。
 * 3. **每行只说「读到了什么」，不打印红绿灯**。理由：一个 ✓ 会让人以为「没问题」，
 *    而「读到了 Node v26.12.1」才是事实。判定留给用户，或留给最后一行的那一句结论。
 *    ⚠ 本规则约束的是**本文件自己写的行**；被复用的脚本（写前闸、install-watcher）
 *    输出的 ✓/✗ 在转发时就去掉，只留它说的词 —— 判定权仍归它，本文件不重算。
 * 4. **空状态与坏状态必须可分**：没有 transcript 根（这台机器还没用过 Claude Code）
 *    和「根在、但读不出」（权限/类型）是两件事。输出不同，退出码也不同（2 vs 3）。
 *
 * ── 为什么是「编排」而不是「重新实现」────────────────────────────────────
 *
 * 这些检查的逻辑已经散在既有脚本里，且**各有各的实测来历**：
 *   写前闸的 mode/brake/marker/secret → `scripts/pre-write-gate.mjs status`
 *   守护进程的安装与存活            → `scripts/install-watcher.mjs status`
 *   transcript 根的位置             → `scripts/tui-meta.mjs` 的 projectsRoot()
 *   通知通道可用性                  → `scripts/notify.mjs` 的 isNotificationAvailable()
 *   数据目录 / 自启目录             → `scripts/install-watcher.mjs` 的 stateDirFor()/startupDir()
 *
 * 本文件**只 import 与 spawn**，一份判据也不重写。理由见
 * `docs/research/2026-11-14-gate-widening-redteam.md` §4：同一个问题有第二份判据，
 * 两份必然漂移，而漂移的那份没人测。规矩：这里的每一行都必须是**转发来的原文**或
 * **一次 stat/readdir 的直接结果**，不得出现「我认为它算不算通过」。
 *
 * ── 耗时天花板 ──────────────────────────────────────────────────────────
 *
 * `doctor` 的预算是 **1000 ms**（本机基线：两次 spawn 并行约 400ms + 枚举 439 份
 * transcript 约 84ms）。它不该扫全量语料，只该检查前提条件 —— 一旦超预算，说明有人
 * 往里塞了扫描。所以预算是**硬约束**：到点还没跑完的项被如实标为「预算内未跑完」，
 * 而不是拖着让用户等（ADR-0002 诚实降级）。
 *
 * ── 退出码（每个码只有一个含义，文档与测试都对账）──────────────────────
 *
 *   0  前提都读到了
 *   1  本入口自己出了意外（bug，不是环境问题）
 *   2  transcript 根**不存在** —— 这台机器上还没有 Claude Code 的会话记录（「空」）
 *   3  transcript 根**在、但读不出** —— 权限或类型问题（「坏」）
 *   4  该子命令**未实现**，已打印等价的原生命令（有意为之：诚实的空壳，
 *      半成品的 wrapper 更坏 —— 它会假装实现了，然后和原命令悄悄分叉）
 *   5  用法错误（未知子命令 / 未知参数 / 参数缺值）
 *   6  仅 `launch`：宿主没有被认证（见 `scripts/launch.mjs`）
 *   7  仅 `launch`：宿主失败 —— 退出码非 0 / `is_error:true` /
 *      **exit 0 但什么都没输出**（静默失败）。宿主的失败语义不自洽，这两个码是
 *      包装层对它的纠正，不是转发。
 *
 * ── 唯一的例外：`launch` 真的**执行** ───────────────────────────────────
 *
 * 其余子命令只路由，因为它们各自的原生命令参数口径互相冲突（`--days` 在 scan 按
 * transcript 内部时间、在 verify 按 mtime），替用户选一个口径不会有第二份判据测它。
 * `launch` 不是这种情况：**没有**任何原生命令能替你拼 `--plugin-dir` + `--settings`，
 * 而拼错了宿主不会报错。所以它是一条真 wrapper，判据在 `scripts/launch.mjs`
 * 里只有一份（本文件 import 它的 `main`，不重写它的判定）。
 *
 * 零 npm 依赖，只用 node: 内置模块。`doctor` / 路由不写任何文件（`launch` 会写台账与
 * settings，都在 `tasks/runs/launch/` 下，gitignored）。
 */

import { existsSync, statSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { projectsRoot } from './tui-meta.mjs';
import { isNotificationAvailable } from './notify.mjs';
import { stateDirFor, startupDir } from './install-watcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

/** 每个码只有一个含义。改这里等于改对外契约，必须同步 docs/spec/2026-11-14-entry-point.md
 *  与 docs/spec/2026-11-14-launch.md（6 / 7 是 launch 专有，见那两个文件的退出码表）。 */
const EXIT = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  ABSENT: 2,
  UNREADABLE: 3,
  ROUTED: 4,
  USAGE: 5,
  AUTH: 6,
  HOST: 7,
});

/** doctor 的总预算。超了是设计错误，不是环境慢 —— 所以它是常量，不是环境变量。 */
const DEFAULT_BUDGET_MS = 1000;
/** 留给「打印 + 进程退出」的余量。真到点才收尾会连结果都印不全。 */
const PRINT_RESERVE_MS = 80;
/** transcript 枚举的分片上限：到点就停并如实标注「没数全」。
 *
 *  **从 400 降到 200**：实测 868 份 transcript / 150 个项目时，枚举要 378ms，
 *  把预算的大半吃掉，后面 `watcher`（spawn 两次，实测 409ms）只能硬挤，
 *  合计冲到 919–1396ms，**撑破了 spec 写的「1000ms 是硬约束」**。
 *  spec 的原话是「超了是设计错误，不是环境慢」——所以正确的修法是重新分配，
 *  不是放宽上限。
 *
 *  代价如实说：语料很大时会更早停下，报出的是**下限**（「≥N 份」），
 *  不是准确计数。这个降级本来就在（`（下限）`），这里只是让它更常触发。 */
const ENUM_SLICE_MS = 200;
/** `watcher` 那项的实测成本。**预算判断必须用它当阈值** ——
 *  剩得比它少还硬跑，等于明知超支还要垫进去。
 *
 *  ## 数字被改过两次，两次都是因为「实现换了」
 *
 *  · `DF-032`（2026-11-18）：记的是 spawn 两次（`install-watcher` 状态 →
 *    它内部再 spawn `watch.mjs --health`）的 380–430ms。空载重测 153–189ms，
 *    但**用作预算必须取偏大的**，所以留 420。
 *  · `DF-095`（2026-11-24）：`doctor` 改成**在进程内** import `watch.mjs` 拿
 *    `healthCheck`（2ms），不再 spawn 整个 node。实测 watcher 那一项 **3451ms → 34ms**。
 *    420 与 34 差 12 倍 —— AC-8 的判据是「不得差 10 倍以上」，所以必须改。
 *
 *  取 **120ms**（34ms 实测 × 约 3.5 倍）。为什么不是 34：这个数决定「剩余预算够不够
 *  跑它」，低估会让人在预算已经不够时还去跑（DF-032 的原话）。120 给三倍余量，
 *  与 `healthCheck` 里 `interval * 3` 同一个口径。
 *
 *  ## 它现在为什么可以这么小
 *
 *  这一项**不再付 Node 启动费**。以前那 3451ms 里绝大部分是「启动一个 node 去问
 *  一个 2ms 的问题」，不是判断本身贵。这也解释了为什么 CI（Linux、负载低）上
 *  同一个数字一直比本机小得多 —— 那从来不是判据的差异，是 spawn 的差异。 */
const WATCHER_COST_MS = 120;

/** Node 下限。**不是 18**，逐版本实测见 portability-audit §1.1：
 *  18.20.4 能跑全部生产脚本；跑测试要 20.16.0（`process.getBuiltinModule`）。
 *  这里既报版本号也**直接探测那两个 API** —— 版本号是推断，API 在不在是事实。 */
const TOOL_MIN_VERSION = '18.20.4';
const TEST_MIN_VERSION = '20.16.0';

// ── 小工具 ────────────────────────────────────────────────────────────

const pad4 = (n) => String(Math.max(0, Math.round(n))).padStart(4, ' ');

/** 版本号比较。只比 major.minor.patch，够用且不引依赖。 */
function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 转发外部脚本输出时去掉红绿灯与 markdown 强调。**只去字形，不改词** ——
 *  判定权留在写的那个脚本里，本文件不重算它说得对不对。 */
function stripGlyphs(s) {
  return String(s)
    .replace(/\*\*/g, '')
    .replace(/[✓✗⚠●○]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** 时长。与 TUI 的 fmtDur 同口径（秒 / 分 / 小时 / 天），但**没有负号分支**：
 *  审计里 `idle=-7s` 那个负数是 scan 的 nowMs 取样时机造成的，本文件不产生这种数字 ——
 *  时钟是可注入的（`--now`），算出来的差一定是「现在 - 过去」。 */
function fmtAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} 秒`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} 分钟`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} 小时`;
  return `${Math.round(h / 24)} 天`;
}

/** 目录计数。读不出就返回 null —— 这不是错误，是「没读到」，由调用方如实呈现。 */
function countEntries(dir, filter = null) {
  try {
    const names = readdirSync(dir);
    return filter ? names.filter(filter).length : names.length;
  } catch {
    return null;
  }
}

/** 一条 spawn 的封装。**不用 spawnSync**：两项状态检查要并行跑，
 *  串行时实测 150ms + 310ms = 460ms，并行 400ms —— 预算只有 1000ms。
 *
 *  到点必须**立刻结算**，不能「kill 之后等 close」：`install-watcher.mjs status`
 *  自己还会再 spawn 一个 `watch.mjs --health`，杀掉它不会杀掉孙进程，而管道要等
 *  孙进程退出才关 —— 于是「超时」变成了「超时之后再等一会儿」，实测墙钟 1145ms
 *  才回头（预算 1000ms）。这里超时即 finish，让上限成为真的上限。 */
function runNode(scriptRel, args, timeoutMs) {
  return new Promise((done) => {
    const started = Date.now();
    let out = '';
    let err = '';
    let finished = false;
    let timedOut = false;
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      done({ ...payload, ms: Date.now() - started });
    };
    let child;
    try {
      child = spawn(process.execPath, [join(HERE, scriptRel), ...args], {
        cwd: REPO,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ ok: false, code: null, out: '', err: String(e && e.message), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      // **先结算，再 kill**：结算用的是已经读到的部分输出（如实转发），
      // 而 kill 只是别让子进程在后台继续吃 CPU。
      finish({ ok: false, code: null, out, err, timedOut: true });
      try { child.kill(); } catch { /* 已经退了 */ }
    }, Math.max(80, timeoutMs));
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, code: null, out, err: String(e && e.message), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0, code, out, err, timedOut });
    });
  });
}

/** 写前闸的检查**在进程内调用它的 `cli()`**，而不是 spawn 一个新 node 把 `status` 跑一遍。
 *
 *  这是**复用同一份判据**，不是重写：被调的函数就是 `pre-write-gate.mjs` 自己导出的
 *  `cli(['status', '--cwd', REPO])`，输出也是它自己 `process.stdout.write` 出来的那几行 ——
 *  本文只负责把那段输出截获下来再去字形。判据一个字没抄。
 *
 *  为什么不 spawn：本机实测 spawn 一次要 210–350ms（`node -e 'console.log(0)'` 本身
 *  就是 210ms），而 `cli()` 本体只要 4ms。doctor 有两项要查，若都 spawn，那 900ms 里
 *  800ms 是「启动 Node」而不是「检查前提」—— 用户量的是后者有没有超预算。
 *
 *  `--cwd` 必须显式给：`cli()` 默认读 `process.cwd()`，而 doctor 的语义是「在**本仓库**里
 *  问闸门」。用户在别的目录敲 `node <repo>/scripts/overwatch.mjs` 时，不传 --cwd 就会去问
 *  那个目录的标记与密钥，与 spawn 版（cwd: REPO）结论不同 —— 同一份输出两个答案，
 *  正是本仓库最恨的那种缺陷。
 *
 *  取不到 `cli` 时退回 spawn：那是「这个模块的导出形状变了」，此时**必须**去跑原命令，
 *  因为本文件不许猜它现在怎么判。 */
async function checkGateInProcess(timeoutMs) {
  const started = Date.now();
  let mod;
  try {
    mod = await import('./pre-write-gate.mjs');
  } catch (e) {
    return { ok: false, code: null, out: '', err: String(e && e.message), timedOut: false, ms: Date.now() - started, via: 'import-failed' };
  }
  if (typeof mod.cli !== 'function') {
    const r = await runNode('pre-write-gate.mjs', ['status'], timeoutMs);
    return { ...r, via: 'spawn' };
  }
  // 截获它自己的 stdout。
  const realWrite = process.stdout.write;
  let buf = '';
  process.stdout.write = (chunk) => { buf += String(chunk); return true; };
  let code = 0;
  try {
    code = mod.cli(['status', '--cwd', REPO]);
  } catch (e) {
    process.stdout.write = realWrite;
    return { ok: false, code: null, out: buf, err: String((e && e.message) || e), timedOut: false, ms: Date.now() - started, via: 'in-process' };
  } finally {
    process.stdout.write = realWrite;
  }
  return { ok: code === 0, code, out: buf, err: '', timedOut: false, ms: Date.now() - started, via: 'in-process' };
}
function pickLabeled(text, label) {
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*([^\s:：][^:：]{0,24}?)\s{2,}(?:[:：]\s*)?(\S.*)$/)
      || line.match(/^\s*([^\s:：][^:：]{0,24}):\s*(\S.*)$/);
    if (m && m[1].trim() === label) return stripGlyphs(m[2]);
  }
  return null;
}

// ── 各项检查 ──────────────────────────────────────────────────────────
//
// 每一项返回 { id, label, facts, text }：
//   facts 是结构化的「读到的东西」（--json 用），text 是给人看的那一行（人类输出用）。
//   两者由同一份 facts 渲染，**不允许各写一套**（否则 --json 与人类输出会漂）。

/** Node 版本。版本号是推断，`import.meta.dirname` / `process.getBuiltinModule` 在不在是事实。 */
function checkNode() {
  const version = process.version.replace(/^v/, '');
  const hasDirname = typeof import.meta.dirname === 'string';
  const hasBuiltinModule = typeof process.getBuiltinModule === 'function';
  const toolOk = cmpVersion(version, TOOL_MIN_VERSION) >= 0;
  const testOk = cmpVersion(version, TEST_MIN_VERSION) >= 0;
  const facts = { version, toolMin: TOOL_MIN_VERSION, testMin: TEST_MIN_VERSION, toolOk, testOk, hasDirname, hasBuiltinModule };
  const text = [
    `v${version}`,
    `工具下限 ${TOOL_MIN_VERSION} ${toolOk ? '满足' : '不满足'}`,
    `测试下限 ${TEST_MIN_VERSION} ${testOk ? '满足' : '不满足'}`,
    `import.meta.dirname ${hasDirname ? '在' : '缺'}`,
    `process.getBuiltinModule ${hasBuiltinModule ? '在' : '缺'}`,
  ].join(' · ');
  return { id: 'node', label: 'node', facts, text };
}

/** transcript 根。**这里是「空 vs 坏」唯一的分叉点**，两个分支不许合并。
 *
 *  `deadline` 是本项可用的绝对时刻：枚举到点就停并如实标注「没数全」。
 *  预算必须同时约束**进程内**的检查，不能只约束子进程 —— 实测 6 个 doctor 并发时
 *  （`node --test` 跑全仓 30 个测试文件就是这个量级），枚举一项就能吃掉 400ms，
 *  两项子进程再各吃 300ms，墙钟就破了 1000ms。
 */
function checkTranscripts(root, nowMs, deadline) {
  let st = null;
  try {
    st = statSync(root);
  } catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // 「空」：这台机器上还没有 Claude Code 的会话记录。这不是错误，是一个事实，
      // 但**它必须和「读不出」分开** —— 前者去装 Claude Code，后者去查权限。
      return {
        id: 'transcripts',
        label: 'transcripts',
        kind: 'absent',
        facts: { root, kind: 'absent', errno: code || null },
        text: `根 ${root} 不存在 —— 这台机器上还没有 Claude Code 的会话记录`,
      };
    }
    return {
      id: 'transcripts',
      label: 'transcripts',
      kind: 'unreadable',
      facts: { root, kind: 'unreadable', errno: code || null, reason: String(e && e.message) },
      text: `根 ${root} 读不出 —— 路径在，但 stat 失败：${code || e.message}`,
    };
  }
  if (!st.isDirectory()) {
    return {
      id: 'transcripts',
      label: 'transcripts',
      kind: 'unreadable',
      facts: { root, kind: 'unreadable', errno: 'ENOTDIR', reason: '不是一个目录' },
      text: `根 ${root} 读不出 —— 路径在，但不是目录（ENOTDIR）`,
    };
  }
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return {
      id: 'transcripts',
      label: 'transcripts',
      kind: 'unreadable',
      facts: { root, kind: 'unreadable', errno: (e && e.code) || null, reason: String(e && e.message) },
      text: `根 ${root} 读不出 —— 目录在，但枚举失败：${(e && e.code) || e.message}（权限？）`,
    };
  }

  // 只数两层（<root>/<slug>/*.jsonl），与 scan-sessions 的布局假设一致。
  // 到点就停 —— 没数完的如实标注，不假装数全了。
  const sliceEnd = Math.min(Date.now() + ENUM_SLICE_MS, deadline);
  let projects = 0;
  let files = 0;
  let newestMs = 0;
  let complete = true;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    projects++;
    // **一个目录都不数就直接 break 是错的**（DF-104，2026-11-25）。
    //
    // 现场：CI / 并发负载下 `overwatch.test.mjs` 的「有根且有 transcript」偶发变红，
    // 输出是「1 个（未完）项目 · **0 份 .jsonl**（下限）」。根因不是枚举慢，是这个
    // 检查的位置：`sliceEnd = Date.now() + ENUM_SLICE_MS`，而机器被压满时，
    // 走到这里 `Date.now()` 已经超过 sliceEnd → **首个目录都没读**就 break。
    // 于是「预算耗尽」被编码成了「0 份」——两件完全不同的事：
    //   · 0 份        → 这台机器没有会话记录（去装 Claude Code）
    //   · 没数完      → 我不知道有几份（别下任何结论）
    // 判据必须是「已经数到过东西了吗」，不是「还有时间吗」。
    // 有文件时提前停仍然允许（那是切片的本来目的：别为了数全而超预算）。
    if (files > 0 && Date.now() > sliceEnd) { complete = false; break; }
    const dir = join(root, ent.name);
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      files++;
      try {
        const m = statSync(join(dir, name)).mtimeMs;
        if (m > newestMs) newestMs = m;
      } catch { /* 单个文件读不到不影响计数 */ }
    }
  }
  const ageMs = newestMs ? Math.max(0, nowMs - newestMs) : null;
  const facts = { root, kind: 'ok', projects, transcripts: files, newestAgeMs: ageMs, enumeratedFully: complete };
  const text = [
    root,
    `${projects} 个${complete ? '' : '（未完）'}项目`,
    `${files} 份 .jsonl${complete ? '' : '（下限）'}`,
    ageMs === null ? '没有可读的时间戳' : `最新一份 ${fmtAge(ageMs)}前`,
  ].join(' · ');
  return { id: 'transcripts', label: 'transcripts', kind: 'ok', facts, text };
}

/** 宿主的状态来源。这两处缺了会**静默**少掉 BLOCKED / FAILED / WAITING（审计 §4.1 第 3、4 项）。 */
function checkSources(env) {
  const claudeDir = (env && env.CLAUDE_CONFIG_DIR) || join(homedir(), '.claude');
  const jobsDir = join(claudeDir, 'jobs');
  const sessionsDir = join(claudeDir, 'sessions');
  const jobStates = countEntries(jobsDir, null);
  let jobStateFiles = null;
  if (jobStates !== null) {
    let n = 0;
    try {
      for (const name of readdirSync(jobsDir)) {
        if (existsSync(join(jobsDir, name, 'state.json'))) n++;
      }
      jobStateFiles = n;
    } catch { jobStateFiles = null; }
  }
  const sessionFiles = countEntries(sessionsDir, (f) => f.endsWith('.json'));
  const facts = { claudeDir, jobsDir: jobStates === null ? null : jobStates, jobStates: jobStateFiles, sessions: sessionFiles };
  const text = [
    `jobs ${jobStateFiles === null ? '没有' : `${jobStateFiles} 个 state.json`}`,
    `sessions ${sessionFiles === null ? '没有' : `${sessionFiles} 个 .json`}`,
    '这两处缺了不会报错：BLOCKED / FAILED / WAITING 会静默消失',
  ].join(' · ');
  return { id: 'sources', label: 'sources', facts, text };
}

/** 仓库自己的 `.claude/`。陌生人在干净 clone 上最想知道的其实是这一项的「本机设置未建」。 */
function checkRepoClaude() {
  const dir = join(REPO, '.claude');
  const agents = countEntries(join(dir, 'agents'), (f) => f.endsWith('.md'));
  const skills = countEntries(join(dir, 'skills'));
  const settingsLocal = existsSync(join(dir, 'settings.local.json'));
  const facts = { dir, agents: agents || 0, skills: skills || 0, settingsLocal };
  const text = [
    `agents ${agents === null ? '没有' : `${agents} 个`}`,
    `skills ${skills === null ? '没有' : `${skills} 个`}`,
    `settings.local.json ${settingsLocal ? '已建' : '未建（本机私有，.gitignore 已排除；缺它不影响任何命令）'}`,
  ].join(' · ');
  return { id: 'claude', label: 'claude/', facts, text };
}

/** 平台，以及它对「通知」和「开机自启」的实际影响。两者都不猜，由有实测的模块回答。 */
function checkPlatform(env) {
  const notify = isNotificationAvailable();
  const autostart = startupDir(env) !== null;
  const facts = { platform: process.platform, notify, autostart };
  const notifyText = process.platform === 'win32'
    ? (notify ? '桌面通知可用（Toast）' : '桌面通知不可用（缺 wscript/powershell）')
    : '桌面通知不可用（非 win32，退回写 runner.log）';
  const autostartText = autostart
    ? '开机自启有启动文件夹'
    : '开机自启无启动文件夹（install-watcher.mjs 会给 launchd / systemd 配置）';
  const text = `${process.platform} · ${notifyText} · ${autostartText}`;
  return { id: 'platform', label: 'platform', facts, text };
}

/** 写前闸。**判据全在 pre-write-gate.mjs 里**，这里只取它印出来的词。 */
function checkGate(result) {
  if (result.skipped) return { id: 'gate', label: 'gate', facts: { skipped: result.skipped }, text: result.skipped };
  const body = result.out || result.err || '';
  const fields = {
    mode: pickLabeled(body, 'mode'),
    brake: pickLabeled(body, 'brake'),
    marker: pickLabeled(body, 'marker state'),
    secret: pickLabeled(body, 'secret'),
  };
  const known = Object.values(fields).some((v) => v !== null);
  const facts = { source: 'scripts/pre-write-gate.mjs status', ...fields, raw: body.trim() };
  // 认不出（那个脚本改了标签）就原样转发 —— 宁可变长，不可编一个不存在的字段。
  const text = known
    ? Object.entries(fields).map(([k, v]) => `${k}=${v === null ? '未认出' : v}`).join(' · ')
    : stripGlyphs(body.split('\n').filter(Boolean).slice(0, 6).join(' · '));
  return { id: 'gate', label: 'gate', facts, text };
}

/** 后台监视的安装与存活。
 *
 *  **安装状态在进程内问**（`install-watcher.mjs` 的 `launcherPath()` / `shortcutPath()`），
 *  **存活判定必须 spawn `watch.mjs --health`**。不是懒，是**不能 import** ——
 *  见下面那段注释，这是本文件最危险的一处。
 *
 *  ⚠ **绝不要 `import('./watch.mjs')`。**
 *  `watch.mjs` 的「我是不是被当 CLI 跑的」判据是
 *  `/watch\.mjs$/.test(process.argv[1])` —— 而本文件叫 **over**watch.mjs，
 *  `overwatch.mjs` **以 `watch.mjs` 结尾**。于是从本文件 import 它时，
 *  它会认为自己是主模块并**当场启动守护进程**（实测：输出里出现
 *  `watch 启动 dir=… tick=15000ms`，然后进程永远不退，因为守护进程的定时器还活着）。
 *  这不是猜测，是本文件第一版踩到的：`doctor` 一跑就挂，挂的方式是「变成了 watch」。
 *  所以这里用 spawn，让 `argv[1]` 是 watch.mjs 自己的路径。
 *  （`install-watcher.mjs` 的判据是**解析后路径相等**，import 它安全；`pre-write-gate.mjs`
 *  判的是 `pre-write-gate\.mjs$`，也不匹配 `overwatch.mjs`，同样安全。）
 *
 *  另外 `loadState()` 在 state.json 损坏时会把它改名留证 —— 一个自检命令不该改现场，
 *  所以这里先自己确认文件可读，再让 `watch.mjs --health` 去判。 */
async function checkWatcherLive(env, timeoutMs, nowMs) {
  const started = Date.now();
  const facts = {
    source: 'watch.mjs --health + install-watcher.mjs launcherPath()/shortcutPath()',
    stateDir: stateDirFor(env),
    launcherPresent: null,
    shortcutPresent: null,
    verdict: null,
    layers: {},
    stateNote: null,
    raw: '',
  };

  let iw;
  try {
    iw = await import('./install-watcher.mjs');
  } catch (e) {
    return { ok: false, code: null, out: '', err: String(e && e.message), timedOut: false, ms: Date.now() - started, facts };
  }
  facts.launcherPresent = existsSync(iw.launcherPath(REPO));
  // `shortcutPath()` 在非 Windows 上返回 **null**（启动文件夹是 Windows 概念）。
  // `existsSync(null)` 在旧版 Node 上会抛，所以先判 null 再判存在。
  const shortcut = iw.shortcutPath(env);
  facts.shortcutPresent = shortcut ? existsSync(shortcut) : null;

  // 先自己确认状态文件读得出来 —— 只读地读，**不交给会改名的 loadState**。
  const stateFile = join(facts.stateDir, 'state.json');
  if (!existsSync(stateFile)) {
    facts.stateNote = '没有 state.json（从未运行过 watch.mjs）';
    return { ok: true, code: 0, out: '', err: '', timedOut: false, ms: Date.now() - started, facts };
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') facts.stateNote = 'state.json 不是一个对象';
  } catch (e) {
    facts.stateNote = `state.json 读不出或不是合法 JSON（${(e && e.code) || 'parse error'}）—— 未改动它`;
    return { ok: true, code: 0, out: '', err: '', timedOut: false, ms: Date.now() - started, facts };
  }

  // **在进程内问健康度，不 spawn 一个 node。**（DF-095）
  //
  // 这里是 `doctor` 超预算的根因，实测：spawn 这一项 **3451ms**，而它问的问题
  // （`healthCheck`）本身实测 **2ms**。1000ms 的硬预算里这一项永远超支，
  // 于是「1000ms 是硬约束」这句 spec 里的话一直是假的。
  //
  // 早先不能 import 的原因很具体：`watch.mjs` 的「我是不是被直接执行」判据是
  // `/watch\.mjs$/`，而本入口叫 `overwatch.mjs` —— **以 watch.mjs 结尾**，
  // import 会当场启动守护进程（`overwatch.test.mjs` 那条 `★` 测试就是钉这件事的）。
  // 现在 `watch.mjs` 换成了与 `render-plan.mjs` 同一份 realpath 判据（DF-095），
  // 所以这里可以直接 import。**那条 `★` 测试仍然保留，仍然必须绿** ——
  // 它守的是「行为」，不是「实现方式」，现在它守的是新判据。
  //
  // 失败退回 spawn：那是「这个模块的导出形状变了」，此时必须去跑原命令，不许猜。
  let r;
  let body = '';
  try {
    const w = await import('./watch.mjs');
    if (typeof w.healthCheck !== 'function' || typeof w.loadState !== 'function') {
      r = await runNode('watch.mjs', ['--health', '--json'], timeoutMs);
      body = r.out || r.err || '';
      if (r.timedOut) return { ...r, facts, timedOut: true, ms: Date.now() - started };
    } else {
      // `loadState` 会**改坏文件**（解析失败时改名留证）—— 上面已经自己确认过它能 parse，
      // 所以这里传 `logger: null` 且状态确定可读，不会触发改名。doctor 只读这条
      // 由 `doctor 只读：不新建 state.json、不改 state 目录里的文件` 那条测试守着。
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      // **读出见证连同它的故障原因**（DF-107 读侧，与 `--health` 同一条路）。
      // 只传 `readProcWitness` 的话它把所有失败折成 null，doctor 就会把
      // 「见证文件在、但读不出」说成「没有见证」—— 同一个缺陷换了个入口。
      const procWitnessState = w.readProcWitnessDetailed(facts.stateDir);
      const health = await w.healthCheck(state, {
        nowMs,
        logHealth: w.readLogHealth(facts.stateDir),
        // **必须传见证**，否则进程层永远不会说话（`healthCheck` 只在 `procWitness !== undefined`
        // 时调 judge）。这是 `--health --json` 那条路上的同一个输入。
        procWitness: procWitnessState.witness,
        procWitnessState,
        // state-lost 检测需要状态目录（healthCheck 只检测、不通知）。
        stateDir: facts.stateDir,
      });
      body = JSON.stringify({ generatedAt: new Date().toISOString(), ...health });
      r = { ok: health.healthy === true, code: health.healthy ? 0 : 1, out: body, err: '', timedOut: false, via: 'in-process' };
    }
  } catch (e) {
    r = { ok: false, code: null, out: '', err: String((e && e.message) || e), timedOut: false, via: 'import-failed' };
  }
  facts.raw = body.trim();
  // **结构化判定优先**：能不能解析出 `healthy` 布尔，决定这一项是「知道」还是「不知道」。
  // 解析不出来（旧版 watch.mjs / 输出被截断）时 `facts.healthy` 保持 `null`，
  // 调用方必须把它当「未判定」，不许当健康。
  let parsed = null;
  try { parsed = JSON.parse(body); } catch { /* 不是 JSON：下面按文本兜底 */ }
  if (parsed && typeof parsed === 'object' && typeof parsed.healthy === 'boolean') {
    facts.healthy = parsed.healthy;
    facts.reasons = Array.isArray(parsed.reasons) ? parsed.reasons : [];
    // **「没有在工作」与「在工作但判活见证写不出来」必须分开说**（DF-107 读侧）。
    // 后者是 `healthCheck` 给的 `witnessOnly` 布尔（心跳正常、只有见证层坏），
    // 把它渲染成「没有在工作」是假话：进程在跑，是判活依据写不出来。
    facts.witnessOnly = parsed.witnessOnly === true;
    facts.verdict = parsed.healthy
      ? '运行中。所有层都在周期内'
      : facts.witnessOnly
        ? '在工作，但判活见证写不出来（判活依据不可信）'
        : '没有在工作';
    for (const layer of (Array.isArray(parsed.layers) ? parsed.layers : [])) {
      if (layer && typeof layer.name === 'string' && layer.stale != null) {
        // 只用于显示；判据一律走 `facts.healthy`。
        // witness 层没有周期（不是「多久没扫」而是「上一轮写没写成」），
        // 走「上次 X 前」的措辞会印成「witness 上次 过期前」—— 那句话什么也没说。
        facts.layers[layer.name] = layer.name === 'witness'
          ? (layer.stale ? '上一轮写失败' : '正常')
          : (layer.stale ? (layer.lastAt ? '过期' : '从未运行') : '正常');
      }
    }
  } else {
    // 兜底：旧版输出是文本。此时 `healthy` 是 `null`（未判定），不是 true。
    facts.healthy = null;
    const verdictLine = body.split('\n').find((l) => /判定[:：]/.test(l));
    facts.verdict = verdictLine ? stripGlyphs(verdictLine.replace(/^.*判定[:：]/, '')).replace(/。$/, '') : null;
    for (const line of body.split('\n')) {
      const m = stripGlyphs(line).match(/^(jobs|probe)\s+上次\s+(\S+)/);
      if (m) facts.layers[m[1]] = m[2];
      const lg = stripGlyphs(line).match(/^log\s+(\S.*)$/);
      if (lg) facts.layers.log = lg[1].trim();
    }
  }
  void nowMs; // --health 自己取时钟；这里保留参数是为了与 checkGateInProcess 同形
  return { ...r, facts, ms: Date.now() - started };
}

/** checkWatcher 的收尾：把 facts 渲成人话。
 *  人类输出与 `--json` 都从**同一个 facts** 生成，不许各写一套。 */
function checkWatcher(result, env) {
  if (result.skipped) return { id: 'watcher', label: 'watcher', facts: { skipped: result.skipped }, text: result.skipped };
  const f = result.facts || {};
  const facts = {
    source: f.source || 'scripts/install-watcher.mjs status',
    stateDir: f.stateDir || stateDirFor(env),
    launcherPresent: f.launcherPresent ?? null,
    shortcutPresent: f.shortcutPresent ?? null,
    // **`healthy` 必须透传**（DF-076）。这里是 `facts` 的**重建**，漏一个字段
    // 就等于把上面那段的解析结果扔掉 —— 实测症状：`checkWatcherLive` 里
    // `facts.healthy === true` 明明拿到了，`--json` 输出却是 `undefined`，
    // 于是总结行走进「没查」分支。
    healthy: typeof f.healthy === 'boolean' ? f.healthy : null,
    witnessOnly: f.witnessOnly === true,
    reasons: Array.isArray(f.reasons) ? f.reasons : [],
    verdict: f.verdict ?? null,
    layers: f.layers || {},
    stateNote: f.stateNote || null,
    raw: f.raw || String(result.out || result.err || '').trim(),
  };
  const yes = (v) => (v === null ? '未认出' : (v ? '在' : '没有'));
  // 「该平台没有这个概念」与「有这个概念但没建」必须分开说 —— 前者不是缺失，
  // 后者才是。合并成「未认出」会让 Linux 用户以为自己的启动项坏了。
  const shortcutText = facts.shortcutPresent === null
    ? '快捷方式 该平台没有启动文件夹（用 launchd / systemd）'
    : `快捷方式 ${yes(facts.shortcutPresent)}`;
  const range = Object.entries(facts.layers).map(([k, v]) => {
    if (k === 'log') return `log ${v}`;
    // witness 层的值是「上一轮写失败 / 正常」，不是年龄 —— 套「上次 X 前」会印成
    // 「witness 上次 上一轮写失败前」，一句读不懂的拼接。
    if (k === 'witness') return `witness ${v}`;
    return `${k} 上次 ${v}前`;
  }).join(' · ');
  const text = [
    `启动器 ${yes(facts.launcherPresent)}`,
    shortcutText,
    facts.stateNote ? `状态：${facts.stateNote}` : `health 说 ${facts.verdict === null ? '未认出' : facts.verdict}`,
    range || null,
    `数据目录 ${facts.stateDir}`,
  ].filter(Boolean).join(' · ');
  return { id: 'watcher', label: 'watcher', facts, text };
}

// ── plan（第一行的内容也是数据，不是硬编码的散文）──────────────────────

export const PLAN = [
  { id: 'node', what: '运行时版本 + 两个 API 在不在' },
  { id: 'transcripts', what: '会话记录根目录在哪、多少份、最新一份多旧' },
  { id: 'sources', what: '宿主状态来源（jobs / sessions）在不在' },
  { id: 'claude', what: '仓库里的 .claude/（agents / skills / 本机设置）' },
  { id: 'gate', what: '写前闸的标记与密钥（由 pre-write-gate.mjs 报出）' },
  { id: 'watcher', what: '后台监视的安装与存活（由 install-watcher.mjs 报出）' },
  { id: 'platform', what: '平台，以及它对通知与开机自启的影响' },
  { id: 'plan', what: '有没有 run 在做（由 render-plan.mjs 的同一个 renderPlan 报出）' },
];

/** 下一步该跑什么。这也是数据 —— README 缺「第二次用」是审计的原话。 */
const ADVICE = [
  { command: 'node scripts/overwatch.mjs scan', why: '看每个会话的状态（原命令 node scripts/scan-sessions.mjs --days 3）' },
  { command: 'node scripts/overwatch.mjs verify', why: '核对「AI 说它做完了」有没有证据（原命令 node scripts/verify-claims.mjs）' },
  { command: 'node scripts/overwatch.mjs tui', why: '面板：列表 → 详情 → 按 c 复制接力草稿（原命令 node scripts/oversight-tui.mjs）' },
];

// ── doctor 主体 ───────────────────────────────────────────────────────

/** 跑完全部七项，返回报告对象。人类输出与 --json **都从这一个对象渲染**。 */
async function runDoctor(opts) {
  const { env, nowMs, budgetMs } = opts;
  const started = Date.now();
  // 墙钟从**进程启动**算起，不是从这个函数算起。
  // 用户量的是 `time node scripts/overwatch.mjs`，里面含 Node 自己约 50ms 的启动；
  // 只报函数内的耗时会让「1000ms 上限」变成一句自欺的话。
  const bootMs = Math.max(0, Math.round(started - performance.timeOrigin));
  // 截止时刻也挂在 process start 上，而不是挂在本函数开始处。
  // 这不是洁癖：全量测试并发跑时本机实测 Node 启动被拖到 700–800ms，
  // 如果截止时刻从「import 全部完成之后」再算 920ms，doctor 会在启动已经很贵的
  // 情况下**再**花掉一整份预算 —— 实测 wallMs 1683ms。把两段成本算进同一个预算，
  // 剩下的时间才是真可用的。
  const deadline = performance.timeOrigin + budgetMs - PRINT_RESERVE_MS;
  const remaining = () => deadline - Date.now();

  const steps = [];
  /** 每步自己的耗时。**必须是真测的** —— 审计里 `idle=-7s` 那个负数的教训是
   *  「数字可能倒着走」，所以这里宁可印 0 也不编一个看起来合理的 3ms。 */
  const timed = (fn) => {
    const t = Date.now();
    const r = fn();
    r.ms = Date.now() - t;
    steps.push(r);
    return r;
  };

  // 前五项都是本进程内的 stat/readdir，加起来通常 < 100ms，不需要并行。
  timed(() => checkNode());
  const transcripts = timed(() => checkTranscripts(projectsRoot(env), nowMs, deadline));
  timed(() => checkSources(env));
  timed(() => checkRepoClaude());
  timed(() => checkPlatform(env));

  // 后两项各自的成本差一个数量级，所以**不并成一对**：
  //   gate    在进程内调 `cli(['status'])`，实测 4ms；
  //   watcher 必须 spawn（它内部还要再 spawn 一个 watch.mjs --health），实测 540–840ms。
  // 两项同时起会让 watcher 与一个 4ms 的活争同一份剩余预算，没有任何好处。
  const left = remaining();
  let gateResult;
  let watcherResult;
  if (left < 150) {
    const why = `预算内没时间跑（剩 ${Math.max(0, left)}ms / 预算 ${budgetMs}ms）—— 直接跑原命令`;
    gateResult = { skipped: why };
    watcherResult = { skipped: why };
  } else {
    // 先做便宜的（进程内 4ms），再用**剩下的**预算去问更贵的那项。
    // 顺序固定下来，慢机器上的行为才可预测。
    gateResult = await checkGateInProcess(left);
    const left2 = remaining();
    // **阈值必须按 watcher 的真实成本定，不是按「还有一点时间」定。**
    // watcher 要 spawn 两次（它内部还要再 spawn 一个 `watch.mjs --health`），
    // 实测 409ms。原来写 `left2 < 80`，意味着「剩 81ms」也照样硬跑 ——
    // 那不是省时间，是**先垫进去 409ms 再超支**，而超支的直接后果是
    // spec 里那句「1000ms 是硬约束」变成假话。
    // 现在：剩余不够它跑完，就如实说「没时间跑」，让用户直接跑原命令。
    if (left2 < WATCHER_COST_MS) {
      watcherResult = { skipped: `预算内没时间跑（剩 ${Math.max(0, left2)}ms / 预算 ${budgetMs}ms，它自己要约 ${WATCHER_COST_MS}ms）—— 直接跑 node scripts/watch.mjs --health` };
    } else {
      watcherResult = await checkWatcherLive(env, left2, nowMs);
    }
  }
  const gate = checkGate(gateResult);
  const watcher = checkWatcher(watcherResult, env);
  gate.ms = gateResult.skipped ? 0 : gateResult.ms;
  watcher.ms = watcherResult.skipped ? 0 : watcherResult.ms;
  // 按 PLAN 的顺序放回去：耗时要落在它自己那一项上。
  steps.splice(4, 0, gate);
  steps.splice(5, 0, watcher);

  // ── 第 8 项：有没有 run 在做。 ─────────────────────────────────────
  //
  // **import 而不 spawn**：`render-plan.mjs` 裸启动要 350–390ms，而其中约 270ms
  // 是 Node 启动本身 —— spawn 等于付两份启动费，直接撞破 1000ms 预算。
  // 进程内实测 import 57ms + render 29ms = 86ms，塞得下。
  //
  // **判据只有一份**：这里调的是 `renderPlan()` 本体，不是另写一个「轻量统计」。
  // 本仓库已经因为「同一个概念写两遍」吃过好几次亏（`什么算读过` 分叉成 5 份）。
  const planStep = await (async () => {
    const t = Date.now();
    try {
      const mod = await import('./render-plan.mjs');
      // **`runsDir` 与 `nowMs` 都可注入**：不然这一项读的是真实的 `tasks/runs/`，
      // 而它在两次运行之间会变（我们的 Agent 正在往里写）——`--json 与人类输出同源`
      // 那条测试就会随机红，实测 3 次里 1 次。同源说的是「同一份事实渲染出两种形态」，
      // 不是「两次真实运行碰巧一样」，所以必须能喂同一份输入。
      const runsDir = env.OVERWATCH_RUNS_DIR || join(REPO, 'tasks', 'runs');
      const { plan, lines } = mod.renderPlan({ runsDir, root: REPO, nowMs });
      const ms = Date.now() - t;
      if (plan.empty) {
        return { id: 'plan', ms, label: 'plan', text: '还没有 run —— 没有 tasks/runs/<id>/task-graph.json 可看（新机器上是正常的）', facts: { empty: true } };
      }
      // 摘要必须是**一行**（doctor 的每项都是一行）。所以只取进度行，
      // 不取 `PLAN <run> · <goal>` —— goal 是子树的自然语言目标，长度不受控，
      // 实测拼进去会到 306 字符，把整屏压垮。
      // run 名取第一行里 `PLAN ` 之后、` · ` 之前那一段；进度取第二行。
      const prog = lines[1] || '';
      const runId = (lines[0] || '').replace(/^PLAN\s+/, '').split(' · ')[0];
      return {
        id: 'plan', ms, label: 'plan',
        text: `${runId} · ${prog}`,
        facts: { empty: false, ok: plan.ok, run: plan.run },
      };
    } catch (e) {
      return { id: 'plan', ms: Date.now() - t, label: 'plan', text: `读不出（${e && e.message}）—— 不是「没有 run」`, facts: { error: String(e && e.message) } };
    }
  })();
  steps.push(planStep);

  const elapsedMs = Date.now() - started;
  const wallMs = bootMs + elapsedMs;

  // ## 退出码：**保持原样，只由 `transcripts.kind` 决定**
  //
  // 修前的第一个问题是：同一屏里「watcher … health 说 没有在工作」与
  // 「前提齐了，可以跑 scan」并排出现 —— 读那屏的人最后一眼看到的是后者。
  // 那一条**靠改总结行解决**（见下面的 `watcherUnhealthy` 分支）。
  //
  // 我一开始也想把 watcher 不健康接进退出码（返回 3），**然后撤回**。理由：
  // `docs/CAPABILITIES.md:17` 给 `doctor` 的契约是「**8 项前提事实，每行只说
  // 读到什么，不出红绿灯**；空（exit 2）与坏（exit 3）分开」——退出码的语义是
  // 「哪一类前提读不出」，不是「整体健康分」。
  //
  // 把它改成健康分有两个具体后果：
  // 1. 没装 watcher 的机器（合法状态）、CI、新 clone 的仓库会永久 exit 3
  //    —— 本仓台账里「永久报红等于没有信号」已经记过多次；
  // 2. 更要紧的是**测试会随本机守护进程死活而红**。实测：改完之后
  //    `overwatch.test.mjs` 里三条与 watcher 无关的用例全部失败，
  //    因为它们跑的是真 `doctor`、读的是真 `REPO` 下的启动器。
  //
  // 真正该修的是**总结行**：它逐项如实报过「health 说 没有在工作」，
  // 却在同一屏说「前提齐了」。那句话是**陈述**，不是红绿灯，改它不违背契约。
  //
  // ## 判据必须来自结构化字段（DF-075 → DF-076）
  //
  // 第一版挂在中文串 `verdict.includes('没有在工作')` 上 —— 文案一改就静默失效。
  // 第二版改成读 `layers` 里的年龄值 —— **更糟**：`layers.jobs = '0'`（健康时的年龄）
  // 不在健康词里，于是**健康时也判成不健康**，`doctor` 100% 说反话。
  // 红队实测复现：「health 说 运行中。所有层都在周期内」+ 总结「但后台监视装着却没在工作」。
  //
  // 现在只认一个东西：`--health --json` 给的 `healthy` 布尔。
  //   `false` → 不健康（说真话）
  //   `true`  → 健康（说「前提齐了」）
  //   `null`  → **未判定**（watcher 那项被预算跳过、或输出解析不出来）
  //             → 不许说「前提齐了」，也不许说「没在工作」，要明说「没查」。
  const watcherStep = steps.find((s) => s && s.id === 'watcher');
  const watcherFacts = (watcherStep && watcherStep.facts) || {};
  const watcherInstalled = watcherFacts.launcherPresent === true;
  const watcherHealthy = typeof watcherFacts.healthy === 'boolean' ? watcherFacts.healthy : null;
  const watcherChecked = !watcherStep || watcherFacts.skipped == null;
  // 只在「装了 且 真的判定过」时才有资格说坏话。没装 = 合法状态；
  // 没判定 = 不许下结论（DF-068 修的正是「没查却说齐了」）。
  const watcherUnhealthy = watcherInstalled && watcherChecked && watcherHealthy === false;
  const watcherUnknown = watcherChecked && watcherHealthy === null && !watcherFacts.skipped;
  // **「没在工作」与「在工作但判活见证写不出来」不是一回事**（DF-107 读侧）。
  // 后者心跳是好的，坏的是判活依据；说成「没在工作」就是那句本仓最反对的假话。
  const watcherWitnessBroken = watcherUnhealthy && watcherFacts.witnessOnly === true;

  const code = transcripts.kind === 'absent'
    ? EXIT.ABSENT
    : transcripts.kind === 'unreadable' ? EXIT.UNREADABLE : EXIT.OK;

  const summary = {
    code,
    kind: transcripts.kind,
    watcherUnhealthy,
    watcherWitnessBroken,
    watcherChecked,
    watcherHealthy,
    line: transcripts.kind === 'absent'
      ? `transcript 根不存在：${transcripts.facts.root} —— 先在这台机器上用一次 Claude Code，doctor 才有东西可查`
      : transcripts.kind === 'unreadable'
        ? `transcript 根读不出：${transcripts.facts.root}（${transcripts.facts.errno || '原因未知'}）—— 这是环境问题，不是「没有会话」`
        // 心跳正常、只坏了判活见证的写入 → 说清是「判活依据不可信」，不是「没在工作」（DF-107 读侧）。
        : watcherWitnessBroken
          ? `${transcripts.facts.projects} 个项目 / ${transcripts.facts.transcripts} 份 transcript —— **后台监视在跑，但判活见证写不出来**（见上面 watcher 那行），它此后退出时 --health 会拿旧见证给出看起来确定的错误结论`
          // watcher 装了但判定为不健康 → 说真话（DF-068）。
          : watcherUnhealthy
          ? `${transcripts.facts.projects} 个项目 / ${transcripts.facts.transcripts} 份 transcript —— **但后台监视装着却没在工作**（见上面 watcher 那行），「没有在等你」这类结论现在不可信`
          // watcher 那一项没跑（预算不够），或跑了但拿不到判据 → **不许说「齐了」**（DF-076）。
          // 一台慢机器上默认预算就会跳，实测 10 次里有 2 次。
          : watcherUnknown || (watcherStep && watcherFacts.skipped != null)
            ? `${transcripts.facts.projects} 个项目 / ${transcripts.facts.transcripts} 份 transcript —— **后台监视这一项没查**（预算不够或输出解析不出），所以「前提齐了」这句话现在不成立`
            : `${transcripts.facts.projects} 个项目 / ${transcripts.facts.transcripts} 份 transcript —— 前提齐了，可以跑 scan`,
  };

  return {
    command: 'doctor',
    budgetMs,
    nowMs,
    plan: PLAN,
    steps,
    advice: code === EXIT.OK ? ADVICE : [],
    summary,
    /** 本进程内耗的毫秒数（不含 Node 启动）。 */
    workMs: elapsedMs,
    /** Node 启动耗时（`performance.timeOrigin` 到 main 开始）。 */
    bootMs,
    /** 用户用 `time` 量到的大致值：boot + work。这才是与 1000ms 上限对账的数。 */
    wallMs,
  };
}

function renderDoctor(report) {
  const lines = [];
  lines.push(`overwatch doctor · 查 ${report.plan.length} 项前提 · 预算 ${report.budgetMs}ms（只查前提，不扫语料）`);
  lines.push('');
  for (const p of report.plan) lines.push(`  ${p.id.padEnd(12)}${p.what}`);
  lines.push('');
  for (const s of report.steps) {
    lines.push(`[${pad4(s.ms)}ms] ${s.label.padEnd(12)}${s.text}`);
  }
  lines.push('');
  // 两个数一起报：workMs 说明「这工具自己花了多少」，wallMs 才是用户量得到的。
  // 只报前者会让人以为预算还有富余；只报后者会让人以为全是我们花的。
  // 第三个注记是「父进程（你的 shell / CI）拉起 node 本身的观察成本」——
  // 实测约 170–210ms（同机 `node -e 'console.log(0)'` 就是 210ms），它不在任何
  // 预算里，但用户 `time` 量到的墙钟含它。不写出来，doctor 报 850ms 而 `time`
  // 报 1020ms，就成了「这工具在骗我」。
  lines.push(`合计 ${report.wallMs}ms（本进程 ${report.workMs}ms + 启动 ${report.bootMs}ms）/ 预算 ${report.budgetMs}ms · ${report.summary.line}`);
  lines.push('      以上不含父进程拉起 node 自身的观察成本（本机实测约 170–210ms）。');
  if (report.advice.length) {
    lines.push('');
    lines.push('接着可以跑（本入口目前只路由，不代跑）：');
    for (const a of report.advice) lines.push(`  ${a.command.padEnd(38)}${a.why}`);
  }
  return lines.join('\n');
}

// ── 路由：未实现的子命令 ──────────────────────────────────────────────

/** 子命令 → 原生命令。`implemented: false` 是**有意的**：一个诚实的空壳比一个
 *  半成品 wrapper 好 —— 后者会和原命令悄悄分叉，而没人测那份分叉。 */
const ROUTES = {
  scan: {
    native: [
      'node scripts/scan-sessions.mjs --days 3',
      'node scripts/scan-sessions.mjs --json',
    ],
    why: 'scan 的参数没有任何转化，直接跑原命令即可（默认窗口 7 天，`--days` 可改）。',
  },
  verify: {
    native: [
      'node scripts/verify-claims.mjs',
      'node scripts/verify-claims.mjs --days 7',
      'node scripts/verify-claims.mjs --session <id前缀>',
    ],
    why: '注意 `--days` 在这里按**文件 mtime** 取窗口，scan 按 transcript 内部时间 —— 两个口径不同是有实测记录的，本入口不做统一。',
  },
  tui: {
    native: [
      'node scripts/oversight-tui.mjs',
      'node scripts/oversight-tui.mjs --plain',
    ],
    why: '非 TTY 下自动降级为纯文本快照；`--plain` 是显式要求它别进交互。',
  },
  watch: {
    native: [
      'node scripts/watch.mjs --inbox',
      'node scripts/watch.mjs --health',
      'node scripts/install-watcher.mjs install',
    ],
    why: '`--inbox` 只读通知历史，首跑必空 —— 那是历史为空，不是宿主没有 blocked 会话。',
  },
  plan: {
    // 渲染器已经存在，且 doctor 的第 8 项就在用它（`renderPlan()` 本体，不是另写统计）。
    // 这里此前写的是「渲染器还没做」，与 doctor 的输出自相矛盾 —— 同一仓库对同一件事
    // 说了两句话。现在 `plan` 直接转发。
    native: ['node scripts/render-plan.mjs'],
    why: '渲染器已经存在；doctor 的第 8 项就是调它的 `renderPlan()`。',
    probe: 'scripts/render-plan.mjs',
    forward: true,
  },
};

function renderRoute(name, extra) {
  const r = ROUTES[name];
  const lines = [];
  lines.push(`overwatch ${name} · 未实现（本入口目前只做路由，不代跑）`);
  lines.push('');
  if (r.probe && !existsSync(join(REPO, r.probe))) {
    lines.push(`这一项依赖的 ${r.probe} 还没有 —— 还没做，不是坏了。`);
    lines.push('');
  }
  lines.push('等价的原生命令（现在就可用）：');
  // 第一条会接上用户给的参数；**只在它自己不带同名参数时**才接，
  // 否则 `scan --days 1` 会印出 `--days 3 --days 1`（两个窗口，谁生效要读者猜）。
  const give = (cmd) => {
    if (!extra.length) return cmd;
    const given = new Set(extra.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]));
    if ([...given].some((f) => cmd.includes(`${f} `) || cmd.endsWith(f))) return cmd;
    return `${cmd} ${extra.join(' ')}`;
  };
  r.native.forEach((cmd, i) => lines.push(`  ${i === 0 ? give(cmd) : cmd}`));
  lines.push('');
  lines.push(`说明：${r.why}`);
  if (extra.length) {
    lines.push(`你给的参数 ${extra.join(' ')} 已接在上面的命令里 —— 但本入口**不会执行它**，请自己复制运行。`);
  }
  return lines.join('\n');
}

// ── --help：必须立刻退出，不做任何检查 ────────────────────────────────

const HELP = `用法：
  node scripts/overwatch.mjs              同 doctor
  node scripts/overwatch.mjs doctor       报告 8 项前提的事实（版本 / 会话记录 / 数据来源 /
                                          写前闸 / 后台监视 / 平台 / run 进度），<1000ms，不扫语料
  node scripts/overwatch.mjs launch       起一个挂了 .claude/ 载荷与 hooks 的宿主会话（唯一会执行的子命令）
  node scripts/overwatch.mjs <命令>       路由到原生命令（见下），只打印、不执行
  node scripts/overwatch.mjs --help       打印这份说明并立刻退出（不做任何检查）
  node scripts/overwatch.mjs launch --help 打印 launch 自己的参数说明

路由命令（本入口未实现，只给等价的原生命令）：
  scan     扫全部会话 → node scripts/scan-sessions.mjs --days 3
  verify   核对完成声明 → node scripts/verify-claims.mjs
  tui      面板        → node scripts/oversight-tui.mjs
  watch    收件箱/健康 → node scripts/watch.mjs --inbox | --health
  plan     计划渲染    → node scripts/render-plan.mjs（还没做）

选项：
  --json               同一份数据的机器可读版（人类输出由它渲染，不是两套）
  --now <ISO>          注入参考时刻（复现「最新一份多旧」时用），默认当前时间
  --budget <ms>        doctor 的总预算，默认 ${DEFAULT_BUDGET_MS}
  --help, -h           这份说明，立刻退出

launch 自己的选项（不起会话也能先看清楚：加 --dry-run）：
  --dry-run            只打印将执行的命令行（逐字、可复制），不起任何子进程、不写任何文件
  --print              非交互（宿主 -p）：拿得到输出，于是能自己判定成败
  --verify             只验载荷：跑宿主一个不需要推理也不需要认证的子命令，核对 12 个角色
  --no-hooks           不挂 hooks（也就不传 --settings）
  --no-payload         不挂载荷（也就不传 --plugin-dir）
  --host-bin <path>    宿主可执行文件（默认 claude，由 PATH 解析）
  --skip-auth-check    跳过启动前的认证预检（不推荐）

退出码：
  0  前提都读到了 / launch 正常结束
  1  本入口自己出了意外
  2  transcript 根不存在（这台机器上还没有 Claude Code 的会话记录）
  3  transcript 根在、但读不出（权限 / 类型问题）
  4  该子命令未实现（已打印原生命令）
  5  用法错误
  6  仅 launch：宿主没有被认证（会话没起来，已给出修复命令）
  7  仅 launch：宿主失败（非 0 退出 / is_error:true / exit 0 但什么都没输出）

例子：
  node scripts/overwatch.mjs
  node scripts/overwatch.mjs --json
  node scripts/overwatch.mjs doctor --now 2026-11-14T00:00:00Z
  node scripts/overwatch.mjs scan --days 1
  node scripts/overwatch.mjs launch --dry-run
  node scripts/overwatch.mjs launch --verify`;

// ── CLI ───────────────────────────────────────────────────────────────

/** 解析参数。
 *
 *  本入口自己的四个选项（`--help` / `--json` / `--now` / `--budget`）**写在哪个位置都认**，
 *  因为 `doctor --json` 和 `--json doctor` 是同一句话，让人猜位置是没必要的细节。
 *  其余情况按位置分两段：
 *
 *   - 子命令**之前**出现的未知选项 → 报错退出（这是用户真的敲错了）；
 *   - 子命令**之后**的一切 → 原样收进 `rest`，**不解释** —— 它们是目标命令的参数
 *     （`scan --days 1` 里的 `--days` 是 scan-sessions 的，不是本入口的）。
 *
 *  为什么前半段必须严格：审计实测 `scan --bogus-flag` 静默照跑、`--days` 缺值静默
 *  回落 7 天，而「静默回落」是这类 CLI 最贵的缺陷 —— 用户以为自己改了窗口。
 *  为什么后半段必须宽松：路由器的职责是把参数**打印出来**，不是替目标命令校验它。 */
function parseArgs(argv) {
  const out = { command: null, json: false, nowMs: null, budgetMs: DEFAULT_BUDGET_MS, help: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];

    // 本入口自己的选项：位置无关。
    //
    // `--help` 有一处例外：`launch --help` 要的是 **launch 的**说明，不是这份总说明。
    // 不加这条，用户问「launch 有哪些参数」会拿到一份讲 doctor 的文档 —— 而 launch
    // 的参数（--dry-run / --no-hooks / --host-bin）在总说明里一个都没有。
    // `launch help` 也改写成 `--help` 交给 launch：否则那两个字会被当成 prompt，
    // 在终端里真的起一个 prompt 是 "help" 的会话。
    if (a === '--help' || a === '-h' || a === 'help') {
      if (out.command === 'launch') { out.rest.push('--help'); continue; }
      out.help = true; continue;
    }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--now') {
      const v = argv[++i];
      if (v === undefined) return { error: '--now 需要一个 ISO 时间戳' };
      const t = Date.parse(v);
      if (!Number.isFinite(t)) return { error: `--now 不是一个能解析的时间：${v}` };
      out.nowMs = t;
      continue;
    }
    if (a === '--budget') {
      const v = argv[++i];
      if (v === undefined) return { error: '--budget 需要一个毫秒数' };
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return { error: `--budget 不是一个正数：${v}` };
      out.budgetMs = n;
      continue;
    }

    // 子命令之后的都是目标命令的参数，原样留着。
    if (out.command !== null) { out.rest.push(a); continue; }

    if (a.startsWith('-')) {
      return { error: `未知参数：${a}（本入口自己的选项只有 --help / --json / --now / --budget；子命令的参数请写在子命令后面）` };
    }
    out.command = a;
  }
  if (out.nowMs === null) out.nowMs = Date.now();
  return out;
}

function main(argv) {
  const parsed = parseArgs(argv);

  // --help 排在最前面：**任何情况下都不做检查**。本仓库吃过这个亏 ——
  // `scan-sessions.mjs --help` 会把 --help 当普通参数直接全量扫描（实测 43 秒）。
  if (!parsed.error && parsed.help) {
    process.stdout.write(HELP + '\n');
    return EXIT.OK;
  }
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n\n${HELP}\n`);
    return EXIT.USAGE;
  }

  const cmd = parsed.command;

  if (cmd === null || cmd === 'doctor') {
    return runDoctor({ env: process.env, nowMs: parsed.nowMs, budgetMs: parsed.budgetMs }).then(
      (report) => {
        const text = parsed.json ? JSON.stringify(report, null, 2) : renderDoctor(report);
        process.stdout.write(text + '\n');
        return report.summary.code;
      },
      (e) => {
        process.stderr.write(`overwatch doctor 自己出了意外（这是 bug，不是环境问题）：${e && e.stack || e}\n`);
        return EXIT.INTERNAL;
      },
    );
  }

  if (Object.prototype.hasOwnProperty.call(ROUTES, cmd)) {
    // `forward: true` 的路由**真的转发**，不打印命令。这是本入口与原生脚本的分工差异：
    // 它存在的理由是「干净 clone 上不知道第一条命令该跑什么」，打印一条要用户自己复制的
    // 命令解决不了那个问题。只有那些**尚未实现**（或需要用户先做别的准备）的路由才只印。
    if (ROUTES[cmd].forward) {
      return import('./render-plan.mjs')
        .then((m) => {
          if (typeof m.main !== 'function') {
            process.stderr.write('render-plan.mjs 没有导出 main()，本入口无法转发\n');
            return EXIT.INTERNAL;
          }
          return m.main(parsed.rest);
        })
        .catch((e) => {
          process.stderr.write(`overwatch plan 自己出了意外（这是 bug，不是环境问题）：${(e && e.stack) || e}\n`);
          return EXIT.INTERNAL;
        });
    }
    const text = renderRoute(cmd, parsed.rest);
    // 一次写完。分成「正文 + 单独一次 '\n'」两次写会让 `cat -A` 看到一个空行 ——
    // 不是致命缺陷，但输出面的每个字节都该是有意的。
    process.stdout.write(parsed.json
      ? JSON.stringify({ command: cmd, implemented: false, ...ROUTES[cmd], argv: parsed.rest, text }, null, 2) + '\n'
      : text + '\n');
    return Promise.resolve(EXIT.ROUTED);
  }

  // `launch` 是唯一**真执行**的子命令。判定一份都不在这里写 ——
  // import 的是 launch.mjs 的 `main`，它自己带着判据与退出码（6 / 7）。
  // 为什么不在本文件里拼命令行：拼装规则（hooks 的 settings、内容寻址的落盘路径、
  // 认证预检）各自都有实测来历，写两份必然漂移，而漂移的那份没人测。
  if (cmd === 'launch') {
    return import('./launch.mjs')
      .then((m) => m.main(parsed.rest, { json: parsed.json, nowMs: parsed.nowMs }))
      .catch((e) => {
        process.stderr.write(`overwatch launch 自己出了意外（这是 bug，不是环境问题）：${(e && e.stack) || e}\n`);
        return EXIT.INTERNAL;
      });
  }

  process.stderr.write(`未知子命令：${cmd}\n可用：doctor | launch | scan | verify | tui | watch | plan | --help\n\n${HELP}\n`);
  return Promise.resolve(EXIT.USAGE);
}

// 只在被当 CLI 跑时执行。结构硬门会 import 每个非测试脚本 —— 顶层不许有副作用。
// 用「解析后的路径相等」而不是文件名正则：后者在同名副本（测试里的变异体）上会失灵，
// 而「变异体跑不起来」会让负向测试变成假的绿。
/** 「我是不是被直接执行」——比的是**真实路径**。`resolve()` 只规范化路径、不解析符号
 *  链接，而 `fileURLToPath(import.meta.url)` 已经是真实路径；通过目录符号链接执行
 *  （`npm link` / `npm i -g .` / pnpm 的 store）时两边必然不等，程序会静默 exit 0、零输出。
 *  realpath 失败（路径不存在）退回 resolve：一次失败不能让正常执行也坏掉。 */
const realOrResolve = (p) => {
  try { return realpathSync(p); } catch { return resolve(p); }
};
if (process.argv[1] && realOrResolve(process.argv[1]) === realOrResolve(fileURLToPath(import.meta.url))) {
  Promise.resolve(main(process.argv.slice(2))).then((code) => {
    process.exitCode = code;
  }, (e) => {
    process.stderr.write(`${(e && e.stack) || e}\n`);
    process.exitCode = EXIT.INTERNAL;
  });
}
