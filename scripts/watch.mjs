#!/usr/bin/env node
/**
 * watch.mjs — 三层轮询守护：文件系统探针 + 去重 + 限额 + 通知。
 *
 * 三层（成本来自实测，见 baseline.md 与 hosted-mode.md §4.3）：
 *
 *   L-fast  1 分钟   ~/.claude/jobs/＊/state.json         约 12ms   只抓 failed/blocked 的跃迁
 *   L-mid   5 分钟   ~/.claude/projects/＊/＊.jsonl 的 mtime 约 50ms   纯 stat，不解析
 *   L-full  30 分钟  scan-sessions.mjs 全量               约 20s     接受
 *
 * **绝大多数轮次只走 L-fast**。绝不在每轮做全量扫描（AC3），
 * 也绝不用 `claude agents --json`（实测 3.0–5.4s，且会复活已死的后台会话）。
 *
 * 去重是**边沿触发**：键 = SHA-256(sessionId|state|reason) 前 16 位，
 * 同一键只在首次出现时通知。reason 变了算新事件（novelty→hb_gap 说明卡的原因变了）。
 * 三层共享同一份 state.json —— 否则 L-fast 报过的 blocked 会被 L-full 再报一次。
 *
 * 状态与日志只写 %LOCALAPPDATA%\Overwatch\，**永不写仓库**（AC1）。
 * 零依赖，只用 node: 内置模块。
 *
 * 通知门（v2）：state → 停止分类 kind → **UNCLASSIFIABLE 的 5 分钟时间门槛** → 去重 → 限额。
 * 时间门槛针对的是"刚停下"这一类噪音：在线路径 87.7% 的停止判为 UNCLASSIFIABLE。
 *
 * ⚠ 2026-10-31 更正：本文件曾写"94% 在 5 分钟内继续"，那个数字是错的。
 * 它统计的是"停止后的下一条记录"，其中 3479/4577 是宿主 0.1 秒后写入的
 * stop_hook_summary，不是人继续了。只看真人接话，60 秒内继续的比例是 3.6%，
 * p50 是 3.1 小时。见 docs/research/2026-10-31-replay-observations.md §五。
 */

import {
  existsSync, readdirSync, statSync, readFileSync, writeFileSync,
  mkdirSync, renameSync, rmSync, copyFileSync, appendFileSync, openSync, readSync, closeSync,
  realpathSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
// **`spawnSync` 已移除**（DF-092）：判活曾靠 `spawnSync('powershell', …)`
// 取目标 PID 的启动时刻，本机实测 5–24 秒、每次都撞超时，于是 `--health`
// 永远说「判不了」。现在判活走命名管道（`proc-liveness.mjs`），这条路不再有意义。
// 只剩 `spawn`，它服务的是 `runScan`（扫描子进程），与判活无关。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { classifyStop, openWaitingToolUseIds } from './classify-stop.mjs';
import { sessionIdOf } from './asked.mjs';
import { resolveJobEventTime } from './job-event-time.mjs';
import { resolveStateDir } from './state-dir.mjs';
import {
  BEAT_TIMEOUT_MS, livenessEndpoint, makeNonce, probeLiveness, startLivenessServer,
} from './proc-liveness.mjs';

/** 判活超时的口径要在**判据这一层**也能读到（测试与文档引用它）。
 *  转发而不是各写一份：两份常量必然漂，而这里漂的表现是「文档说 800ms，
 *  实际等 5 秒」—— 正是 DF-092 要消灭的那类不一致。 */
export { BEAT_TIMEOUT_MS };

// ── 常量 ──────────────────────────────────────────────────────────────

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** asked 层门槛：只报停了这么久以上的问题。1 小时——*/
/** 实测回复延迟 p50 是 50 分钟，1 小时内人可能正在看，不该催。 */
const ASKED_MIN_HOURS = 1;

// 15 秒，不是 60。2026-11-01 实感：「shapez 停下来问我问题时，等了好一会才出现弹窗」——
// 实测延迟 45 秒（L-fast 60 秒周期 + 探测相位）。
// 两个探针合计只要 23ms，15 秒周期每天多花约 100 秒 CPU（0.15% 单核），
// 换来的是把「等了好一会」变成「几乎立刻」。这个交换明显值得。
const JOBS_INTERVAL = 15 * 1000;
const PROBE_INTERVAL = 5 * MINUTE;
const FULL_INTERVAL = 30 * MINUTE;

/** 一轮 tick 的**合理耗时上限**（DF-106）。超过它，`tickStartedAt` 就不再证明
 *  「这一轮正在跑」，而是证明「那一轮死了」。
 *
 *  取值依据（本机实测）：首轮扫全量语料 200 秒（20:55:42 → 20:59:02），
 *  常规 tick 15 秒。15 分钟 = 长 tick 的 4.5 倍、常规 tick 的 60 倍 ——
 *  既不会把一次正常的长 tick 误判成死掉，也不会让一个崩溃留下的标记永久有效。
 *  **宁可误报「没有在工作」**（用户去看一眼日志），也不要误报「正在跑」——
 *  后者的处置是「什么都别做」，而它会让一个死了三小时的守护进程一直没人管。 */
const TICK_STALE_MS = 15 * MINUTE;

/** 限额（AC6） */
const PER_SESSION_MAX_24H = 2;
const GLOBAL_MAX_24H = 8;
/** ASKED 独立额度：每天最多几条。每条对应一个「你该拍板的事」。 */
const ASKED_MAX_24H = 6;
/** ASKED 的最小间隔：一次扫描可能同时产出好几条，不能同时炸出来。 */
const ASKED_MIN_GAP = 30 * MINUTE;
const GLOBAL_MIN_GAP = 10 * MINUTE;

const LOG_MAX_BYTES = 1024 * 1024;

/** state.json 替换失败时的重试次数（Windows rename 非原子，见 saveState）。 */
const STATE_RENAME_RETRIES = 4;

/** 只对「最近还有活动」的会话告警。一周前就停了的会话不是新闻，
 *  首轮跑起来会把它们全当新边沿，一次刷屏 20 条。 */
const ACTIVE_WINDOW = 24 * HOUR;

/** `blocked` 记录的有效期：**超过 7 天算过期，不再通知**（2026-11-02 用户明确选择的口径）。
 *
 *  为什么 blocked 是 7 天而不是 24 小时：宿主把那条 blocked 永久留在 job 的 state.json 里，
 *  实测 20 个 job 目录里 14 个停在 blocked / failed。一个 3 天前就卡住、进程还在的后台作业
 *  仍然值得人看一眼；一个 27 天前的 503 不值得。7 天是用户划的线，不是拍的。 */
export const BLOCKED_MAX_AGE = 7 * DAY;

/** `timeline.jsonl` 的尾部预算现在住在 job-event-time.mjs（`TIMELINE_TAIL_BYTES`），
 *  因为它和「事件时刻」是同一件事，两个源必须共用同一份定义。 */

/** 需要通知的终态。
 *
 *  **只有宿主明确报的两种。** 删掉 STALLED 和推断来的 FAILED 是 2026-10-31 的决定，
 *  依据是两条实测：
 *
 *  - `STALLED` 从未触发过。129 个会话里 novelty 最小值 0.60，而判 STALLED 要求
 *    连续三窗 < 0.2。它是配置里的一条死规则。
 *  - 间隔推断的 FAILED 误报。大间隔之后 94.8% 的会话还有 tool_use；
 *    且 3697 次 `sleep N` 里 3470 次 ≥30 秒 —— 「心跳断裂」测到的主要是宿主在故意等待。
 *
 *  锐评的原话：「通知只能由宿主事实触发」。剩下的判定能力等于
 *  `claude agents --json` 的 busy/idle/blocked 加一次 Write 检测 —— 这是诚实的边界。
 */
export const NOTIFY_STATES = ['WAITING', 'BLOCKED', 'FAILED', 'ASKED'];

const SCAN_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'scan-sessions.mjs');
/** 本仓库根目录。用于归属检查：判断是否被另一个克隆共用数据目录。 */
const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

// ── 路径 ──────────────────────────────────────────────────────────────

/** 状态目录。测试与自检通过 OVERWATCH_STATE_DIR 改道，绝不碰真实 LOCALAPPDATA。 */
/** 见证文件（witness）：**故意放在状态目录外面**。
 *
 *  为什么需要它：状态目录不存在时无从判断是「第一次运行」还是「数据丢了」——
 *  `mkdirSync(recursive)` 会静默重建，于是两者表现完全一样。
 *  2026-10-31 实测：`%LOCALAPPDATA%\Overwatch\` 整个目录消失，5,348 行生产日志、
 *  状态、观察记录一起没了，而 watcher 照常运行、照常重建目录。**没有任何告警。**
 *
 *  见证文件记录「上一次成功保存状态的时间与路径」。目录被删后它仍在，
 *  于是下一次启动能区分：
 *    witness 存在 + state.json 不存在 → **数据丢失**，大声告警
 *    两者都不存在                     → 真正的首次运行，正常静默
 *
 *  它自己也会丢（同一块盘、同一次清理），所以这不是备份，只是**一次诚实性检查**。
 *  真正的持久化是另一个问题，见 DF-021。 */
export function witnessPath(stateDir) {
  // 兄弟文件而不是「往上一级」：<Local>/Overwatch → <Local>/Overwatch.witness.json
  //
  // 早先写成 dirname(dirname(stateDir))，对 `<Local>/Overwatch` 恰好得出 `<Local>`，
  // 但对**任意目录**（比如测试用的临时目录）会塌到公共父目录上，
  // 于是不同 stateDir 共用同一个见证文件、互相污染——测试当场抓到：
  // 上一个用例留下的见证让下一个用例误报「数据丢失」，多发一条通知。
  // 兄弟文件的语义对所有目录形状都成立：删掉目录，文件还在。
  const d = String(stateDir).replace(/[\\/]+$/, '');
  return `${d}.witness.json`;
}

export function readWitness(stateDir) {
  const p = witnessPath(stateDir);
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

export function writeWitness(stateDir, { nowMs = Date.now(), version = 1 } = {}) {
  const p = witnessPath(stateDir);
  try {
    const prev = readWitness(stateDir) || {};
    writeFileSync(p, JSON.stringify({
      version,
      // dir 是绝对路径，只写在本机文件里，不进仓库、不写日志原文
      dir: String(stateDir),
      firstSeenAt: prev.firstSeenAt || new Date(nowMs).toISOString(),
      lastSavedAt: new Date(nowMs).toISOString(),
      saves: Number(prev.saves || 0) + 1,
    }, null, 2) + '\n', 'utf8');
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, path: p, error: e.message };
  }
}

/** 启动时的完整性检查。返回 { lost, witness, stateExists }。
 *
 *  **lost = true 表示「见证说这里曾经有数据，但数据不见了」。**
 *
 *  注意这里刻意**不**阻止守护进程运行：监控坏了的第一反应不该是「干脆不监控」。
 *  调用方负责大声告警；想要硬失败的人用 --strict。 */
export function checkStateIntegrity(stateDir, { nowMs = Date.now() } = {}) {
  const stateExists = existsSync(statePath(String(stateDir)));
  const witness = readWitness(stateDir);
  if (!witness) return { lost: false, firstRun: true, witness: null, stateExists, previousSaves: 0 };
  const previousSaves = Number(witness.saves || 0);
  const lost = !stateExists && previousSaves > 0;
  return {
    lost,
    firstRun: false,
    witness,
    stateExists,
    previousSaves,
    lastSavedAt: witness.lastSavedAt || null,
  };
}

/** 数据目录的归属标记：记录是哪个仓库在用它。
 *
 *  为什么需要：`defaultStateDir()` 是个固定路径，**完全不看仓库位置**。
 *  这在正常情况是对的（换目录、换版本都不丢数据），但同一台机器上有两份克隆时，
 *  它们会共用同一个 `state.json`、抢同一个 `rename`、发重复通知，
 *  而**没有任何地方会提示这件事**。
 *
 *  2026-11-01 实测：把仓库复制到临时目录跑，`--health` 报的是原仓库进程的数据，
 *  看起来一切正常。
 *
 *  这里不改变路径（那会让「换了目录数据就丢」），只让冲突可见。 */
export function ownerPath(stateDir) {
  return join(String(stateDir).replace(/[\/]+$/, ''), 'owner.json');
}

export function readOwner(stateDir) {
  try {
    const j = JSON.parse(readFileSync(ownerPath(stateDir), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

/** 进程见证文件：**单独一个文件**，不塞进 owner.json。
 *
 *  为什么不复用 owner.json（DF-028 原提案的方向）：owner.json 的语义是「哪个仓库在用这个
 *  数据目录」，而它在**冲突时本来就会被另一份克隆覆盖**（那是它的设计目的，见上）。
 *  把进程存活写进同一个文件，等于让「第二份克隆跑过一次」就能抹掉真正守护进程的见证
 *  —— 而这恰好是 DF-028 要防的那类静默失效（同一台机器两份克隆共用一个目录）。
 *  两件事的**生命周期不同**：归属随仓库变，进程存活随进程变。分开写。
 *
 *  写入频率：**每个进程一次**。它不是心跳 —— 心跳已经在 state.json 的
 *  lastJobsScanAt / lastProbeAt 里，15 秒一次。这里记的是「哪个进程占着这个状态目录」，
 *  对一个进程来说是常量，每 tick 重写没有任何新信息。节流点在 `claimOwnership()`：
 *  同一个 (repo, pid, startedAt) 第二次起不重写 owner.json，只补写 proc.json
 *  （防止它被误删）。 */
export function procWitnessPath(stateDir) {
  return join(String(stateDir).replace(/[\/]+$/, ''), 'proc.json');
}

/** 本进程的启动时刻（毫秒时间戳），**首次调用时算一次**然后缓存。
 *
 *  用 `Date.now() - process.uptime()` 推导，不 spawn 外部命令：实测与本机
 *  `Get-Process().StartTime` 相差 68ms（2026-11-18，Windows 10 19045），
 *  而判据的容差是 `PROC_TOLERANCE_MS`（2 秒），差三个数量级。
 *
 *  缓存是必须的：`process.uptime()` 每毫秒都在涨，每次都用它重算会让同一个进程的
 *  startedAt 每次都变，等于这个字段不再描述「进程是什么时候启动的」。 */
let selfStartedAtCache = 0;
export function processStartedAt() {
  if (!selfStartedAtCache) selfStartedAtCache = Date.now() - process.uptime() * 1000;
  return new Date(selfStartedAtCache).toISOString();
}

/** 写进程见证。返回 { ok, path, pid, startedAt, endpoint, nonce, error }。写不了也继续跑。
 *
 *  **`nonce` / `endpoint` 是 DF-092 加的**，也是「判活」从 spawn 改成管道后的全部接口：
 *    · 守护进程启动时生成一个随机 nonce，用它建判活端点（见 `proc-liveness.mjs`）；
 *    · 这里把 nonce 与端点名一起写进 proc.json —— `--health` 靠它找到端点。
 *
 *  老见证（没有 nonce）仍然可读：`judgeProcess` 会走「没有判活端点」那条路，
 *  报 `unknown` 并说清「这份见证来自旧版本」—— 不编造死活。 */
export function writeProcWitness(stateDir, {
  pid = process.pid, startedAt = processStartedAt(), nowMs = Date.now(),
  nonce = null, endpoint = null, listenError = null,
} = {}) {
  const p = procWitnessPath(stateDir);
  const rec = {
    version: 2,
    pid,
    startedAt,
    writtenAt: new Date(nowMs).toISOString(),
    // nonce 与 endpoint 是判活的**唯一**入口。写 null 表示「本进程没有判活端点」，
    // 那不是「健康」，`--health` 会如实说「判不了」。
    nonce: nonce || null,
    endpoint: endpoint || null,
  };
  if (listenError) rec.listenError = String(listenError);
  try {
    mkdirSync(String(stateDir), { recursive: true });
    writeFileSync(p, JSON.stringify(rec, null, 2) + '\n', 'utf8');
    return { ok: true, path: p, ...rec };
  } catch (e) {
    return { ok: false, path: p, ...rec, error: e.message };
  }
}

export function readProcWitness(stateDir) {
  const target = asPath(stateDir);
  if (!target) return null;
  try {
    const j = JSON.parse(readFileSync(procWitnessPath(target), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

/** 读见证**连同它的故障原因**（DF-107）。
 *
 *  `readProcWitness` 把所有失败折成 `null`，于是三种完全不同的情况在
 *  `--health` 眼里同形：
 *    · 文件不存在（`--once` 从没写过 / 目录被删）→ 判不了，合理；
 *    · 文件在但读不出（EPERM/EBUSY/被杀软锁住）→ **这是故障**，不是「没有」；
 *    · 文件在但是坏的 JSON → 上次写了一半（非原子写 / 磁盘满）。
 *  它们的处置不同（前者重启，中间两个先查占用），而 `null` 让它们一模一样。
 *
 *  这个函数返回 `{ witness, state, code, detail }`：
 *    state = 'ok' | 'missing' | 'unreadable' | 'corrupt'
 *
 *  **为什么现在必须加**：DF-107 说明「写不进 proc.json」是静默的。写入侧已经
 *  改成会报错进 `summary.errors` 了，但如果**读的一侧**仍然把「读不出」说成
 *  「没有」，那 `--health` 还是会拿一句「旧版本写的 proc.json」解释一切。 */
export function readProcWitnessDetailed(stateDir) {
  const target = asPath(stateDir);
  if (!target) return { witness: null, state: 'missing', code: null, detail: 'stateDir 不是字符串' };
  const p = procWitnessPath(target);
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch (e) {
    const code = (e && e.code) || null;
    // ENOENT/ENOTDIR = 真的是「没有」（首次运行 / --once / 目录被删）
    const missing = code === 'ENOENT' || code === 'ENOTDIR';
    return {
      witness: null,
      state: missing ? 'missing' : 'unreadable',
      code,
      detail: missing ? '见证文件不存在' : `见证文件存在但读不出：${(e && e.message) || e}`,
    };
  }
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object') {
      return { witness: null, state: 'corrupt', code: null, detail: '见证文件不是一个 JSON 对象' };
    }
    return { witness: j, state: 'ok', code: null, detail: '' };
  } catch (e) {
    return { witness: null, state: 'corrupt', code: null, detail: `见证文件不是合法 JSON：${(e && e.message) || e}` };
  }
}

/** 判据容差。**它不再是主判据，只是第二道交叉核对**（DF-092）。
 *
 *  改法之前的语义：拿 `Get-Process().StartTime` 与见证里的 `startedAt` 比，差不超过
 *  这个容差就算「还是那个进程」。它有两条已知缺陷：
 *    1. 取那个时刻**只能 spawn**（`powershell` / `ps`），本机实测 5–24 秒 → 每次超时
 *       → 判不了（DF-028 的现场）；
 *    2. 容差本身是个窗口：新进程若在旧进程死后 2 秒内抢到同一个 PID，会被当成「还在」。
 *
 *  现在主判据是**判活端点上的 nonce**（见 `proc-liveness.mjs`）：PID 被复用必然
 *  意味着换了一个 nonce，端点也对不上，与时间无关，没有窗口可钻。
 *  这个常量保留下来做 beat 帧里 `started` 字段的交叉核对 —— 它是「第二道」，
 *  任何一道不符都判 `reused`。取 2 秒的理由不变：`process.uptime()` 推导的
 *  `startedAt` 与本进程真实启动时刻实测差 68ms，留足余量。 */
export const PROC_TOLERANCE_MS = 2000;

/** PID 还在不在。**只用来区分「gone」与「unknown」**，绝不用来判「活着」。
 *
 *  这条区分是 DF-028 反复强调的：`process.kill(pid, 0)` 成功**不等于**那是我们的
 *  进程 —— 一个死掉的 PID 被别的进程拿去后它照样成功。所以本函数只回答
 *  「这个号有没有被占」，`judgeProcess` 里没有任何一条分支会因为它的结果为 true
 *  而返回 `alive: true`。
 *
 *  实测（Windows 10 19045 / Node 26，2026-11-18）：
 *    process.kill(process.pid, 0)      → 成功
 *    process.kill(999999, 0)           → 抛 ESRCH（不存在的 PID）
 *    process.kill(4, 0)                → 抛 EPERM（存在但无权限，System 进程）
 *    process.kill(0, 0)                → 成功（POSIX 语义「当前进程组」，不是「不存在」） */
export function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程**存在**，只是不允许发信号。把它当成「不存在」会把一个活着的
    // 进程报成「已退出」。
    return Boolean(e && e.code === 'EPERM');
  }
}

/** 把探针的 `state` 翻译成一句**说实话**的理由（DF-091）。
 *
 *  改法之前，所有失败都在同一句里：「无权限 / 命令不可用」。而本机实测的失败
 *  100% 是**超时**。用户照着那句话去查权限，永远查不到东西 —— 一个把原因说错的
 *  错误信息，比没有错误信息更坏，因为它会把人送到错误的方向上。
 *
 *  四种原因各有各的处置，所以必须分开说：
 *    timeout       进程在，但事件循环没响应 → 先看日志
 *    not-found     端点没了 → 该重启（PID 还在的话另说）
 *    eperm         连不上，权限不足 → 换用户 / 加权限，别急着重启
 *    parse-failed  读到了，但不是本协议的帧 → 版本不匹配 / 端点被别人占了 */
export function probeFailureReason(state, { pid, detail = null } = {}) {
  const tail = detail ? `（${detail}）` : '';
  switch (state) {
    case 'timeout':
      return `PID ${pid} 的判活端点连上了，但 ${BEAT_TIMEOUT_MS}ms 内没有读出 beat —— `
        + `进程可能还在，但它的主循环没有响应${tail}`;
    case 'not-found':
      return `PID ${pid} 的判活端点不存在 —— 那个进程已经不在了${tail}`;
    case 'refused':
      return `PID ${pid} 的判活端点存在但拒绝连接（POSIX 残留的 socket 文件，监听进程已退出）${tail}`;
    case 'closed':
      return `PID ${pid} 的判活端点接受连接后没有写出任何字节 —— 监听进程可能正在退出${tail}`;
    case 'eperm':
      return `PID ${pid} 的判活端点连不上：**权限不足**（不是超时）${tail}`;
    case 'parse-failed':
      return `PID ${pid} 的判活端点回了一个不是本协议的帧（版本不一致，或端点被别的程序占了）${tail}`;
    default:
      return `PID ${pid} 的判活端点探测失败（${state}）${tail}`;
  }
}

/** 进程存活判据。**异步**，因为判活要读管道，而同步读在没有应答时会永久阻塞
 *  （实测，见 `proc-liveness.mjs` 头注释）。
 *
 *  返回 `{ alive, verdict, reason, pid, startedAt, state, ms }`。
 *
 *  `alive` 是 **true / false / null**，null = 判不了。三态是必须的：把「不知道」
 *  写成 false 就等于宣称「进程死了」，而这个任务全部的要点就是别把不知道说成知道。
 *
 *  verdict：
 *    'gone'         判活端点不在，且 PID 也没了 → 该重启
 *    'reused'       端点回了帧，但帧里的 nonce / pid / started 与见证对不上
 *                   → 那个 PID 已经被别的进程（或另一个实例）占用，守护进程已死
 *    'stuck'        端点答了，而且就是它 → 进程活着但心跳停了，重启前先看日志
 *    'unresponsive' 端点连得上但读不到 beat → 进程可能在，但主循环无响应
 *    'unknown'      PID 还在，但无法确认是不是它（没有端点 / 权限 / 帧不认识）
 *    'unverified'   没有见证文件（老版本写的 / 从没跑过）
 *
 *  **为什么端点不在 + PID 还在时判 `unknown` 而不是 `gone`**：那两种可能都成立
 *  （守护进程的监听挂了 / PID 被复用），而本仓的规矩是「不知道就说不知道」。
 *  判 `gone` 会让人重启一个可能还活着的进程；判 `alive` 则是 DF-028 本身。
 *
 *  注入点（`probe` / `isAlive`）只为了可测：`probe` 是唯一被判据使用的存活证据来源。
 *  **代码里没有任何一条分支会仅凭 PID 存在就返回 `alive: true`** —— 那会把 DF-028
 *  整个删掉，是这次改动明令禁止的退路。 */
export async function judgeProcess(witness, {
  nowMs = Date.now(),
  toleranceMs = PROC_TOLERANCE_MS,
  probe = probeLiveness,
  isAlive = pidIsAlive,
  timeoutMs = BEAT_TIMEOUT_MS,
} = {}) {
  void nowMs;
  const w = witness && typeof witness === 'object' ? witness : null;
  const pid = Number(w && w.pid);
  if (!w || !Number.isInteger(pid) || pid <= 0) {
    return { alive: null, verdict: 'unverified', pid: null, startedAt: null, state: null,
      reason: '没有进程见证（proc.json 缺失或没有 pid）—— 判不了进程死活' };
  }
  const startedAtMs = Date.parse(w.startedAt || '');
  const startedAt = Number.isFinite(startedAtMs) ? new Date(startedAtMs).toISOString() : null;

  // 端点：见证里写下的那个。没有它就没有判活依据 —— **不猜**。
  const endpoint = typeof w.endpoint === 'string' && w.endpoint ? w.endpoint : null;
  const nonce = typeof w.nonce === 'string' && w.nonce ? w.nonce : null;

  if (!endpoint || !nonce) {
    // 旧版见证（version 1）或 `--once` 这种没有常驻监听的一次性运行。
    // 这里**必须**退到「号还在不在」，因为它是唯一还剩的事实。
    if (!isAlive(pid)) {
      return { alive: false, verdict: 'gone', pid, startedAt, state: null,
        reason: `进程已退出（PID ${pid} 已不在；这份见证没有判活端点，所以只能看 PID）` };
    }
    return { alive: null, verdict: 'unknown', pid, startedAt, state: null,
      reason: `PID ${pid} 还在，但见证里没有判活端点（旧版本写的 proc.json，或来自 --once）`
        + ' —— 无法确认是不是它' };
  }

  let r;
  try {
    r = await probe({ endpoint, nonce, timeoutMs });
  } catch (e) {
    // 探针自己抛错也是一种「不知道」，不能变成「死了」。
    return { alive: null, verdict: 'unknown', pid, startedAt, state: 'error',
      reason: `判活探针自身出错（${(e && e.message) || e}）—— 判不了进程死活` };
  }
  const state = (r && r.state) || 'error';

  if (state === 'beat') {
    const f = r.frame || {};
    // **`startedAt` 不可解析时，不得判 `reused`**（DF-099，锐评 2026-11-24 抓到的退化）。
    //
    // 原来写成 `startDiff = ... : Infinity`，而 `startDiff > toleranceMs` 对 Infinity
    // 恒为 true —— 于是一个**正在应答 beat 的活进程**，只因见证里缺 `startedAt`
    // 就被判 `alive:false / reused`，处置从「先看日志」变成「直接重启」。
    // 更刺眼的是文案生成处特意加了 `startDiff !== Infinity` 来避免打印 Infinity，
    // 却在**判决**上漏了同一个判断：守卫了消息、没守卫结论。
    //
    // 时间判不了 → 这一道核对**弃权**，交给 nonce / pid 两道（它们本就足够强：
    // nonce 是每个进程现生成的随机串）。三态原则：不知道不等于证伪。
    const timeComparable = Number.isFinite(f.startedMs) && Number.isFinite(startedAtMs);
    const startDiff = timeComparable ? Math.abs(f.startedMs - startedAtMs) : null;
    const idMismatch = f.nonce !== nonce || Number(f.pid) !== pid;
    const timeMismatch = timeComparable && startDiff > toleranceMs;
    if (idMismatch || timeMismatch) {
      const why = [];
      if (f.nonce !== nonce) why.push(`端点应答的 nonce 是 ${String(f.nonce).slice(0, 12)}…，见证里是 ${nonce.slice(0, 12)}…`);
      if (Number(f.pid) !== pid) why.push(`应答的 PID 是 ${f.pid}，见证里是 ${pid}`);
      if (timeMismatch) why.push(`应答的启动时刻 ${f.startedAt} 与见证的 ${startedAt} 差 ${startDiff}ms`);
      return { alive: false, verdict: 'reused', pid, startedAt, state,
        reason: `进程已退出，这个 PID / 端点已被别的进程复用（${why.join('；')}）` };
    }
    return { alive: true, verdict: 'stuck', pid, startedAt, state, ms: r.ms,
      beats: f.beats,
      reason: `进程还在（PID ${pid}，启动于 ${startedAt}，判活端点应答了第 ${f.beats} 次 beat），`
        + '但心跳已停 —— 它卡住了，重启前先看日志' };
  }

  // 端点这条路没给出「活着」的证据。区分「号没了」与「号还在但说不清」。
  if (state === 'not-found' || state === 'refused' || state === 'closed') {
    if (!isAlive(pid)) {
      return { alive: false, verdict: 'gone', pid, startedAt, state, ms: r && r.ms,
        reason: probeFailureReason(state, { pid, detail: r && r.detail }) };
    }
    return { alive: null, verdict: 'unknown', pid, startedAt, state, ms: r && r.ms,
      reason: `PID ${pid} 还在，但它的判活端点不在了 —— 可能是守护进程的监听挂了，`
        + '也可能是这个 PID 已被别的进程占用。两者后果相反，所以不猜（要确认就重启后再看）' };
  }
  if (state === 'timeout') {
    return { alive: null, verdict: 'unresponsive', pid, startedAt, state, ms: r && r.ms,
      reason: probeFailureReason(state, { pid, detail: r && r.detail }) };
  }
  return { alive: null, verdict: 'unknown', pid, startedAt, state, ms: r && r.ms,
    reason: probeFailureReason(state, { pid, detail: r && r.detail }) };
}

/** 声明/校验归属。返回 { owner, previous, conflict, written }。
 *  conflict = 记录里的仓库路径与当前不同 → 两份克隆在共用一个数据目录。
 *
 *  **写入节流（DF-028）**：同一个进程、同一个仓库，第二次起不再重写 owner.json。
 *  原因有两条，第二条更重要：
 *    1. 它每 tick 都被调用（`runTick` 里），15 秒一次的写盘对一份纯元数据是浪费；
 *    2. **`lastSeenAt` 一直是个假活信号** —— DF-028 现场就是靠它误判的：守护进程
 *       11-14 死后，是我自己手动跑 `status` / `--health` 把这个字段刷成了「刚刚」。
 *       节流之后它只在**进程首次声明**时推进，于是它描述的是「哪个进程什么时候接手」，
 *       而不是「最近有没有人碰过这个目录」。真正的心跳在 state.json，不在这里。
 *       冲突时仍然照写 —— 那一条是本次调用的**结论**，不能被节流吞掉。
 *
 *  **DF-092：`liveness` 参数。** `claimOwnership` 把「本进程的判活端点」写进 proc.json。
 *  它**不**负责起监听 —— 起监听是 `startWatch` 的事（只有常驻进程才有意思：
 *  `--once` 跑完就退，端点随进程消失，「连不上」恰好是正确答案）。
 *  不传时写成 null，`--health` 会如实说「没有判活端点」而不是编一个健康。 */
export function claimOwnership(stateDir, repoPath, { nowMs = Date.now(), liveness = null } = {}) {
  const prev = readOwner(stateDir);
  const me = String(repoPath || '').replace(/[\/]+$/, '');
  const conflict = Boolean(prev && prev.repo && me && prev.repo !== me);
  const pid = process.pid;
  const startedAt = processStartedAt();
  // 判活端点的三元组。`liveness` 不传时一律 null —— **不编一个名字**：
  // 一个写进 proc.json 却没人监听的名字，会让 --health 每次都要等满 BEAT_TIMEOUT_MS
  // 才发现「连得上但没人应答」，把一次快速探活变成一段固定延迟。
  const liveNonce = (liveness && liveness.nonce) || null;
  const liveEndpoint = (liveness && liveness.endpoint) || null;
  const liveError = (liveness && !liveness.ok && liveness.error) || null;
  const record = {
    repo: me,
    firstSeenAt: conflict ? (prev.firstSeenAt || new Date(nowMs).toISOString()) : (prev?.firstSeenAt || new Date(nowMs).toISOString()),
    lastSeenAt: new Date(nowMs).toISOString(),
    // 进程见证的副本。**真源是 proc.json**（见 procWitnessPath），这里只是让人一眼能看到
    // 「这个目录现在是哪个进程在用」，不必去开第二个文件。
    pid,
    startedAt,
    nonce: liveNonce,
    endpoint: liveEndpoint,
    // 冲突时保留上一个仓库，让人能看到是谁在抢
    // 只记**别的**仓库。早版本把 prev.repo 也塞进来，而冲突时 prev.repo 就是别人，
    // 但去掉冲突后它仍留在列表里，于是自己出现在「还被这些仓库用过」里——读数时误导。
    alsoUsedBy: conflict
      ? [...new Set([...(prev.alsoUsedBy || []), prev.repo])].filter((x) => x && x !== me)
      : (prev?.alsoUsedBy || []).filter((x) => x && x !== me),
  };

  // 本进程已经声明过同一个仓库 → 落盘没有新信息。仍要写进程见证（它可能被删了）。
  const unchanged = !conflict && prev && prev.repo === me && prev.pid === pid && prev.startedAt === startedAt;
  if (unchanged) {
    const proc = writeProcWitness(stateDir, { pid, startedAt, nowMs, nonce: liveNonce, endpoint: liveEndpoint, listenError: liveError });
    return { owner: prev, previous: prev, conflict, written: false, proc };
  }

  // owner.json 写失败**要留痕**（DF-107）。它是元数据，不该杀死一轮 tick，
  // 但静默吞掉与「写成功了」在日志上同形 —— 而 owner.json 的用途正是
  // 「让人一眼看到这个目录现在归哪个进程」，它悄悄没写就等于这个用途消失了。
  let ownerWriteError = null;
  try {
    mkdirSync(String(stateDir), { recursive: true });
    writeFileSync(ownerPath(stateDir), JSON.stringify(record, null, 2) + '\n', 'utf8');
  } catch (e) {
    ownerWriteError = (e && e.message) || String(e);
  }
  const proc = writeProcWitness(stateDir, { pid, startedAt, nowMs, nonce: liveNonce, endpoint: liveEndpoint, listenError: liveError });
  return { owner: record, previous: prev, conflict, written: true, proc, ownerWriteError };
}

/** 单例守卫：确认「这个状态目录已经有一个活着的守护进程」了吗（DF-101）。
 *
 *  ## 为什么必须做这件事
 *
 *  2026-11-25 实测：本机同时跑着 **9 个 `watch.mjs`**，全部写同一个
 *  `%LOCALAPPDATA%\Overwatch\state.json`。后果不是「慢」，是三件互相矛盾的事：
 *
 *    · `watch.log` 每分钟 **4–10 条 tick**，而 `tick=15000ms` 只该有 4 条；
 *    · `owner.json` 与 `proc.json` 被不同进程**互相覆盖** —— 查到的瞬间两份分别
 *      写着 PID 50844 与 PID 49984，于是 `--health` 指着一个**不是守护进程**的
 *      PID 做判活，报「端点连上了但 3000ms 内没读出 beat」；
 *    · `state.notified` 是**读-改-写**，两个进程同时跑就会互相吞掉对方的通知记录
 *      → 要么重复通知，要么漏通知。这正是 `claimOwnership` 原本要防的
 *      「state-shared」（两份克隆共用目录），但同仓多实例从来没被拦过。
 *
 *  原来的处理是 `log.warn` 一句然后**两份都继续跑**。按本仓自己的规矩这不合格：
 *  一行没人看的日志，等于静默失效（DF-028 整条就是这个形态）。
 *
 *  ## 判据：只有**肯定**证据才拦
 *
 *  「有另一个活着的守护进程」必须是被证实的，不能被推断：
 *
 *    beat（端点应答了帧，且 nonce/pid 与见证一致）  → 活着，**拦**
 *    pid 存活 且 见证没有判活端点（旧版或 --once）  → 无法排除，**不拦**（只告警）
 *    端点不在 / 超时 / 无权限 / 判不了               → **不拦**（只告警）
 *
 *  第三行是关键：`--health` 那条路要的是「宁可说不知道」；这一条路要的是
 *  **「宁可多跑一个，也不要让监控整个停掉」**。一个被误判的 `timeout`（机器卡了
 *  3 秒）如果拦住启动，用户得到的是一台**没有任何监控**的机器，而屏幕上写着
 *  「已经有一个在跑」。监控坏了的第一反应不该是「干脆不监控」——
 *  这条原则在 `state-lost` 的处理里已经写过一次（见上面 runTick 的注释）。
 *
 *  ## 为什么拒绝而不是「接管」
 *
 *  接管（后者杀前者 / 共享端点 / 让位给更新的）会让「哪个进程在管事」变成一个
 *  运行时协商的结果 —— 两个进程都以为自己活着时最难查。直接拒绝则把问题
 *  变成一个当场可见的事实：非零退出 + 一句能照着做的事。
 *
 *  @returns {Promise<{guarded: boolean, holder: object|null, verdict: string|null, reason: string, probeState?: string|null}>}
 *  `guarded: true` 表示**该拒绝启动**。 */
export async function checkSingleton(stateDir, {
  nowMs = Date.now(),
  probe = probeLiveness,
  isAlive = pidIsAlive,
  timeoutMs = BEAT_TIMEOUT_MS,
  selfPid = process.pid,
} = {}) {
  const w = readProcWitness(stateDir);
  if (!w || !Number.isInteger(Number(w.pid)) || Number(w.pid) <= 0) {
    return { guarded: false, holder: null, verdict: null, reason: '没有进程见证（首次运行，或见证被删）' };
  }
  // 同一个 PID 就是自己：`--once` 会先 claim 再检查，不能把自己当成别人。
  if (Number(w.pid) === Number(selfPid)) {
    return { guarded: false, holder: w, verdict: null, reason: '见证里的 PID 就是本进程' };
  }

  const endpoint = typeof w.endpoint === 'string' && w.endpoint ? w.endpoint : null;
  const nonce = typeof w.nonce === 'string' && w.nonce ? w.nonce : null;
  let probeState = null;
  let frame = null;

  if (endpoint && nonce) {
    let r;
    try { r = await probe({ endpoint, nonce, timeoutMs }); } catch { r = { state: 'error' }; }
    probeState = (r && r.state) || 'error';
    frame = (r && r.frame) || null;
  }

  // 判据与 `judgeProcess` **同源**，不只是同一张表：叫它来判，免得两处对
  // 「beat 但 nonce 不符」这类边界各执一词。
  const v = await judgeProcess(w, { nowMs, probe, isAlive, timeoutMs });

  if (v.verdict === 'stuck' && v.alive === true) {
    return {
      guarded: true, holder: w, verdict: v.verdict, probeState,
      reason: `已经有一个守护进程在跑（PID ${w.pid}，启动于 ${w.startedAt}，判活端点应答了第 ${frame && frame.beats} 次 beat）`,
    };
  }
  if (!endpoint || !nonce) {
    // 旧版见证：没有判活端点，只剩「号还在不在」这一条事实。**不足以拒绝启动。**
    return {
      guarded: false, holder: w, verdict: v.verdict, probeState,
      reason: isAlive(Number(w.pid))
        ? `PID ${w.pid} 还在，但它的见证没有判活端点（旧版本写的）—— 无法确认它是不是守护进程，不拦`
        : `上一份见证的 PID ${w.pid} 已经退出`,
    };
  }
  return {
    guarded: false, holder: w, verdict: v.verdict, probeState,
    reason: v.verdict === 'gone' || v.verdict === 'reused'
      ? `上一份见证 PID ${w.pid} 已经不是守护进程了（${v.verdict}），可以接手`
      : `无法确认 PID ${w.pid} 是不是还活着（${v.verdict}）—— 宁可多跑一个，也不让监控停掉`,
  };
}

/** 默认状态目录。**解析逻辑在 `state-dir.mjs`** —— 这里只是一个转调，
 *  因为此前 `watch` / `asked` / `notify` / `install-watcher` 各写了一份，
 *  每份都注释着「与另一份保持一致」。靠注释一致的东西必然漂移。
 *  改名迁移（`Overwatch` → `UntilDone`）与「旧目录沿用」的规则都在那边，只写一遍。 */
export function defaultStateDir(env = process.env) {
  return resolveStateDir(env);
}

const statePath = (dir) => join(dir, 'state.json');
const logPath = (dir) => join(dir, 'watch.log');

/**
 * 是「看起来像路径」的字符串吗。
 * 存在的意义：check-structure 的 import 门会拿 `{}` / `1` 把每个导出函数都调一遍，
 * 而 existsSync(undefined) 在 Node 26 会报 DEP0187。这里显式挡住非法输入，
 * 返回「没有」而不是靠 existsSync 的宽容。
 */
function asPath(v) {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function claudeRoot(env, override) {
  if (override) return override;
  return join((env && env.CLAUDE_CONFIG_DIR) || join(homedir(), '.claude'));
}

// ── 日志 ──────────────────────────────────────────────────────────────

/** 日志健康状态旁挂文件的文件名。
 *
 *  为什么不是一个 state.json 字段：logger 拿不到 state（createLogger 在 runTick 的
 *  默认参数里就构造好了，早于 loadState），而 saveState 是每轮最后一次写——两者
 *  会互相覆盖。旁挂文件让「日志坏了」这件事自己独立留痕，`--health` 直接读它。
 *
 *  2026-11-12 实测的故障形态：`--health` 只读 state.json，而 state.json 由
 *  **另一条**路径写入，于是「日志静默停止、tick 照常推进」表现为「一切正常」。
 *  健康检查必须能看见日志系统自己的故障，否则它检查的不是系统，只是调度器的心跳。 */
export const LOG_HEALTH_FILE = 'log-health.json';
export const logHealthPath = (dir) => join(String(dir), LOG_HEALTH_FILE);

/** 读日志健康状态。返回 { healthy, ... } 或 null（从未记录 = 没有坏过）。 */
export function readLogHealth(dir) {
  const target = asPath(dir);
  if (!target) return null;
  try {
    const j = JSON.parse(readFileSync(logHealthPath(target), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

/**
 * 单文件 1MB 上限，超出轮转到带时间戳的归档文件（从不覆盖）。
 * 行格式：2026-10-30T21:00:00Z [INFO] probe=48ms changed=0 skipped=1
 *
 * **日志系统坏掉时不能静默。** 这是本项目最该守住的一条：一个把自己失败吞掉的
 * logger，会让「守护进程看起来在跑」和「它什么都没记」变成同一个画面。
 * 2026-11-12 排查时就有过这个形态（`state.json` 每 15 秒更新，日志却停在 4 小时前），
 * 最后查明是读路径的问题，但**代码当时确实无法证明自己没坏**——这本身就是缺陷。
 *
 * 失败时的三层可见性（从内到外）：
 *   1. 行本身落进 `watch.log.emergency`，内容不丢
 *   2. 写 stderr（守护进程被 VBS 拉起时进 runner.log）与 mirror（stdout）
 *   3. 写 `log-health.json` 旁挂文件，`--health` 读它
 *
 * 失败时的行为（**绝不停止写**）：
 *   轮转失败 → 继续往原文件追加（哪怕超限）。日志无限增长 > 日志静默停止：
 *   前者用户能看见，后者看不见。
 *
 * `deps` 是给测试用的 IO 接缝：注入一个必抛错的 renameSync，才能在没有真实占用的
 * 情况下稳定复现「轮转失败」。生产路径不传它。
 */
export function createLogger(dir, {
  maxBytes = LOG_MAX_BYTES, mirror = null, stderr = null, deps = {},
} = {}) {
  const target = asPath(dir);
  if (!target) {
    // 没有目录只能走 mirror（stdout）。不静默丢日志，也不在 cwd 里建目录。
    return {
      path: null,
      info: (m) => { if (mirror) mirror(`${new Date().toISOString()} [INFO] ${m}`); },
      warn: (m) => { if (mirror) mirror(`${new Date().toISOString()} [WARN] ${m}`); },
      error: (m) => { if (mirror) mirror(`${new Date().toISOString()} [ERROR] ${m}`); },
    };
  }
  mkdirSync(target, { recursive: true });
  const file = logPath(target);
  const emergency = `${file}.emergency`;
  // IO 接缝：默认就是真实现。测试注入整组失败来复现「轮转失败」的形态，
  // 因为 Windows 上文件被占用时 renameSync 抛 EPERM 这件事**无法在单测里稳定造出来**
  // （chmod 在 NTFS 上不生效；打开文件句柄要靠另一个进程，且行为随杀软变化）。
  const io = {
    stat: deps.statSync || statSync,
    rename: deps.renameSync || renameSync,
    copy: deps.copyFileSync || copyFileSync,
    // 截断与「写空文件」是同一件事。放进接缝，测试才能造出「rename 和截断都失败」。
    truncate: deps.writeFileSync || writeFileSync,
    append: deps.appendFileSync || appendFileSync,
  };
  const emitStderr = stderr || ((s) => { try { process.stderr.write(s); } catch { /* 没有 stderr */ } });

  /** 上一次报告过的故障签名。同一故障每行都喊一遍会把 runner.log 冲掉；
   *  但**换一种故障必须重新喊**，否则「日志又坏了一次」被去重成「已知」。 */
  let lastFault = null;
  /** 连续失败计数。它让「一直在坏」这件事在 health 文件里是可见的，
   *  而不是每行都被覆盖成一个布尔值。 */
  let faultStreak = 0;
  /** 是否已经写过一次 health 记录。第一次正常轮转也要落一个 healthy:true——
   *  否则「日志一直正常」和「还没检查过」在 --health 眼里是同一种（都是 null）。 */
  let hasHealthRecord = false;
  /** 上次写健康记录的时刻。健康的路径按分钟节流：日志约 8,500 行/天，
   *  每行都重写一个几百字节的 JSON 是白费。故障路径**不节流**——那是罕见的。 */
  let healthWrittenAt = 0;
  const HEALTH_EVERY_MS = 60_000;

  const reportFault = (kind, detail) => {
    const sig = `${kind}|${detail}`;
    faultStreak = sig === lastFault ? faultStreak + 1 : 1;
    lastFault = sig;
    hasHealthRecord = true;
    const msg = `[log-fault] ${kind}: ${detail}`;
    // 1) stderr + mirror：进程外能立刻看到
    try { emitStderr(msg + '\n'); } catch { /* stderr 也写不了就算了 */ }
    if (mirror) { try { mirror(msg); } catch { /* 同上 */ } }
    // 3) 旁挂 health 文件：`--health` 的输入
    try {
      writeFileSync(logHealthPath(target), JSON.stringify({
        healthy: false,
        kind,
        detail,
        streak: faultStreak,
        at: new Date().toISOString(),
        logFile: file,
        sizeBytes: (() => { try { return io.stat(file).size; } catch { return null; } })(),
        maxBytes,
      }, null, 2) + '\n', 'utf8');
    } catch { /* health 文件也写不了：至少 stderr 已经说了 */ }
  };

  /** 写一条健康的 health 记录。
   *
   *  `sizeBytes` 必须由调用方在**轮转之后**显式给（刚轮转完就是 0）——
   *  让它自己去 stat 会拿到一个不存在的新文件（rename 已经把旧的挪走了），
   *  于是 `--health` 打印「大小未知」，而那看起来像另一个故障。
   *  实测踩过：正常轮转后输出 `✓ log 大小未知`，把「一切正常」显示成「有点不对劲」。
   *
   *  **在自己内部做「值没变就跳过」是不行的。** 试过：轮转后 size 记成 0，
   *  之后因为「值没变」（其实是我们不再更新）永远是 0，读数就成了一句假话。
   *  所以这里**无条件写**；节流只由调用方按时间做（见 write 里的 HEALTH_EVERY_MS），
   *  并且 `at` 字段会让人看出这个数字是几点量的。
   *
   *  另一个踩过的点：如果在 append **之前**调它，记下的 size 会少最后一行
   *  （实测 138 vs 实际 172）。所以健康记录必须在 append 成功后写。 */
  const reportHealthy = ({ sizeBytes = undefined } = {}) => {
    lastFault = null;
    faultStreak = 0;
    hasHealthRecord = true;
    healthWrittenAt = Date.now();
    const size = sizeBytes !== undefined
      ? sizeBytes
      : (() => { try { return io.stat(file).size; } catch { return null; } })();
    try {
      writeFileSync(logHealthPath(target), JSON.stringify({
        healthy: true,
        at: new Date().toISOString(),
        logFile: file,
        sizeBytes: size,
        maxBytes,
      }, null, 2) + '\n', 'utf8');
    } catch { /* ignore */ }
  };

  /** 轮转。返回 { rotated, warn }。
   *
   *  **任何失败都不阻止后续写入。** 三种降级按顺序尝试：
   *    1. 归档到带时间戳的新文件（正常路径）
   *    2. 截断原文件（rename 被占用时的等价效果：内容仍可追回的部分在归档里没有，
   *       但至少不会无限增长）
   *    3. 什么都不做，继续追加（超限但内容完整）
   *
   *  返回的 warn 由调用方写进**新**文件的第一行——否则「轮转失败」这个事实
   *  只存在于 stderr，而事后复盘看的正是那个日志文件。 */
  const rotateIfNeeded = (incoming) => {
    let size;
    try {
      size = io.stat(file).size;
    } catch (e) {
      // ENOENT 是正常的（第一次写），其余（EACCES/EBUSY/EPERM）是真故障。
      // 旧实现一律 `return`，于是目录权限变了之后**再也不轮转**，
      // 而没有任何地方记下这件事。
      if (e && e.code !== 'ENOENT') {
        reportFault('stat-failed', `${e.code || ''} ${e.message}`);
        return { rotated: false };
      }
      return { rotated: false };
    }
    if (size + incoming <= maxBytes) { return { rotated: false }; }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archived = join(target, `watch.${stamp}.log`);
    let renameErr = null;
    try {
      io.rename(file, archived);
      // 这里不写 healthy：新文件还没建，size 只能是 0，而 0 会在 --health 上
      // 停到下一次 append（最多 15 秒）——那段时间读数是假的。让 write() 在
      // append 成功后写，那时 size 是真的。故障等级已由 rot.warn 决定。
      return { rotated: true };
    } catch (e) {
      renameErr = e;
    }

    // 降级 2：**先复制**再截断。
    // 单纯 `writeFileSync(file, '')` 会永久丢掉旧日志的最后 1 MB——而那正是排查
    // 「昨晚发生了什么」时唯一的东西。复制若成功，内容另存一份，截断才安全。
    const fallback = join(target, `watch.${stamp}.copy.log`);
    let copied = false;
    try {
      io.copy(file, fallback);
      copied = true;
    } catch { /* 复制不了：下面只截断，并明确说出内容会丢 */ }
    try {
      io.truncate(file, '', 'utf8');
      reportFault(copied ? 'rotate-failed-copied' : 'rotate-failed-truncated',
        copied
          ? `rename→${archived} 失败（${renameErr.code || ''} ${renameErr.message}），已复制到 ${fallback} 并截断原文件`
          : `rename→${archived} 失败（${renameErr.code || ''} ${renameErr.message}）且复制失败：已截断原文件，旧内容丢失`);
      return { rotated: true, warn: copied ? 'rotate-failed-copied' : 'rotate-failed-truncated' };
    } catch (truncErr) {
      // 降级 3：全都失败 → **继续追加**（超限，但内容完整）。
      reportFault('rotate-failed-append-only',
        `rename 失败（${renameErr.code || ''}）且截断失败（${truncErr.code || ''}）：继续追加，日志将超过 ${maxBytes} 字节`);
      return { rotated: false, warn: 'rotate-failed-append-only' };
    }
  };

  const write = (level, message) => {
    const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const line = `${stamp} [${level}] ${message}`;
    const buf = Buffer.from(line + '\n', 'utf8');
    const rot = rotateIfNeeded(buf.length);
    // 轮转降级必须写进**日志本身的第一行**，不能只进 stderr：
    // 事后看日志的人不会去看 stderr，而 runner.log 会滚掉。
    const prefix = rot.warn
      ? Buffer.from(`${stamp} [WARN] log-health: ${rot.warn}（见 log-health.json）\n`, 'utf8')
      : null;
    try {
      io.append(file, prefix ? Buffer.concat([prefix, buf]) : buf);
    } catch (e) {
      // 主文件写不了 → 应急文件。**不是 return**：旧实现直接放弃这一行，
      // 于是「日志静默」和「日志系统死了」在文件层面完全同形。
      reportFault('write-failed', `${e.code || ''} ${e.message}`);
      try {
        io.append(emergency, buf);
      } catch (e2) {
        // 应急文件也不行 → 只剩 stderr。这已经是最后一道，必须说清楚。
        try { emitStderr(`${line}  [log-emergency-failed: ${e2.message}]\n`); } catch { /* 无 */ }
      }
      if (mirror) { try { mirror(`${line}  [log-write-failed: ${e.message}]`); } catch { /* 无 */ } }
      return;
    }
    if (mirror) { try { mirror(line); } catch { /* 无 */ } }
    // 健康记录在这里写：**append 之后**、轮转之后。放在 append 之前会少记最后一行
    // （实测 138 vs 实际 172）。正常路径按分钟节流；刚从故障恢复时不节流（hasHealthRecord 为 true 也写）。
    if (!rot.warn) {
      const due = Date.now() - healthWrittenAt >= HEALTH_EVERY_MS;
      if (due || !hasHealthRecord || faultStreak > 0 || lastFault !== null) reportHealthy();
    }
  };

  return {
    path: file,
    /** 应急文件路径与健康读取，供 --health / 测试使用。 */
    emergencyPath: emergency,
    healthPath: logHealthPath(target),
    info: (m) => write('INFO', m),
    warn: (m) => write('WARN', m),
    error: (m) => write('ERROR', m),
  };
}

// ── 状态文件 ──────────────────────────────────────────────────────────

export function emptyState() {
  return {
    version: 1,
    lastJobsScanAt: null,
    lastProbeAt: null,
    lastFullScanAt: null,
    notified: {},
    budget: { day: null, sent: 0, sentLog: [], perSession: {}, askedLog: [] },
    muteUntil: null,
    // 最近一轮 tick 里「判活见证 / 归属元数据写不进」的留痕（DF-107 读侧）。
    // 它由 `runTick` **每轮覆盖写**（成功的一轮写空数组），所以它描述的是现状，
    // 不是历史 —— `--health` 是另一个进程，看不到那一轮的日志与 summary，
    // 只有落盘才能让它看见写侧的事故。
    lastTickErrors: [],
    // 抑制记录与回访（DF-018）
    // 被抑制的候选（UNCLASSIFIABLE + too-recent）写入此数组，最多保留 500 条
    // 每条含 { candidateId, at, why, sessionId, state, kind }
    // 回访时写入 revisit: { at, stillWaiting, state }
    suppressionLog: [],
    // 全局错误兜底（DF-054）：捕获的崩溃记录，最多保留 5 条
    lastCrash: [],
  };
}

/** 校验并补齐缺字段。返回 { state, corrupt }。坏文件不静默吞——改名留证后从空状态起步。
 *
 *  `nowMs` 是**可注入的时钟**，和 `runTick` 的契约一致。
 *  ⚠ 2026-11-10 修：以前这里写死 `pruneNotified(state.notified, Date.now())`，
 *  而 `loadState` 又是 `runTick` 的必经路径（`watch.mjs` 的 runTick 内部调用）。
 *  后果不是立刻可见的：注入时钟停在 T 时，条目 `lastSeenAt` 也停在 T；
 *  只要真实时钟走过 `T + NOTIFIED_TTL_HOURS`，**同一份 state 一读进来条目就被剪掉**，
 *  于是同一次等待被重新当成新边沿又发一条。测试从绿变红的时间点实测就是锚点 + 24h
 *  （`docs/research/2026-11-05-dedup-test-failure.md` §1）。
 *  一条会随挂钟走动而改变结论的测试，暴露的是被它测的代码里有个没注入的时钟。 */
export function loadState(dir, { logger = null, nowMs = Date.now() } = {}) {
  const target = asPath(dir);
  if (!target) throw new TypeError('loadState: dir 必须是字符串路径');
  const p = statePath(target);
  if (!existsSync(p)) return { state: emptyState(), corrupt: false };
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch (e) {
    throw new Error(`读取状态文件失败：${p}：${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const bad = `${p}.corrupt-${ts}`;
    renameSync(p, bad);
    if (logger) logger.error(`state.json 解析失败，已改名留证：${bad}（${e.message}）`);
    return { state: emptyState(), corrupt: true };
  }
  const base = emptyState();
  const state = {
    ...base,
    ...parsed,
    notified: parsed && typeof parsed.notified === 'object' && parsed.notified ? parsed.notified : {},
    budget: { ...base.budget, ...(parsed.budget || {}) },
  };
  if (!Array.isArray(state.budget.sentLog)) state.budget.sentLog = [];
  if (typeof state.budget.perSession !== 'object' || !state.budget.perSession) state.budget.perSession = {};
  // budget 也是**外来文件数据**，与 lastTickErrors 同一条规矩：形状不验就原样用。
  // 这里两个字段的形状没校验会让 `canNotify` 的 `within()` 抛
  // `list.filter is not a function` —— 抛点在终态 `saveState` 之前，坏值原样驻留
  // state.json，每一轮 tick 都死在同一个地方（DF-125 的永久失败形态，不是崩一次）。
  //   · `askedLog` 只验「数组」不够——`within()` 对元素做 `Date.parse`，非字符串
  //     只是被过滤，不抛；但非数组值本身就会让 `.filter` 抛。
  //   · `perSession` 的**每个值**同样会被 `within()` 直接 `.filter`，只验
  //     「perSession 是对象」挡不住 `{ "sess-1": "garbage" }`。
  if (!Array.isArray(state.budget.askedLog)) state.budget.askedLog = [];
  {
    const per = state.budget.perSession;
    for (const k of Object.keys(per)) {
      if (!Array.isArray(per[k])) delete per[k];
    }
  }
  // `lastTickErrors` 是外来文件里的数据，**必须先验形状再用**（DF-107 读侧）。
  // `loadState` 用 `{...base, ...parsed}` 合并，一个非数组值（手改、旧版本、写了一半的
  // 文件）会原样进来；`healthCheck` 随后对它的迭代会在 `--health` 里抛 TypeError ——
  // 那是把「看不见」换成「炸掉」，比原缺陷更坏。budget.sentLog / notified 同一条规矩。
  if (!Array.isArray(state.lastTickErrors)) state.lastTickErrors = [];
  else state.lastTickErrors = state.lastTickErrors.filter((e) => e && typeof e === 'object' && typeof e.msg === 'string');
  // 新增字段的校验（DF-018 / DF-054 / DF-125）
  //
  // **元素级**校验，与上面 `lastTickErrors` 同口径：外来文件里的数组可能含 null /
  // 字符串 / 数组（手改、旧版本、写了一半）。只验「是数组」不够 —— 回访循环对里层
  // `entry.revisit` 的解引用会抛 `TypeError: Cannot read properties of null`，
  // 而抛点在 `saveState` 之前，于是坏条目原样驻留、每一轮 tick 都死在同一个地方
  // （DF-125：不是崩一次，是永久失败到人工修文件为止）。
  if (!Array.isArray(state.suppressionLog)) state.suppressionLog = [];
  else state.suppressionLog = state.suppressionLog.filter((e) => e && typeof e === 'object' && !Array.isArray(e));
  if (!Array.isArray(state.lastCrash)) state.lastCrash = [];
  else state.lastCrash = state.lastCrash.filter((e) => e && typeof e === 'object' && !Array.isArray(e));
  if (state.lastCrash.length > 5) state.lastCrash.length = 5;

  // 已通知条目会永久占据去重表。会话被清理后（Claude Code 会删临时 transcript），
  // 条目就再也不会被匹配到，只会让 state.json 一路膨胀。
  // 实测：跑了一晚攒下 10 条，其中一半指向已经不存在的会话。
  // 按 firstSeenAt 的年龄清理，只保留还在 24h 去重窗口内的。
  const pruned = pruneNotified(state.notified, nowMs);
  if (pruned.removed && logger) {
    logger.info(`state 清理：移除 ${pruned.removed} 条超过 ${NOTIFIED_TTL_HOURS}h 的已通知条目`);
  }

  return { state, corrupt: false };
}

/** 已通知条目保留多久。与限额窗口同为 24h：
 *  超过这个年龄的条目既不会再被去重命中（会话早就过去了），
 *  也不该继续占内存。 */
export const NOTIFIED_TTL_HOURS = 24;

/** 原地删除过期的已通知条目，返回移除数。
 *  年龄从 **`lastSeenAt`（退回 `firstSeenAt`）** 算；时间不可解析的也删掉——那说明条目本身是坏的。
 *
 *  ⚠ 2026-11-09 修：以前只看 `firstSeenAt`，而 `dispatchCandidates` 的命中路径从不刷新
 *  `lastSeenAt`（实测 72/72 条 `lastSeenAt === firstSeenAt`）。于是 TTL 的语义变成了
 *  「第一次看到它是多久以前」，而不是「多久没再看到它」——**一次持续超过 24 小时的等待
 *  会在第 25 小时被清掉，然后同一个等待被重新通知一次**。
 *
 *  两处必须一起修：只刷新 `lastSeenAt` 而不改这里，TTL 仍然按首次发现计时，重复通知照旧；
 *  只改这里而不刷新 `lastSeenAt`，所有条目都会在第 24 小时被清（刷新点不存在）。 */
export function pruneNotified(notified, nowMs = Date.now()) {
  if (!notified || typeof notified !== 'object') return { removed: 0 };
  const cutoff = nowMs - NOTIFIED_TTL_HOURS * 3600_000;
  let removed = 0;
  for (const [k, v] of Object.entries(notified)) {
    const t = Date.parse((v && (v.lastSeenAt || v.firstSeenAt)) || '');
    if (!Number.isFinite(t) || t < cutoff) {
      delete notified[k];
      removed++;
    }
  }
  return { removed };
}

/** tmp + rename 原子替换。写到一半崩掉不会留下半截 JSON。
 *
 *  Windows 上 rename 不是原子的：目标文件被另一个进程打开时抛 EPERM。
 *  实测过两个实例（一个真身、一个 --dry-run）同时跑，真身每几小时就
 *  tick-failed 一次。现在重试几次，仍失败则抛出一条能读懂的错误——
 *  调用方看到的是「另一个实例在写」，不是一句裸的 EPERM。 */
/** 记录一次未捕获异常到 `state.lastCrash`（DF-054）。最多保留 5 条，最新在前。
 *
 *  ## 为什么抽成函数
 *
 *  `startWatch` 的两个监听器原先各自内联了同一段拼装逻辑 —— 两份必然漂，而且
 *  监听器本身没法单测（只在真崩溃时跑一次，测试不可能为了它把进程打崩）。
 *  抽出来之后：记录形状（at / message / stack / stateSnapshot）、截断到 5 条、
 *  坏输入（throw 字符串）都有直接的测试点；监听器只剩
 *  「重读 state → 记录 → 通知 → 写盘 → 退出」。
 *
 *  @param {object} state 进程内的 state（原地修改）
 *  @param {unknown} err 异常对象或 rejection 理由（字符串/undefined 都可）
 *  @param {{ nowMs?: number }} [opts]
 *  @returns {{at:string,message:string,stack:string|null,stateSnapshot:{notifiedKeys:string[],budgetSent:number}}}
 *    写入的那一条记录 */
export function recordCrash(state, err, { nowMs = Date.now() } = {}) {
  const e = err && typeof err === 'object' ? err : null;
  const crash = {
    at: new Date(nowMs).toISOString(),
    message: e && e.message !== undefined ? String(e.message) : String(err),
    stack: e && typeof e.stack === 'string' ? e.stack : null,
    stateSnapshot: {
      notifiedKeys: Object.keys((state && state.notified) || {}),
      budgetSent: Number((state && state.budget && state.budget.sent) || 0),
    },
  };
  const s = state || {};
  if (!Array.isArray(s.lastCrash)) s.lastCrash = [];
  s.lastCrash.unshift(crash);
  if (s.lastCrash.length > 5) s.lastCrash.length = 5;
  return crash;
}

export function saveState(dir, state) {
  const target = asPath(dir);
  if (!target) throw new TypeError('saveState: dir 必须是字符串路径');
  mkdirSync(target, { recursive: true });
  const p = statePath(target);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, p);
      return;
    } catch (e) {
      const transient = e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES');
      if (!transient || attempt >= STATE_RENAME_RETRIES) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        if (transient) {
          const err = new Error(
            `state.json 被另一个进程占用（重试 ${attempt} 次仍失败）。` +
            '很可能有第二个 watcher 实例在跑——用 `--dry-run` 也会抢锁。'
          );
          err.cause = e;
          throw err;
        }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
    }
  }
}

// ── 去重 ──────────────────────────────────────────────────────────────

/** `reason` 剥掉数字与括号内容，只留类别前缀。
 *  `novelty=0.18,0.15,0.12` 与 `novelty=0.17,0.14,0.11` 必须归为同一个 `novelty`。
 *  曾直接用完整 reason 做键 —— 而 novelty 每轮都变，同一会话每轮都是新键，
 *  去重形同虚设，退化成限流。见 docs/design/hosted-mode.md §4.2。 */
export function reasonClass(reason) {
  const s = String(reason ?? '');
  // 取等号/括号之前的前缀；没有则取前 24 字符
  const m = s.match(/^([a-zA-Z_][\w-]*)/);
  return (m ? m[1] : s.slice(0, 24)) || 'unknown';
}

/** AC2：`sessionId | state | reasonClass | evidenceFingerprint` 的 SHA-256 前 16 位。
 *  - `reasonClass` 剥掉会漂移的数字
 *  - `evidenceFingerprint` 是**事件级**锚点：WAITING 用 transcript 里未闭合的等待型
 *    `tool_use_id`（见 `waitingAnchor`），其余状态沿用最后一条记录的短哈希。
 *
 *  ⚠ 2026-11-09 修：以前 WAITING 候选的指纹恒为 `''`，而 `reasonClass` 把
 *  `waiting:input needed` / `waiting:permission prompt` 压成同一个 `waiting` ——
 *  于是**同一会话的多次等待共用一个键**，第二次起永久静默。实测 `<session-S>`
 *  一个键吞掉 4 次真实等待，`watch.log` 连续 2213 个 tick `already=1`（585 分钟）。
 *  见 `docs/research/2026-11-04-dedup-key-analysis.md` §2.2、§4.4。 */
export function dedupeKey(sessionId, state, reason, evidenceFingerprint = '') {
  return createHash('sha256')
    .update(`${sessionId}|${state}|${reasonClass(reason)}|${evidenceFingerprint}`)
    .digest('hex')
    .slice(0, 16);
}

/** **同一会话一个 tick 只留一条候选**（`DF-024`）。纯函数：候选进、保留/丢弃出。
 *
 *  ── 为什么需要它 ──────────────────────────────────────────────────
 *
 *  `dedupeKey` **把 state 编进了哈希**（`sessionId|state|reason|fingerprint`），
 *  所以同一会话的 `WAITING` 与 `ASKED` 天然是不同键，去重集合收敛不了它们。
 *  一个停在 `AskUserQuestion` 上的会话会在同一 tick 各产一条候选 ——
 *  用户先后收到两条说同一件事的通知。
 *
 *  `GLOBAL_MIN_GAP`（10 分钟）只**推迟**第二发、不取消它：下一个 tick 照发。
 *
 *  ── 为什么不在 `dedupeKey` 上改 ───────────────────────────────────
 *
 *  把 `state` 从键里拿掉，会让「同一会话换了状态」这类**真实变化**被吞掉。
 *  漏报比多报更糟：多一条你能忽略，少一条你不知道它发生过。
 *  收敛必须在**会话维度**做，而不是在键的构造上做。
 *
 *  ── 优先级 ────────────────────────────────────────────────────────
 *
 *  宿主事实（`WAITING`/`BLOCKED`/`FAILED`）优先于推断（`ASKED`）。
 *  宿主说的是「它此刻确实停在这个状态」，`asked.mjs` 是从文本推的。
 *
 *  **丢弃推断那条，不延迟它。** 延迟就是 10 分钟后那条重复通知 —— 那正是本条要消掉的东西。
 *
 *  同级之间保留**先到的**（到达顺序稳定，可预测；不做「严重度更大者胜」那类隐含排序，
 *  因为本仓没有可信的严重度序，编一个会让判定看起来比实际更聪明）。 */
export function convergeBySession(candidates) {
  const arr = Array.isArray(candidates) ? candidates : [];
  const winner = new Map();
  for (const c of arr) {
    const prev = winner.get(c.sessionId);
    if (!prev) { winner.set(c.sessionId, c); continue; }
    const prevHost = HOST_FACT_STATES.includes(prev.state);
    const curHost = HOST_FACT_STATES.includes(c.state);
    // 宿主事实覆盖推断；其余一律保留先到的。
    if (curHost && !prevHost) winner.set(c.sessionId, c);
  }
  const kept = [];
  const dropped = [];
  for (const c of arr) {
    if (winner.get(c.sessionId) === c) kept.push(c);
    else dropped.push({ sessionId: c.sessionId, state: c.state, reason: c.reason });
  }
  return { kept, dropped };
}

/** 等待锚点：**这次**等待的唯一标识，用作 `dedupeKey` 的第四个参数。
 *
 *  取 transcript 里最后一个未闭合的 `AskUserQuestion` / `ExitPlanMode` 的 `tool_use_id`。
 *  为什么是它：闭合（收到 `tool_result`）就是这次等待结束，下一次等待必然是新 id ——
 *  这正是「一次等待一个值、不同等待不同值」。
 *
 *  **不能用 `statusUpdatedAt` 单独当键**：它是「状态最后一次变化」，waiting 期间
 *  只写一次（实测 18 分钟一动不动），还可能被宿主无规律重写（33 / 54 分钟各一次）。
 *  用它当键 = 一次等待只值一个键 = 保留今天这种永久静默。
 *  它在这里只作为**取不到 transcript 时的退化值**，且必须带 `host:` 前缀，
 *  免得和 `wait:<id>` 撞上。
 *
 *  返回 `wait:<tool_use_id>` / null。null 由调用方按 `host:<statusUpdatedAt>` 退化。 */
const anchorCache = new Map();

export function waitingAnchor(projectsRoot, sessionId, projectHint, nowMs = Date.now()) {
  const root = asPath(projectsRoot);
  if (!root || !sessionId) return null;
  const path = resolveTranscriptPath(root, sessionId, projectHint, nowMs);
  if (!path) return null;
  let mtimeMs = 0;
  let size = 0;
  try { const st = statSync(path); mtimeMs = st.mtimeMs; size = st.size; } catch { return null; }
  const cached = anchorCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size && mtimeMs > 0) return cached.anchor;
  let anchor = null;
  try {
    const { records } = readTranscriptTail(path);
    const ids = openWaitingToolUseIds(records);
    // 取最后一个：tail 里可能同时有多个未闭合的（例如连续两次提问都被截断），
    // 最新那次才是「此刻在等的是哪一次」。
    anchor = ids.length ? `wait:${ids[ids.length - 1]}` : null;
  } catch { anchor = null; }
  if (anchorCache.size >= CACHE_MAX) {
    const oldest = anchorCache.keys().next().value;
    if (oldest !== undefined) anchorCache.delete(oldest);
  }
  // mtime/size 为 0（stat 失败）时不缓存，避免把一次读失败钉成永久结论
  if (mtimeMs > 0) anchorCache.set(path, { mtimeMs, size, anchor });
  return anchor;
}

// ── 限额 ──────────────────────────────────────────────────────────────

function within(list, nowMs, windowMs) {
  return list.filter((iso) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) && nowMs - t < windowMs && t <= nowMs + MINUTE;
  });
}

/**
 * 现在能不能发。返回 { ok, why }。
 * 不能发不等于丢弃——调用方把边沿留在 state 里（notifyCount 仍为 0），
 * 下一轮预算松开时会补发。这就是「全局 10 分钟内 ≤1 条」的突发合并。
 */
export function canNotify(state, sessionId, nowMs, kind = null) {
  if (state.muteUntil) {
    const until = Date.parse(state.muteUntil);
    if (Number.isFinite(until) && nowMs < until) return { ok: false, why: 'muted' };
  }
  // 防御纵深（DF-125 同类）：`within()` 对入参直接 `.filter`。`loadState` 已把
  // budget 的各数组清洗过，但 `canNotify` 是导出函数，测试与未来调用方可以直传
  // 未过 loadState 的 state —— 一个非数组的 askedLog / perSession[x] 会让这里抛
  // `list.filter is not a function`，在 runTick 里就是每一轮都死在同一个地方的
  // 永久失败（DF-125）。所以每处取数都先过 Array.isArray，不依赖上游已清洗。
  const budget = state.budget && typeof state.budget === 'object' ? state.budget : {};
  const sentLog = within(Array.isArray(budget.sentLog) ? budget.sentLog : [], nowMs, DAY);

  // ASKED 单独计额。
  //
  // 2026-11-01 实测：一次 asked 扫描就产出 5 条（本机 5 个真待决策会话），
  // 而全局上限是 8 条/24h——这批一进来就把当天额度吃掉大半，
  // 之后真正的 FAILED 反而发不出去。
  //
  // 不调高全局上限（那会让通知变吵），而是给 ASKED 一个**独立的小额度**：
  // 它每条都对应一个「你该拍板的事」，不该被别的通知挤掉，也不该挤掉别的。
  const askedLog = within(Array.isArray(budget.askedLog) ? budget.askedLog : [], nowMs, DAY);
  if (kind === 'ASKED') {
    if (askedLog.length >= ASKED_MAX_24H) return { ok: false, why: 'asked-24h' };
    // ASKED 仍受最小间隔约束，避免一次 5 条同时炸出来
    if (askedLog.length) {
      const last = Math.max(...askedLog.map((iso) => Date.parse(iso)));
      if (nowMs - last < ASKED_MIN_GAP) return { ok: false, why: 'asked-gap' };
    }
    return { ok: true, why: null };
  }

  if (sentLog.length >= GLOBAL_MAX_24H) return { ok: false, why: 'global-24h' };

  const mineList = budget.perSession && typeof budget.perSession === 'object'
    ? budget.perSession[sessionId]
    : undefined;
  const mine = within(Array.isArray(mineList) ? mineList : [], nowMs, DAY);
  if (mine.length >= PER_SESSION_MAX_24H) return { ok: false, why: 'per-session-24h' };

  if (sentLog.length) {
    const last = Math.max(...sentLog.map((iso) => Date.parse(iso)));
    if (nowMs - last < GLOBAL_MIN_GAP) return { ok: false, why: 'global-10min' };
  }
  return { ok: true, why: null };
}

export function recordSent(state, sessionId, nowMs = Date.now(), kind = null) {
  const iso = new Date(nowMs).toISOString();
  state.budget = state.budget && typeof state.budget === 'object'
    ? state.budget
    : { day: null, sent: 0, sentLog: [], perSession: {}, askedLog: [] };
  // 防御纵深（DF-125 同类）：本函数是导出面，可被直传未过 `loadState` 的 state。
  // `within()` 对入参直接 `.filter`，非数组值会抛 `list.filter is not a function`；
  // 在 runTick 里抛点又在终态 `saveState` 之前 —— 那就是每轮复发的永久失败。
  state.budget.sentLog = [...within(Array.isArray(state.budget.sentLog) ? state.budget.sentLog : [], nowMs, DAY), iso];
  const per = state.budget.perSession && typeof state.budget.perSession === 'object'
    ? state.budget.perSession
    : {};
  const mine = Array.isArray(per[sessionId]) ? per[sessionId] : [];
  per[sessionId] = [...within(mine, nowMs, DAY), iso];
  state.budget.perSession = per;
  // 顺带把「今天的计数」维护成文档里的形状
  state.budget.day = iso.slice(0, 10);
  state.budget.sent = state.budget.sentLog.filter((s) => s.startsWith(String(state.budget.day))).length;
  // ASKED 走独立额度（见 canNotify 注释），单独记一份
  if (kind === "ASKED") {
    const asked = Array.isArray(state.budget.askedLog) ? state.budget.askedLog : [];
    state.budget.askedLog = [...within(asked, nowMs, DAY), iso];
  }
  return state;
}

// ── L-fast：jobs ──────────────────────────────────────────────────────

/**
 * 读 ~/.claude/jobs/＊/state.json（实测 12ms）。
 * 只回答「宿主自己说它 failed/blocked 了吗」，不做推断。
 *
 * 绝不调 `claude agents --json`：3.0–5.4 秒，而且会把已死的后台会话复活。
 */
/** 读 ~/.claude/sessions/*.json —— 宿主的**实时**会话状态，含 waiting。
 *
 *  为什么单独一个探针而不是并进 probeJobs：两个数据源的更新节奏完全不同。
 *  jobs/*.json 只在这台机器跑过后台作业时出现（实测 25.6 天里 3 次 failed/blocked），
 *  而 sessions/*.json 每个活着的交互会话都有一份，status 随一次对话实时翻转。
 *  把前者放进 1 分钟轮询是对的（它稀疏但关键），后者同样便宜（纯读小 JSON）。
 *
 *  waiting 与 jobs 的 failed/blocked 有本质区别：
 *    failed/blocked —— 过去发生的事实，会留着
 *    waiting        —— 此刻为真，用户一回话就消失
 *  后者才是「叫醒用户」真正需要的信号。
 *
 *  逆向来源：claude.exe 2.1.270，wS = { running:"busy", requires_action:"waiting", idle:"idle" }
 *  与 bVo() 的五个判定分支。见 scan-sessions.mjs 的 readLiveSessions 注释。 */
/** 读全部会话状态（不限 waiting），供可追溯性检查使用。
 *
 *  `probeWaiting` 只返回 waiting 的（它是通知源），但 `--trace` 需要看到**所有**
 *  会话的 status，才能判断某条 WAITING 通知对应的会话当时是不是真的在等。
 *  两者共用同一份文件格式，但目的不同，不要合并。 */
export function readLiveSessionStates(claudeDir = null) {
  const root = join(String(claudeDir || join(homedir(), '.claude')), 'sessions');
  const out = [];
  let files;
  try { files = readdirSync(root); } catch { return out; }
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    let s;
    try { s = JSON.parse(readFileSync(join(root, name), 'utf8')); } catch { continue; }
    if (!s.sessionId) continue;
    out.push({
      sessionId: s.sessionId,
      status: s.status || null,
      waitingFor: typeof s.waitingFor === 'string' ? s.waitingFor : null,
      statusUpdatedAt: s.statusUpdatedAt ?? null,
    });
  }
  return out;
}

export function probeWaiting(sessionsRoot, { nowMs = Date.now(), projectsRoot = null } = {}) {
  const started = process.hrtime.bigint();
  const found = [];
  let scanned = 0;
  let skipped = 0;
  const target = asPath(sessionsRoot);
  if (!target || !existsSync(target)) return { found, scanned, skipped, elapsedMs: 0 };
  let files;
  try { files = readdirSync(target); } catch (e) {
    throw new Error(`读取 sessions 目录失败：${target}：${e.message}`);
  }
  for (const name of files) {
    if (!name.endsWith('.json')) { skipped++; continue; }
    let s;
    try { s = JSON.parse(readFileSync(join(target, name), 'utf8')); } catch { skipped++; continue; }
    if (!s.sessionId) { skipped++; continue; }
    scanned++;
    if (s.status !== 'waiting') { skipped++; continue; }
    const updated = Number(s.statusUpdatedAt ?? s.updatedAt ?? 0);
    if (!Number.isFinite(updated) || updated <= 0) { skipped++; continue; }
    // 和其他状态用同一个活跃窗口：一个 20 天前就 waiting 的记录不是新闻
    if (nowMs - updated > ACTIVE_WINDOW) { skipped++; continue; }
    const project = s.cwd ? s.cwd.split(/[\\/]/).pop() : (s.name || null);
    // 事件指纹 = 这一次等待的锚点。取不到 transcript 时退化成 `host:<statusUpdatedAt>`：
    // 那个值在 waiting 期间只写一次，所以一次等待仍然只发一次（不比修复前差），
    // 但它区分不开两次等待 —— 候选上标 `anchorSource` 让覆盖率可统计。
    const anchor = projectsRoot
      ? waitingAnchor(projectsRoot, s.sessionId, project, nowMs)
      : null;
    found.push({
      sessionId: s.sessionId,
      state: 'WAITING',
      reason: s.waitingFor ? `waiting:${s.waitingFor}` : 'host-reported-waiting',
      waitingFor: s.waitingFor || null,
      project,
      detail: s.waitingFor || null,
      needs: typeof s.needs === 'string' ? s.needs : null,
      suggestedReply: null,
      updatedAt: new Date(updated).toISOString(),
      // 宿主写的「这次状态从何时开始」——只用作退化的去重指纹，不当事件时刻用。
      hostStatusAt: new Date(updated).toISOString(),
      evidenceFingerprint: anchor || `host:${new Date(updated).toISOString()}`,
      anchorSource: anchor ? 'transcript' : 'host-time',
      idleSec: Math.round((nowMs - updated) / 1000),
      source: 'sessions',
    });
  }
  return {
    found,
    scanned,
    skipped,
    elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
  };
}

// 宿主终态的事件时刻解析已抽到 job-event-time.mjs：
// `probeJobs`（jobs 源）与 `candidatesFromScan`（scan 源）必须算出同一个事件时刻，
// 否则同一次失败跨层得到两个去重键。这里只做转出，保持公开 API 不变。
export { requestIdTime, lastTimelineStateTime, resolveJobEventTime } from './job-event-time.mjs';

export function probeJobs(jobsRoot, { nowMs = Date.now(), blockedMaxAge = BLOCKED_MAX_AGE } = {}) {
  const started = process.hrtime.bigint();
  const found = [];
  const expired = [];
  const undated = [];
  let scanned = 0;
  let skipped = 0;
  const target = asPath(jobsRoot);
  if (!target || !existsSync(target)) {
    return { found, expired, undated, scanned, skipped, elapsedMs: 0 };
  }
  let dirs;
  try {
    dirs = readdirSync(target);
  } catch (e) {
    throw new Error(`读取 jobs 目录失败：${target}：${e.message}`);
  }
  for (const name of dirs) {
    const dir = join(target, name);
    const p = join(dir, 'state.json');
    let job;
    try {
      job = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      skipped++; // 目录不存在 / 半截文件：正常现象，不是失败
      continue;
    }
    scanned++;
    if (job.state !== 'failed' && job.state !== 'blocked') { skipped++; continue; }
    const sessionId = job.sessionId || job.resumeSessionId || name;
    const state = job.state === 'failed' ? 'FAILED' : 'BLOCKED';

    // 事件时刻，不是文件元数据时刻。见 resolveJobEventTime 的注释。
    const ev = resolveJobEventTime(job, dir);
    if (!Number.isFinite(ev.atMs)) {
      // fail-closed：不知道它多久前发生的，就不打扰人。但要留痕，
      // 否则「为什么这条从来没通知过」会变成一个查不出来的问题。
      undated.push({ jobId: name, sessionId, state, why: ev.why });
      skipped++;
      continue;
    }
    const ageMs = nowMs - ev.atMs;

    // 新鲜度门槛按状态分口：
    //   FAILED  → 沿用 24 小时活跃窗口（不动它：本任务只修 BLOCKED 误报）
    //   BLOCKED → 用户指定的 7 天。24 小时会把「3 天前卡住、进程还在」的真问题挡掉；
    //             7 天则是「27.8 天前的一次 503」和「昨天卡住」之间的分界线。
    // 事件时间在未来（时钟回拨 / request id 乱码）不算新鲜：负 age 直接跳过，
    // 免得一个坏时间戳换来一条永不过期的候选。
    const maxAge = state === 'BLOCKED' ? blockedMaxAge : ACTIVE_WINDOW;
    if (!Number.isFinite(ageMs) || ageMs < -HOUR) { skipped++; continue; }
    if (ageMs > maxAge) {
      if (state === 'BLOCKED') {
        expired.push({ jobId: name, sessionId, state, atMs: ev.atMs, source: ev.source, ageMs });
      }
      skipped++;
      continue;
    }

    found.push({
      sessionId,
      state,
      reason: job.state === 'failed' ? 'host-reported-failed' : 'host-reported-blocked',
      project: job.cwd ? job.cwd.split(/[\\/]/).pop() : null,
      detail: job.detail || null,
      needs: job.needs || null,
      suggestedReply: job.suggestedReply || null,
      updatedAt: job.updatedAt || null,
      // 事件时刻：通知正文里的时长、去重指纹都从它算，不再用 updatedAt。
      eventAt: new Date(ev.atMs).toISOString(),
      eventSource: ev.source,
      // 去重指纹：jobs 路径原先恒为 `''`，于是同一个 job 只能报一次（不管中间走掉又回来）。
      // 用**事件时刻**而不是 `updatedAt`：后者是文件重写时刻，host 每次启动/补写元数据都会刷新它，
      // 拿它当键会让同一件事在每次重写后重新通知一遍。事件时刻来自 timeline / request-id /
      // firstTerminalAt（见 resolveJobEventTime），同一事件的来源稳定。
      evidenceFingerprint: `job:${new Date(ev.atMs).toISOString()}`,
      anchorSource: `jobs-${ev.source}`,
      // 「已经这样多久了」。从事件时刻算，不再从文件重写时刻算——
      // 旧实现把 27.8 天算成 15.3 小时，并写进通知正文（idle=916m）。
      idleSec: Math.max(0, Math.round(ageMs / 1000)),
      source: 'jobs',
    });
  }
  return {
    found,
    expired,
    undated,
    scanned,
    skipped,
    elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
  };
}

// ── L-mid：mtime 探针 ────────────────────────────────────────────────

/**
 * 顶层 ＊.jsonl 的 mtime，**不递归子目录**（实测递归会从 50ms 涨到约 1s）。
 * 只用来回答「哪个项目有新活动」，然后只对那个项目跑增量扫描。
 *
 * 这个函数**不需要时钟**：它只比较 mtime 的大小关系，不判断「多久以前」。
 * 以前留了一行 `const now = Date.now()` 却从未使用——一个未被使用、又绕过
 * 注入时钟契约的挂钟读取，是下一次「测试定时翻红」的种子。删掉。
 */
export function probeMtime(projectsRoot) {
  const started = process.hrtime.bigint();
  const result = { projects: [], changed: [], elapsedMs: 0, skipped: 0 };
  const target = asPath(projectsRoot);
  if (!target || !existsSync(target)) return { ...result, elapsedMs: 0 };

  let dirs;
  try {
    dirs = readdirSync(target);
  } catch (e) {
    throw new Error(`读取 projects 目录失败：${target}：${e.message}`);
  }
  for (const project of dirs) {
    if (project === 'memory') continue;
    const p = join(target, project);
    let entries;
    try {
      const st = statSync(p);
      if (!st.isDirectory()) continue;
      entries = readdirSync(p);
    } catch { result.skipped++; continue; }

    let maxMtimeMs = 0;
    let fileCount = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      try {
        const st = statSync(join(p, entry));
        fileCount++;
        if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      } catch { result.skipped++; }
    }
    if (fileCount === 0) continue;
    result.projects.push({ project, fileCount, maxMtimeMs });
  }
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  return { ...result, elapsedMs: elapsed };
}

/** 与上次探针比对，返回有新活动的项目名 */
export function diffProbe(previous, current) {
  const prev = previous || {};
  return current.projects
    .filter((p) => {
      const before = prev[p.project];
      return typeof before !== 'number' || p.maxMtimeMs > before;
    })
    .map((p) => p.project);
}

export function foldProbe(previous, current) {
  const out = { ...(previous || {}) };
  for (const p of current.projects) out[p.project] = p.maxMtimeMs;
  return out;
}

// ── L-full / 增量：调 scan-sessions.mjs ──────────────────────────────

/**
 * 在**子进程**里跑 `asked.mjs --json` 的扫描（DF-097）。
 *
 * ## 为什么必须起子进程，不是「优化一下」
 *
 * `scanAll()` 同步读本机全部 transcript（实测 1.3 GB / 70–72 秒）。它在事件循环里跑，
 * 这段时间守护进程**完全不能响应**：判活端点连得上但写不出 beat，于是 `--health`
 * 报 `unresponsive`（「进程卡住了」）—— 一个新的假告警，与 DF-028 那一类同源。
 * 实测：tick 间隔出现 103000ms / 97000ms 两处（正常 15000ms）。
 *
 * 放进子进程之后，这件事与「守护进程活不活」彻底解耦：子进程慢，端点照样应答。
 *
 * ## 判据没有第二份
 *
 * 子进程跑的是 `asked.mjs` **自己**的 `--json` 入口（那个 CLI 用同一份 `scanAll`），
 * 这里只负责把 JSON 读回来。所以「什么算一个未回答的问题」仍然只有一个答案来源。
 *
 * ## 失败必须能被调用方区分
 *
 * 返回 `null` 表示「跑完了，没有结果」；返回 `{ __failed: '...' }` 表示「子进程没跑成」。
 * **不能都返回空数组** —— 那会把「我读不到」说成「没有人在问」，
 * 而后者会让 `lastAskedScanAt` 被推进，下一次要再等一个 `changed` 才重试。
 */
export function runAskedScanInChild({ root, nowMs = Date.now(), minHours = 1, timeoutMs = 300_000, nodePath = process.execPath } = {}) {
  const askedScript = join(dirname(fileURLToPath(import.meta.url)), 'asked.mjs');
  const args = [askedScript, '--json', '--hours', String(minHours), '--no-save'];
  // **根与时钟必须显式传**（DF-097）。不传的话子进程读 `$HOME/.claude` 与挂钟，
  // 而 `runTick` 的 `root` / `nowMs` 可能是注入的（测试、`--now`、`CLAUDE_CONFIG_DIR`）。
  // 那会让「同一轮里两个时钟」重现 —— `runScan` 的注释里记过同一类缺陷。
  // `--no-save`：历史文件由守护进程那一侧统一管，子进程不该竞争写它。
  if (root) {
    args.push('--projects-root', join(String(root), 'projects'));
    args.push('--sessions-root', join(String(root), 'sessions'));
  }
  if (Number.isFinite(nowMs)) args.push('--now', new Date(nowMs).toISOString());
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(nodePath, args, {
        windowsHide: true,
        // **`asked.mjs` 的路径根与时钟都从环境注入**：它读 `$HOME/.claude` 与挂钟，
        // 而 `runTick` 的 `root` / `nowMs` 可能是被注入的（测试与 `--now`）。
        // 不传的话子进程会去扫**真实**语料 —— 那既慢，又让「同一轮里两个时钟」重现。
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ __failed: `无法启动 asked 扫描：${e.message}` });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = (payload) => { if (!done) { done = true; resolve(payload); } };
    const timer = setTimeout(() => {
      finish({ __failed: `asked 扫描超时（${timeoutMs}ms）` });
      try { child.kill(); } catch { /* 已退 */ }
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ __failed: `asked 扫描子进程出错：${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // `asked.mjs --json` 的 stdout 就是结果 JSON；它自己的进度/警告一律走 stderr。
      let parsed;
      try { parsed = JSON.parse(out); } catch {
        finish({ __failed: `asked 扫描输出不是 JSON（exit=${code}）：${(err || out).trim().slice(0, 200)}` });
        return;
      }
      if (code !== 0 && !parsed) {
        finish({ __failed: `asked 扫描以 ${code} 退出：${(err || '').trim().slice(0, 200)}` });
        return;
      }
      finish(parsed);
    });
  });
}

/**
 * 跑一次扫描。`project` 为 null 时是全量（约 20s），否则单项目（约 1.5–2s）。
 * scan-sessions 在有 FAILED 时 exit 1 —— 那是正常输出，不是失败。
 *
 * `nowMs` 会作为 `--now` 传给子进程。不传时子进程自己取挂钟（与以前一致），
 * 但**只要调用方有注入时钟就必须传**：否则同一轮里 `idleSec` 用的是另一个「现在」，
 * 而 `candidatesFromScan` 的活跃窗口用的是注入时钟——两段时间基准打架，
 * 症状是同一份数据在不同 tick 里被判成不同状态。
 */
export function runScan({ project = null, days = 3, timeoutMs = 180_000, nodePath = process.execPath, nowMs = null } = {}) {
  const started = process.hrtime.bigint();
  const args = [SCAN_SCRIPT, '--days', String(days || 3), '--json'];
  if (typeof project === 'string' && project) args.push('--project', project);
  if (Number.isFinite(nowMs)) args.push('--now', new Date(nowMs).toISOString());

  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`扫描超时（${timeoutMs}ms）：${project || '全量'}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`无法启动扫描：${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      try {
        parsed = JSON.parse(out);
      } catch {
        reject(new Error(`扫描输出不是 JSON（exit=${code}）：${(err || out).trim().slice(0, 200)}`));
        return;
      }
      resolve({
        sessions: parsed.sessions || [],
        generatedAt: parsed.generatedAt || null,
        elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
        exitCode: code,
      });
    });
  });
}

/** 把扫描结果转成通知候选。只看「最近还有活动」的会话，见 ACTIVE_WINDOW。
 *
 *  **`evidenceFingerprint` 必须与产出它的那个源算出同一个值**——两条路径描述的是
 *  同一个事件，键不同就意味着同一件事发两条。取值优先级：
 *
 *    0. 扫描行**自己带了** `job:` 或 `wait:` 指纹
 *       → 原样透传。`job:<事件时刻>` 是 `scan-sessions` 用 `job-event-time.mjs`
 *         算出来的，与 `probeJobs` 同源同算法。`host:` / `activity:` **不放行**：
 *         WAITING 的锚点只能由本函数一处决定，否则「两处都有指纹」会把分叉
 *         伪装成已统一（见下方实现处的注释）。
 *    1. WAITING 且能读到 transcript 里未闭合的等待型 `tool_use_id`
 *       → `wait:<tool_use_id>`（两路共用 `waitingAnchor`）
 *    2. WAITING 且宿主写了 `statusUpdatedAt`
 *       → `host:<statusUpdatedAt>`
 *    3. 其余状态（以及拿不到上面两者的 WAITING）
 *       → `activity:<lastActivity 的 ISO>`（**会话完全静止时稳定**）
 *
 *  ⚠ 2026-11-10 统一：以前第 0 档不存在，第 2 档也不可能命中（scan 行没有
 *  `statusUpdatedAt`），第 3 档用的是 `lastActivity` 的数字位后 10 位——
 *  于是同一次等待在 sessions 侧算成「状态最后一次变化时刻」、
 *  在 scan 侧算成「最后一次活动时刻」，**键必然不等**。
 *  生产 `state.json` 实测 2 对（f932d1d4 / a80c452d），每次都是 sessions 先发、
 *  十几分钟后 scan 换一个键再发一次。
 *  见 `docs/research/2026-11-05-dedup-test-failure.md` §5 与 §7。
 *
 *  `activity:` 前缀保留：它和 `job:` / `wait:` / `host:` 是**不同的语义**
 *  （「隔多久没人动」vs「哪一次事件」），前缀让观察日志能分辨退化来源。
 *  这也是为什么旧实现不能简单加个前缀了事——它**没有**区分语义，只是数字位。 */
export function candidatesFromScan(sessions, { nowMs = Date.now(), states = NOTIFY_STATES, projectsRoot = null } = {}) {
  const out = [];
  for (const s of sessions || []) {
    if (!states.includes(s.state)) continue;
    const activity = Date.parse(s.lastActivity || '');
    if (Number.isFinite(activity) && nowMs - activity > ACTIVE_WINDOW) continue;
    // 证据指纹：见函数头。
    const activityIso = Number.isFinite(activity) ? new Date(activity).toISOString() : null;
    let fingerprint = activityIso ? `activity:${activityIso}` : '';
    let anchorSource = 'last-activity';
    // 第 0 档：扫描行自带的 `job:` 指纹优先。它是**跨层统一**的入口——
    // scan-sessions 用共享的 job-event-time 解析器算它，probeJobs 用同一个。
    //
    // **只认 `job:` 前缀**，不认别的。理由是这里有一条必须守住的边界：
    // WAITING 的锚点只能由**这一处**决定（transcript 的 `wait:<id>`，退化 `host:<ts>`）。
    // 如果放行上游随便给的 `host:` / `activity:`，那么 sessions 侧（走 probeWaiting、
    // 算得出 `wait:call_X`）与 scan 侧（抄了个 `host:<ts>`）就会分叉——
    // 而两边「都有指纹」会让分叉看起来像已统一，比没有指纹更难发现。
    const given = typeof s.evidenceFingerprint === 'string' ? s.evidenceFingerprint : '';
    if (given.startsWith('job:') || given.startsWith('wait:')) {
      fingerprint = given;
      anchorSource = s.anchorSource || 'scan-row';
    } else if (s.state === 'WAITING') {
      const anchor = projectsRoot
        ? waitingAnchor(projectsRoot, s.sessionId, s.project, nowMs)
        : null;
      const hostAt = Number(s.statusUpdatedAt);
      if (anchor) {
        fingerprint = anchor;
        anchorSource = 'transcript';
      } else if (Number.isFinite(hostAt) && hostAt > 0) {
        fingerprint = `host:${new Date(hostAt).toISOString()}`;
        anchorSource = 'host-time';
      }
      // 两者都拿不到：沿用 lastActivity（`activity:`），并让 anchorSource 说出这一点。
      // 这是**已知残留**：会话确实在等，但没有任何「这一次等待」的标识。
      // fail-open 到 lastActivity 而不是产空串——空串会让同一会话的多次等待并成一个键。
    }
    out.push({
      sessionId: s.sessionId,
      state: s.state,
      reason: s.reason || 'unknown',
      project: s.project,
      needs: s.needs || null,
      // `waitingFor` 与 sessions 源对齐：噪声桶门（permission prompt）读它。
      // scan-sessions 现在会从 live 记录里带出这个字段（见 scan 行的 statusUpdatedAt）。
      waitingFor: typeof s.waitingFor === 'string' ? s.waitingFor : null,
      // scan 一般会直接给 idleSec；缺了就从 lastActivity 反推，别让时间门槛因为
      // 上游少一个字段而静默失效。
      idleSec: Number.isFinite(s.idleSec)
        ? s.idleSec
        : (Number.isFinite(activity) ? Math.round((nowMs - activity) / 1000) : null),
      lastActivity: s.lastActivity,
      evidenceFingerprint: fingerprint,
      anchorSource,
      suggestedReply: s.suggestedReply || null,
      source: 'scan',
    });
  }
  return out;
}

// ── 停止分类（P0 观察）────────────────────────────────────────────────
//
// `scan-sessions --json` 只给聚合字段，没有 transcript 尾部，构造不出 stopRecord。
// 所以分类这一步在 watch.mjs 里自己做：只读候选会话的**文件尾部**，不读全量
// （实测单文件可达 59MB），并对同一 mtime 复用上次判定。
//
// 只在「有候选」时付这笔钱。候选通常是 0 个，常见路径开销为 0。

/** 会发通知的 kind。其余一律抑制——理由见下表，不是可调参数：
 *
 *   WAITING_SUBAGENT    否  68% 的停止属于这一类，宿主自己会唤醒（R§3.1）
 *   EXTERNAL_BLOCKED    是  卡在外部条件，用户需要知道（不设时间门槛：jobs 是确定信号）
 *   WAITING_APPROVAL    是  等用户批准（不设时间门槛）
 *   ASKED_UNANSWERED    是  问了没答（不设时间门槛）
 *   PLAN_SUBMITTED      是  计划等批准（不设时间门槛：plan 模式本来就要人批）
 *   COMPLETION_REPORT   否  做完了不需要催（完成与停滞不可分，但不必通知）
 *   ASKED_AND_ANSWERED  否  已经在对话里答过了
 *   UNCLASSIFIABLE      是  保守：判不了就当需要注意 —— **但先过 5 分钟时间门槛**，
 *                            否则 87.7% 的在线停止会把它变成刷屏源（见 UNCLASSIFIABLE_MIN_IDLE_SEC）
 */
export const NOTIFY_KINDS = Object.freeze([
  'EXTERNAL_BLOCKED', 'WAITING_APPROVAL', 'ASKED_UNANSWERED', 'PLAN_SUBMITTED', 'UNCLASSIFIABLE',
]);

/** 由宿主直接写下、不经过 transcript 推断的状态。
 *
 *  **这三者**对「分类门 / 时间门」免疫，理由相同：它们不是「这次停止是问句还是结束」的猜测，
 *  而是宿主自己的结论。拿分类器再判一遍，只会把确定信号降级成不确定的。
 *  ——实测：WAITING 候选会被 classifyCandidate 判成 UNCLASSIFIABLE + classify:error
 *  （sessions/ 里没有对应停止点），然后撞上 5 分钟时间门被抑制。
 *
 *  ⚠ **`ASKED` 曾经在这张表里，2026-11-02 移出。**那不是疏忽，是一次分类错误，
 *  后果是生产环境的一条误报（PerfScope `d48b776b`，静默 10.5 小时的问句照样弹了通知）：
 *
 *  - `ASKED` 是**从 transcript 文本推断出来的**（`asked.mjs` 文件头第一句就是
 *    「不依赖宿主」），不是宿主写下的结论。把它和宿主事实放进同一组豁免，
 *    等于让一个猜测继承确定信号的待遇。
 *  - 进了这张表就绕过了**全部门禁**：分类门、时间门，以及后来加的任何一道。
 *    而且观察日志会把它标成 `classify: 'host'`——一个推断信号的来源被记成宿主，
 *    连事后复盘都会被误导。
 *  - 数组是四个、注释却写「这三者」，是这件事留下的痕迹：加进去的时候
 *    没人去核对「这张表的定义是什么」，只看到「它也是通知源」。
 *
 *  现在 `ASKED` 走和其它推断状态一样的路：分类器判（`classify-stop.mjs` 会把
 *  这类停止判成 `ASKED_UNANSWERED`，那是 `NOTIFY_KINDS` 里的一员），
 *  并且**在候选生成阶段就先把「还值不值得提醒」判掉**（见 `asked.mjs` 的 `assessAsked`）。
 *
 *  判断一个状态该不该进这张表，只问一句：**这个结论是谁下的？**
 *  宿主下的结论 → 进。我们从文本猜的 → 不进。 */
export const HOST_FACT_STATES = Object.freeze(['WAITING', 'BLOCKED', 'FAILED']);

/** `UNCLASSIFIABLE` 的最短观察期，秒。默认 5 分钟。
 *
 *  为什么需要：在线路径下 87.7% 的停止判为 UNCLASSIFIABLE，而它是「保守放行」的。
 *  实测 162300 个「停止 → 下一条记录」样本：p50=1s、p75=6s、p90=102s、p95=395s，
 *  但那个数字测的是"下一条记录"，不是"下一句人话"——其中 95% 是宿主 0.1 秒后写的
 *  stop_hook_summary。只看真人接话：<60s 3.6%、<300s 9.5%、p50 3.1 小时。
 *
 *  更关键的是：实测候选的 idleSec 中位数是 1052 秒，300 秒门槛碰不到绝大多数样本。
 *  把门槛从 60 调到 300，通知量几乎不变。这个门槛目前是"空门"，留着是因为
 *  它挡的是理论上的边界情况，不是实际噪音。见 docs/research/2026-10-31-replay-observations.md。
 *  停得久仍不动才是信号——这不需要预测未来，只需要观察过去。
 *  详见 docs/research/2026-10-31-online-classification.md §6 第 3 条。
 *
 *  **只作用于 UNCLASSIFIABLE**：其余 kind 要么本来就抑制，要么本身就是确定信号
 *  （jobs 的 blocked、结构化工具调用），拿时间再筛一遍只会漏报。
 *
 *  覆盖：环境变量 OVERWATCH_UNCLASSIFIABLE_MIN_IDLE（秒，非负整数）。 */
export const UNCLASSIFIABLE_MIN_IDLE_SEC = 300;

/** 读取门槛，坏值退回默认而不是让守护进程炸掉。
 *  `0` 是合法值（等价于关掉门槛），所以不能用 `||` 判空。 */
export function unclassifiableMinIdleSec(env = process.env) {
  const raw = env && env.OVERWATCH_UNCLASSIFIABLE_MIN_IDLE;
  if (raw == null || String(raw).trim() === '') return UNCLASSIFIABLE_MIN_IDLE_SEC;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : UNCLASSIFIABLE_MIN_IDLE_SEC;
}

/** 时间门槛的判定。**只在 kind === 'UNCLASSIFIABLE' 时生效**。
 *
 *  idleSec 未知（null / 非数字）时不抑制——上游数据缺失不能变成「永远不通知」，
 *  那会把一次采集缺陷伪装成一次正常的保守行为。 */
export function tooRecentToNotify(kind, idleSec, minIdleSec = UNCLASSIFIABLE_MIN_IDLE_SEC) {
  if (kind !== 'UNCLASSIFIABLE') return false;
  if (!Number.isFinite(idleSec)) return false;
  if (!Number.isFinite(minIdleSec) || minIdleSec <= 0) return false;
  return idleSec < minIdleSec;
}

/** 只读尾部 1MB。一个停止点及其后的记录远小于这个量；
 *  permissionMode 按要求只扫停止点附近的窗口，不追到会话开头。 */
const TAIL_READ_BYTES = 1024 * 1024;

/** 观察日志单文件 5MB，超出轮转到 observations.jsonl.1（只留一份）。 */
export const OBS_MAX_BYTES = 5 * 1024 * 1024;

/** 判定缓存：path → { mtimeMs, size, verdict }。mtime 未变就复用。
 *  上限 512 条，超出丢最旧的——缓存只是省一次读盘，丢了不影响正确性。 */
const classifyCache = new Map();
const CACHE_MAX = 512;

/** sessionId → transcript 路径的索引，只在直接路径不存在时才建，60 秒内复用。
 *  为什么需要：jobs 里的 `project` 是 cwd 的 basename（如 `demo`），
 *  而 transcript 目录名是编码后的绝对路径（如 `D--Projects-Overwatch`），两者对不上。 */
let transcriptIndex = { root: null, at: 0, map: new Map() };

function rememberVerdict(cache, key, entry) {
  const store = cache instanceof Map ? cache : classifyCache;
  if (store.size >= CACHE_MAX) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, entry);
}

/**
 * 读 JSONL 文件尾部。返回 { records, truncated }。
 * 与 scan-sessions.mjs 同样按偏移读，不先整读再切片——那是 59MB 的浪费。
 * 被截断的首行直接丢弃（解析它只会得到一个必然失败的行）。
 */
export function readTranscriptTail(path, maxBytes = TAIL_READ_BYTES) {
  const target = asPath(path);
  if (!target) return { records: [], truncated: false };
  let raw;
  let truncated = false;
  try {
    const size = statSync(target).size;
    const n = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : TAIL_READ_BYTES;
    if (size > n) {
      const buf = Buffer.allocUnsafe(n);
      const fd = openSync(target, 'r');
      try { readSync(fd, buf, 0, n, size - n); } finally { closeSync(fd); }
      raw = buf.toString('utf8');
      const firstNl = raw.indexOf('\n');
      if (firstNl >= 0) raw = raw.slice(firstNl + 1);
      truncated = true;
    } else {
      raw = readFileSync(target, 'utf8');
    }
  } catch {
    return { records: [], truncated: false };
  }
  const records = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* 坏行不影响其余记录 */ }
  }
  return { records, truncated };
}

/**
 * 定位停止点：**最后一条 assistant 记录**，并切出它之后的记录与前文窗口。
 *
 * 为什么不是「最后一条 stop_reason === 'end_turn'」：AskUserQuestion 与
 * ExitPlanMode 的停止点 stop_reason 是 `tool_use`（classify-stop.mjs 文件头已警告）。
 * 只挑 end_turn 会让 PLAN_SUBMITTED / ASKED_UNANSWERED 这两类通知永远不可能出现，
 * 而那正是本任务要接上的信号。按 message.id 去重是另一回事：同一轮会产生多条
 * assistant 记录（thinking 分片 / text 分片），它们共享同一个 id，取最后一条即可。
 *
 * 返回 { stopRecord, afterRecords, history, stopReason }；没有 assistant 时返回 null。
 */
export function findStopPoint(records) {
  const arr = Array.isArray(records) ? records : [];
  let stopIdx = -1;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] && arr[i].type === 'assistant') { stopIdx = i; break; }
  }
  if (stopIdx < 0) return null;
  const stopRecord = arr[stopIdx];
  return {
    stopRecord,
    afterRecords: arr.slice(stopIdx + 1),
    history: arr.slice(0, stopIdx + 1),
    stopReason: (stopRecord.message && stopRecord.message.stop_reason) || null,
  };
}

/** 解析 `~/.claude/projects/<project>/<sessionId>.jsonl`。
 *  先试候选自带的 project 名（scan 给的是真实目录名）；不成立时走索引。 */
function resolveTranscriptPath(projectsRoot, sessionId, projectHint, nowMs) {
  const root = asPath(projectsRoot);
  if (!root || !sessionId) return null;
  if (typeof projectHint === 'string' && projectHint) {
    const direct = join(root, projectHint, `${sessionId}.jsonl`);
    if (existsSync(direct)) return direct;
  }
  if (transcriptIndex.root !== root || nowMs - transcriptIndex.at > 60_000) {
    const map = new Map();
    try {
      for (const project of readdirSync(root)) {
        if (project === 'memory') continue;
        let entries;
        try { entries = readdirSync(join(root, project)); } catch { continue; }
        for (const e of entries) {
          if (e.endsWith('.jsonl')) map.set(e.slice(0, -6), join(root, project, e));
        }
      }
    } catch { /* 目录不可读：退回「没有 transcript」，由调用方记 error */ }
    transcriptIndex = { root, at: nowMs, map };
  }
  return transcriptIndex.map.get(sessionId) || null;
}

/** 抑制原因。只描述「为什么没有发」，`why` 在派发阶段会被实际结果覆盖
 *  （sent / dry-run / already-notified / budget-* / notify-failed）。 */
function suppressionWhy(kind) {
  if (NOTIFY_KINDS.includes(kind)) return 'notifyable';
  return `${String(kind).toLowerCase().replace(/_/g, '-')}-suppressed`;
}

/**
 * 对一个候选做停止分类，返回可直接写进观察日志的记录。
 *
 * 失败/异常路径明确退回按 state 判断（保持接入前的行为），并标 classify:'error'——
 * 绝不静默：分类器判不了不等于「不用管」，也不等于「可以当作没发生」。
 */
export function classifyCandidate(candidate, {
  projectsRoot = null, nowMs = Date.now(), logger = null, cache = classifyCache,
} = {}) {
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const base = {
    ts: new Date(nowMs).toISOString(),
    sessionId: c.sessionId || null,
    state: c.state || null,
    // 当时停了多久。P1 要靠它回答「门槛设 300 秒合不合适」：
    // 被抑制的那批里后来有多少真的卡住了，只能靠这个字段回头核对。
    idleSec: Number.isFinite(c.idleSec) ? c.idleSec : null,
    kind: 'UNCLASSIFIABLE',
    autoAnswerable: false,
    reason: '',
    confidence: null,
    notified: false,
    why: '',
    classify: 'ok',
    stopId: null,
  };

  let verdict;
  try {
    const path = resolveTranscriptPath(projectsRoot, c.sessionId, c.project, nowMs);
    if (!path) {
      return { ...base, classify: 'error', reason: '找不到该会话的 transcript（jobs 里的后台作业可能没有）', why: 'classify-error' };
    }
    let mtimeMs = 0;
    let size = 0;
    try { const st = statSync(path); mtimeMs = st.mtimeMs; size = st.size; } catch { /* 下面按读不到处理 */ }

    const cached = cache.get(path);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size && mtimeMs > 0) {
      verdict = cached.verdict;
    } else {
      const { records, truncated } = readTranscriptTail(path);
      const stop = findStopPoint(records);
      const jobs = c.state === 'BLOCKED'
        ? { state: 'blocked', needs: c.needs || '', suggestedReply: c.suggestedReply || null }
        : null;
      verdict = stop
        ? classifyStop({ stopRecord: stop.stopRecord, afterRecords: stop.afterRecords, history: stop.history, jobsState: jobs })
        : { kind: 'UNCLASSIFIABLE', noStop: true, autoAnswerable: false, reason: `transcript 尾部（${TAIL_READ_BYTES} 字节）内没有 assistant 记录，定位不到停止点`, confidence: null, evidence: {} };
      verdict.evidence = { ...(verdict.evidence || {}), tailTruncated: truncated };
      if (mtimeMs > 0) rememberVerdict(cache, path, { mtimeMs, size, verdict });
    }
  } catch (e) {
    if (logger) logger.error(`classify-failed session=${c.sessionId}: ${e.message}`);
    return { ...base, classify: 'error', reason: `分类异常：${e.message}`, why: 'classify-error' };
  }

  // 「定位不到停止点」不是判定结论，是输入不完整 —— 标成 error，别混进分类分布里
  const classify = verdict.noStop ? 'error' : 'ok';
  return {
    ...base,
    kind: verdict.kind,
    autoAnswerable: verdict.autoAnswerable === true,
    reason: verdict.reason || '',
    confidence: verdict.confidence ?? null,
    stopId: (verdict.evidence && verdict.evidence.stopUuid) || null,
    classify,
    why: classify === 'error' ? 'classify-error' : suppressionWhy(verdict.kind),
  };
}

/**
 *  观察日志：追加写，不覆盖；单文件 5MB 轮转。
 * 这是 P1 的数据来源，所以**每一条判定都要记**，包括被抑制的——
 * 只记发出去的那几条，就永远看不到分类分布。
 *
 * 去重：同一个停止事件（sessionId|state|kind|fingerprint|why）在**同一进程生命周期内**
 * 只写一行。扫描每 5 分钟就会再报一次同一个停滞会话。重启后最多再写一行，
 * 这个方向的误差有界，比重复 288 行好。
 */
/** 观察日志去重集：file → Set(key)。必须是**进程级**的——
 *  createObservationLog 每轮 tick 都会新建，若把 Set 放在闭包里，
 *  同一个停滞会话每 5 分钟就会再写一行，一天 288 行，把分布压向「停得久的」。 */
const observationSeen = new Map();

export function createObservationLog(dir, { maxBytes = OBS_MAX_BYTES } = {}) {
  const target = asPath(dir);
  if (!target) {
    return { path: null, append: () => {} };
  }
  mkdirSync(target, { recursive: true });
  const file = join(target, 'observations.jsonl');
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : OBS_MAX_BYTES;
  if (!observationSeen.has(file)) observationSeen.set(file, new Set());
  const seen = observationSeen.get(file);

  return {
    path: file,
    append(rows) {
      const list = (Array.isArray(rows) ? rows : [rows]).filter((r) => {
        if (!r || typeof r !== 'object') return false;
        const k = `${r.sessionId}|${r.state}|${r.kind}|${r.fingerprint || ''}|${r.why}`;
        if (seen.has(k)) return false;
        if (seen.size >= 10_000) seen.clear();   // 有界：只是为了少写重复行
        seen.add(k);
        return true;
      });
      if (!list.length) return;
      const buf = Buffer.from(list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      // 只在上限之外才轮转；比上限还大的一条也要写下去，不能静默丢
      try {
        let size = 0;
        try { size = statSync(file).size; } catch { size = 0; }
        if (size > 0 && size + buf.length > limit) {
          // 归档而不是覆盖。旧实现是「轮转到 .1，只留一份」——最早的证据会被永久删掉，
          // 而观察期的全部价值来自积累。现在每次轮转另存一个带时间戳的文件，
          // **从不删除**。存档多了由人决定怎么处理，不由程序替你决定。
          //
          // **同名即丢数据。** 时间戳只到毫秒，快速连续轮转（测试里 40 条写 500 字节
          // 上限＝10 次轮转）会在同一毫秒内生成相同的名字，后一次 `renameSync` 覆盖前一次
          // —— Linux CI 上实测丢 30/40 条。所以撞名时加序号，直到找到一个没被占用的名字。
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          let archived = join(target, `observations.${stamp}.jsonl`);
          for (let n = 1; existsSync(archived) && n < 1000; n++) {
            archived = join(target, `observations.${stamp}-${n}.jsonl`);
          }
          try { renameSync(file, archived); } catch { /* 归档失败就别动原文件，继续写 */ }
        }
        appendFileSync(file, buf);
      } catch { /* 写不了观察日志不能让守护进程死掉；由调用方的日志记 WARN */ }
    },
  };
}

export function readObservationRows(dir) {
  const target = asPath(dir);
  const out = [];
  if (!target) return out;
  // 归档名形如 observations.2026-10-31T16-00-00-000Z.jsonl，按名排序即时间序。
  // 一并读入：--stats 必须看到全部历史，否则「攒够样本再判定」永远攒不够。
  let names = [];
  try { names = readdirSync(target); } catch { /* 目录不存在 */ }
  const archived = names
    .filter((n) => /^observations..+.jsonl$/.test(n))
    .sort();
  for (const name of [...archived, 'observations.jsonl']) {
    let raw;
    try { raw = readFileSync(join(target, name), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* 半截行：写轮转时的正常残片 */ }
    }
  }
  return out;
}

/** UNCLASSIFIABLE 的时间分桶。边界与「停止 → 下一条记录」的实测分位对齐：
 *  修正后（只看真人接话）：<60s 3.6%、<300s 9.5%、<900s 15.4%，p50 3.1 小时。
 *  看这张表就是为了回答「门槛该不该往前/往后挪」。 */
export const IDLE_BUCKETS = Object.freeze([
  { label: '<60s', min: 0, max: 60 },
  { label: '60-300s', min: 60, max: 300 },
  { label: '300-900s', min: 300, max: 900 },
  { label: '>900s', min: 900, max: Infinity },
]);

/** `--stats`：读观察日志，输出分类分布、通知/抑制比、按 state 的交叉表。 */
export function observationStats(dir) {
  const rows = readObservationRows(dir);
  const res = {
    total: rows.length,
    firstTs: null,
    lastTs: null,
    kinds: [],
    notified: 0,
    suppressed: 0,
    byState: [],
    byState: [],
    unclassifiableIdle: null,
    // classify 的取值分布（'ok' / 'error'）。用于识别「旧策略时期的行」：
    // 宿主事实候选现在不调用分类器，所以新行不会再有 classify=error。
    byClass: {},
    // 抑制错误率（DF-018）：回访时仍卡着 ÷ 被抑制总数
    suppressionErrorRate: null,
    suppressionRevisited: 0,
    suppressionTotal: 0,
  };
  if (!rows.length) return res;

  const kindCount = new Map();
  const stateCount = new Map();
  const cross = new Map();
  const idleBuckets = new Map();
  let unk = 0;
  let unkNoIdle = 0;
  for (const r of rows) {
    const kind = typeof r.kind === 'string' ? r.kind : 'UNKNOWN';
    const cls = typeof r.classify === 'string' ? r.classify : 'none';
    res.byClass[cls] = (res.byClass[cls] || 0) + 1;
    kindCount.set(kind, (kindCount.get(kind) || 0) + 1);
    const state = typeof r.state === 'string' ? r.state : 'UNKNOWN';
    stateCount.set(state, (stateCount.get(state) || 0) + 1);
    if (!cross.has(state)) cross.set(state, new Map());
    const m = cross.get(state);
    m.set(kind, (m.get(kind) || 0) + 1);
    if (r.notified === true) res.notified++;
    else res.suppressed++;
    if (kind === 'UNCLASSIFIABLE') {
      unk++;
      const idle = Number(r.idleSec);
      if (Number.isFinite(idle)) {
        const b = IDLE_BUCKETS.find((x) => idle >= x.min && idle < x.max) || IDLE_BUCKETS[IDLE_BUCKETS.length - 1];
        const cur = idleBuckets.get(b.label) || { n: 0, notified: 0 };
        cur.n++;
        if (r.notified === true) cur.notified++;
        idleBuckets.set(b.label, cur);
      } else {
        unkNoIdle++;
      }
    }
    const ts = typeof r.ts === 'string' ? r.ts : null;
    if (ts) {
      if (!res.firstTs || ts < res.firstTs) res.firstTs = ts;
      if (!res.lastTs || ts > res.lastTs) res.lastTs = ts;
    }
  }
  if (unk > 0) {
    res.unclassifiableIdle = {
      total: unk,
      withoutIdleSec: unkNoIdle,
      buckets: IDLE_BUCKETS.map((b) => ({ label: b.label, ...(idleBuckets.get(b.label) || { n: 0, notified: 0 }) })),
    };
  }
  res.kinds = [...kindCount.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([kind, n]) => ({ kind, n, pct: (n / rows.length) * 100 }));
  res.byState = [...stateCount.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([state, n]) => ({
      state,
      n,
      kinds: [...cross.get(state).entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
    }));

  // 计算抑制错误率：从 state.json 读取 suppressionLog
  try {
    const statePath = join(dir, 'state.json');
    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      if (state.suppressionLog && Array.isArray(state.suppressionLog)) {
        let revisited = 0;
        let stillWaiting = 0;
        // 元素级守卫（DF-125）：这里直接 JSON.parse，绕过了 loadState 的过滤 ——
        // 一个 null / 非对象条目会让 `entry.revisit` 抛 TypeError，被外层 catch 吞掉，
        // 于是整个 --stats 的抑制指标静默归零（「看不见」伪装成「没有」）。
        // 谓词与 loadState 的 filter 同一份（含数组排除）；suppressionTotal 只计对象元素。
        let total = 0;
        for (const entry of state.suppressionLog) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          total++;
          if (entry.revisit) {
            revisited++;
            if (entry.revisit.stillWaiting) stillWaiting++;
          }
        }
        res.suppressionRevisited = revisited;
        res.suppressionTotal = total;
        if (revisited > 0) {
          res.suppressionErrorRate = stillWaiting / revisited;
        }
      }
    }
  } catch { /* 忽略读取错误 */ }

  return res;
}

/** 把一个桶的通知情况写成一句话。分布表的价值在于「门槛是否合适」，
 *  所以每个桶要说清楚实际结果，而不是假定「门槛以上一定发了」——
 *  预算/去重也会挡，混在一起才是真实情况。 */
function bucketNote(b, n) {
  if (!n) return '';
  if (b.notified === 0) return '（全部抑制）';
  if (b.notified === n) return '（全部通知）';
  return `（通知 ${b.notified} / 抑制 ${n - b.notified}）`;
}

/** 把 observationStats 的结果排版成 CLI 文本。 */
export function formatStats(stats, { minIdleSec = UNCLASSIFIABLE_MIN_IDLE_SEC } = {}) {
  const s = stats || { total: 0 };
  if (!s.total) return '观察样本：0 条（还没有 observations.jsonl）';
  const day = (iso) => (iso ? String(iso).slice(0, 10) : '?');
  const lines = [`观察样本：${s.total} 条（${day(s.firstTs)} ~ ${day(s.lastTs)}）`, '分类分布：'];
  const pad = 20;
  for (const k of s.kinds) {
    lines.push(`  ${k.kind.padEnd(pad)} ${String(k.n).padStart(5)}  ${k.pct.toFixed(1)}%`);
  }
  lines.push(`通知：发了 ${s.notified} 条，抑制 ${s.suppressed} 条`);
  // 样本里若含「按当前策略不会再产生」的行，必须说出来。
  //
  // 2026-10-31：宿主事实候选改为不调用分类器后，`classify:error` + `UNCLASSIFIABLE`
  // 这类行再也不会产生。但旧行还留在日志里，`--stats` 会照样把它们算进分布，
  // 于是「分类分布」看起来像当前行为，实际是一段已经结束的历史。
  // 分布图本身没错，错的是**没标注它跨了两个不同的策略时期**。
  const stale = s.byClass ? (s.byClass.error || 0) : 0;
  if (stale) {
    lines.push(`  ⚠ 其中 ${stale} 条 classify=error 是旧策略时期的（宿主事实候选现在不调用分类器），`);
    lines.push('    它们不会再产生，但会稀释上面各行的比例。要干净分布请看时间靠后的部分。');
  }


  // 时间维度：直接回答「门槛该不该调」。
  // 若 <300s 桶里出现「通知」，说明门槛没有生效（例如 UNCLASSIFIABLE 之外的原因漏进来）。
  if (s.unclassifiableIdle) {
    const u = s.unclassifiableIdle;
    lines.push(`UNCLASSIFIABLE 按 idle 分布（门槛 ${minIdleSec}s，共 ${u.total} 条）：`);
    for (const b of u.buckets) {
      const pct = ((b.n / u.total) * 100).toFixed(1);
      lines.push(`  ${b.label.padEnd(9)} ${String(b.n).padStart(5)}  ${pct.padStart(5)}%  ${bucketNote(b, b.n)}`.trimEnd());
    }
    if (u.withoutIdleSec) lines.push(`  （另有 ${u.withoutIdleSec} 条缺 idleSec，无法分桶）`);
  }

  lines.push('按 state 交叉：');
  for (const row of s.byState) {
    lines.push(`  ${row.state} → ${row.kinds.map(([k, n]) => `${k} ${n}`).join(' / ')}`);
  }
  // 抑制错误率（DF-018）
  if (typeof s.suppressionErrorRate === 'number' && s.suppressionRevisited > 0) {
    lines.push(`抑制错误率：${(s.suppressionErrorRate * 100).toFixed(1)}%（${s.suppressionRevisited} 条回访中 ${Math.round(s.suppressionErrorRate * s.suppressionRevisited)} 条仍在等待，共 ${s.suppressionTotal} 条被抑制）`);
  }
  return lines.join('\n');
}

// ── 通知投递 ──────────────────────────────────────────────────────────

/** 通知标题。**必须让不确定性和确定性一眼可分。**
 *
 *  回放实测：66 条通知里 64 条是 UNCLASSIFIABLE（97%）。而原来的标题是
 *  `${state} · 项目名`，完全没有体现分类结果 —— 用户看到 "STALLED · foo"
 *  会以为是确认卡住了，实际是「我判不出来」。这是把不确定性包装成确定性，
 *  违反 docs/spec/output-format.md §2.1「不允许估算出一个看起来精确的数」。
 *
 *  Windows toast 默认只显示标题，body 要展开才看得到 —— 所以分类结果必须在标题里。
 */
export function notifyTitle(c) {
  const where = c.project || (c.sessionId || '').slice(0, 8);

  // 宿主事实优先于分类结果。分类器对 WAITING 候选返回 UNCLASSIFIABLE
  // （sessions/ 里没有对应停止点），如果先看 kind，标题会变成
  // 「疑似停滞（判不出类型）」——**把一个确定的等待说成猜测**。
  // 端到端跑真实候选时就是这么暴露的。
  if (c.state === 'WAITING') {
    const what = String(c.reason || '').replace(/^waiting:/, '');
    return what && what !== c.reason
      ? `✋ ${where} · 正在等你（${what}）`
      : `✋ ${where} · 正在等你`;
  }
  if (c.state === 'ASKED') return `❓ ${where} · 问了没答`;
  if (c.state === 'BLOCKED') return `⏸ ${where} · 受阻`;
  if (c.state === 'FAILED') return `✖ ${where} · 宿主报失败`;

  const kind = c.kind || null;
  if (kind === 'UNCLASSIFIABLE') {
    // 明确告诉用户这是「不确定」，而不是「确认卡住」
    return `？ ${where} · 疑似停滞（判不出类型）`;
  }
  if (kind === 'EXTERNAL_BLOCKED') return `⏸ ${where} · 外部阻塞`;
  if (kind === 'WAITING_APPROVAL') return `⏸ ${where} · 等你批准`;
  if (kind === 'ASKED_UNANSWERED') return `？ ${where} · 问了没答`;
  if (kind === 'PLAN_SUBMITTED') return `📋 ${where} · 计划待批`;
  // 没有分类结果时退回 state，但标注「未分类」
  return `${c.state} · ${where}（未分类）`;
}

function describe(c) {
  const where = c.project ? `${c.project}` : (c.sessionId || '').slice(0, 8);
  const bits = [where, c.reason];
  if (c.kind) bits.push(c.kind);
  // 时长必须从**事件时刻**算，且必须能读。
  // 旧实现对 jobs 候选拿 `updatedAt`（文件重写时刻）当起点，于是通知正文写着
  // `idle=916m`，而那个阻塞发生在 27.8 天前——一个精确到分钟、完全错误的数字。
  // 现在：短时长保持 `idle=42m`，长时长改用「天」，并且 jobs 候选额外标出事件时刻，
  // 让人能当场核对它是不是从正确的地方算的。
  if (c.idleSec != null) {
    bits.push(c.idleSec < 90 * 60 ? `idle=${Math.round(c.idleSec / 60)}m` : `idle=${fmtAge(c.idleSec * 1000)}`);
  }
  if (c.source === 'jobs' && c.eventAt) bits.push(`事件 ${String(c.eventAt).slice(0, 16).replace('T', ' ')}Z`);
  if (c.needs) bits.push(`等：${String(c.needs).slice(0, 80)}`);
  return bits.filter(Boolean).join(' · ');
}

/** 落进观察日志的 `why`：分类失败永远标 classify-error，
 *  不能让后面的预算/去重原因把它盖掉——那是要排查的异常，不是一次正常抑制。 */
function outcomeWhy(obs, fallback) {
  return obs && obs.classify === 'error' ? 'classify-error' : fallback;
}

/**
 * 把候选送出去。返回 { sent, suppressed, failed, observations }。
 *
 * AC5：notifier 抛错时动作退回「仅记录」——写 ERROR 日志、把边沿标成已处理
 * （`delivery: 'failed'`），**不自动重试**。不重试是有意的：发不出去的通知
 * 重发只会消耗信任（hosted-mode.md §4.5 第 3 条）。
 *
 * P0 的过滤器在这里：分类不通过的候选**不发**，但仍进 `suppressed` 与观察日志。
 * 「抑制」不是丢弃——不写下来就永远看不到分类分布，P1 也就没有数据。
 */
export async function dispatchCandidates(candidates, {
  state, logger, notifier, nowMs = Date.now(), dryRun = false,
  classify = null, observations = null,
  env = process.env, unclassifiableMinIdle = null,
} = {}) {
  const summary = { sent: [], suppressed: [], failed: [], already: 0, errors: [], observations: [] };
  const baseState = state || emptyState();
  state = baseState;
  const minIdle = unclassifiableMinIdle == null ? unclassifiableMinIdleSec(env) : unclassifiableMinIdle;

  for (const candidate of candidates) {
    const c = { ...candidate };

    // ── 噪声桶门：`waitingFor === 'permission prompt'` 永不通知 ──
    //
    // 实测（`docs/research/2026-11-04-host-status-reliability.md` §2.2，n=75 个宿主翻转事件）：
    //
    //     waitingFor === 'input needed'      9/9   = 100% 真
    //     waitingFor === 'permission prompt' 66/66 =   0% 真
    //
    // 这不是统计相关，是**定义性**的：宿主只在 `tool_name === AskUserQuestion`（或 `dialog:` 前缀）
    // 时写 `input needed`，其余一律写 `permission prompt` —— 它是个兜底桶，不是「有人要你点批准」。
    // 66 个里 46 个卡在会话自己写的 `Bash(sleep 870)` 上：它在等自己派的活儿，不是在等人。
    //
    // 修法：**不产生通知候选，但照常写观察记录**。直接把它从状态里删掉会让这类
    // 「自己在等」的情况彻底不可见 —— 那既不能验证「误报真的消失了」，也不能
    // 回答「宿主多久这样一次」。所以是「不通知」，不是「不记录」。
    //
    // 只作用于 WAITING：`input needed` 的通知链路一个字都没动（那条 100% 精确）。
    //
    // 判据同时看 `waitingFor` 与 `reason`：scan 路径的候选不带 `waitingFor` 字段
    // （`scan-sessions --json` 的 `sessions[]` 没有它），但 `judgeState` 把同一个值
    // 写进了 reason（`waiting:permission prompt`）。只看 `waitingFor` 会让这条门
    // 在 scan 路径上失效 —— 那正好是 67/72 条记录来的那条路。
    const waitingForText = String(c.waitingFor || String(c.reason || '').replace(/^waiting:/, ''));
    const noiseBucket = c.state === 'WAITING' && waitingForText === 'permission prompt';
    if (noiseBucket) {
      const key = dedupeKey(c.sessionId, c.state, c.reason, c.evidenceFingerprint);
      summary.suppressed.push({ key, sessionId: c.sessionId, why: 'noise-bucket-permission-prompt', waitingFor: c.waitingFor });
      // 观察记录必须留下：这是 P0 唯一的数据来源，也是「修复没有把真阳性一起关掉」的反证基础。
      const noiseObs = {
        ts: new Date(nowMs).toISOString(),
        sessionId: c.sessionId,
        state: c.state,
        idleSec: Number.isFinite(c.idleSec) ? c.idleSec : null,
        kind: c.state,
        autoAnswerable: false,
        reason: c.reason || `host-fact:${c.state}`,
        confidence: null,
        notified: false,
        why: 'noise-bucket-permission-prompt',
        classify: 'host',
        fingerprint: c.evidenceFingerprint || '',
        source: c.source || null,
        waitingFor: c.waitingFor || null,
      };
      summary.observations.push(noiseObs);
      if (logger) logger.info(`suppressed WAITING noise-bucket=permission-prompt session=${c.sessionId}`);
      continue;
    }

    // ── 停止分类 ──
    // 宿主事实状态**不调用分类器**。
    //
    // 理由不是「分类器不准」，而是**它对这类候选在结构上不可能有效**：
    // classifyStop 需要 transcript 里的一个停止点，而 WAITING 来自 sessions/*.json，
    // 那些会话可能根本没有可读的 transcript 尾部。实测对一个真实 WAITING 候选调用它，
    // 100% 返回 kind=UNCLASSIFIABLE + classify=error。
    //
    // 调用的代价不是零：它每轮都去读 transcript 尾部，产出却是一行
    // 「找不到该会话的 transcript」写进观察日志，把真实信号淹掉。
    // 2026-10-31 实测观察日志 6 条里 5 条是这种噪音，唯一有信息量的 1 条
    // （ASKED_UNANSWERED）也不影响通知——因为宿主事实本来就跳过分类门。
    //
    // 分类能力保留：将来若重新引入基于 transcript 的推断状态，它立刻重新有用。
    const hostFact = HOST_FACT_STATES.includes(c.state);
    let obs = null;
    if (hostFact) {
      // 宿主事实**不走分类器**（它对这类候选结构上不可能有效，见上），
      // 但**观察日志仍然要写**——P0 的全部数据来源就是它。
      //
      // 2026-10-31 回归：跳过分类器之后 `obs` 恒为 null，而每处记录都是 `if (obs)`
      // 守卫，于是通知照发、观察日志一条不写。`observations.jsonl` 六小时没生成，
      // 我却在看 `--stats` 报 0 条并以为「还没有真实数据」。
      // 记录与分类是两件事，不能因为不分类就连记录一起丢掉。
      obs = {
        ts: new Date(nowMs).toISOString(),
        sessionId: c.sessionId,
        state: c.state,
        idleSec: Number.isFinite(c.idleSec) ? c.idleSec : null,
        // 宿主事实的分类结论就是它自己：不需要猜。
        kind: c.state,
        autoAnswerable: false,
        reason: c.reason || `host-fact:${c.state}`,
        confidence: null,
        notified: false,
        why: null,
        // 'host' 与 'ok' / 'error' 区分开：这三类行来自不同的判定路径，
        // --stats 能据此说清「分布跨了几个策略时期」。
        classify: 'host',
        fingerprint: c.evidenceFingerprint || '',
        // 来源与「在等什么」分开记：前者用于判断哪条管道的候选更准，
        // 后者用于回答「宿主到底说了什么」。两者都能从候选免费拿到，
        // 但缺了它们，事后回看分不出「jobs 报的 blocked」与「sessions 报的 waiting」。
        source: c.source || null,
        waitingFor: c.waitingFor || null,
      };
    }
    if (typeof classify === 'function' && !hostFact) {

      try {
        obs = classify(c);
      } catch (e) {
        // 分类回调自己炸了也不能中断派发：标成 error，退回按 state 通知
        if (logger) logger.error(`classify-failed session=${c.sessionId}: ${e.message}`);
        obs = { ts: new Date(nowMs).toISOString(), sessionId: c.sessionId, state: c.state, idleSec: Number.isFinite(c.idleSec) ? c.idleSec : null, kind: 'UNCLASSIFIABLE', autoAnswerable: false, reason: `分类异常：${e.message}`, confidence: null, notified: false, why: 'classify-error', classify: 'error' };
      }
      if (obs && typeof obs === 'object') {
        obs.fingerprint = c.evidenceFingerprint || '';
        // 观察日志必须能看出「当时停了多久」——即使注入的 classify 回调没带，
        // 也从候选补齐，否则 P1 没法回答「门槛该不该调」。
        if (!Number.isFinite(obs.idleSec) && Number.isFinite(c.idleSec)) obs.idleSec = c.idleSec;
        if (obs.classify !== 'error') {
          c.kind = obs.kind;
          c.autoAnswerable = obs.autoAnswerable;
        }
      } else {
        obs = null;
      }
    }

    const key = dedupeKey(c.sessionId, c.state, c.reason, c.evidenceFingerprint);
    const entry = state.notified[key];

    // 这条等待**此刻仍然被看到** → 刷新 lastSeenAt。
    //
    // 2026-11-09 修：以前只在条目创建时写一次 lastSeenAt，命中路径从不刷新
    // （实测 72/72 条 lastSeenAt === firstSeenAt）。而 `pruneNotified` 的 TTL 从
    // firstSeenAt 算 —— 于是一次持续超过 24 小时的等待会在第 25 小时被清掉，
    // 然后**同一个等待被重新通知一次**。TTL 的语义应该是「多久没再看到它」，
    // 不是「第一次看到它是多久以前」。
    if (entry) entry.lastSeenAt = new Date(nowMs).toISOString();

    // 边沿已经处理过 → 永不再发。
    // `delivery: 'failed'` 也算「处理过」：发送失败退回仅记录，**不重试**。
    // 若这里放行，下一轮会把同一条再试一次，就是 AC5 禁止的静默重试。
    if (entry && (entry.notifyCount > 0 || entry.delivery === 'failed')) {
      summary.already++;
      if (obs) summary.observations.push({ ...obs, notified: false, why: outcomeWhy(obs, 'already-notified') });
      continue;
    }

    // ── 宿主事实：跳过分类门与时间门 ──
    // WAITING / FAILED / BLOCKED 都来自宿主自己写下的状态，不是从 transcript 推的。
    // 对它们做「这次停止是不是问句」的分类毫无意义：
    //   实测 WAITING 候选被 classifyCandidate 判成 UNCLASSIFIABLE + classify:error
    //   （因为 sessions 里没有对应的停止点），随后撞上 5 分钟时间门被抑制——
    //   **一个刚发生 5 秒的真实等待，被当成「刚停下，再等等」压掉了。**
    // 这跟 jobs 的 failed/blocked 是同一类东西，本来就该走同一条路。
    const isHostFact = HOST_FACT_STATES.includes(c.state);

    // ── 分类门：不该通知的停止直接抑制 ──
    // kind 门先于去重表登记：被抑制的候选不占用一个 notified 条目，
    // 否则同一会话下次因为别的原因停下来时会被「已处理」挡住。
    if (!isHostFact && obs && obs.classify !== 'error' && !NOTIFY_KINDS.includes(obs.kind)) {
      summary.suppressed.push({ key, sessionId: c.sessionId, why: 'kind-not-notifiable', kind: obs.kind });
      summary.observations.push({ ...obs, notified: false });
      if (logger) logger.info(`suppressed ${c.state} kind=${obs.kind} session=${c.sessionId}`);
      continue;
    }

    // ── 时间门：UNCLASSIFIABLE 刚停下先不发 ──
    // 87.7% 的在线停止判为 UNCLASSIFIABLE。门槛只作用于这一个 kind。
    // 注意：实测候选的 idleSec 中位数 1052s，300s 门槛在真实数据上几乎从不触发 ——
    // 它挡的是理论边界，不是实际噪音。实际压制噪音的是 hb_gap 判据自带的下限。
    // 与 kind 门同样先于 state 登记：被时间门挡下的不占用 notified 条目，
    // 等 idleSec 涨过门槛时同一轮就能正常走后面的流程。
    if (!isHostFact && obs && obs.classify !== 'error' && tooRecentToNotify(obs.kind, c.idleSec ?? obs.idleSec, minIdle)) {
      const idle = c.idleSec ?? obs.idleSec;
      const candidateId = `${c.sessionId}|${c.state}|${c.reason}`;
      state.suppressionLog = state.suppressionLog || [];
      state.suppressionLog.push({ candidateId, at: new Date(nowMs).toISOString(), why: 'unclassifiable-too-recent', sessionId: c.sessionId, state: c.state, kind: obs.kind });
      // 只保留最近 500 条
      if (state.suppressionLog.length > 500) state.suppressionLog = state.suppressionLog.slice(-500);
      summary.suppressed.push({ key, sessionId: c.sessionId, why: 'unclassifiable-too-recent', kind: obs.kind, idleSec: idle });
      summary.observations.push({ ...obs, idleSec: idle, notified: false, why: 'unclassifiable-too-recent' });
      if (logger) logger.info(`suppressed ${c.state} kind=${obs.kind} idle=${idle}s<${minIdle}s session=${c.sessionId}`);
      continue;
    }

    if (!entry) {
      state.notified[key] = {
        sessionId: c.sessionId,
        state: c.state,
        reason: c.reason,
        kind: c.kind || null,
        firstSeenAt: new Date(nowMs).toISOString(),
        lastNotifiedAt: null,
        notifyCount: 0,
        ackAt: null,
        source: c.source,
        // 收件箱需要的上下文。`state.notified` 原本只是去重表，
        // 但它同时是**唯一持久化下来的「发现了什么」**——调度侧读它比自己重扫便宜且一致。
        project: c.project || null,
        needs: c.needs || null,
        suggestedReply: c.suggestedReply || null,
        idleSec: Number.isFinite(c.idleSec) ? c.idleSec : null,
        lastSeenAt: new Date(nowMs).toISOString(),
      };
    }
    const rec = state.notified[key];

    const gate = canNotify(state, c.sessionId, nowMs, c.state);
    if (!gate.ok) {
      rec.suppressedBy = gate.why;
      summary.suppressed.push({ key, sessionId: c.sessionId, why: gate.why });
      if (obs) summary.observations.push({ ...obs, notified: false, why: outcomeWhy(obs, `budget-${gate.why}`) });
      continue;
    }

    if (dryRun) {
      summary.sent.push({ key, sessionId: c.sessionId, dryRun: true, kind: c.kind || null });
      if (obs) summary.observations.push({ ...obs, notified: false, why: outcomeWhy(obs, 'dry-run') });
      continue;
    }

    try {
      await notifier({
        title: notifyTitle(c),
        body: describe(c),
        tag: rec.state.toLowerCase(),
      });
      rec.notifyCount = 1; // 边沿触发：计到 1 就够了，再涨没有意义
      rec.lastNotifiedAt = new Date(nowMs).toISOString();
      rec.kind = c.kind || null;
      delete rec.suppressedBy;
      rec.delivery = 'submitted';
      recordSent(state, c.sessionId, nowMs, c.state);
      summary.sent.push({ key, sessionId: c.sessionId, kind: c.kind || null });
      if (obs) summary.observations.push({ ...obs, notified: true, why: null });
      if (logger) logger.info(`notified ${c.state} ${c.project || ''} kind=${c.kind || '-'} key=${key} session=${c.sessionId}`);
    } catch (e) {
      // 不吞：日志 ERROR + 汇总里可见 + 标成已处理（不重试）
      rec.delivery = 'failed';
      rec.lastError = e.message;
      summary.failed.push({ key, sessionId: c.sessionId, error: e.message });
      summary.errors.push(e);
      if (obs) summary.observations.push({ ...obs, notified: false, why: outcomeWhy(obs, `notify-failed: ${e.message}`) });
      if (logger) logger.error(`notify-failed key=${key} session=${c.sessionId}: ${e.message}`);
    }
  }

  if (observations && typeof observations.append === 'function' && summary.observations.length) {
    try {
      observations.append(summary.observations);
    } catch (e) {
      // 观察日志写失败必须可见：它不阻断通知，但会毁掉 P1 的数据来源
      if (logger) logger.warn(`observation-write-failed: ${e.message}`);
      summary.errors.push(e);
    }
  }
  return summary;
}

// ── 一次轮询 ──────────────────────────────────────────────────────────

/** 已经写进日志的 job 旁注（过期 / 定不了时）。进程级去重：
 *  L-fast 是 15 秒一层，20 个旧 job 每轮各写一行会把 1 MiB 的日志在半分钟内转掉。
 *  键里带事件时刻，所以同一个 job 真的重新阻塞时还会再记一次。 */
const jobsReported = new Set();

/**
 * 跑一次「到期的层」。返回本次汇总，可被测试直接断言。
 *
 * 顺序上先 L-fast 再 L-mid 再 L-full：便宜的层先跑，贵的层只在到期时才付钱。
 */
export async function runTick({
  dir,
  claudeDir = null,
  nowMs = Date.now(),
  notifier = null,
  logger = null,
  env = process.env,
  dryRun = false,
  forceFull = false,
  scan = runScan,
  classify = null,
  observations = null,
  liveness = null,
} = {}) {
  const stateDir = dir || defaultStateDir(env);
  const log = logger || createLogger(stateDir);
  const root = claudeRoot(env, claudeDir);

  // 完整性检查必须在 mkdirSync 之前：一旦建了目录，「丢了」和「首次运行」就分不出来了。
  // 归属检查：同一台机器上两份克隆会静默共用同一个 state.json。
  // **单例守卫不在这里** —— 它在 `startWatch` 的最前面，见那边的注释（DF-101）。
  // 放在这里的第一个版本是错的：`runTick` 每 15 秒跑一次，于是一个该被拒绝的
  // 实例会先建好自己的判活端点、再每轮被拒一次、永不退出（实测 exit=124）。
  // 不改变路径（那会让「换目录就丢数据」），只让冲突可见。
  // `liveness`（DF-092）：常驻进程的判活端点，`startWatch` 起好后一路传进来。
  const claim = claimOwnership(stateDir, ROOT_DIR, { nowMs, liveness });
  if (claim.conflict) {
    const prevRepo = claim.previous && claim.previous.repo;
    const msg = `state-shared: 数据目录 ${stateDir} 已被另一个仓库使用（${prevRepo}）。` +
      '两份克隆共用同一个 state.json 会互相覆盖、发重复通知。';
    if (log) log.error(msg);
    if (log) log.warn('state-shared: 想隔离的话，给其中一份设 OVERWATCH_STATE_DIR 指向不同目录。');
  }

  const integrity = checkStateIntegrity(stateDir, { nowMs });
  const dirExisted = existsSync(stateDir);
  mkdirSync(stateDir, { recursive: true });

  if (integrity.lost) {
    // 大声告警：这是唯一一次能告诉用户「你的历史没了」的时机。
    // 不退出——监控坏了的第一反应不该是「干脆不监控」。
    const msg = `state-lost: 见证文件显示 ${integrity.previousSaves} 次保存（最后 ${integrity.lastSavedAt}），` +
      `但 state.json 和整个状态目录都不在了。历史已丢失，从空状态继续。`;
    if (log) log.error(msg);
    if (log && typeof log.warn === 'function') {
      log.warn('state-lost: 日志与 observations.jsonl 很可能同时在同一次删除中丢失。' +
        '本次运行会重建目录，但不会重建证据。见 tasks/dev-findings.md DF-020。');
    }
    // dry-run 的契约是「只算不发」，对告警同样成立——否则试跑会真的弹窗。
    // 日志里仍然记录，试跑的人看得到。
    if (!dryRun) {
      try {
        const n = notifier || (async () => {});
        await n({
          title: '⚠ Overwatch 状态丢失',
          body: `上次保存于 ${integrity.lastSavedAt || '未知'}，目录现已为空。已从空状态继续运行。`,
          urgency: 'high',
          tag: 'state-lost',
        });
      } catch { /* 通知不通不能拖垮启动，日志里已经写了 */ }
    }
  } else if (integrity.firstRun && !dirExisted) {
    if (log) log.info('首次运行：状态目录不存在且无见证文件，正常初始化');
  }

  const projectsRoot = join(root, 'projects');
  // 默认就接上分类：P0 的核心产物是观察日志，忘了传参就整段产出归零。
  // 传 `classify: () => null` 可显式关掉（测试夹具用）。
  const doClassify = classify === null
    ? ((c) => classifyCandidate(c, { projectsRoot, nowMs, logger: log }))
    : classify;
  const obsLog = observations === null ? createObservationLog(stateDir) : observations;

  const { state, corrupt } = loadState(stateDir, { logger: log, nowMs });
  const summary = { ran: [], sent: [], suppressed: [], failed: [], already: 0, corrupt, timings: {} };

  // 为什么这条特别要紧：DF-092 把判活**全部**押在 `proc.json` 上
  // （`proc-liveness.mjs` 文件头：nonce/endpoint 是唯一入口）。它写不出来时，
  // `--health` 会拿**一份过期或缺失的见证**做判定 —— 那正是 DF-028 当年要消灭的形态：
  // 判据说得头头是道，而它依据的事实根本不存在。
  //
  // 处置分两级（与 `state-lost` 同一套原则：监控坏了的第一反应不该是「干脆不监控」）：
  //   · **记 ERROR + 进 `summary.errors`** —— 让它在日志与 tick 汇总里可见；
  //   · **不打断这一轮** —— 见证是判活的依据，不是这一轮要不要发通知的依据。
  //
  // **注意位置**：这里在 `const summary = {...}` 之后。第一版放早了 78 行，
  // 一跑就是 `ReferenceError: Cannot access 'summary' before initialization` ——
  // 探针当场抓到，也正是这条改动要证明的事（不会被静默吞掉）。
  //
  // **读侧（DF-107 后半）**：`--health` 是另一个进程，看不到这里的日志与 summary。
  // 写侧只做到「不静默」还不够 —— 判活的依据写不出来时，健康判据必须能说出来，
  // 否则它仍然拿旧见证报「没有在工作」。所以同一条消息也要落进 `state.lastTickErrors`
  // （tick 末尾随 state.json 保存）。它是**覆盖写**：下一轮成功时被清空，
  // 于是它描述的是现状，不是历史。
  const tickErrors = [];
  if (claim.proc && claim.proc.ok === false) {
    const why = claim.proc.error || '未知原因';
    const msg = `proc-witness-write-failed: 判活见证写不进 ${claim.proc.path}`
      + `（${why}）—— 这次没能留下 nonce/endpoint，--health 会拿**旧见证**判活，`
      + '那是「判得准但依据已过期」的形态。常见原因：文件被占用（EPERM/EBUSY）、'
      + '杀软扫描窗口、或该路径被建成了目录（EISDIR）。';
    if (log) log.error(msg);
    summary.errors = [...(summary.errors || []), new Error(msg)];
    tickErrors.push({ kind: 'proc-witness-write-failed', at: new Date(nowMs).toISOString(), msg });
  }
  if (claim.ownerWriteError) {
    const msg = `owner-json-write-failed: ${claim.ownerWriteError}`
      + ' —— owner.json 是「这个目录现在归哪个进程」的元数据，写不进去时那一层信息就消失了。';
    if (log && typeof log.warn === 'function') log.warn(msg);
    tickErrors.push({ kind: 'owner-json-write-failed', at: new Date(nowMs).toISOString(), msg });
  }
  // 每轮覆盖写；没有事故时是空数组（清掉上一轮的留痕）。
  state.lastTickErrors = tickErrors;


  // 「这一轮**正在跑**」的显式标记（DF-102）。
  //
  // 为什么需要它：`lastJobsScanAt` 只在这轮**结束时**才推进，而一轮可能要
  // 200 秒（本机实测：首轮扫全量语料 20:55:42 → 20:59:02）。这段时间里
  // `--health` 看到的是「心跳 2 分钟没动，上限 45 秒」→ 报 `stuck`，
  // 而进程其实正好好地在干活。锐评 2026-11-24 把这列为「最该重做的一条」：
  // 判据采到了真事实（心跳确实旧），结论那一步没有重新想一遍。
  //
  // 用**显式的「跑起来了」**而不是「把上限调大」：
  // 后者会把真的卡死一起放过（一个卡死 3 小时的进程同样满足「没超过大上限」）。
  //
  // 写在 tick **开头**，而不是每层开始时：它要回答的是「这个进程现在有没有在
  // 推进一轮」，粒度到轮就够。`doneAt` 不写在这里 —— 写在这里就成了心跳，
  // 而心跳的语义已经由 `lastJobsScanAt` 承担，两处写同一件事必然漂移。
  if (!dryRun) {
    try {
      saveState(stateDir, { ...state, tickStartedAt: new Date(nowMs).toISOString() });
    } catch { /* 标记写不了不该打死一轮真正的工作 */ }
  }

  const notify = notifier || (async () => { throw new Error('未注入 notifier'); });
  const due = (iso, interval) => {
    if (!iso) return true;
    const t = Date.parse(iso);
    return !Number.isFinite(t) || nowMs - t >= interval;
  };

  let candidates = [];
  let eligible = [];

  // ── L-fast ──
  // 两个来源一起跑：jobs 抓「过去失败过」，sessions 抓「此刻在等你」。
  // 后者才是高频且可行动的信号，但少了前者就看不见后台作业的失败。
  if (due(state.lastJobsScanAt, JOBS_INTERVAL) || forceFull) {
    const jobs = probeJobs(join(root, 'jobs'), { nowMs });
    summary.ran.push('jobs');
    summary.timings.jobsMs = Math.round(jobs.elapsedMs);
    candidates = candidates.concat(jobs.found);
    summary.jobsExpired = jobs.expired.length;
    summary.jobsUndated = jobs.undated.length;
    // 过期与「定不了时」都必须留痕，否则「为什么这条从来没通知过」查不出来。
    // **但每个 job 只记一次**：L-fast 是 15 秒一层，20 个旧 job 每轮各写一行
    // 会把 1 MiB 的日志在半分钟内转掉，把真正的证据冲走（DF-021 那类事故）。
    const say = (key, line) => {
      if (jobsReported.has(key)) return;
      jobsReported.add(key);
      log.info(line);
    };
    for (const e of jobs.expired) {
      say(`expired|${e.jobId}|${e.atMs}`, `blocked-expired: ${e.jobId} age=${(e.ageMs / DAY).toFixed(1)}d source=${e.source}`);
    }
    for (const u of jobs.undated) {
      say(`undated|${u.jobId}|${u.state}|${u.why}`, `blocked-undated: ${u.jobId} state=${u.state} why=${u.why}（fail-closed，不通知）`);
    }
    try {
      const waiting = probeWaiting(join(root, 'sessions'), { nowMs, projectsRoot });
      summary.ran.push('waiting');
      summary.timings.waitingMs = Math.round(waiting.elapsedMs);
      candidates = candidates.concat(waiting.found);
    } catch (e) {
      // sessions 目录读不了不该拖垮整轮：jobs 的结果仍然有效
      if (log) log.warn(`waiting-probe-failed: ${e.message}`);
    }
    state.lastJobsScanAt = new Date(nowMs).toISOString();
  }

  // ── L-mid ──
  if (due(state.lastProbeAt, PROBE_INTERVAL) || forceFull) {
    const probe = probeMtime(join(root, 'projects'));
    summary.ran.push('probe');
    summary.timings.probeMs = Math.round(probe.elapsedMs);
    const firstProbe = !state.probe;
    const changed = diffProbe(state.probe, probe);
    state.probe = foldProbe(state.probe, probe);
    state.lastProbeAt = new Date(nowMs).toISOString();
    summary.changedProjects = changed;

    // 全量也到期时，增量就是纯浪费——全量本来就把所有项目扫一遍。
    // 首次运行（没有探针基线）尤其明显：21 个项目全被判为「变化」，
    // 跑 5 次增量再跑全量，白烧约 10 秒。首轮只建立基线，不扫。
    // 全量只在 --full 时跑（见下方 L-full 注释），所以「全量同轮到期就跳过增量」
    // 这个优化已经没有意义了——跳过增量的唯一结果是什么都没扫。
    // 首次建立基线仍然跳过（没有基线谈不上「变化」），其余情况一律扫变化的项目。
    if (firstProbe) {
      log.info(`probe 基线已建立：${probe.projects.length} 个项目（首轮只建基线，不扫描）`);
    } else if (forceFull) {
      log.info(`probe changed=${changed.length} 但本轮 --full，跳过增量`);
      log.info(`probe changed=${changed.length} 但全量同轮到期，跳过增量`);
    } else {
      // 只对变化的项目跑增量：约 1.5–2s，不是 20s
      for (const project of changed.slice(0, 5)) {
        try {
          const r = await scan({ project, days: 3, nowMs });
          candidates = candidates.concat(candidatesFromScan(r.sessions, { nowMs, projectsRoot }));
          summary.timings.incrementalMs = Math.round(r.elapsedMs);
          summary.ran.push(`scan:${project}`);
        } catch (e) {
          summary.errors = [...(summary.errors || []), e];
          log.error(`scan-failed project=${project}: ${e.message}`);
        }
      }
    }
    // asked 层：找出「AI 问了、没人答」的会话。**和宿主无关**，所以宿主不报的也能抓到。
    //
    // 成本实测：全量扫描 18.9 秒（171 个 transcript）。**绝不能放进 L-fast**（60 秒一次）。
    // 放在这一层（5 分钟一次），并且只在项目 mtime 真的变了、或从没扫过时才跑。
    // probeMtime 只要 60ms 而且已经算好了 changed，直接复用——没有变化时这一层成本为 0。
    const askedDue = forceFull || changed.length > 0 || !state.lastAskedScanAt;
    if (askedDue && !firstProbe) {
      try {
        const t0 = process.hrtime.bigint();
        // **在子进程里跑，不在事件循环里跑（DF-097）。**
        //
        // 实测：`scanAll()` 在本机 1.3 GB 语料上要 **70–72 秒**，而它是**同步的** ——
        // 一跑就把守护进程的事件循环整个占住 70 秒以上。后果不是「慢」，是
        // **判活端点答不出 beat**：`--health` 在这段时间里连得上、读不到帧，
        // 于是报 `unresponsive`（「进程卡住了，先看日志」）—— 而那正是本任务要修的
        // DF-028 那一类假告警，只是换了个原因。
        //
        // 实测证据（真守护进程、90 秒 tick 间隔）：日志里 tick 间隔出现
        // **103000ms / 97000ms** 两处（正常 15000ms），而同期 `--health` 恰好
        // 报 `3000ms 内没有读出 beat`。
        //
        // 为什么不在进程内改成异步：`readRecords` 读 1.3 GB 全是同步 IO 与同步 JSON
        // 解析，拆成异步要把整条链路重写，而这条链路的成本本来就不该由守护进程付。
        // 放进子进程还顺带把「它慢」与「守护进程活不活」彻底解耦：
        // 子进程慢，端点照样应答。
        //
        // `scanAll` 的判据**一个字没动** —— 这里换的只是它在哪里执行。
        const asked = await runAskedScanInChild({ root, nowMs, minHours: ASKED_MIN_HOURS });
        summary.ran.push('asked');
        summary.timings.askedMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
        if (asked && asked.__failed) {
          // 子进程失败不等于「没有人在问」—— 必须进 errors，不许当成空结果。
          summary.errors = [...(summary.errors || []), new Error(asked.__failed)];
          log.error(`asked-scan-failed: ${asked.__failed}`);
        } else if (asked) {
          const ac = askedCandidates(asked, { nowMs });
          candidates = candidates.concat(ac);
          summary.askedFound = ac.length;
          state.lastAskedScanAt = new Date(nowMs).toISOString();
        }
      } catch (e) {
        summary.errors = [...(summary.errors || []), e];
        log.error(`asked-scan-failed: ${e.message}`);
      }
    }
  }

  // ── L-full ──
  //
  // **2026-10-31 停用。** 它原本每 30 分钟全量扫一次，理由是「补增量漏掉的盲区」。
  // 但 `candidatesFromScan` 只认 `NOTIFY_STATES`，而那三个状态（WAITING / FAILED /
  // BLOCKED）**全部来自宿主文件**，L-fast 每分钟已经完整读过一遍
  // （`probeJobs` 读 jobs/，`probeWaiting` 读 sessions/）。
  //
  // 于是 L-full 的产出恒为空集：实测连续三次 `full=28159ms / 21543ms / 19106ms`，
  // 每次 `candidates=0`。**一天烧约 25 分钟 CPU，换零个候选。**
  //
  // 留着它只有一个理由：为「将来某个基于 transcript 的推断状态」做准备。
  // 那种状态下它会重新有用，但那时应该连同判据一起加回来——而不是现在空转。
  //
  // `--full` 仍然可用：手动排查问题时要看到全量输出，那是调试工具，不是常驻开销。
  if (forceFull) {
    try {
      const r = await scan({ project: null, days: 3, nowMs });
      candidates = candidates.concat(candidatesFromScan(r.sessions, { nowMs, projectsRoot }));
      summary.timings.fullMs = Math.round(r.elapsedMs);
      summary.ran.push('full');
      state.lastFullScanAt = new Date(nowMs).toISOString();
    } catch (e) {
      summary.errors = [...(summary.errors || []), e];
      log.error(`full-scan-failed: ${e.message}`);
    }
  }

  // 去重：同一 session 同一时刻可能被两层各报一次，按 key 收敛
  const seen = new Set();
  for (const c of candidates) {
    const k = dedupeKey(c.sessionId, c.state, c.reason, c.evidenceFingerprint);
    if (seen.has(k)) continue;
    seen.add(k);
    eligible.push(c);
  }

  // 跨 state 的会话级收敛（`DF-024`）。判据在 `convergeBySession()` 里，
  // 抽成纯函数是为了能被直接测 —— 内联在这里的话，测它得先构造整条 runTick 链路。
  const conv = convergeBySession(eligible);
  if (conv.dropped.length && log) {
    for (const d of conv.dropped) {
      log.info(`suppressed ${d.state} cross-state-duplicate session=${d.sessionId} (reason=${d.reason})`);
    }
  }
  eligible.length = 0;
  eligible.push(...conv.kept);

  const dispatched = await dispatchCandidates(eligible, {
    state, logger: log, notifier: notify, nowMs, dryRun,
    classify: doClassify, observations: obsLog, env,
  });
  summary.sent = dispatched.sent;
  summary.suppressed = dispatched.suppressed;
  summary.failed = dispatched.failed;
  summary.already = dispatched.already;
  summary.observed = dispatched.observations.length;
  summary.byKind = {};
  for (const o of dispatched.observations) {
    const k = o.kind || 'UNKNOWN';
    summary.byKind[k] = (summary.byKind[k] || 0) + 1;
  }
  if (dispatched.errors.length) summary.errors = [...(summary.errors || []), ...dispatched.errors];

  // dry-run 不落盘：它绕过了发送，但**仍会走 saveState**，
  // 于是和真身抢同一个 state.json，rename 报 EPERM 把整个 tick 打挂。
  // 2026-10-31 实测：一个 --dry-run 实例跑了 6 小时，真身三次 tick-failed。
  if (!dryRun) {
    // **清掉 tick 标记**（DF-106）。`state` 是 `loadState` 读出来的对象，
    // 它带着上一轮 tick 开头写下的 `tickStartedAt`；而这次 saveState 会把
    // 整个对象写回去。不清的话，这个字段永远停在「最近的某次 tick 开始」，
    // 而成功的 tick 本该让它消失 —— 一个表达「正在跑」的标记在跑完之后仍然存在，
    // 那它就是一句永久的谎话。
    delete state.tickStartedAt;

    // 抑制记录回访（DF-018）：检查是否有过 5 分钟以上且未回访的抑制记录
    // 回访时重新探测该会话的当前状态
    const TOO_RECENT_MS = unclassifiableMinIdleSec(env) * 1000;
    if (state.suppressionLog && state.suppressionLog.length) {
      // **探测提到循环外，算一次复用（DF-125 顺带；F6）。**
      // 回访循环对每条到期记录各调一次 probeWaiting 的旧写法，单次 O(到期条数 × 会话文件数)：
      // 500 条到期 × 33 个会话文件实测 3717ms/tick。而同一 tick 内 root / nowMs /
      // projectsRoot 都是常量，探测结果在这一轮里必然相同 —— 逐条重算不产生任何新信息。
      // **惰性**：只有真的遇到第一条到期记录才探测，所以「全部已回访 / 全部未到门槛」
      // 的轮次仍然零探测，与旧实现的成本行为一致。探测失败时全部按 PROBE_FAILED 记，
      // 与旧实现逐条 catch 的结论一致。
      let waitingProbe = null;
      let waitingProbeComputed = false;
      let waitingProbeError = false;
      for (const entry of state.suppressionLog) {
        // 防御纵深（DF-125）：loadState 已把非对象元素过滤掉，但旧数组可能来自
        // 不经过 loadState 的直传路径（测试注入、未来调用方）。一个 null 条目
        // 不该让整轮 tick 死在 `entry.revisit` 上。
        if (!entry || typeof entry !== 'object') continue;
        if (entry.revisit) continue; // 已回访
        const entryAt = Date.parse(entry.at);
        if (!Number.isFinite(entryAt)) continue;
        if (nowMs - entryAt < TOO_RECENT_MS) continue; // 还没过 5 分钟

        // 回访：重新探测该会话。取数路径与正常等待探针同一条 ——
        // `root` / `projectsRoot` 在 runTick 顶部已算好；上一版拼的是
        // `defaultStateDir(env).replace('Overwatch','projects')`，而状态目录与
        // Claude 配置目录根本不是同一个根，那个路径永远不存在，probeWaiting
        // 直接返回空 → 每条回访都会被记成「不再等待」（假的正确率）。
        if (!waitingProbeComputed) {
          waitingProbeComputed = true;
          try {
            waitingProbe = probeWaiting(join(root, 'sessions'), { nowMs, projectsRoot });
          } catch {
            waitingProbeError = true;
          }
        }
        try {
          if (waitingProbeError) throw new Error('probeWaiting failed');
          const sess = waitingProbe.found.find(f => f.sessionId === entry.sessionId);
          const stillWaiting = !!sess && sess.state === 'WAITING';
          entry.revisit = { at: new Date(nowMs).toISOString(), stillWaiting, state: sess?.state || 'UNKNOWN' };
        } catch {
          entry.revisit = { at: new Date(nowMs).toISOString(), stillWaiting: false, state: 'PROBE_FAILED' };
        }
      }
      // 清理过旧的记录（保留最近 500 条）
      if (state.suppressionLog.length > 500) state.suppressionLog = state.suppressionLog.slice(-500);
    }

    saveState(stateDir, state);
    // 见证文件**每次保存后**更新，而不是只在启动时写。
    // 只在启动时写的话，一个跑了一周的进程会把 lastSavedAt 停在一周前，
    // 丢失告警就会报出错误的时间——而时间是这条告警唯一有用的部分。
    writeWitness(stateDir, { nowMs });
  }

  const parts = [];
  for (const layer of summary.ran) parts.push(layer);
  if (summary.timings.jobsMs != null) parts.push(`jobs=${summary.timings.jobsMs}ms`);
  if (summary.timings.probeMs != null) parts.push(`probe=${summary.timings.probeMs}ms`);
  if (summary.timings.askedMs != null) parts.push(`asked=${summary.timings.askedMs}ms`);
  if (summary.timings.fullMs != null) parts.push(`full=${summary.timings.fullMs}ms`);
  parts.push(`candidates=${eligible.length}`);
  parts.push(`sent=${summary.sent.length}`);
  parts.push(`suppressed=${summary.suppressed.length}`);
  parts.push(`already=${summary.already}`);
  if (summary.observed) {
    const kinds = Object.entries(summary.byKind || {}).map(([k, n]) => `${k}:${n}`).join(',');
    parts.push(`observed=${summary.observed}${kinds ? `(${kinds})` : ''}`);
  }
  if (summary.failed.length) parts.push(`failed=${summary.failed.length}`);
  log.info(`tick ${parts.join(' ')}`);

  return summary;
}

// ── 常驻循环 ──────────────────────────────────────────────────────────

/**
 * 常驻：每 TICK 检查一次「哪些层到期」。默认 15 秒醒一次——
 * 醒来只做一次 Date.now() 比较，不碰文件系统。
 */
export async function startWatch({
  dir = null,
  claudeDir = null,
  notifier = null,
  logger = null,
  env = process.env,
  tickMs = 15_000,
  signal = null,
  dryRun = false,
} = {}) {
  const stateDir = dir || defaultStateDir(env);
  // 非数字 tickMs 会让 setTimeout 立刻循环、把 CPU 打满。
  // check-structure 的 import 门会拿 (undefined) 调本函数，所以必须挡住。
  const interval = Number.isFinite(tickMs) && tickMs >= 1000 ? tickMs : 15_000;
  const log = logger || createLogger(stateDir, { mirror: (l) => process.stdout.write(l + '\n') });
  log.info(`watch 启动 dir=${stateDir} tick=${interval}ms`);

  // **单例守卫必须在最前面** —— 在建判活端点之前、在第一轮 tick 之前（DF-101）。
  //
  // 这个位置是被实测逼出来的：第一版把它放进 `runTick`，于是第二个实例
  // ① 先把自己的判活端点建好（日志里出现「liveness 端点已就绪」），
  // ② 然后每 15 秒被拒一次、**永不退出**（实测 `timeout 40` 杀掉了它，exit=124）。
  // 两条都不对：一个明确该拒绝的进程不该先注册任何东西，更不该留在原地重试。
  //
  // 也不能放进 `runTick` 的另一个理由：`--once` 走的是 `runTick`，而一次性运行
  // 本来就该允许并存（它跑完就退，不留监听）。
  if (!dryRun) {
    const guard = await checkSingleton(stateDir, { nowMs: Date.now() });
    if (guard.guarded) {
      const msg = `already-running: ${guard.reason}。`
        + '同一个状态目录只能有一个守护进程 —— 多份同时跑会互相覆盖 proc.json / '
        + 'owner.json 并吞掉对方的通知记录（DF-101）。'
        + '本进程不启动。要查它：`node scripts/watch.mjs --health`；'
        + '要换掉它：先 `node scripts/install-watcher.mjs uninstall` 再 install。';
      if (log) log.error(msg);
      return { refused: 'already-running', reason: msg, holder: guard.holder, verdict: guard.verdict };
    }
    if (guard.verdict && guard.verdict !== 'gone' && guard.verdict !== 'reused') {
      // 判不了 ≠ 可以启动，也 ≠ 不许启动。这里**放行但留痕**，理由见 checkSingleton 的注释。
      if (log && typeof log.warn === 'function') log.warn(`singleton-check: ${guard.reason}`);
    }
  }

  // 全局错误兜底（DF-054）：捕获未处理异常，写入 state.lastCrash 并尝试桌面通知。
  // 不在主进程里重启（避免崩溃循环 DF-106），而是退出进程，由外部单例守卫与 VBS 启动器负责重启。
  //
  // 2026-12-12 修正：上一版两个监听器各内联了一段拼装逻辑，但 `state` 在
  // `startWatch` 作用域里根本不存在 —— ReferenceError 被监听器自己的 catch 吞掉，
  // 「记录现场」与「通知」从未执行过。现在：
  //   · 崩溃时从磁盘**重读** state（崩溃发生在 tick 中途时，进程内没有一份
  //     可靠的当前 state；磁盘上的就是最近一次保存的现场）；
  //   · 记录形状抽进 `recordCrash()`，监听器只剩「重读 → 记录 → 通知 → 写盘 → 退出」。
  if (!dryRun) {
    const handleFatal = async (err, label) => {
      try {
        const { state } = loadState(stateDir, { logger: null });
        const crash = recordCrash(state, err);
        if (log) log.error(`${label}: ${crash.message}\n${crash.stack}`);
        // 尝试桌面通知
        try {
          const n = notifier || (async () => {});
          await n({
            title: 'UntilDone 守护进程崩溃',
            body: '守护进程已意外退出，已尝试记录现场。',
            tag: 'watch-crash',
          });
        } catch { /* 通知失败不打断 */ }
        // 写入 state.json
        await saveState(stateDir, state);
      } catch { /* 不抛 */ }
      process.exit(1);
    };
    process.on('uncaughtException', (err) => { handleFatal(err, 'uncaughtException'); });
    process.on('unhandledRejection', (reason) => { handleFatal(reason, 'unhandledRejection'); });
  }

  // **判活端点必须在第一轮 tick 之前建好**（DF-092）。
  //
  // 顺序很重要：`runTick` 会把 nonce / endpoint 写进 proc.json，而 `--health` 读的是
  // proc.json。先起监听、再写见证，中间那段时间里 proc.json 描述的是一个"还没在听"的
  // 端点 —— 那一段只会持续几毫秒，且此时 `--health` 会看到「连得上但没 beat」，
  // 判 `unresponsive` 而不是误判「健康」。反过来（先写见证后起监听）在崩溃窗口里
  // 会留下一个**永远**连不上的端点，那才是更坏的方向。
  const nonce = makeNonce();
  let liveness = null;
  try {
    liveness = await startLivenessServer({
      endpoint: livenessEndpoint({ nonce, stateDir, platform: process.platform }),
      nonce, pid: process.pid, startedAt: processStartedAt(), logger: log,
    });
  } catch (e) {
    // 起不来不是致命错误（判活端点起不来不该杀死守护进程），
    // 但必须留痕：`--health` 会因为「没有判活端点」而说「判不了」。
    log.error(`liveness-start-failed: ${(e && e.message) || e} —— --health 会报「判不了进程死活」，这是如实降级`);
    liveness = { ok: false, nonce: null, endpoint: null, error: String((e && e.message) || e) };
  }
  if (liveness.ok) log.info(`liveness 端点已就绪 ${liveness.endpoint}`);

  let stop = false;
  const stopper = () => { stop = true; };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', stopper, { once: true });
  }

  try {
    while (!stop) {
      try {
        await runTick({ dir: stateDir, claudeDir, notifier, logger: log, env, dryRun, liveness });
      } catch (e) {
        // 单轮失败不该杀死守护进程，但必须留 ERROR
        log.error(`tick-failed: ${e.message}`);
      }
      if (stop) break;
      await new Promise((r) => setTimeout(r, interval));
    }
  } finally {
    // **退出时必须关端点**。POSIX 的 socket 文件不会随进程消失（Windows 管道会），
    // 残留文件会让 `probeLiveness` 连上但读不到 beat，把「已经退出」误报成
    // 「unresponsive」（进程卡住）—— 那会把处置从「重启」误导成「先看日志」。
    if (liveness && typeof liveness.close === 'function') {
      try { await liveness.close(); } catch { /* 退出路径不抛 */ }
    }
  }
  log.info('watch 退出');
  return { ok: true };
}

/** 通知可追溯率：生产环境中唯一能独立判定真伪的指标。
 *
 *  问题：一条通知说「会话 X 失败了 / 在等你」，它凭什么？如果答不出「宿主在哪写了这个事实」，
 *  这条通知就是凭空发明的。
 *
 *  阈值（写于测量之前，见 docs/research/2026-10-31-first-production-metric.md）：
 *  **可追溯率必须 = 100%**，任何一条追不到宿主事实即 FAIL。不设百分比宽容——
 *  一条误报的代价是用户开始忽略所有通知，是断崖式的。
 *
 *  实测历史：旧架构（hb_gap 推断）下 **0/5**，全部不可追溯，结构性必然。
 *
 *  ⚠ 2026-10-31 修正：第一版只查 jobs 的 state.json，于是 **WAITING 通知必然被判不可追溯**——
 *  而 WAITING 是宿主写在 `sessions/*.json` 里的，本来就是真的。
 *  端到端演练第一次就暴露了：`notified WAITING` 之后 `--trace` 报 0/2。
 *  指标查错了数据源，不是通知发错了。现在按 state 分派到对应的宿主文件：
 *    FAILED / BLOCKED → jobs 的 state.json
 *    WAITING          → sessions 的 status === waiting
 *
 *  返回 null 表示「无通知可判定」，不等于通过。 */
export function traceability(dir, jobs, liveSessions = null) {
  const target = asPath(dir);
  if (!target) return null;
  // 必须把归档日志一起读：watch.log 每 1 MiB 轮转（约两天），
  // 只读当前文件的话，**两天前的通知会从分母里消失**，
  // 指标会随日志轮转「自己变好」——那是这轮修持久化时才意识到的问题。
  let raw;
  try {
    const names = readdirSync(target);
    const archives = names.filter((n) => /^watch\..+\.log$/.test(n)).sort();
    raw = [...archives, 'watch.log']
      .map((n) => { try { return readFileSync(join(target, n), 'utf8'); } catch { return ''; } })
      .join('\n');
  } catch { return null; }
  if (!raw) return null;

  const notified = [];
  for (const line of raw.split('\n')) {
    // 与 logger.info(`notified ...`) 的格式严格对应；变了就得改这里
    const m = line.match(/^(\S+) \[INFO\] notified (\w+) \S* ?(?:kind=\S+ )?key=(\w+) session=(\S+)$/);
    if (m) notified.push({ ts: m[1], state: m[2], key: m[3], sessionId: m[4] });
  }
  if (!notified.length) return { total: 0, traced: 0, ratio: null, failures: [] };

  const bySession = new Map();
  for (const j of jobs || []) {
    if (j && j.sessionId) bySession.set(String(j.sessionId), j);
  }
  const liveBySession = new Map();
  for (const s of liveSessions || []) {
    if (s && s.sessionId) liveBySession.set(String(s.sessionId), s);
  }

  const failures = [];
  let unverifiable = 0;
  for (const n of notified) {
    if (n.state === 'WAITING') {
      // WAITING 是**瞬时**事实：会话文件里的 status 会被下一次状态变更覆盖，
      // 会话结束时文件被删。事后去查「它现在还 waiting 吗」，答案几乎必然是「不」。
      // 这不是通知发错了，是**这个状态在事后不可验证**。
      //
      // 所以 WAITING 不参与「可追溯率」的分子分母，单独计数并要求为 0 的失败：
      //   - 若还能查到该会话、且它变成 busy/idle → 正常（用户已经回话了）
      //   - 若查不到这个会话 → 也可能是正常（会话结束）
      // 两种情况都无法证明当初那条通知是假的。诚实的做法是**承认测不了**。
      unverifiable++;
      continue;
    }
    const j = bySession.get(n.sessionId);
    const hostState = j ? j.state : null;
    const ok = Boolean(j) && (j.state === 'failed' || j.state === 'blocked');
    if (!ok) failures.push({ ...n, hostState });
  }
  // 分母只算**事后可验证**的那部分；一条都没有时返回 null（无样本 ≠ 通过）
  const verifiable = notified.length - unverifiable;
  return {
    total: notified.length,
    verifiable,
    unverifiable,
    traced: verifiable - failures.length,
    ratio: verifiable === 0 ? null : (verifiable - failures.length) / verifiable,
    failures,
  };
}

/** 读宿主 job 文件，供 traceability 使用。 */
export function readJobStates(claudeDir) {
  const root = join(String(claudeDir || join(homedir(), '.claude')), 'jobs');
  const out = [];
  let dirs;
  try { dirs = readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    let raw;
    try { raw = readFileSync(join(root, d, 'state.json'), 'utf8'); } catch { continue; }
    let j;
    try { j = JSON.parse(raw); } catch { continue; }
    out.push({
      sessionId: j.sessionId || d,
      state: j.state || null,
      needs: typeof j.needs === 'string' ? j.needs : null,
      suggestedReply: typeof j.suggestedReply === 'string' ? j.suggestedReply : null,
    });
  }
  return out;
}

/** 调度侧读取监控侧：把 `state.notified` 转成「谁在等我」的清单。
 *
 *  DF-015：两半一直没接上。`watch.mjs` 后台发现了 WAITING/BLOCKED，发个通知就完了；
 *  `.claude/agents/*` 与 SKILL.md 对 `watch.mjs` 零引用，主线程永远不知道后台看见过什么。
 *
 *  ⚠ **`state.notified` 是历史表，不是现状表。** 它记录「曾经通知过什么」，
 *  条目会一直留到 TTL 过期。直接拿它当收件箱会撒谎：
 *  2026-10-31 实测，4 个会话早已变回 `busy`，收件箱却说它们还在等。
 *  这正是 DF-015「两半各说各话」的新版本，只是方向反了。
 *
 *  所以 `live` 必须传入：**收件箱是历史记录 × 当前宿主状态 的交集**。
 *  没有 live 数据时不猜——把条目标成 `stale: true` 并说明无法确认，
 *  让调用方知道这是旧账而不是现状。 */
export function buildInbox(state, { nowMs = Date.now(), ttlHours = 72, states = HOST_FACT_STATES, live = null } = {}) {
  const out = [];
  const ttlMs = Math.max(0, Number(ttlHours) || 0) * 3600e3;
  const notified = (state && state.notified) || {};
  const liveBySession = new Map();
  for (const s of live || []) {
    if (s && s.sessionId) liveBySession.set(String(s.sessionId), s);
  }
  const haveLive = Array.isArray(live);

  for (const [key, e] of Object.entries(notified)) {
    if (!e || !states.includes(e.state)) continue;
    if (e.ackAt) continue;
    const seen = Date.parse(e.lastSeenAt || e.firstSeenAt || '');
    if (Number.isFinite(seen) && ttlMs > 0 && nowMs - seen > ttlMs) continue;

    // 与当前宿主状态对账
    let stale = false;
    let liveStatus = null;
    if (haveLive) {
      const cur = liveBySession.get(String(e.sessionId));
      liveStatus = cur ? cur.status : null;
      // 历史说 WAITING，但现在已不是 waiting → 这条已经过时
      if (e.state === 'WAITING' && liveStatus !== 'waiting') stale = true;
      // FAILED / BLOCKED 的失效条件**不只是「会话不在了」**。
      // 2026-10-31 实测假阳性：一个会话早就在正常工作（live.status='busy'），
      // 但 jobs 里那条 failed 记录还在，收件箱就把它当「需要人处理」报出来。
      // jobs/*/state.json 是**最后一次作业的结果**，不是会话的当前状态。
      // 所以：会话仍活着且显然在干活（busy）→ 那条失败记录已经过时。
      // 注意不把 'idle' 也算过时：idle 可能正是失败之后停在那儿等你看。
      if ((e.state === 'FAILED' || e.state === 'BLOCKED') && cur && liveStatus === 'busy') stale = true;
      if ((e.state === 'FAILED' || e.state === 'BLOCKED') && !cur) stale = true;
    }

    out.push({
      key,
      sessionId: e.sessionId || null,
      state: e.state,
      reason: e.reason || null,
      project: e.project || null,
      needs: e.needs || null,
      suggestedReply: e.suggestedReply || null,
      idleSec: Number.isFinite(e.idleSec) ? e.idleSec : null,
      firstSeenAt: e.firstSeenAt || null,
      lastSeenAt: e.lastSeenAt || null,
      notified: (e.notifyCount || 0) > 0,
      source: e.source || null,
      // stale=true：历史说有，当前宿主说没有了。默认不展示，但保留在数据里。
      stale,
      liveStatus,
      // 没有 live 数据时不能断言现状
      unverified: !haveLive,
    });
  }
  const active = out.filter((o) => !o.stale);
  active.sort((a, b) => {
    const ai = a.idleSec == null ? Infinity : a.idleSec;
    const bi = b.idleSec == null ? Infinity : b.idleSec;
    return ai - bi;
  });
  return active;
}

/** 把收件箱渲染成 SKILL.md 可以直接交给 Agent 的文本。
 *  必须逐字带上 needs / suggestedReply：`relay-protocol.md` §5.1 要求不许摘要。 */
export function formatInbox(items) {
  if (!items || !items.length) {
    return '收件箱：空。后台没有发现任何在等你或失败的会话。\n' +
      '（空不等于健康——也可能是守护进程没在跑。用 `node scripts/install-watcher.mjs status` 确认。）';
  }
  const lines = [`收件箱：${items.length} 个会话需要人处理`];
  const unverified = items.filter((it) => it.unverified).length;
  if (unverified) {
    lines.push(`⚠ 其中 ${unverified} 条没有与当前宿主状态核对（读不到 sessions/）。`);
    lines.push('  它们可能早就自己走了——动手前先确认会话还在。');
  }
  for (const it of items) {
    const where = it.project || (it.sessionId || '').slice(0, 8);
    const idle = it.idleSec == null ? '等了未知时长' : `已等 ${Math.round(it.idleSec / 60)} 分钟`;
    const mark = it.unverified ? '（未核对）' : '';
    lines.push('');
    lines.push(`## ${it.state} · ${where}（${idle}）${mark}`);
    lines.push(`- sessionId: ${it.sessionId}`);
    if (it.needs) lines.push(`- 它在等：${it.needs}`);
    if (it.suggestedReply) lines.push(`- 宿主建议回复（逐字，不要改写）：${it.suggestedReply}`);
    if (!it.needs && !it.suggestedReply) lines.push('- 宿主没写 needs —— 需要看 transcript 才知道它在等什么');
  }
  return lines.join('\n');
}

/** 守护进程是否**真的在工作**，而不只是进程存在。
 *
 *  DF-023：2026-10-31 排查时发现常驻进程 CPU 在涨、进程活着，
 *  但 lastJobsScanAt 停在六小时前——最坏的一类故障：看起来在跑，实际没在跑。
 *  我当时一直用「进程存在」当作「在监控」，并据此判断「还没有真实数据」。
 *
 *  判据来自**调度周期本身**，不是拍的：
 *    L-fast 每 1 分钟跑一次 → 超过 3 个周期（3 分钟）没写 lastJobsScanAt 就是 stale
 *    L-mid  每 5 分钟跑一次 → 超过 3 个周期（15 分钟）就是 stale
 *  取 3 个周期而不是 1 个：单次 tick 可能因为扫描慢而推后，1 个周期会误报。
 *  超过 3 个周期还没动静，就不是「慢」，是「停了」。
 *
 *  返回 { healthy, reasons[], layers[] }。reasons 为空才算健康。
 *
 *  ⚠ **2026-11-12 修：它当时检查的不是系统，只是调度器的心跳。**
 *  实测形态：`state.json` 每 15 秒更新、`--health` 报「运行中」，而日志看起来
 *  停在 4 小时前。那次查明是读到了旧文件（见 docs/research/2026-11-12-...），
 *  但检查器**无法区分**「日志正常」与「日志系统坏了」这件事本身就是缺陷：
 *  state.json 由一条路径写，日志由另一条路径写，前者活不能证明后者活。
 *
 *  现在把 logger 自报的 `log-health.json` 并进判定。`logHealth` 不传时**不**当作健康
 *  （那会把「没检查」伪装成「检查过且通过」），而是记一条 unverified 层说明。 */
export const HEALTH_PERIODS = Object.freeze({
  jobs: JOBS_INTERVAL,
  probe: PROBE_INTERVAL,
});

/** 守护进程健康度。**异步**（DF-092）：进程层要对判活端点采证，而采证必须异步——
 *  同步读管道在没有应答时永久阻塞（实测，见 `proc-liveness.mjs`）。
 *
 *  返回 `{ healthy, reasons[], layers[], process? }`。reasons 为空才算健康。
 *
 *  ⚠ 签名变更是**故意的不兼容**：改成一个同步的实现就要么回到 spawn（DF-092 的原病），
 *  要么接受「冻结的守护进程会把 --health 挂死」（比原来的超时更坏）。
 *  调用方只有三处（`--health` / `--inbox` / TUI），都在这一个仓库里，全部已改。
 *
 *  `judge` 只能是异步的（`judgeProcess` 默认就是）—— 传同步函数会在 `await` 时被
 *  当成普通值，仍然是对的（`await` 一个非 Promise 是合法的），所以注入假判据的测试
 *  不必跟着改成 async。 */
export async function healthCheck(state, { nowMs = Date.now(), periods = HEALTH_PERIODS, logHealth = undefined, procWitness = undefined, procWitnessState = undefined, judge = judgeProcess, stateDir = undefined } = {}) {
  const layers = [];
  const reasons = [];
  // 「这一轮正在进行中」的产物：tick 开头写的标记（DF-102）。
  // 它**不**用来掩盖过期心跳，只用来把那句结论从「卡住了」改成
  // 「正在跑一轮，已经 X」——两件事的处置完全不同（前者要日志，后者只要等）。
  const inTick = [];
  const tickAt = Date.parse((state && state.tickStartedAt) || '');
  // **标记有年龄上限**（DF-106，2026-11-25 —— 这是我自己 DF-102 修法引入的退化）。
  //
  // 现场：`runTick` 在 tick **开头**写 `tickStartedAt`，而它只在 tick 成功跑完时
  // 被下一次 `saveState(stateDir, state)` 覆盖掉 —— `state` 对象里没有这个字段。
  // 于是「一轮开始 → 写标记 → 崩」在磁盘上留下的现场是：
  //   心跳停在 N 小时前 + `tickStartedAt` 是「刚刚」
  // 而原判据 `running = stale && hasTickMark && tickAt > t` **对标记年龄没有任何上限**，
  // 于是健康检查会**永久**报「正在跑一轮，什么都别做」。
  //
  // 实测（合成现场：心跳 3 小时前 + 标记 1 秒前）：
  //   `--health` → healthy=true，判定「正在跑一轮，已经 1 秒」，处置「什么都别做」
  // 而进程已经死了 3 小时。**比原缺陷更坏**：DF-102 之前它至少 exit 1。
  //
  // 更糟的是它正好短路了 DF-054 的检测手段 —— DF-054 的死法就是「死在 tick 里」
  // （SIGABRT 在 scanAll 上），而那正是留下 `tickStartedAt` 的唯一现场。
  //
  // 修法：一轮 tick 的**合理耗时上限**。超过它就不是「正在跑」，是「那一轮死了」。
  // 取 `TICK_STALE_MS`（15 分钟）：本机实测长 tick 200 秒（首轮扫全量语料），
  // 15 分钟是它的 4.5 倍，既不会误判正常长 tick，也不会让一个死了的标记永远有效。
  const hasTickMark = Number.isFinite(tickAt) && (nowMs - tickAt) <= TICK_STALE_MS;
  const tickMarkExpired = Number.isFinite(tickAt) && !hasTickMark;

  for (const [name, interval] of Object.entries(periods)) {
    const key = name === 'jobs' ? 'lastJobsScanAt' : 'lastProbeAt';
    const iso = state && state[key];
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) {
      layers.push({ name, interval, lastAt: null, ageMs: null, stale: true, reason: '从未运行' });
      reasons.push(`${name}：从未运行（${key} 为空）`);
      continue;
    }
    const ageMs = nowMs - t;
    const limit = interval * 3;
    const stale = ageMs > limit;
    // 「这层过期了，但一轮 tick 在它之后开始过、且还没写出新的心跳」→ 正在进行中。
    // 判据是**时间先后**：`tickStartedAt` 晚于这层的最后一次推进，说明这一轮
    // 就是在补它。若 `tickStartedAt` 反而更早，那说明上一轮早就结束了，
    // 这一轮的标记是残留 —— 不认。
    const running = stale && hasTickMark && tickAt > t;
    layers.push({ name, interval, lastAt: iso, ageMs, stale, limit, running, tickStartedAt: hasTickMark ? new Date(tickAt).toISOString() : null });
    if (stale && !running) {
      reasons.push(`${name}：已 ${fmtAge(ageMs)} 未运行（上限 ${fmtAge(limit)}）${tickMarkExpired ? '（上一轮 tick 开始于 ' + fmtAge(nowMs - tickAt) + '前，超过一轮的合理上限，那一轮没有跑完）' : ''}`);
    } else if (running) {
      inTick.push(`${name}：这一轮已跑 ${fmtAge(nowMs - tickAt)}（该层上次 ${fmtAge(ageMs)}前，上限 ${fmtAge(limit)}）`);
    }
  }

  // 日志层。三种状态必须可分：
  //   未传入（调用方不关心日志）→ **不加这一层**，保持旧输出形状
  //   null（从未坏过）          → verified: false，明确说「尚无记录」
  //   healthy: true / false     → ✓ / ✗（后者进 reasons）
  //
  // 为什么 `undefined` 不加层：TUI 的 checklist 会把每一层渲染成 `<name> <age>`，
  // 而日志层没有 ageMs，会显示成「log 从未」——把「没检查」读成「从没运行」。
  // 与其为了统一而在别的调用方那里制造一句假话，不如让它们保持原样。
  if (logHealth === null) {
    layers.push({ name: 'log', verified: false, stale: null, reason: '尚无日志健康记录（从未出现过故障）' });
  } else if (logHealth && typeof logHealth === 'object') {
    const ok = logHealth.healthy === true;
    // **陈旧度判据（DF-069）**：`log-health.json` 每 60 秒重写一次
    // （`HEALTH_EVERY_MS`，见本文件写侧）。只判 `healthy === true` 而不判年龄，
    // 等于把「上次自报健康」当成「现在健康」——守护进程是 SIGABRT 死的
    // （原生层断言失败，logger 来不及写 healthy:false），盘上留下的最后一份
    // 永远是 healthy:true，于是这一层在死后 41 小时还在打 `✓ log 正常`。
    //
    // 上限取 `PROBE_INTERVAL * 3`（15 分钟）：日志健康由同一条 tick 路径刷新，
    // 与 probe 同周期；三倍是给慢盘和偶发卡顿留的余量，与上面 jobs/probe 的
    // `interval * 3` 同构。
    const LOG_LIMIT = PROBE_INTERVAL * 3;
    const atMs = Date.parse(String(logHealth.at || ''));
    const ageMs = Number.isFinite(atMs) ? nowMs - atMs : null;
    const aged = ageMs != null && ageMs > LOG_LIMIT;
    layers.push({
      name: 'log',
      verified: true,
      stale: !ok || aged,
      kind: logHealth.kind || null,
      detail: logHealth.detail || null,
      at: logHealth.at || null,
      ageMs,
      limit: LOG_LIMIT,
      sizeBytes: logHealth.sizeBytes ?? null,
    });
    if (!ok) {
      reasons.push(`log：日志系统故障（${logHealth.kind || 'unknown'}）${logHealth.detail ? `：${logHealth.detail}` : ''}` +
        `${logHealth.streak > 1 ? `（连续 ${logHealth.streak} 次）` : ''}`);
    } else if (aged) {
      // 用「自报健康」而不是只说「过期」，因为这句话要解释的是
      // 「为什么那个 ✓ 不可信」：它的最后一份记录本身是绿的，只是太久没更新。
      reasons.push(`log：健康记录已 ${fmtAge(ageMs)} 未更新（上限 ${fmtAge(LOG_LIMIT)}）`
        + ' —— 最后一份写的是「健康」，但那之后没有任何东西再写过它');
    }
  }
  // 判活见证 / 归属元数据的**写侧事故**（DF-107 读侧）。
  //
  // 为什么必须在健康判据里：`--health` 与守护进程是**两个进程**。写侧把
  // `proc-witness-write-failed` 记进了日志与 `summary.errors`，但那两样 `--health`
  // 都看不到 —— 它能看到的只有磁盘上那份**可能是旧的** `proc.json`。
  // 于是「这一轮没能把见证写出来」在健康检查里表现为一切正常，或更糟：
  // 拿旧见证判出一个听起来很确定的「没有在工作」。这正是 DF-028 的形态
  // （判据说得头头是道，依据的事实已经不存在），只不过换到了写侧。
  //
  // 判据：`runTick` 每轮把这一类错误**覆盖写**进 `state.lastTickErrors`
  // （成功的一轮写空数组），所以这里读到非空 = **最近一轮**就发生过，不是陈年旧账。
  // 读到就降级为不健康 —— 与 log 层同一个原则：健康检查必须能看见系统自己的故障。
  //
  // **形状校验在这里再做一遍**：`loadState` 已经验过，但 `doctor` 是直接
  // `JSON.parse(state.json)` 后调本函数，不经过 `loadState`。对一个外来字段
  // 直接 `.filter` / `.map`，坏文件会把「看不见」换成「`--health` 抛错」。
  const tickErrors = Array.isArray(state && state.lastTickErrors)
    ? state.lastTickErrors.filter((e) => e && typeof e === 'object' && typeof e.msg === 'string')
    : [];
  const witnessReasonCount = tickErrors.length;
  if (tickErrors.length) {
    // 年龄给 TUI 用：它的 checklist 把「没有 ageMs 的层」渲染成「从未」，
    // 而这里要说的是「最近一轮（多久前）写失败」，不是「从来没写过」。
    const atMs = Date.parse(String(tickErrors[0].at || ''));
    layers.push({
      name: 'witness',
      verified: true,
      stale: true,
      at: typeof tickErrors[0].at === 'string' ? tickErrors[0].at : null,
      // `lastAt` 是 doctor 通用渲染用的键；不填它 doctor 会把这一层印成「从未运行」，
      // 而这恰恰是假话 —— 守护进程运行过，是**写**失败了。
      lastAt: typeof tickErrors[0].at === 'string' ? tickErrors[0].at : null,
      ageMs: Number.isFinite(atMs) ? Math.max(0, nowMs - atMs) : null,
      kind: tickErrors.map((e) => e.kind || 'unknown').join(','),
    });
    for (const e of tickErrors) {
      reasons.push(`witness：判活见证 / 归属元数据在上一轮 tick 没写进去 —— ${e.msg}`);
    }
  }
  // 所有不健康理由都来自 witness 层 → 心跳本身可能是好的。
  // 这个布尔让调用方（formatHealth / doctor / --inbox）**不必**去匹配中文措辞，
  // 也能把「没有在工作」与「在工作但判活依据写不出来」分开说 —— 后者说成前者是假话。
  const witnessOnly = witnessReasonCount > 0 && witnessReasonCount === reasons.length;

  // state-lost 检测（DF-054 / DF-020）：见证文件有保存记录但 state.json 缺失。
  //
  // 复用 DF-020 的见证文件机制，但**只检测、不通知**：`healthCheck` 是只读判据
  // （doctor / TUI / `--health` 都会调它），在其中发桌面通知会给只读命令制造副作用，
  // 且没有持久化的去重位（每次刷新都会再弹一次）。通知的职责留在两处：
  // 崩溃兜底（`uncaughtException` / `unhandledRejection`）与 `formatHealth` 的
  // 处置输出。
  //
  // **stateDir 必须由调用方显式传入**（2026-12-12 修正）：上一版在函数体里直接
  // 引用了一个不存在的 `stateDir`，ReferenceError 被 catch 吞掉 ——
  // state-lost 永远为 false，一个永远不会说话的健康判据（验收实测抓出）。
  // 判不了（读不出见证）与「没有丢失」分开：读失败不置 true，也不改变别的结论。
  let stateLost = false;
  if (typeof stateDir === 'string' && stateDir) {
    try {
      const witness = readWitness(stateDir);
      if (witness && witness.saves > 0 && !existsSync(statePath(stateDir))) {
        stateLost = true;
      }
    } catch { /* 读不出见证 = 判不了；不让它把 --health 炸掉 */ }
  }

  // 进程层（DF-028）。**只在心跳已经停了的时候才说话。**
  //
  // 为什么不在健康时也报一句「进程还在」：healthy 时那一条提供零信息 ——
  // 「心跳在走」已经蕴含「进程活着」。反过来，健康时不产出 `process` 字段，是为了让
  // 调用方**无法**误读它：一个永远存在、永远说 alive 的字段，迟早会被人拿去当
  // 「进程检查通过」用。
  //
  // DF-092 之后，这条路的成本从「spawn 一次 powershell（本机 5–24 秒，必超时）」
  // 降到「连一次命名管道 + 读一帧（实测 3–70ms；端点不在时 8–11ms）」。所以它现在
  // 是**有界**的：最坏情况是 `BEAT_TIMEOUT_MS`（3000ms，取值依据见该常量注释），不会像同步读那样挂死。
  //
  // `judge` 参数只为了可测：注入假判据就能验「未在运行时到底调用没调用它」。
  // 它是 `await` 的 —— 假判据可以是同步函数（`await` 非 Promise 是合法的），
  // 所以既有测试不必改写。
  let processVerdict;
  // **`witnessOnly` 时不问进程死活**：`judgeProcess` 的措辞以「心跳已停」为前提
  // （它只在心跳坏了才被调用，而这句话写在它的 `stuck` 分支里）。见证写失败、
  // 但 jobs/probe 都在周期内时，心跳是**好的** —— 再问一遍进程层只会得到一句
  // 「它卡住了，重启前先看日志」，那是本仓最反对的那种「依据不成立的确切结论」。
  if (reasons.length > 0 && procWitness !== undefined && !witnessOnly) {
    processVerdict = await judge(procWitness, { nowMs });
    // **见证读不出 ≠ 见证不存在**（DF-107）。`readProcWitness` 把两者折成 null，
    // 而 `judgeProcess(null)` 的回答是「没有进程见证（proc.json 缺失…）」——
    // 对「文件在、但被占用读不出」来说，这句话是错的，而且它会把处置引向
    // 「重启」（实际该先查占用 / 杀软 / 磁盘）。
    //
    // 调用方知道更多时（传了 `procWitnessState`），这里把那层信息盖上去。
    if (procWitnessState && procWitnessState.state !== 'ok' && procWitnessState.state !== 'missing') {
      processVerdict = {
        ...processVerdict,
        verdict: 'unverified',
        alive: null,
        reason: `${procWitnessState.detail} —— 这不是「没有见证」，是**见证读不出来**，`
          + '所以判不了死活。先查文件占用（EPERM/EBUSY）、杀软扫描窗口、磁盘空间，'
          + '不要直接重启：重启会掩盖它是怎么写坏的。',
        witnessState: procWitnessState.state,
        witnessCode: procWitnessState.code,
      };
    }
    layers.push({ name: 'proc', verdict: processVerdict.verdict, alive: processVerdict.alive, reason: processVerdict.reason });
  }

  return { healthy: reasons.length === 0, reasons, layers, process: processVerdict, inTick, tickAgeMs: hasTickMark ? nowMs - tickAt : null, witnessOnly, stateLost, lastCrash: Array.isArray(state.lastCrash) ? state.lastCrash : null };
}

function fmtAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0 秒';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} 分钟`;
  const h = (m / 60).toFixed(1);
  if (h < 48) return `${h} 小时`;
  return `${(h / 24).toFixed(1)} 天`;
}

export function formatHealth(result) {
  if (!result) return '无法判定：没有状态文件。';
  const lines = [];
  for (const l of result.layers) {

    if (l.name === 'proc') continue; // 进程层单独渲染：它没有 interval / ageMs
    if (l.verified === false) {
      // 「没检查」必须与「检查过、没问题」长得不一样。
      lines.push(`  ？ ${l.name.padEnd(6)} ${l.reason}`);
      continue;
    }
    if (l.name === 'log') {
      const mark = l.stale ? '✗' : '✓';
      // **不印大小。** 试过印，但它是「上次写 health 那一刻」的量（正常路径按分钟节流），
      // 实测会与真实值差一截（69 vs 172）。给一个精确到字节、却已经过期的数字，
      // 正是 output-format.md §2.1 禁止的那种「看起来精确的估算」。
      // 日志层要回答的是「日志系统有没有坏」，不是「现在几百字节」。
      const what = l.stale ? `${l.kind || '故障'}${l.detail ? `（${l.detail}）` : ''}` : '正常';
      lines.push(`  ${mark} ${l.name.padEnd(6)} ${what}`);
      continue;
    }
    if (l.name === 'witness') {
      // 它没有周期（不是「多久没扫」而是「上一轮写没写成」），
      // 套通用格式会印出「周期 0 秒（上限 0 秒）」—— 一个看起来精确的假数字。
      const age = l.ageMs == null ? '' : ` 上次 ${fmtAge(l.ageMs)}前`;
      lines.push(`  ✗ ${l.name.padEnd(6)} ${l.kind || '写失败'}${age}`);
      continue;
    }
    const age = l.ageMs == null ? '从未' : fmtAge(l.ageMs);
    // 进行中用 `…` 而不是 `✗`：`✗` 的含义是「出问题了，要看」，而这一条
    // 要用户做的事恰恰是**什么都不做，等它跑完**。同一个符号承担两种相反的
    // 处置，就是本仓反复记的那类「看起来精确的错话」。
    const mark = l.running ? '…' : (l.stale ? '✗' : '✓');
    const tail = l.running ? `   ★ 这一轮正在进行（已跑 ${fmtAge(result.tickAgeMs)}）` : '';
    lines.push(`  ${mark} ${l.name.padEnd(6)} 上次 ${age}前   周期 ${fmtAge(l.interval)}（上限 ${fmtAge(l.interval * 3)}）${tail}`);
  }
  // 进程层单独渲染，因为它回答的不是「多久没动静」而是「该不该重启」（DF-028）。
  // 它没有 interval / ageMs —— 走上面那个循环会被印成「上限 NaN 天」，
  // 那正是本仓反对的「看起来精确的假数字」。
  for (const l of result.layers.filter((x) => x && x.name === 'proc')) {
    // `unresponsive` 也是 ✗：那说明端点答不了 beat，处置是「先看日志」，
    // 与 `unknown`（真的判不了）不是一回事 —— 打 `？` 会把这两件事混起来。
    const bad = l.verdict === 'gone' || l.verdict === 'reused'
      || l.verdict === 'stuck' || l.verdict === 'unresponsive';
    lines.push(`  ${bad ? '✗' : '？'} proc   ${l.reason}`);
  }
  lines.push('');
  // 「正在进行中」优先于一切处置建议（DF-102）。
  // 它和「卡住了」的区别不是程度，是**该不该动手**：这里动手才是错的。
  if (result.inTick && result.inTick.length) {
    lines.push(`判定：**正在跑一轮，已经 ${fmtAge(result.tickAgeMs)}**。`);
    for (const r of result.inTick) lines.push(`  - ${r}`);
    lines.push('');
    lines.push('处置：**什么都别做，等它跑完**。');
    lines.push('  一轮 tick 结束时会推进心跳；若它超过一轮的正常耗时仍未推进，再按「卡住了」处理。');
    if (result.reasons.length) {
      lines.push('');
      lines.push(`（另有 ${result.reasons.length} 项与这一轮无关的问题仍未解决：）`);
      for (const r of result.reasons) lines.push(`  - ${r}`);
    }
  } else if (result.healthy) {
    lines.push('判定：运行中。所有层都在周期内。');
  } else if (result.witnessOnly) {
    // 心跳本身在周期内，坏的只是「判活见证 / 归属元数据写不出来」（DF-107 读侧）。
    // 说成「没有在工作」是假话 —— 它在工作；说成健康也是假话 —— 判活的依据断了。
    // 这正是本仓反复记的第三种状态：**判不了**，而处置既不是重启也不是等着。
    lines.push('判定：**在工作，但判活见证写不出来**。');
    for (const r of result.reasons) lines.push(`  - ${r}`);
    lines.push('');
    lines.push('影响：这个进程仍可能在正常跑，但 `--health` 判它死活所依据的见证已经不可信；');
    lines.push('  进程若在此后退出，下一次 `--health` 会拿旧见证给出一个**看起来确定**的错误结论。');
    lines.push('处置：先查写失败的原因（文件占用 EPERM/EBUSY、杀软扫描、磁盘满、路径被建成目录），');
    lines.push('  修好之前**不要**根据「进程已退出 / 卡住了」的结论做重启决定。');
  } else if (result.stateLost) {
    lines.push('判定：**状态目录丢失（state-lost）**。');
    lines.push('  见证文件显示有保存记录，但 state.json 与观察日志都不在了。');
    if (result.lastCrash && result.lastCrash.length) {
      lines.push(`  最近一次崩溃：${result.lastCrash[0].at} — ${result.lastCrash[0].message}`);
    }
    lines.push('处置：检查是否被清理工具误删，或磁盘故障。进程已从空状态继续运行。');
  } else {
    lines.push('判定：**没有在工作**。');
    for (const r of result.reasons) lines.push(`  - ${r}`);
    lines.push('');
    // **处置建议必须分开。** DF-028 的全部要点：这两句原来是一句
    // 「不代表进程死了，可能是卡住了」——它把处置完全相反的两件事混在一起，
    // 于是一个「进程已经不在」的现场也只能得到「可能是卡住了」这句没用的话。
    const p = result.process;
    if (!p) {
      lines.push('注意：这**不代表进程死了**。进程可能还活着但卡住了——');
      lines.push('这恰恰是 DF-023 记的那类故障：看起来在跑，实际没在跑。');
      lines.push('（没有进程见证，判不出是哪种。新版守护进程会在数据目录写 proc.json。）');
    } else if (p.verdict === 'gone' || p.verdict === 'reused') {
      lines.push('处置：**进程已经不在了**。直接重启即可：');
      lines.push('  `node scripts/install-watcher.mjs status` 看启动器，');
      lines.push('  或 `wscript "scripts/install/start-watch.vbs"` 手动拉起。');
    } else if (p.verdict === 'stuck') {
      lines.push('处置：**进程还在，但卡住了**。');
      lines.push('  **先看日志再重启**——直接重启会丢掉它是怎么卡的现场：');
      lines.push('  数据目录下的 `watch.log` 与 `log-health.json`（`--stats` 看观察日志分布）。');
    } else if (p.verdict === 'unresponsive') {
      // 这一档是 DF-092 新加的，也是**旧实现吐不出来的结论**：端点连得上，
      // 证明 OS 那一侧还在；没有 beat，证明进程的用户态没在跑。
      // 它与 `unresponsive` 的处置跟 `stuck` 一样（先看日志），但**理由不同**，
      // 所以文案分开 —— 混起来会让「主机还在但僵住」看起来像「普通卡顿」。
      lines.push('处置：**进程的判活端点连得上，但它没有应答**。');
      lines.push('  这比「PID 还在」更强：它证明进程对象还在 OS 里，只是主循环不再响应。');
      lines.push('  **先看日志**（`watch.log` / `log-health.json`），再看它是不是在等一个不会返回的 IO。');
    } else {
      // 剩下的是 unknown / unverified / 端点缺失 —— 全部是「判不了」，
      // 而**不是**「死了」。这句话必须说准：它决定了用户下一步该重启还是该继续看。
      // DF-092 之前这里说的是「无权限 / 命令不可用」，而真实原因是超时（DF-091）。
      // 现在把最后一层的原因原样带出来（`proc` 层的 reason 已经写清哪一种）。
      lines.push('注意：进程死活**判不了**。别按「卡住了」或「已经死了」去猜——');
      lines.push('  上面 proc 那一行写的是**具体哪一种判不了**（超时 / 权限 / 端点缺失）。');
      lines.push('  先确认 `node scripts/install-watcher.mjs status` 与数据目录下的 proc.json；');
      lines.push('  若 proc.json 是旧版本（没有 nonce / endpoint），重启后即可获得新的判活端点。');
    }
  }
  return lines.join('\n');
}

/** 把 asked.mjs 的结果转成 watch 的候选。
 *
 *  ASKED 与 WAITING 的区别：WAITING 是宿主说「它在等」；ASKED 是**我们从 transcript
 *  看出来的**——最后一条 assistant 是问句，之后没有真人回复。所以宿主不报的场景也能覆盖。
 *
 *  evidenceFingerprint 用**问题文本**而不是时间：时间每轮都在走，会让去重失效
 *  （同一件事每 5 分钟提醒一次）。这是 df-022 之后学到的那条规则。 */
export function askedCandidates(askedResult, { nowMs = Date.now() } = {}) {
  void nowMs;
  const out = [];
  for (const it of (askedResult && askedResult.found) || []) {
    // 不用 split(/[/]/)：路径里是单个反斜杠（\\ 在 JS 字符串里是转义），
    // 那个字符类匹配不到，结果整个路径成了 sessionId（实测通知里就是你本机的完整路径）。
    // sessionIdOf 用 lastIndexOf 剥离目录，对所有分隔符都成立。
    const sid = sessionIdOf(it.filePath || '');
    if (!sid) continue;
    out.push({
      sessionId: sid,
      state: 'ASKED',
      reason: `asked:${it.kind}`,
      // asked 的项目名是完整目录 slug（D--Server-MCServers-Server-plugin-PerfScope），
      // 直接进标题会撑爆。取最后一段，和 probeJobs/probeWaiting 的做法一致。
      // slug 形如 D--Server-MCServers-Server-plugin-PerfScope：用 -- 切只有一段。
      // 取最后一个 - 之后的部分（即真正的项目名），太长时再截断。
      project: (() => {
        const raw = String(it.project || '');
        const last = raw.split('-').filter(Boolean).pop();
        const name = last || raw;
        return name.length > 24 ? name.slice(0, 24) + '…' : name;
      })(),
      detail: it.question,
      needs: String(it.question || '').slice(-200),
      suggestedReply: null,
      idleSec: Math.round((it.hours || 0) * 3600),
      updatedAt: null,
      evidenceFingerprint: String(it.question || '').slice(-60),
      source: 'asked',
    });
  }
  return out;
}

// ── CLI ───────────────────────────────────────────────────────────────

async function main(argv) {
  const flags = new Set(argv);
  if (flags.has('--help') || flags.has('-h')) {
    console.log('用法：node scripts/watch.mjs            # 常驻');
    console.log('      node scripts/watch.mjs --once     # 只跑一轮（到期层）');
    console.log('      node scripts/watch.mjs --full     # 强制全量跑一轮');
    console.log('      node scripts/watch.mjs --dry-run  # 只算不发');
    console.log('      node scripts/watch.mjs --stats    # 读观察日志出分布');
    console.log('      node scripts/watch.mjs --trace    # 通知可追溯率（生产指标，阈值 100%）');
    console.log(`状态目录：${defaultStateDir()}`);
    console.log(`UNCLASSIFIABLE 时间门槛：${unclassifiableMinIdleSec()}s（OVERWATCH_UNCLASSIFIABLE_MIN_IDLE 可覆盖）`);
    return;
  }

  if (flags.has('--stats')) {
    console.log(formatStats(observationStats(defaultStateDir()), { minIdleSec: unclassifiableMinIdleSec() }));
    return;
  }

  if (flags.has('--health')) {
    const dir = defaultStateDir();
    let state;
    try {
      state = loadState(dir, { logger: null }).state;
    } catch {
      console.log('无法读取状态文件——守护进程可能从未运行过。');
      process.exit(1);
    }
    const witnessState = readProcWitnessDetailed(dir);
    const r = await healthCheck(state, {
      nowMs: Date.now(),
      logHealth: readLogHealth(dir),
      procWitness: witnessState.witness,
      procWitnessState: witnessState,
      // state-lost 检测需要状态目录（见 healthCheck 内注释）。
      stateDir: dir,
    });
    if (flags.has('--json')) {
      console.log(JSON.stringify({ generatedAt: new Date().toISOString(), ...r }, null, 2));
    } else {
      console.log(formatHealth(r));
    }
    process.exit(r.healthy ? 0 : 1);
  }


  if (flags.has('--inbox')) {
    const dir = defaultStateDir();
    const { state } = loadState(dir, { logger: null });
    // 必须带上当前宿主状态对账：state.notified 是历史表，不是现状表。
    const items = buildInbox(state, { nowMs: Date.now(), live: readLiveSessionStates() });
    if (flags.has('--json')) {
      console.log(JSON.stringify({ generatedAt: new Date().toISOString(), items }, null, 2));
    } else {
      console.log(formatInbox(items));
      // **收件箱空的时候，当场查守护进程在不在跑。**
      // 空有两种原因，而原来那句「也可能是守护进程没在跑」只是并列提一句，
      // 用户看不出自己属于哪种：实测守护停了 25.4 小时，`--inbox` 说「空」，
      // 而同一分钟 `scan` 报 4 个 BLOCKED —— 看起来像两个工具打架，
      // 其实是**一个说得对（现场扫描）、一个读的是没人写的历史表**。
      // 现在把原因直接判出来，而不是让用户自己去敲第二条命令。
      if (!items.length) {
        // 复用 `--health` 的同一个判据（`healthCheck`），不另写一份
        // —— 「守护进程在不在工作」这个问题只能有一个答案来源。
        const ws = readProcWitnessDetailed(dir);
        const h = await healthCheck(state, {
          nowMs: Date.now(),
          logHealth: readLogHealth(dir),
          procWitness: ws.witness,
          procWitnessState: ws,
          stateDir: dir,
        });
        if (h && h.healthy === false) {
          console.log('');
          // 见证写失败的现场（DF-107 读侧）：心跳是好的，只是判活依据写不出来。
          // 把它说成「没在工作」是假话；但这个「空」确实不可信 —— 它随时可能
          // 变成「守护进程死了却看不出来」，处置也不同（查写失败，不是查进程）。
          console.log(h.witnessOnly
            ? '↑ 这个「空」不可信：后台监视还在跑，但**判活见证写不出来** —— 它此后退出时看不出来。'
            : '↑ 这个「空」不可信：后台监视没有在工作。');
          for (const r of (h.reasons || [])) console.log(`  · ${typeof r === 'string' ? r : JSON.stringify(r)}`);
          console.log('  它没在写通知，所以这里当然什么都没有。要用**此刻的真实状态**，跑：');
          console.log('    node scripts/scan-sessions.mjs --days 1');
          // **退出码必须能分开这两种「空」。** 原来无论守护进程死活都是 0 ——
          // 调用方（脚本、CI、别的 agent）拿到的信号是「没事要处理」，
          // 而真相是「我根本不知道有没有事」。本仓库对「空 vs 坏了」分开报
          // 已经有过判据（doctor 的 exit 2 / exit 3），这里是同一件事。
          // 3 = 环境不可信；0 仍表示「确实没有要处理的」。
          process.exitCode = 3;
        }
      }
    }
    // 空收件箱**通常**不是错误：没有需要处理的事，退出 0。
    // 但「空且守护进程没在跑」是另一回事 —— 那时这个空不可信，上面已经设了 exitCode 3。
    // 这里必须 `process.exit(exitCode)` 而不是 `process.exit(0)`：
    // 后者会把上面那个 3 覆盖掉，等于什么都没说。
    process.exit(process.exitCode || 0);
  }


  if (flags.has('--trace')) {
    const dir = defaultStateDir();
    const r = traceability(dir, readJobStates(), readLiveSessionStates());
    if (!r || r.total === 0) {
      console.log('没有可判定的通知（日志里没有任何 notified 行）。');
      console.log('这不是通过——它表示还没机会犯错。见 docs/research/2026-10-31-first-production-metric.md');
      process.exit(0);
    }
    console.log(`可判定通知 ${r.verifiable} 条，其中可追溯 ${r.traced} 条；` +
      `另有 ${r.unverifiable} 条 WAITING 事后无法验证（该状态是瞬时的）`);
    console.log(`通知可追溯率：${r.ratio === null ? 'n/a（无事后可验证的通知）' : (r.ratio * 100).toFixed(1) + '%'}`);
    console.log('阈值：100%（测量前写死，不设百分比宽容）');
    for (const f of r.failures) {
      console.log(`  UNTRACEABLE ${f.ts} state=${f.state} session=${f.sessionId.slice(0, 8)}` +
        `  → ${f.hostState === null ? '宿主无此记录' : `宿主记录为 ${f.hostState}`}`);
    }
    if (r.ratio === null) {
      console.log('判定：无样本 —— 这不是通过，是还无法判定');
      process.exit(0);
    }
    console.log(r.ratio >= 1 ? '判定：PASS' : '判定：FAIL');
    process.exit(r.ratio >= 1 ? 0 : 1);
  }

  const dryRun = flags.has('--dry-run');
  const forceFull = flags.has('--full');

  let notifier;
  try {
    const mod = await import('./notify.mjs');
    if (!mod.isNotificationAvailable()) throw new Error('通知通道不可用（需要 Windows + wscript + powershell）');
    notifier = mod.sendNotification;
  } catch (e) {
    // 没有桌面通知通道（非 Windows、或 wscript 缺失）时，退回**终端输出**。
    //
    // 2026-11-01 实测：旧代码退回一个必抛错的函数，于是每个候选都变成
    // `notify-failed` → `delivery: 'failed'` → **永不重试**。
    // 结果是在没有通知通道的机器上，系统是完全静默的：
    // 它发现了会话在等你，然后什么也不做，只在日志里留一行 ERROR。
    // 换台机器跑起来的用户永远收不到任何东西，也不会知道为什么。
    //
    // 终端输出不完美（守护进程没有终端），但它至少写进 runner.log，
    // 并且标记为 `delivery: 'console'` 而不是 'failed'——所以**不会被永久吞掉**。
    const why = e.message;
    console.error(`通知通道不可用，改为写日志：${why}`);
    console.error('  桌面通知需要 Windows + wscript + powershell。');
    console.error('  跨平台用法：定期跑 `node scripts/watch.mjs --inbox` 查看待处理项。');
    notifier = async (n) => {
      const line = `[NOTIFY] ${n.title || '(无标题)'}${n.body ? ' — ' + n.body : ''}`;
      console.error(line);
      if (n.logger && typeof n.logger.info === 'function') n.logger.info(line);
    };
  }

  if (flags.has('--once') || forceFull) {
    // 观察日志的 key 里带 ts 的话每一轮都是新行，所以 createObservationLog 每轮新建，
    // 但去重集是模块级的（见 createObservationLog 上方）。
    const s = await runTick({
      notifier,
      logger: createLogger(defaultStateDir(), { mirror: (l) => console.log(l) }),
      dryRun,
      forceFull,
    });
    if (s.errors && s.errors.length) process.exitCode = 1;
    return;
  }

  const ac = new AbortController();
  process.on('SIGINT', () => ac.abort());
  process.on('SIGTERM', () => ac.abort());
  const r = await startWatch({ notifier, signal: ac.signal, dryRun });
  // 「已经有一个在跑」必须是**非零退出**（DF-101）：退出码 0 会让调用方
  // （`install-watcher install`、开机自启、用户手敲）把「什么都没启动」当成成功，
  // 而屏幕上那句日志通常没人看 —— 那就又回到「静默失效」。
  if (r && r.refused === 'already-running') process.exitCode = 4;
}

/** 「我是不是被直接执行」——比的是**真实路径**，不是 `argv[1]` 的后缀。
 *
 *  ## 旧判据为什么必须换（DF-095）
 *
 * 旧写法是 `/watch\.mjs$/.test(process.argv[1])`。它的两个方向都错，而且都在本仓
 * 造成过实际后果：
 *
 *   **假阳性（更严重）**：`overwatch.mjs` 也以 `watch.mjs` 结尾。于是 `doctor`
 *   一旦 import 本模块就会**当场启动守护进程** —— 它自己那条 `★ doctor 不会变成 watch`
 *   测试就是为这件事写的，而规格 `2026-11-14-entry-point.md` §5.1 因此断言
 *   「`watcher` 的存活判定走 spawn，**不能不 spawn**」。
 *   实测代价：`doctor` 的 watcher 那一项要 **3451ms**（spawn 一个 node 去问一个 2ms
 *   的问题——判活本身现在只要 1–20ms，见 DF-092）。1000ms 的硬预算里这一项永远超支。
 *
 *   **假阴性**：经目录符号链接执行（`npm link` / pnpm store / junction）时
 *   `argv[1]` 是链接里的路径、`import.meta.url` 是真实路径，两边后缀碰巧都匹配，
 *   但 `render-plan.mjs` 那类比真实路径的判据能过、比后缀的判据在别的入口上不过。
 *   本仓已有先例（`entry-symlink.test.mjs` 的整组用例）。
 *
 * 现在与 `render-plan.mjs` / `launch.mjs` / `delivery-verdict.mjs` 用**同一份**判据：
 * realpath 两边、比较相等。失败退回 `resolve()`（脚本被删 / 被挪走时不能让 import 抛）。
 *
 * 换掉之后 `doctor` 可以**在进程内** import 本模块拿 `healthCheck`，
 * 不必为了问一句健康度 spawn 一整个 node —— 那条 spawn 是它超预算的根因。 */
const realOrResolve = (p) => {
  try { return realpathSync(p); } catch { return resolve(p); }
};
const isDirect = Boolean(process.argv[1])
  && realOrResolve(process.argv[1]) === realOrResolve(fileURLToPath(import.meta.url));
if (isDirect) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.stack || e.message);
    process.exit(1);
  });
}

// 供测试与自检使用
export const __internals = { JOBS_INTERVAL, PROBE_INTERVAL, FULL_INTERVAL, PER_SESSION_MAX_24H, GLOBAL_MAX_24H, GLOBAL_MIN_GAP, LOG_MAX_BYTES, ACTIVE_WINDOW, TAIL_READ_BYTES, OBS_MAX_BYTES, UNCLASSIFIABLE_MIN_IDLE_SEC };
