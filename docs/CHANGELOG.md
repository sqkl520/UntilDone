# Changelog

本项目：**UntilDone** —— 目标是**用户一次给到需求便一次做完，不会中途停止**，以**纯 Claude Code 配置库**形态交付（markdown 角色定义 + 零依赖 Node 脚本）。跨会话监控与接力调度是这个框架的**附属功能**，不是产品定义。

> **仓库**：<https://github.com/sqkl520/UntilDone> ｜ **版本**：`0.2.0` + `[Unreleased]`（无 tag、无 Release）

格式参照 [Keep a Changelog](https://keepachangelog.com/)。项目尚未正式发版，各段以**工作阶段/里程碑**划分，并标注对应的 git commit。所有日期取自 `git log --format=%ad --date=short`；规格与 ADR 的落款日期是 2026-10-29，首次提交发生在 2026-10-30 凌晨——两者不一致是事实，不是笔误。

> **★ 硬规则（项目约定）**：**任何代码/配置/文档的更改，都必须记入本 CHANGELOG**。
> 版本号规则：功能闭环（能扫、能判、能看、能出草稿）之前不标 `1.0.0`。
> **本文件只记「改了什么」**；经验 / 方法论 / 踩坑写进 `tasks/dev-findings.md`，不要写在这里。
>
> ⚠️ **本文件是内部流水账**。它按工作阶段记录改动，包含硬门的自我失效、验收轮次、提交事故这些**我们自己才关心**的东西。
> **面向用户的说明是另一份**：`README.md`（能力边界、30 秒上手、四态表）与 `docs/GUIDE.md`
> （使用手册：你会看到什么、该做什么；行数以 `wc -l` 为准）。本文件不复述它们的结论。

> **三条不给糖吃的写法约定**：
> 1. 每条必须写出处——commit hash、文件路径、函数名、实测数字。写不出出处的，不要写。
> 2. 「修好了」必须有负向证据：把 bug 放回去，测试/硬门要变红。只跑一次绿灯不算。
> 3. 数字冲突时以最新实测为准，并在条目里说明旧数字为什么错。

---

## [Unreleased]

### 2026-12-14 PR #3 事后复评收口批：M1 调度接线判据收回、roster 盲区收口、M2 状态元素/budget 形状校验、F1-F6 加固，测试数 2206 → 2233

PR #3 事后独立对抗复评（MERGE_BUT_FOLLOW_UP）的收口。两处必修（红队 + 锐评实锤）
一次堵完，每条修法都附负向证据；实测数字来自临时 git worktree 副本里的
`node --test scripts/`（真实仓工作树不提交、不跑全量当证据）。

#### M1：wiring 判据收回到调度入口（DF-124）

- `check-structure.mjs` 新增 `dispatchSkillFiles()`：`checkInboxWiring` /
  `checkPromptWiring` 的扫描范围从 `discoverSkillFiles()` 的全部 SKILL 收回到
  **调度入口**——`CFG.skillPath` 种子（按物理路径并入，realpath 去重）∪ 任意一行
  trim 后严格等于 `<!-- untildone:dispatch-role -->` 的显式自声明。此前一个只做
  局部修复的良性第二技能被 6 条 wiring 判据系统性误红。
- `checkDocCommands`（DF-061 本体）**不**收窄，仍扫全部 SKILL——它守的是
  「文档命令可执行」，与「谁承担调度」是两件事。
- 负向：良性第二技能 → 0 条 wiring 点名它；同技能写坏命令 → `checkDocCommands`
  仍红（扫描范围没跟着缩）；自声明 dispatch 的第二技能缺 wiring → 6 条逐条点名；
  把两处改回 `discoverSkillFiles()` → 良性技能回红，恢复后回零。

#### M1 残余：roster 目录盲区收口（DF-126）

- `discoverSkillFiles()` 排除 `roster/`（候选/草稿技能不参与结构校验），但一个
  **自声明 dispatch** 的 roster 技能被整个绕过 wiring 判据、门 exit 0（红队实锤）。
- 修法选方向 (a)：`dispatchSkillFiles()` 函数体内**内联** `walkRoster`，遍历
  `.claude/skills/roster/` 下所有 `SKILL.md`（排除 `node_modules` / `dist`），
  把含标记行的 roster 技能并入候选集；原有 filter 仍只认种子或标记行，良性 roster
  技能不进入。`checkDocCommands` 的 roster 排除保持不动。walk 内联在函数体内，
  以便 gate-probe 的「有牙」用例按函数边界整段删除撤回。
- 负向：roster 下自声明 dispatch 缺 asked.mjs → 6 条 wiring 违规点名它；roster 下
  良性技能 → 0 条；删掉 roster 并入段 → 静默，恢复后回红 6 条。
- **已知取舍（如实记）**：方向 (a) 后 `checkDocCommands` / `checkAgentReachability` /
  `checkScriptReachability` 三处仍走 `discoverSkillFiles()`，对 roster 目录盲——
  roster 技能里的坏命令、只被 roster 技能派发的角色、只被 roster 技能引用的脚本
  各自漏检。不在必修 A 的两条负向要求内，批判路已实测确认残留。

#### M2：`suppressionLog` / `lastCrash` 元素级校验（DF-125）

- `loadState()` 对 `suppressionLog` / `lastCrash` 做**元素级**过滤（保留
  `e && typeof e === 'object' && !Array.isArray(e)` 的条目）；`runTick` 回访循环
  与 `observationStats` 的抑制指标循环加同一谓词的防御纵深。此前一个 `null` 元素
  让回访循环抛 `TypeError`、抛点在 `saveState` 之前 → 坏条目原样驻留 state.json、
  每轮 tick 都死在同一个地方（DF-125 永久失败形态）。
- 负向：`suppressionLog: [null, {有效条目}]` → `runTick` 不抛、坏条目清理、有效
  条目正常回访、终态 `saveState` 执行（`tickStartedAt` 被删）；`lastCrash: [null]`
  → 置空；`observationStats` 直写混合元素 → 不抛、计数只算对象条目。撤回
  `loadState` 元素过滤 → 用例直接红，恢复后回绿。

#### M2 同类：`budget` 元素/值形状校验（DF-127）

- `emptyState()` 的 `budget` 补 `askedLog: []`；`loadState()` 把非数组 `askedLog`
  置空、`perSession` 各值非数组的键逐个剔除；`canNotify` / `recordSent` 对
  `sentLog` / `askedLog` / `perSession[sessionId]` 加 `Array.isArray` 守卫（防御纵深，
  导出函数可被测试直传）。此前 `state.json` 写 `budget.perSession: {"sess-1":"garbage"}`
  或 `budget.askedLog: "garbage"` → `canNotify` 的 `within()` 抛
  `list.filter is not a function`、抛点在 `saveState` 之前 → 同 DF-125 永久失败。
  HEAD 758db01 同样有此缺陷，本批一次堵完。
- 负向：`perSession: {"sess-1":"garbage"}`（配真 waiting 会话驱动 `canNotify`）→
  坏键剔除、`runTick` 不抛、state.json 重写；`askedLog: "garbage"` → 置空；直传坏
  budget → 不抛。整段删掉 `loadState` 的 budget 清洗 → 用例红（且 `runTick` 抛
  `list.filter is not a function`）；单独撤回 `canNotify` 的守卫 → 直传用例红。

#### F1：`checkDocConstants` 收表口径收口

- 旧版按「`= 数字前缀`」收表，表达式（`DAY = 24 * HOUR` 记成 24）与小数
  （`0.2` 记成 0）被截断，活文档写真实值反而红。现在**只收**右侧是纯整数数字
  字面量、其后只剩 `;` / 注释 / 行尾的 const；表达式、小数、跨文件歧义键整键跳过，
  活文档提到时打一条不阻塞的 warn。
- F2：`scripts/` 下点开头的瞬态副本（`.tmp-neg-*` 等）与其余六处同口径跳过。
- 负向：README 写 `DAY = 86400000` / `STALL_THRESHOLD = 5` / `MAX_READ_BYTES = 1`
  → 零违规；`MAX_BLOCKS = 6` 改 7 → 门红点名 `stop-verify-hook.mjs`；把收表正则
  换回旧前缀形态 → `DAY=86400000` 变红；去掉点文件过滤 → 点文件里的键假值红回来。

#### F3：目录规则的 git 权威语义

- 非锚定目录规则（`dist/`）按 git 语义命中**任意层**同名目录（`dist`、`dist/x`、
  `a/dist`、`a/b/dist/x`）；锚定（`/dist/`）只命中根层；含 `/` 的非锚定规则相对根
  匹配。`gate-probe.test.mjs` 用真实临时 git 仓 + `git check-ignore`（清空
  `core.excludesFile`、目录类路径先 mkdir 建出）作权威，逐条对照本仓 `.gitignore`
  全部 21 条非取反规则，并断言规则表与 `.gitignore` 对账。
- 负向：把 `dirOnly` 分支换回旧式前缀匹配 → `a/dist` 不再命中，证明新语义真被验证。

#### F4：动态 import 计入可达性

- `checkScriptReachability` 的「被 import 的内部模块」此前只认静态
  `from './x.mjs'`；本仓 `watch.mjs` 用 `await import('./notify.mjs')` 加载模块，
  只被动态 import 的模块会被误判真孤儿。现在静态与动态两种形态同口径收集。
- 负向：父子夹具（父动态 import 子）→ 子不判真孤儿；撤回动态正则与收集循环 →
  子变红，证明正向用例抓得住回退。

#### F5：`--health` 的 stateDir 接线端到端

- `healthCheck` 的 state-lost 判定此前修对了，但 `--health` 调用点漏传 `stateDir`
  时没有任何测试会红（复评红队实测：删掉 `stateDir: dir` 后 watch 测试全绿，而
  端到端 stateLost 从 true 变 false）。新增真子进程用例钉住 CLI 接线本身：见证有
  保存但无 state.json → 退出码非 0 且输出「状态目录丢失（state-lost）」。

#### F6：回访探测提到循环外

- 回访循环对每条到期记录各调一次 `probeWaiting` 的旧写法，单次
  O(到期条数 × 会话文件数)，500 条到期 × 33 个会话文件实测 3717ms/tick。同一 tick
  内 root / nowMs / projectsRoot 都是常量，探测结果必然相同——改为**惰性**提到循环
  外算一次复用：只有真遇到第一条到期记录才探测，全部已回访 / 全部未到门槛的轮次
  仍零探测，行为不变（每条到期记录仍有 revisit）。

#### 集成收口：测试数终同步与仓库卫生

- 临时 worktree 全量回归：`node --test scripts/` → tests 2233 / pass 2230 /
  fail 0 / skipped 3，exit 0（295s）。13 处测试数声明（README ×5 / README-EN ×5 /
  CLAUDE.md / docs/GUIDE.md / .github/workflows/validate.yml）一次同步到 2233，
  `scanClaimedNumbers` 复跑 failures=[]。
- 台账新增 DF-124 / DF-125 / DF-126 / DF-127 四条 `[fixed]`（均含负向验证段），
  123 → 127、fixed 98 → 102，README.md 与 README-EN.md 分布数字同步。
- 删除 `.scratch` 空目录（gitignored 的环境瞬态，非仓库内容），消除空目录违规。

**没做 / 没验证（如实记）**：
- 未在 Linux/CI 上跑全量（仅 Windows 本机）；roster 两层以上更深嵌套、Windows 真
  守护进程长期行为未验证。
- 批判路点名的四处先于本批、M2 未覆盖的同型「形状未校验」洞未修（HEAD 同样存在，
  已在验收报告列为未修项）：state.json 顶层为 null → `loadState` 抛
  `Cannot read properties of null (reading 'budget')`；`notified` 写成数组 → 去重键
  在 JSON.stringify 时丢失、同一次等待每轮重发；`budget.sentLog` 元素为可强制转日期
  的嵌套数组 → `recordSent` 抛 `s.startsWith is not a function`；
  `observations.jsonl` 含 null 行 → `observationStats` 抛
  `Cannot read properties of null (reading 'kind')`。
- 批判路推荐的方案 (b)（取消 `discoverSkillFiles` 的 roster 排除）未采纳，实现选了
  (a)，残留见 M1 残余「已知取舍」。

### 2026-12-12 验收 FAIL 修复批：O1 导出枚举、O2 锚定单元用例、O4 前提事实按 root 取数、DF-061 并集恢复、可达性夹具口子、测试互 import 移除、DF-018/054 真实负向用例，测试数 2187 → 2206

验收判定为 FAIL（O4、台账、全局、集成四项不达标）后的修复。每条修法都附负向证据；
实测数字均来自 `node scripts/check-structure.mjs` 与临时 git worktree 副本里的
`node --test scripts/`（工作树本身不提交、不跑全量当证据）。

#### O1：`checkUnregisteredExports` 与 `checkSyntax` / `checkImportable` 口径统一

- `check-structure.mjs` 的导出枚举此前仍会 import 点开头的瞬态副本并打「导出未登记」
  提示；现在与 `checkSyntax` / `checkImportable` / `countFiles` 同一口径：点开头文件一律跳过。
- `gate-probe.test.mjs` 的 O1-999 用例补一条断言：修后输出**任何位置**都不得出现
  `.tmp-neg-999.mjs`（覆盖「违规里没有」之外的提示区）。
- 负向：注入 `.tmp-neg-999.mjs` 并回退该过滤 → 输出点名该文件的「导出未登记」提示。

#### O2：`compileGitignoreRule` 前导 `/` 语义改为单元级抽取测试

- 旧三条用例「跑整门看 exit 0」在文档数字漂移时全红，且其所谓负向用例把 `anchored`
  改坏后仍断言门 exit 0，证明不了锚定语义（验收实测）。
- 现在从门源码**抽取** `globSegToRe` + `compileGitignoreRule`（`new Function`，不是复制实现），
  钉住 6 种形状：`/rootonly.txt` × `rootonly.txt` / `a/rootonly.txt`、`rootonly.txt` ×
  `a/rootonly.txt`、`/dist/` × `dist` / `dist/x.mjs` / `a/dist`、`*.log`、`!` 取反。
- 负向：把 `anchored` 分支改回复现旧实现（去前导 `/` 后与无前导同解）→
  `/rootonly.txt` 对 `a/rootonly.txt` 由 false 翻成 true；只把 `anchored` 置 false
  不删路径里的 `/` 不会翻转行为（第一版负向用例这么错过）。

#### O3：`checkDocConstants` 识别 `export const` 形态

- 源正则从 `^const ([A-Z][A-Z0-9_]{2,}) =` 改为
  `^(export\s+)?const\s+([A-Z_][A-Z0-9_]{2,})\s*=\s*(\d[\d_]*)`，`consts` 表键名去掉
  `export` 前缀 —— 此前 `export const MAX_BLOCKS = 6` 等导出常量零机制核：README
  反引号里的 `MAX_BLOCKS = 6` 被文档正则扫到，却在 consts 表里无此键。
- 负向：`gate-probe.test.mjs` 把 README 的 `MAX_BLOCKS = 6` 改成 7 → 门红并输出
  「MAX_BLOCKS = 7，而 scripts/stop-verify-hook.mjs 里是 6」；恢复后该违规消失。
- 已知边界（如实记）：正则只收**纯数值赋值**形态；`const FOO: number = 1` 与
  字符串字面量常量不在扫描范围（本仓当前零处，引入时需扩正则并补负向）。

#### O4：8 项前提事实按**传入 root** 取数并绑全部同义形状

- `check-claimed-numbers.mjs` 的 `planPremises.compute` 从 `import('./overwatch.mjs')`
  （永远读检查器旁的本仓文件）改为 `import(pathToFileURL(join(root,'scripts','overwatch.mjs')))`。
- `CLAIMS` 从 2 条扩到 8 条：README L66「N 项前提事实」/ L88「查 N 项前提 ·」/ L498「N 项前提自检」，
  README-EN L69「N prerequisite facts」/ L92「· N prerequisites ·」/ L380「N-prerequisite self-check」，
  CAPABILITIES L17、GUIDE L44。
- `gate-claimed.test.mjs` 新增两条：夹具 `PLAN` 只有 2 项时 `actual` 必须是 2（root 取数）；
  六文件八声明各写 7 → 八条 failure 各自落盘。
- 负向：不修 root → 第一条的 `actual` 是 8 而不是 2；删掉新声明 → 八声明用例红。

#### DF-061：`checkDocCommands` 恢复 `LIVING_DOCS` 并与 SKILL 取并集

- 上一版把 `for (const relPath of LIVING_DOCS)` **替换**成只扫 SKILL，README 里
  `--flag` 的校验整段消失（验收实测：README 写 `watch.mjs --no-such-flag-qa`，HEAD 报、上一版不报）。
- 现在扫描范围 = `LIVING_DOCS` ∪ `discoverSkillFiles()`（相对路径统一 `/`）。
- `gate-probe.test.mjs` 新增用例同时种两处违规（README 的坏 flag + 第二份 SKILL 的不存在脚本），
  任一方向的回退都会让对应半条断言变红（两个方向的回退均实测过）。

#### DF-067：脚本可达性对测试夹具的自声明口子

- `checkScriptReachability` 增补：文件头带 `// @gate-test-fixture` 的脚本不参与判定。
  没有它时 `gate-probe.test.mjs` 的 PROBE 用例被确定性打红（`zz-probe-allow.mjs`
  只存在于测试副本，却被当「真孤儿」点名 —— 验收实测）。
- 三份 `zz-probe-*` 夹具写入内容时带上该自声明。
- 负向：`gate-probe.test.mjs` 新用例证明「无标记孤儿点名 / 有标记不点名」；
  移除 `SCRIPT_REACHABILITY_EXEMPT` 的 `gen-width-table.mjs` → 真实门红点名该文件（临时副本实测）。

#### DF-018 / DF-054：把「人工观察」换成会变红的测试

- **DF-018**：`watch.mjs` 的回访探针路径从
  `defaultStateDir(env).replace('Overwatch','projects')`（永远不存在的目录，回访全记成
  「不再等待」）改为与正常等待探针同一条 `probeWaiting(join(root,'sessions'), { nowMs, projectsRoot })`。
  `watch.test.mjs` 新增 3 条：记录写入、到期回访（真探 sessions 目录，含未到期不回访的对照）、
  `--stats` 的 `suppressionErrorRate`。负向：删记录写入 / 禁用回访 / 改回旧探针路径 /
  删指标段，各自红（均实测）。
- **DF-054**：两个崩溃监听器原先引用 `startWatch` 作用域里不存在的 `state`
  （ReferenceError 被监听器自己的 catch 吞掉），`healthCheck` 的 state-lost 检测引用不存在的
  `stateDir`（同样被吞）。现在：崩溃时经 `loadState` 重读 state、`recordCrash()` 统一记录、
  `healthCheck` 新增可选 `stateDir` 并在 `--health` / `--inbox` / doctor / TUI 两处共五处接线；
  删除死字段 `notifiedStateLostAt` 与从未实现过的 `notificationSent`。
  `watch.test.mjs` 新增 4 条：`recordCrash` 形状与截断、`loadState` 外来字段校验、
  state-lost 判定与 formatHealth 文案、`lastCrash` 透传。负向：逐项撤回 → 对应红（均实测）。

#### 测试基础设施：移除测试文件互 import、修复副本同步

- `gate-probe.test.mjs` 不再 `import { syncTestCount, syncClaimedNumbers } from './dispatch-coverage.test.mjs'`
  —— 该 import 让被导入文件的 3 条用例在 gate-probe 进程里再注册一遍
  （验收实测：硬门注册 2195 / 实际执行 2198 的裂口）。gate-probe 的用例一律只锚
  「与自己对象有关的那一行违规」，不再要求副本整体为绿，因此也不需要副本同步。
- `dispatch-coverage.test.mjs`：`fixture()` 改 async 并 **await** `syncClaimedNumbers`
  （上一版没 await，对照组拿着未同步的副本判红）；`syncClaimedNumbers` 的过滤从
  `f.field`（findings 的 field 是 `fixed`/`open`，永远不等于 `findings`）改成按
  `CLAIMS` 的 `quantity`；findings 替换改用 `findingsStats(dir)` 的整张表（failures 只带
  单标量 `actual`，逐条重写会把 fixed/open 写成同一个数），并保留原文的分隔符
  （中文 `、` / 英文 `, `）。

#### 文档与台账对账

- 13 处回归测试数 2187 → **2206**（README ×5 / README-EN ×5 / CLAUDE.md / docs/GUIDE.md /
  `.github/workflows/validate.yml`；硬门「换成 linux 平台也是 2206 条」）。
- README / README-EN 的结构硬门数 31 → **32**（`scriptReachability`），台账 fixed/open
  93/13 → **98/8**（DF-018/054/055/061/067 转 fixed）。
- `tasks/dev-findings.md` 的 DF-018/054/055/061/067 状态行去掉过时数字；处置段按实现
  逐字复核（旧文里「`suppressionRevisitMs` 参数」「`observations.jsonl` 含 revisit」
  「`notificationSent` 字段」「`source: <skillPath>` 字段」等不属实之处已改写）。

#### 集成期收口（2026-12-13）

- **`scriptReachability` 域位 universal → product**（红队复核 `[8]`，DF-051 复发形态）：
  该检查的入口文本清单（README / CAPABILITIES / GUIDE / SKILL / 角色定义）与 CLI_SCRIPTS
  名单都是本产品的形状；标成 universal 会让任何外部项目里「没写进我们文档的脚本」被判
  「真孤儿」。`check-config.test.mjs` 新增一条双向用例（productRepo=false 不报 /
  =true 必报）—— 把域位改回 universal，前半条当场红。
- **O1 过滤器收口为单一点口径**：`checkSyntax` / `checkImportable` 的「点开头」判定原先
  拆成两行（`.tmp-neg-` 一行是死分支，被点判定完全包含），且注释「既有行为」不实
  （修前两处都不过滤点文件）。现在两处都收敛为同一个 `!f.startsWith('.')`，
  注释与 DF-123 口径一致；`gate-probe.test.mjs` 的回退锚点同步（回退后旧版行为复现，
  两条 O1 用例仍以「修前红 / 修后不红」为判据）。
- 实测（本工作树，2026-12-13）：`node scripts/check-structure.mjs` exit 0
  （32 项通过，2 处私有路径未跑）；`node --test scripts/` → tests 2206 / pass 2203 /
  fail 0 / skip 3 / exit 0；`node scripts/check-links.mjs` → 174 份 .md、150 个相对链接、
  0 断链。
- **CI 首跑红（run 49001565562，46s）：测试文件间竞态** —— `changelog-recorded.test.mjs`
  的整仓复制没有排除 `scripts/` 下点开头的瞬态副本，与并发运行的
  `compose-agent-prompt.test.mjs`（会在真实 `scripts/` 写 `.tmp-neg-compose-*.mjs` 再删）
  撞出 cpSync `ENOENT`（CI 现场：`lstat '.tmp-neg-compose-l1-2898.mjs'`）。
  修法：`changelog-recorded` 的复制 filter 排除点开头文件，并在 `makeRepo()` 里种一个
  同形状文件做**确定性负向**（撤回 filter → 本函数断言当场红，不依赖竞态重放）；
  `gate-probe.test.mjs` 恢复被放宽的 `.tmp` 过滤并对 `scripts/` 点文件统一排除
  （它的 O1 用例在复制**之后**才注入 `.tmp-neg-*`，不受影响）。
- **没做 / 没验证（如实记）**：① 崩溃通知没有用 `taskkill` 做真杀进程的端到端演练
  （会真的弹通知并在本机留崩场），测试覆盖的是监听器调用的组成件；② DF-018 的 300 秒
  门槛取值仍无长期真实语料支撑，本轮只验证机制；③ 外部项目上 `scriptReachability`
  跳过后的实际体验只有合成夹具（陌生项目 + 一个未引用脚本）覆盖，没有拿真实的第三方
  项目试跑。

### 2026-12-12 扫尾加固批：DF-123 flake 收口、writeMarker 探针沙箱化、DF-115 回落判据、rules/spec-adr 摘除、论据数字扩绑、editorconfig 脱敏，测试数 2179 → 2187

本条集成六项任务（T1–T6），修法与负向证据分述如下。

#### DF-123：瞬态变异副本撞整仓复制窗口（flake 本体收口，两层防御纵深）

全量并发跑时，`compose-agent-prompt.test.mjs` ×3 与 `forbidden-override.test.mjs` ×1
往本仓 `scripts/` 写瞬态变异副本（`.neg-*.mjs`，必须落此处供相对 import），整仓
复制型测试（dispatch-coverage / dispatch-quartet / gate-claimed / gate-ledger /
gate-probe / hub-verifier 六份）的复制窗口撞上瞬态的瞬间，副本里就多出第 64 个
生产脚本；而 `syncClaimedNumbers` 的 `scripts-readme` 替换缺 `g` 标志只改 README
规模表那一处、正文那一处停在旧数 → 对照组假红
「第 478 行声称 scripts = 63，实际 64」。

修法（两层互相独立）：

- **g 标志补齐**：`dispatch-coverage.test.mjs` 的 REPLACEMENTS 里 `scripts-readme`
  补上 `g`（README 两处命中）。其余 9 个形状 2026-12-12 逐个实测出现次数：
  六个 test-files 形状与两个 roles 形状各命中 1 处，`scripts-en` 命中 2 处且已带
  `g` —— 缺 `g` 的只有这一处（修正台账原「三个生产脚本声明替换全加 `g`」口径，
  实际只有一个真缺）。
- **瞬态改名**：4 个瞬态变异副本改名 `.tmp-neg-*.mjs`。六份复制型测试的复制
  filter 都带 `/\.(mkbefore|tmp)/`（匹配任意深度的 `/.tmp` 段，逐文件核对），
  改名后瞬态即使正被复制也不会进副本；仍落 `scripts/` 下，相对 import 形态不变。
- **第三层（集成期补，锐评点名的 countFiles 口径收口）**：
  `check-claimed-numbers.mjs` 的 `countFiles()` 跳过点开头文件 —— 测试进程被杀
  时 `finally` 不执行，残留必现；`.gitignore` 只兜 git 不兜门。跳过点文件后，
  瞬态残留（`.tmp-neg-*.mjs` 以点开头）只降计数而不翻红，且与全部论据口径一致
  （生产脚本、测试文件、角色定义、规格、ADR 都不是点开头名字）。

负向证据（实测，确定性重放，不赌并发窗口）：
撤回 `g` + 注入旧名瞬态 `.neg-inject-999.mjs` → 对照组红
「[README.md] 第 478 行声称 scripts = 63，实际 64」，与原发现逐字同形；
仅恢复 `g` → 3/3 绿（①单腿足够）；仅改名 `.tmp-neg-` → 3/3 绿（②单腿足够）。
并发交叉三轮（写侧两文件与 dispatch-coverage 同时跑）：写侧 73/73、
dispatch-coverage 3/3，0 假红、0 瞬态残留。

#### writeMarker 探针写出沙箱（环境修复，无门禁语义变化）

`PROBE_ARGS.writeMarker` 喂 `/nonexistent-ow-probe/.claude/.ow-read-done`：路径是
**字符串实参**，`checkImportable` 的 env 强制机制只覆盖对象参数上的 `env` 键，
拦不住它；`writeMarker` 内部 `mkdirSync(dirname, recursive)` 于是一次跑门就在
进程当前盘的盘根重建该目录（本机与 CI 各一个，CI linux 是 runner 根目录的
`/nonexistent-ow-probe`），目录里只有门自养的 `session_id:"probe"` 标记 ——
2026-12-11 条目里「并非纯历史残留」的推断到此闭环：它是**门自养的**，不是残留。

修法（`scripts/check-structure.mjs`）：探针条目移入 `SANDBOX_ARGS`
（`[_join(_sandbox, "pwg", ".claude", ".ow-read-done"), { sessionId: "probe" }]`，
同 bumpDenials / ensureGateSecret 形态），「写盘的探针只写沙箱」从参数自觉改为
表位保证；`readMarker` 维持不存在路径（正常分支）。两处注释按事实改准。

负向证据：`gate-probe.test.mjs` 新用例把 writeMarker 移回字符串路径形态
（相对 canary）→ 门照常跑完而 canary 落在沙箱外（旧缺陷以可见形态回归）；
现行为下同一副本无 canary。正向：修复后连跑两次门，盘根目录不重建
（`stat` 前后 mtime 不变），旧门对照运行会重建（反向证明）。

#### DF-115 后半：非 git 副本的私有路径回落判据展开 glob

git 正常路径逐字节不变（`gitIgnoresPrivateDir` 仍是权威）。非 git 环境
（git archive 解包副本）问 git 得 status 128 → 旧回落 `isGitignored()` 只做
字面/前缀匹配，`tasks/runs/*` 对 `tasks/runs` 判 false → 副本跑门必报一条假红
「[tasks/runs] 私有路径未在 .gitignore 中排除」（修前实测：副本 exit 1）。
所有用副本验证的工作流此前都在绕行。

修法：新增 `isGitignoredFallback()`——把 `.gitignore` 规则编译成匹配（字面 /
尾 `/` 目录规则 / 段内 `*` / 双星 / 前导 `!` 取反后规则胜 / 前导 `/` 锚定），
候选含全部祖先前缀（git 语义：规则命中父目录则深层全忽略）与子路径探针
`<p>/.probe`（与 git 回路问同一个问题：「里面的东西会不会被提交」）。
`?` 与 `[...]` 不展开（`?` 转义成字面问号——不转义它会是正则量词，
`local?x` 对 `localx` 假绿，红队实测复现过），判 false = 保守方向，
边界在注释里如实声明（2026-12-12 红队复核后修正：段中双星实测**支持**，
与 git 语义一致；旧注释称它不支持，失真）。

负向证据：git archive 副本（非 git，含 tasks/runs/.gitkeep）跑门 exit 0、
无 `[tasks/runs]` 误报（HEAD 版门在同一副本上会红）；删掉
`tasks/runs/*` 与 `!tasks/runs/.gitkeep` 两条规则、种真实台账文件
`tasks/runs/x/ledgers/a.json` → 门红 `[tasks/runs] 私有路径未在 .gitignore 中
排除` + `[.gitignore] 未排除 tasks/runs/`（不许修成全放行的要求成立）。
四条正负证据进 `gate-probe.test.mjs` 新用例 (f)。

#### 可发布区摘除 rules/ 与 spec-adr/（决断：摘除，不建目录）

两目录从参考项目继承、本仓从未存在（git 历史 `--diff-filter=A` 空）、
ADR 职能由 `docs/adr/`（现行 5 份）承担，`rules/` 无任何文档定义内容 ——
建不出「与现行事实一致」的真内容，空壳是消红伪装。
`.untildone/checks.json` 与 `check-config.mjs` DEFAULTS 的 `publishedDirs`
同步摘除（理由全文在 check-config.mjs 注释；本仓自检逐字对账测试保持绿），
`gitignoreFatal` 里的 `rules` 绊线不动（另一张表）。
代价如实记：沿用旧默认值的外部项目不再扫这两个目录（要扫回写在 checks.json
即可）；checks.json 被 git 跟踪（`git ls-files` 实测），变更随提交入库。

证据：真实仓跑门输出从「4 处未跑」变「2 处未跑」（仅剩 local /
CLAUDE.local.md 两个合法私有路径），`✓ 已执行的 31 条检查全部通过` 措辞不变；
负向：副本种 `rules/` + 忽略规则 → exit 1 红「排除了产品本体目录 rules」。

#### 论据数字扩绑：specs / adrs / gateChecks 三个量，CLAIMS 22 → 32 条

README 的「15 份规格」「5 份 ADR」「31 条结构硬门」与 README-EN 的
「15 spec documents」「5 ADRs」「31 structural gate checks」此前没有任何机制核
（`checkDocConstants` 的「N 项检查」判据只扫中文文件清单，且不含这几个措辞）。
`check-claimed-numbers.mjs` 扩三个量：`specs`（docs/spec/ 的 .md 计数）、
`adrs`（docs/adr/ 同口径）、`gateChecks`（`CHECK_NAMES.length`，不读盘，
任何环境都判得了）。每条声明先实测再绑定：specs=15 / adrs=5 / gateChecks=31
（README 与 README-EN 现值全部与实测一致，无需改文档数字）。

负向证据：README「15 份规格」→14 → failure 点名 specs-readme（claimed 14 /
actual 15）；README-EN「31 structural gate checks」→30 → 点名 gate-en；
恢复后 failures=0。`gate-claimed.test.mjs` 10 → 14 条用例
（含 unavailable 分支：目录不在盘上判不了而不是红）。

集成期补绑（锐评点名「同一数字中文绑、英文不绑」）：README-EN 剩余两处
「31 checks」裸数（L71 能力清单行、L407 命令样例注释）补两条声明
（完整形状锚定，不用裸 `\d+ checks` 防误撞普通英语），CLAIMS 最终 32 条。
两条 mutation 实测各自红且点名。

**有意不绑的数字**（理由写在 check-claimed-numbers.mjs 头注释）：
「174 份 .md」——非 git 副本里目录回落只覆盖已知目录，绑它会让所有
archive 副本形态的验证工作流恒红（与 DF-115 同源）；「1 个调度 skill」——
skillPath 已被硬门直接核存在与形状；日期、耗时、语料数字——随本机状态漂，
不是产品常量。

#### .editorconfig 脱敏：仓库名与失效引用摘除

正文点名的其他仓库名（thunderbackup-repo / rea / new-happy-api /
BackupStudio / sessionvault）换占位描述，失效的 PROJECT-RULES § 引用删除，
全部有效约定保留、INI 语法不变。六个名字与 `§` 词界 grep 实测 0 命中；
INI 非注释行与 HEAD 逐字一致。
遗留（如实记）：「多个仓库的 .gitattributes 实测都声明了 *.psm1」一句保留 ——
数据源（那几个本机仓库）已随 2026-12-05 重装消失，不可复验，句子改写成
不点名形态但没有降级为「假设」；严格说这句现在只是转述，不是本仓可复算的实测。

#### 测试注册数与文档同步

新增测试：gate-probe ×4（writeMarker 两态 + DF-115 两态）、gate-claimed ×4
（扩绑的负向与 unavailable）、DF-123 侧 0 条（修的是既有文件）。
注册数 2179 → **2187**，13 处文档声明（README ×5 / README-EN ×5 / CLAUDE.md /
docs/GUIDE.md / validate.yml 注释）一次同步；台账 DF-123 翻转 [fixed]，
findings 分布 92/14 → 93/13，两份 README 同步。

**没做 / 没验证的（如实记）**：

- 全量 `node --test scripts/`（2187 条）在真实仓跑过（见下），但并发隔离的
  交叉验证是在快照副本上做的；Node 20 CI 版本未实测（本机 Node 26.14.0）。
- 盘根的 `nonexistent-ow-probe`（进程当前盘各一个）：删除动作见集成时实录；
  HEAD 上的旧门每次跑仍会重建，删除须在合入本修复之后。
- `checkAbsolutePaths` 非 git 回落里 `gitPublishableRootFiles`→`isGitignored`
  的字面匹配未动（其失效方向是多扫不是漏扫，与私有路径误报方向相反）。
- `dispatch-coverage.test.mjs` 元检查注释已顺手同步 rules/spec-adr 摘除后的现状。

### 2026-12-11 CI 修（run 48552761250）：五个读盘导出的探针 ENOENT，测试数 2175 → 2179

结构门在 CI（linux）上红：`checkImportable` 的导出探针给一批读盘函数喂
`/nonexistent-ow-probe`，其中 5 个导出**裸 statSync/open，读不到就抛**，探针把异常
记为失败，门 exit 1（`import 或调用导出函数时失败：ENOENT`）。本机同一批探针却是
绿的——本机磁盘上恰好有一个与探针路径同名的目录（它是**门自养的**，不是历史残留：
writeMarker 探针的字符串路径参数不走 env 强制，`writeMarker` 内部
`mkdirSync(dirname, recursive)` 每次跑门都会重建它；目录在仓库外的盘根。
2026-12-12 已沙箱化，见下一条），
`statSync` 歪打正着不炸。
**门在 CI 上的红不是门错了，是它第一次有机会说真话**：这 5 个导出在批量路径里
都有 `catch { continue; }`，单独被探针调用时却没人兜。

修法（修在**被测函数**，不豁免探针——`PROBE_THROW_ALLOW` 保持 0 条）：
读不到 = 空结果，与各自的批量 catch-continue 同语义，逐处注释写明：

- `measure-interventions.mjs` 的 `eachLine`（statSync/openSync 失败即 return，
  覆盖 `readAskTimeline` / `analyzeFile` / `readSessionDetail` 的读行路径）与
  `analyzeTranscript`（stat 失败 size=0 → 空会话）；
- `measure-ask-vs-tell.mjs` 的 `readAskTimeline` 尾部 stat（读行路径由 eachLine 覆盖）；
- `measure-execution-phase.mjs` 的 `analyzeFile`（stat 失败 bytes=0/mtimeMs=0 →
  `finalizeSession` 空会话）;
- `measure-intervention-cost.mjs` 的 `readSessionDetail`（stat 失败 size=0）。

全探针表排查（每个 `/nonexistent-ow-*` 喂点逐个实测）：同样的入参在其余
~50 个读盘导出上（`loadRecords` / `loadSubagentRecords`（stop-verify-hook.mjs）/
`probeDisk` / `sha256File` / `readHeadText`（claim-ledger.mjs）等）本就不抛、
返回空结果，无需改动。

负向证据（四个 `*.test.mjs`：新增 5 条用例 + 反转 1 条旧用例
（`analyzeFile` 的「对不存在文件抛错」改为「返回空会话」），注册数净增 4：2175 → 2179）：
每个修过的导出喂真不存在的路径（`tmpdir()` 下无父目录的文件），断言不抛且
bytes=0 / 各计数=0 / 时间戳 null；另在临时副本里把 `analyzeFile` 改回裸抛形态
（旧用例的形状）→ 探针红、点名 ENOENT。本地复现 CI 的办法：这 5 个导出直接喂
一个**不存在的盘符**下的同路径（Windows 语义与 CI linux 的
`/nonexistent-ow-probe` 等价——statSync 抛 ENOENT），修前 5 个全炸（真实输出：
`ENOENT: no such file or directory, stat ...` ×5），
修后全部返回空结果。门在该语义下 exit 0（31 条检查全过）。

配套：文档的回归测试数 13 处同步 2175 → 2179（README ×5 / README-EN ×5 /
CLAUDE.md / docs/GUIDE.md / validate.yml 注释；grep "2179" 五文件实测 13 处命中，
grep "2175" 五文件 0 命中）。

**没做 / 没验证的（如实记）**：

- 全量 `node --test scripts/`（2179 条）：一次 exit 0（`pass 2176 / fail 0 /
  skipped 3`，skip 均为既有环境门），另一次同树跑了 1 红——
  `dispatch-coverage.test.mjs` 的对照组红在「README 第 478 行声称 scripts = 63，
  实际 64」。复盘（fs.watch 实录）：`compose-agent-prompt.test.mjs` ×3 与
  `forbidden-override.test.mjs` ×1 会往本仓 `scripts/` 写瞬态变异副本
  （`.neg-compose-l1-*.mjs` 等，名字以点开头所以 git 看不见），副本必须落在
  scripts/ 下（变异体靠相对路径 import 同目录模块）；`dispatch-coverage.test.mjs`
  的 fixture 整仓复制撞上瞬态文件的瞬间，副本里就多出 64 个非测试 .mjs，而
  `syncClaimedNumbers` 的 `scripts-readme` 替换不带 `g` 标志只改第 180 行、
  478 行那处没改到 → 对照组红。**既有 flake，与本轮 5 个导出的修复无关**
  （隔离跑 dispatch-coverage 3/3 绿；再次全量 0 红）。机制实录
  （fs.watch 抓到的名字与 64/65 计数）记在此处备查，flake 本体未修——
  超出本条任务范围，欠条转台账。

### 2026-12-10 六路证据门修复集成：探针 arity、台账判据、论据数字对账、判活读侧、截断措辞；测试数同步 2153 → 2175

本条集成收口三条工作路的产出（gate / docsnum / ledger），并修复对抗票点名的 blocker
（集成时文档数字与实测脱节）。六条 finding 的修法与负向证据分述如下。

#### DF-122：探针的 arity 假象与异常吞没（`checkImportable` 机制重写）

旧机制两个洞，都是「覆盖了但结论被扔掉」：

- `eval("[" + src + "]")` 给每个实参列表**多包一层数组**：`'[a, b]'`（两个实参）变成
  `[[a, b]]`（一个实参）。JS 不查 arity，函数「没炸」就成了通过的假象——618 条探针里
  442 条的 arity 全是假的。
- `catch` 只认 `ReferenceError`，其余异常静默放过；异步 rejection 走
  `await r.catch(() => {})`，**连 catch 块都进不去**。「函数在任何输入下都炸」与
  「函数工作正常」在屏幕上同形。

修法（`scripts/check-structure.mjs`）：

- 探针值改为**实参列表本身**（`v(...a)`），求值后不再包层；
- 同步抛与异步 rejection 一律记 failures，错误类型与消息进汇总（截 140 字）；
- 同名但签名不同的导出改走新表 `PROBE_ARGS_BY_MODULE`（键 `模块:导出`，命中优先于
  两张扁平表）——`formatReport` 有 10 个模块各自实现、签名完全不同，扁平表只可能
  命中其中一个的形状；
- 唯一豁免 = `PROBE_THROW_ALLOW` 逐条登记（键必须模块限定），且豁免条目必须打印
  成提示——**不可见的豁免是另一种静默**。该表当前为空：618 条探针在新语义下全部
  不抛（2026-12-09 实测）。

负向证据（`scripts/gate-probe.test.mjs`，4 条用例，全部真跑硬门子进程）：
(a) 把求值改回旧双层包裹 → 门红且输出具体 `TypeError`（`formatReport` /
`makeNonce` 等的 arity 假象以可见形态回归）；(b) 夹具导出同步 `throw TypeError` →
门红并点名模块与导出；(c) 夹具返回 rejected Promise → 门红；(d) 登记
`PROBE_THROW_ALLOW` 后同一条炸法不进违规但**必须打印豁免提示**，撤销登记后
同一炸法必须红。

#### DF-122 第二半：台账判据补洞（`checkLedger` 两条硬判据）

旧判据 `^(DF-\d{3}) \[` 让两类标题**从解析里静默消失**：编号后带字
（`### DF-021 的残留风险 [open] …`）与完全没有 `[状态]` 段（`### DF-069 修了：…`）。
实测 HEAD 上台账 126 个 `^### DF-` 标题里 5 个是这种形状，而状态枚举、open 计数、
README 对账全部看不见它们。修法（「新债严、旧债宽」分界）：

- **判据一（标题格式）**：每个 `^### DF-` 标题必须形如 `DF-三位数字 [枚举状态]`，
  否则红。格式不合的标题会被所有统计静默跳过——改标题，不加宽容解析。
- **判据二（开放条目的状态行）**：状态属于开放类（open / triaged / scheduled /
  partially fixed）的条目，正文必须有 `**状态**：` 行；已收口条目（fixed /
  wontfix）豁免——实测 122 条严格条目里 95 条没有状态行且全部已收口，
  给它们补零信息状态行是用格式噪声换绿灯。

台账本体已按新判据整理（`tasks/dev-findings.md`）：122 个标题全部合规
（fixed 92 / open 13 / partially fixed 7 / wontfix 10，triaged 0），开放类 20 条
全部有 `**状态**：` 行。另按台账自己的证据纪律给五条 fixed 条目（DF-006 / DF-010 /
DF-056 / DF-087 / DF-069）补「证据已不可复核（2026-12-10 补注）」——数据源随
2026-12-05 重装消失，**「不可复核」不等于「没有」**，原始数字保留。

负向证据（`scripts/gate-ledger.test.mjs`，8 条用例，最小台账夹具 + 真跑硬门）：
编号后带字 / 缺 `[状态]` 段 / `[bogus-state]`（带连字符，旧窄正则的洞）/
`[partially fixed]` 计入开放类 / 开放条目缺状态行 / 标题正文矛盾——六条全部
门红且点名；合规台账对照组零 dev-findings 违规；fixed 条目缺状态行不红。

#### DF-109 最小版：论据数字与产生它的计算绑定（`checkClaimedNumbers` 新检查）

README / 台账里当**论据**用的数字（「共 N 条 finding」「+ N 个测试文件」）从来没有
机制核过——DF-109 记了同一形态重复四次，每一次都是事后人工发现，没有一次被门抓住。
新检查（`scripts/check-claimed-numbers.mjs` + `check-structure.mjs` 的
`checkClaimedNumbers` + `check-config.mjs` 的 `CHECK_DOMAINS` 登记
`claimedNumbers: 'product'`）：声明（`CLAIMS` 22 条，本仓的句子）→ 取数
（`stopHookStats` / `findingsStats` / `countFiles`，口径与 README 的复算命令逐字一致）
→ 比对（`scanClaimedNumbers`）。三种结果三种处置：

- 数字对不上 → failures → 门**红**；
- 数据源不在盘上（干净 clone 没有 gitignore 掉的运行台账）→ unavailable →
  打「本轮判不了」，**不计入通过**——「判不了」不等于「没有」；
- 声明匹配不到（措辞改了）→ misses → 提示，判据不许静默失去输入。

`CHECK_NAMES` 由 30 变 31；五个导出已登记进 `checkImportable` 的参数表与注册表
（2026-12-10 集成时补——四个纯读盘函数进 `PROBE_ARGS` 实际调用，`CLAIMS` 是
冻结数据登记在 `REGISTERED`）。本检查上线当天就抓到了真红：集成时 README 六处
`testFiles = 58` 对不上实测 61（见下方「集成同步」）。

负向证据（`scripts/gate-claimed.test.mjs`，10 条用例）：取数口径三条
（「判不了=null、0 是合法值」、严格标题计数、后缀过滤）+ CLAIMS 五量形状 +
数字不符 → failures（带 claimed / actual / line）+ 数字一致 → 不进 failures +
数据源缺失 → unavailable 且与 failures 互斥 + 措辞漂移 → misses；端到端在整仓
副本里把 README 的「共 N 条 finding」改错一位 → 硬门红并点名声明 id。

#### DF-055：截断后「整个文件范围内没有」的陈述失实（措辞修法，拦截力不变）

`stop-verify-hook.mjs` 的 `verdictFor()` 硬编码 `truncated: false`：transcript 的
8 MB 有界回溯明明只读了尾部，判定照样写「整个文件范围内没有任何 X 调用」。
修法受 DF-108 的实测反驳约束——直接把 `truncated` 透传成 `UNKNOWN` 会让 3 条本该
block 的真实会话变 allow（那 3 条按整文件全读核对**真的没有证据**）。把「措辞错」
修成「漏判」是本仓最反对的形态，所以走新参数 `truncatedPolicy: 'no-evidence'`：
档位与拦截力**完全不变**，只有「整个文件范围内」换成「本次只回溯了尾部 X MB
（上限 Y MB），更早部分未读」（`verify-claims.mjs` 的 `truncationWindowNote`，
窗口字节数拿不到时退回不举数字的说法，不编 MB 数）。`classifyEvidence` 默认口径
（`truncatedPolicy: 'unknown'`）一个字不改，CLI 判据不受影响。

负向证据（`stop-verify-hook.test.mjs` 5 条 + `verify-claims.test.mjs` 7 条）：
`no-evidence` 口径下档位仍是 `NO_EVIDENCE`（不退回 UNKNOWN）；reason 带窗口
大小与上限且不再声称「整个文件范围」；未截断时与默认口径逐字相同；窗口字节数
未知时不编 MB 数；负向用例证明「若退回默认分支档位会变 UNKNOWN——本仓拒绝那种修法」。

#### DF-107 读侧收尾：doctor 内联路径不再把「见证写不出来」说成「没在工作」

写侧静默已在 `87d3b89` 修掉（`87d3b89`：判活见证写失败不再静默）。本轮收尾读侧
最后一条路：`overwatch.mjs` doctor 的内联 `healthCheck` 调用原来只传
`readProcWitness()`（把所有读失败折成 null），「见证文件在、但读不出」被说成
「没有见证」。现在传 `readProcWitnessDetailed()` + `procWitnessState`，并把
`healthCheck` 给出的 `witnessOnly`（心跳正常、只有见证层坏）渲染成
「在工作，但判活见证写不出来（判活依据不可信）」，与「没有在工作」**分开说**；
witness 层的显示值（「上一轮写失败 / 正常」）不再套「上次 X 前」的年龄措辞。
配套：`watch.mjs` 的 `runTick` 把写侧事故覆盖写进 `state.lastTickErrors`
（成功一轮清空——描述现状，不是历史），`healthCheck` 读到非空即判不健康；
`loadState` 与 `healthCheck` 对该字段各做一次形状校验（坏文件把「看不见」换成
「`--health` 抛错」比原缺陷更坏）。

负向证据（`watch.test.mjs` 6 条 + `overwatch.test.mjs` 1 条）：写失败落进
state.json 且 `--health` 能看见；下一轮成功清掉留痕；坏 state.json 不许把
`--health` 炸掉；proc.json 正常时不误伤；doctor 内联路径把「见证读不出」说成
读不出；doctor 的 verdict 与总结行把「见证写不出来」与「没在工作」分开。

#### 文档假话订正（DF-038 的第四次变体）

`docs/CAPABILITIES.md` §3.5、`templates/pre-write-gate.settings.json`、
本文件 2026-11-19 条目三处仍写「`question-audit.mjs` 主分支硬编码只认
`AskUserQuestion`，只有 `ExitPlanMode` 的会话闸门数 1、审计数 0」——而
`53d007f` 已让主分支走 `isAskToolName()` 并加了 `ExitPlanMode` 分支。实测
（`node -e` 直接调 `scanSession()`，transcript 只含一条 `ExitPlanMode`）：

```
{ "askCalls": 1, "distinctQuestions": 1, "firstAsk": 1, "questionsKnown": 1 }
```

三处改为「三处实现不同、行为一致」，历史条目不改写正文，加【2026-12-08 更正】
指向本条。同批：`docs/CAPABILITIES.md` 的 `install-watcher.mjs status` 补三档
退出码语义（`0` / `1` 安装坏 / `2` 存活坏，处置不同）；`check-links` 实测
174 份 .md / 150 链接 / 0 断链，两处「170 份」订正。

#### 集成同步（本条提交当场修的 blocker）

三条工作路并发收尾后，测试注册数从 2153 漂到 2175（`gate-probe` / `gate-ledger` /
`gate-claimed` 三个新测试文件 + 四份既有测试文件新增 22 条用例，共 61 个文件），
而文档停在 2153 / 58——对抗票点名的 13 条违规，全部是这一处脱节，集成时一次改齐：

| 文档 | 写点 | 原文 | 实测 |
|---|---|---|---|
| `README.md` | 徽章 / 规模行 / 运行段 / 贡献段 / 代码量表 | 2153 条 ×4、58 个测试文件 ×3 | **2175 条 / 61 个测试文件** |
| `README-EN.md` | 徽章 / 规模行 / 运行段 / 贡献段 / 代码量表 | 同上五处 | 同上 |
| `CLAUDE.md` | 常用命令注释 | 2153 | 2175 |
| `docs/GUIDE.md` | 测试数声明 | 58 个文件 / 2153 条 | 61 个 / 2175 条 |
| `.github/workflows/validate.yml` | 硬门注释 | 2153 | 2175 |

取数命令：`node -e "import('./scripts/regression-count.mjs').then(m => m.countRegisteredTests('scripts').then(console.log))"`
→ `count: 2175, files: 61, errors: 0`（win32 与 linux 平台同数，门在报红时已复数）。
testFiles 六处由 `checkClaimedNumbers` 的六条声明对账（61）。

另两处集成修复：

- `check-structure.mjs` 的 `checkLedger` 注释里两处快照数已过期
  （「开放类 19 条」「98 条没有状态行」），按 2026-12-10 复算改为 20 / 95
  （122 条严格条目：closed 102 条里 7 条有正文状态行）。
- `check-config.test.mjs` 两处夹具（`makeProject` / `makeAlienProject`）的
  import 闭包清单补 `check-claimed-numbers.mjs`——`check-structure.mjs` 新
  import 它之后，旧夹具在临时项目里 `ERR_MODULE_NOT_FOUND` 崩，与 2026-11-22
  的坑同型第二次，注释已记。

#### 验证（全部真实跑，本机 2026-12-10）

- `node scripts/check-structure.mjs` → **exit 0**，「✓ 已执行的 31 条检查全部通过」
  （4 处未跑为既有目录缺失：`rules/` / `spec-adr/` 不存在、两个本机私有路径跳过）。
- `node --test scripts/` → **exit 0**：`ℹ tests 2175 / pass 2172 / fail 0 /
  skipped 3`（3 条 skip 全在 `entry-symlink` / `pre-write-gate` /
  `probe-parser-divergence.test.mjs` 的环境门，与本轮改动无关，49.2s）。
- `node scripts/check-links.mjs` → exit 0，「扫描 174 份 .md，检查 150 个相对链接，
  0 个断链」。
- 负向证据四组（临时副本 `git archive HEAD` + 工作树改动覆盖，真实输出）：
  (a) README 的 `+ 61 个测试文件` 改成 59 → 门 exit 1，点名
  「第 180 行声称 testFiles = 59，实际 61（声明 test-files-readme-size）」；
  (b) 从 `REGISTERED` 删掉五个导出的登记行 → 五条「未登记」提示原样回归；
  (c) 删掉 DF-019（open）的 `**状态**：` 行 → 门 exit 1，点名
  「DF-019 标题是 [open]（开放类），正文没有 `**状态**：` 行」；
  (d) CLAUDE.md 的 2175 改回 2153 → 门 exit 1，报「回归测试数写的是 2153，
  实跑注册 2175 条（61 个文件）；换成 linux 平台也是 2175 条」。四组恢复后均回到 exit 0。

**没做 / 没验证的（如实记）**：

- README 里未绑定机制的数字（15 份规格、5 份 ADR 等）未逐条实测——本轮任务范围
  是门点名的写点；机制覆盖面见 `check-claimed-numbers.mjs` 文件头的「没覆盖什么」。
- `INTENTIONALLY_PROBED_FREE` 与 `PROBE_THROW_ALLOW` 两张表相对 HEAD 零新增条目
  （逐字节 diff 复核；后者在本轮是**新出现的空表**，0 条豁免）。
- 非 git 副本（`git archive` 解包形态）跑硬门会在 `tasks/runs` 私有路径判定上报
  一条既有红（问 git 拿到 128 → 字面回落 → 判据看不见 `.gitignore` 的目录规则，
  DF-115 记过的形态）；负向验证副本以移除 `tasks/runs` 空目录对齐
  `dispatch-coverage.test.mjs` 夹具形态绕开，门本体未改。
- 三个 gate 测试文件每条用例跑一次真实门子进程，全量套件时长从 ~46.6s 涨到
  ~49.2s（实测 2175 条 49.2s）。共享基准副本的优化未做（保持每用例独立）。


**背景**：DF-038 的假话在 `53d007f` 之后换了三次形状，每次都被验收或人工抓住。
这次核对发现仍有三处（`docs/CAPABILITIES.md`、`templates/pre-write-gate.settings.json`、
本文件 2026-11-19 条目）在写「`question-audit.mjs` 主分支硬编码只认 `AskUserQuestion`，
只有 `ExitPlanMode` 的会话闸门数 1、审计数 0」——而 `ExitPlanMode` 分支正是同一提交
`53d007f` 加的。也就是说，**这句纠正假话的话本身，在写下的同一提交里就成了假话**。

实测（本机 2026-12-08，`node` 直接调 `scanSession()`，构建一条只含
`tool_use: ExitPlanMode` 的记录）：

```
{ "askCalls": 1, "distinctQuestions": 1, "firstAsk": 1, "questionsKnown": 1,
  "forms": ["exit-plan-mode"] }
```

`53d007f^` 的 `question-audit.mjs` 里 `ExitPlanMode` 出现 0 次，`53d007f` 的 diff 同时
加入了 `import { ... isAskToolName } from './pre-write-gate.mjs'` 与该分支 —— 三处文档
与代码在同一提交里互相矛盾。

#### 修法

- `docs/CAPABILITIES.md` §3.5 判据表：`question-audit.mjs` 一行改为「同两个名字，走
  `isAskToolName()`」+ 实测数字；保留「三处实现不同、行为一致」这半边真话
  （`measure-ask-vs-tell.mjs` 确实没 import 它，验收 2026-11-20 指出的是这一点）。
- `templates/pre-write-gate.settings.json` 的 `_how_to_enable`：同样改为行为一致 + 实现
  不同的准确描述，并注明旧句在 `53d007f` 之后不成立。
- 本文件 2026-11-19 条目**不改历史正文**，在表行末尾加「2026-12-08 更正」指向上面这段。
  CHANGELOG 是历史记录，改写旧条目等于篡改「当时我们相信什么」——那本身就是一种假话。

#### README 数字订正（全部当场复算）

| 位置 | 原文 | 实测 | 复算命令 |
|---|---|---|---|
| `README.md:526` / `README-EN.md:408` | 57 个测试文件 | **58** | `git ls-files 'scripts/*.test.mjs' \| wc -l` → 58 |
| `README.md:525` | 170 份 `.md` | **174** | `node scripts/check-links.mjs` → 「扫描 174 份 .md」 |
| `docs/CAPABILITIES.md:54` | 170 份 | **174** | 同上 |

`README-EN.md:407` 早已写 174 —— 同一事实中文 README 与英文 README 各写一个数，漂了两轮。
这正是 DF-109 记的形态（论据数字不可复算），不是孤立笔误。

#### `install-watcher.mjs status` 退出码三档补进能力清单

`scripts/install-watcher.mjs:180-197` 自 DF-070 起就是三档（`1` = 安装坏 / `2` = 存活坏 /
`0` = 正常），而 `docs/CAPABILITIES.md:43` 仍写「已安装 / 未安装」。已补齐三档与处置差别。

#### `checkClaimedNumbers`：CHECK_NAMES 30 → 31（由 gate 工作路实现，本条只同步文档侧）

新的 `checkClaimedNumbers` 检查进入 `scripts/check-config.mjs` 的 `CHECK_DOMAINS` 后，
`CHECK_NAMES` 由 30 变 31。硬门的「N 项检查」对账只认中文「N 项检查 / N 条检查」，
**英文与「N 条结构硬门」不在它的正则里**。这不是推测，是 A/B 实测：在临时副本里把
`CHECK_NAMES` 留在 30、只改文档，门只报两行——

```
[README.md] 第 68 行写「31 项检查」，实际 30 条（CHECK_NAMES）
[README.md] 第 524 行写「31 项检查」，实际 30 条（CHECK_NAMES）
```

`README.md:479`、`README-EN.md:71/:359/:406` 全部**没有被抓**。所以本轮把

| 文件 | 行（改前） | 原文 |
|---|---|---|
| `README.md` | 68 | 「30 项检查」 |
| `README.md` | 479 | 「30 条结构硬门」 |
| `README.md` | 524 | 「结构硬门：30 项检查」 |
| `README-EN.md` | 71 | 「30 checks」 |
| `README-EN.md` | 359 | 「30 structural gate checks」 |
| `README-EN.md` | 406 | 「structural gate: 30 checks」 |

六处一起改成 31，不依赖门去抓。（改后这六处与 `CHECK_NAMES` 的重合面只剩能被门抓的
`:68` / `:524`；另外四处只能靠人记得改——这是硬门现有覆盖面的事实，不是新发现。）

**注意**：本条目写时 `checkClaimedNumbers` 尚未合入（并行工作路）。31 这个数在集成后
以 `node -e "import('./scripts/check-config.mjs').then(m=>console.log(m.CHECK_NAMES.length))"`
的实测为准。**在那之前，这两处会红**——这是预期中的红，不是回归。

**测试条数联动**：如果集成阶段落地本报告里那条 `question-audit.test.mjs` 用例，
注册数 2135 → 2136，门会点名 7 处（`README.md` ×2、`README-EN.md` ×2、`CLAUDE.md`、
`docs/GUIDE.md`、`.github/workflows/validate.yml`）要求同步。实测输出：
```
[README.md] 回归测试数写的是 2135，实跑注册 2136 条（58 个文件）；换成 linux 平台也是 2136 条 → 与平台无关，是漏改文档
```
（同样形态共 7 行，恰好覆盖 TALLY_SITES 的 7 个条目：`README.md` ×2、`README-EN.md` ×2、
`CLAUDE.md`、`docs/GUIDE.md`、`.github/workflows/validate.yml`。）

#### 验证

改前基线（临时副本，`git archive HEAD` 解出，2026-12-08 实测）：
`check-structure.mjs` **exit 0**，汇总行为
`✓ 已执行的 30 条检查全部通过（3 条只跑了一部分：另有 5 处因目标不存在而未覆盖）`
（副本里 `rules/`、`spec-adr/` 等目录不在盘上，所以不是「无跳过」的措辞）。

改后（同一副本应用本轮全部文档改动）实测 `check-structure.mjs` **exit 1**，
且**只有**上面预告的两行红 —— 没有引入任何别的违规：

```
✗ 2 项违规：
  [README.md] 第 68 行写「31 项检查」，实际 30 条（CHECK_NAMES）—— …
  [README.md] 第 524 行写「31 项检查」，实际 30 条（CHECK_NAMES）—— …
```

**再模拟 gate 路落地**：在同一副本的 `check-config.mjs` 的 `CHECK_DOMAINS` 里加一行
`checkClaimedNumbers: 'universal'`、`check-structure.mjs` 的 `CHECKS` 表里加同名空实现
（只为对齐注册表，不模拟判据本体），`CHECK_NAMES.length` = 31，再跑门：

```
✓ 已执行的 31 条检查全部通过（3 条只跑了一部分：另有 5 处因目标不存在而未覆盖）
```

exit 0。即：**本轮改的六处 31 与 gate 路的 31 是对得上的**，集成时不需要再动这些数字
（除非 gate 路最终没合入 —— 那时要把六处改回 30）。

`node scripts/check-links.mjs` → `扫描 174 份 .md，检查 150 个相对链接，0 个断链`，exit 0。
模板 JSON 经 `JSON.parse` 校验通过（`pre-write-gate.test.mjs` 的两条模板用例读的就是它）。

`question-audit.test.mjs` 拟新增用例的负向验证（在临时副本里做，测试文件本身不归本路）：
加入用例后 75/75 绿；把 `question-audit.mjs` 的 `ExitPlanMode` 分支条件改成
`false &&`（等价于退回旧口径）→ **恰好该用例 1 条红**（74 pass / 1 fail），
恢复后 75/75 绿。说明这条用例不是空断言。

**没做 / 没验证的**：

- `question-audit.test.mjs` 缺一条专属的「只含 ExitPlanMode」用例（该文件 0 处
  `ExitPlanMode`）；现有覆盖只在 `pre-write-gate.test.mjs` 的跨模块对账两条用例里。
  测试文件不归本文档路，用例规格已写进交付报告，由集成阶段落地。
- README 的 13 处「2135」写点里 6 处完全没被核对（`README.md:478/:526/:551`、
  `README-EN.md:186/:359/:408`）—— `checkTestCount` 每个条目只 `text.match()` 首个命中。
  它们当前值正确，但下一次加测试仍会漂，归 DF-109 的 `checkClaimedNumbers` 覆盖面。
  本轮未逐处改动，也未扩展门的核对范围。
- **`README.md:526` / `README-EN.md:408` 的「2135」没改**：这是有意留的 —— 如果集成阶段
  落地上面那条新用例，这些写点要一起变 2136；先改成 2136 会在用例没落地时变假。
  集成时以门点名的 7 处为准一次改齐（见上文「测试条数联动」）。

### 2026-12-05 台账表把并列分类写成子集（DF-120）；`productRepo=false` 会静默跳过 12 条自管规矩（DF-121）

#### DF-120：`observed-only` 不是 `allowed` 的子集

「边界二」两张口径表里用了 `↳ 其中 `observed-only`` 这种缩进，那是**子集**的写法。
实测是并列：

```
口径A：allowed 354 + blocked 2 + observed-only 6 = 362 = 总数
口径B：allowed 424 + blocked 3 + observed-only 6 + allowed-user-intervened 6 = 439 = 总数
```

若 `observed-only` 真属于 `allowed`，两项相加会超过总数。实测没有。

**这个错误是从旧版 README 直接继承的** —— 重写那张表时照抄了缩进，没有验算。
教训：**改写表格时最容易继承的是排版，而排版在表达一个语义主张。**

- 修法：去掉 `↳ 其中`，四个 outcome 平铺，并在表下写明加总算式让下一个人能当场验。
- 同时补回口径 B 原先被我漏掉的 `mode` 缺失 214 行（历史记录不该悄悄少一行；
  114 + 111 + 214 = 439 也对得上）。

#### DF-121：`productRepo` 为假时，12 条最核心的自管规矩整体静默跳过

这是**有意的设计**（依据 DF-046：别人项目里没有这些对象）。但副作用是：
在本仓自己的仓库里，只要 `.untildone/checks.json` 丢了或写错，
12 条自管规矩全部跳过，**输出只有一行小字，退出码仍是 0** ——
与「门绿了，但它什么都没核」同源。本仓当前写了 `productRepo: true`，所以是跑的；
这条登记的是默认值的静默失效面，不急着改。

验证（2026-12-05 实测）：`check-structure.mjs` 30 条全过；
`node --test scripts/` **2135 条（2132 pass / 0 fail / 3 skipped）**；
`check-links.mjs` 174 份 md、150 链接、0 断链。

### 2026-12-05 CHANGELOG 硬门里「hash 已记录就放行」从来没生效（DF-118）；文档测试数漏改（DF-119）

本机 2026-12-05 因断电损坏重装系统（`C:` 格式化），复核时发现三件事。

#### DF-118：`isRecorded` 定义了却从没被调用

`checkChangelog()` 的注释写着判据有三个条件 ——「没动 CHANGELOG + 改了源码/规格 +
**没被任何 hash 引用**」，代码只实现了前两个。`isRecorded` 与 `recorded` 在
`scripts/check-structure.mjs` 2507–2511 行定义，全文再无引用。

后果：**唯一的合法补记路径（在 CHANGELOG 里写上该提交的 hash）根本不生效**，
补了照样红，只能新开一个改 CHANGELOG 的提交去挪边界。而「用 hash 当锚点」
正是这条门写在注释里的设计依据。

- 修法：循环里加 `if (isRecorded(h)) continue;`。
- 新增 `scripts/changelog-recorded.test.mjs`（3 条）。**修前跑它：正向那条红、两条负向一红一绿**
  —— 证实缺陷真实存在，不是补了个没人验的分支。
- 修后 3/3 绿，其中第 3 条专门防「有一条记录就全放行」这种过度修正。
- 测试环境的一个坑：最小仓库不写 `.untildone/checks.json` 的 `productRepo: true` 时，
  门把仓库当成「别人的项目」，**changelog 这条整体跳过**，负向测试会变成假绿。
  第一版测试就栽在这里。

#### DF-119：加了 3 条测试后，6 处声明全没跟着改

`checkTestCount` 报出 `README.md` / `README-EN.md` / `CLAUDE.md` / `docs/GUIDE.md` /
`.github/workflows/validate.yml` 里 2132 应改 2135（57 → 58 个测试文件）。
这是这道门的正常输出，记下来只是留痕。

#### 复核时改掉的四处「不可复核的断言」

`C:` 重装抹掉了 `%LOCALAPPDATA%/Overwatch/stop-hook/`（运行台账，gitignored，本来就不进版本库）。
于是 README「边界二」、`docs/CAPABILITIES.md`、`docs/adr/0005-stop-hook-scope.md`、
`docs/roadmap.md` 里那句「真实项目真实会话的真实拦截 = 0」失去了可复算性。
**结论本身站得住**（ADR 里有手工归因：真 UUID 会话 `106aa1ae…` 的 transcript 落在
`hook-e2e-sandboxes-PC3-proj` 下），但那个目录一并没了，本机再也核不出来。
四处都改成「没有一条能被确认为真实拦截」并注明依据不可复算（DF-116）。

同时把 README 里「439 条台账」按两种口径重写：口径 A 是仓库内可复算的 362 条，
口径 B 是含已丢失本机台账的 439 条历史值。原先把两处合计当成「任何人都能重跑」是错的。

**没有把「判不了」继续写成「没有」** —— 这是本项目最不想犯的那个错。

验证（2026-12-05 实测）：`check-structure.mjs` 30 条全过；`node --test scripts/`
**2135 条（2132 pass / 0 fail / 3 skipped）**；`check-links.mjs` 174 份 md、150 链接、0 断链。

### 2026-11-30 README 进度同步到 2026-11-30，数字全部重测（`3de50a3`）

按规范库 `PROJECT-RULES.md` §9.2 的七区块骨架同步两份 README，数字逐项重测。

**收工台账口径改了**（中英同步）。旧口径把 `action:"block"`（请求要拦）与
`outcome:"blocked"`（真拦住）混在一起数，得到 8；现在只数后者 —— 3 条，
且真实项目真实会话的真实拦截仍是 0。README 里附了可复算命令。

**`needs` 覆盖**（中英同步）：16 个 job 里 2 个 → 7 个 job 里 3 个带 `needs`（2026-11-30 实测），
并注明「分母随本机 job 数变，不是产品常量」——防止下次又被当成固定值引用。

**`verify-claims` 五档**（英文版）：192 条断言 / 80.7% UNCHECKABLE →
21 条可核对断言 / 56 个 transcript / SUPPORTED 52.4%。保留旧数字并说明
「形状相同、计数不同」不是矛盾，是不同语料。

**规模表**：补上 62 脚本 / 57 测试文件 / 2132 测试 / 30 硬门 / 13 角色 / 15 规格 / 5 ADR。

**模块表补 6 行**（这几轮新增但 README 没记）：交付裁决 / 四元组检查 / 五个走量指标 /
判活端点 / 单例守卫，以及两条如实的「没做」：论据数字可复算的门（DF-109）、GUI/安装包/Release。

验证（2026-11-30 实测）：`check-structure.mjs` 30 条全过；`node --test scripts/` 2132 条
（2130 pass / 0 fail）；`check-links.mjs` 174 份 md、149 链接、0 断链。

**本条目补记时发现的账本错误**：README 同一行既写「共 120 条 finding」又写「89 fixed + 17 open」，
两数对不上；台账实测 **115** 条（89 fixed / 17 open / 5 wontfix / 3 partially fixed / 1 triaged）。
已改为 115 并附复算命令。硬门不核这一处，所以它一直没被抓住 ——
这正是 DF-109 记的形态（论据数字不可复算），不是孤立笔误。

### 2026-11-29 判活见证写不出来时不再静默；私有路径判据改成问 git（DF-107 / DF-115）

### DF-107：`proc.json` 写失败是静默的，而判活**全部**押在它上面

`writeProcWitness` 写失败时只 `return { ok:false, ... }`，而**两个调用点都丢弃返回值**。
实测（把 `proc.json` 做成目录）：`runTick({dryRun:true})` 返回 `errors: 0`，
日志 5 行里 0 行提 proc，而 `proc.json` 仍是目录。

风险在于 DF-092 之后判活的**唯一入口**就是它里面的 nonce/endpoint。
它写不出来时，`--health` 会拿一份过期或缺失的见证做判定 —— 正是 DF-028 要消灭的形态。

- `claimOwnership` 现在返回 `{ proc, ownerWriteError }`；`runTick` 消费它，
  写失败时记 ERROR 并进 `summary.errors`（**不打断这一轮** —— 见证是判活的依据，
  不是这一轮要不要发通知的依据）。
- 新增 `readProcWitnessDetailed()`，把「不存在 / 读不出 / 坏掉」分开：
  `readProcWitness` 把它们全折成 `null`，于是 `--health` 对「文件在但被占用读不出」
  也说「没有进程见证（proc.json 缺失）」—— 指错了方向，处置该是查占用而不是重启。
- 测试 3 条，负向验证三处回退 → 三条全红。

### DF-115：私有路径判据问错了问题

硬门报 `[tasks/runs] 私有路径未在 .gitignore 中排除`，但 git 自己的答案是分裂的：
```
git check-ignore -q tasks/runs               → 退出 1（不忽略）
git check-ignore -q tasks/runs/deep/x.json   → 退出 0（忽略）
```
目录名本身不算被忽略，但里面**任何东西**都进不了仓库 —— 而「私有路径」这条规矩的
目的正是后者。旧判据 `isGitignored` 只做字面/前缀匹配，问的是前者。

`.gitignore` 不能改成 `tasks/runs/`：那会排除目录本身，`!tasks/runs/.gitkeep`
就救不回来（gitignore(5) 的硬限制，本仓注释里已有实测记录）。**规则是对的，判据太窄。**

修法：探针目录内的真实子路径（`<dir>/.probe`）去问 `git check-ignore`。

**一个中途的错误**：第一版我加了 `tasks/runs/` 规则想让目录本身被忽略，结果
`.gitkeep` 也变成被忽略、反而加不进去 —— 正是原注释警告的陷阱，我自己踩了一遍。

附带：补上 `tasks/runs/.gitkeep`（`.gitignore` 早写了 `!tasks/runs/.gitkeep` 承诺它，
但文件一直不存在）；删掉 `tasks/runs/ow-entry-sym-*` 两个符号链接测试残留
（其中一个含悬空链接 `scripts-link -> /d/Projects/Overwatch/scripts`）。

---

CI run 46246299891 有 4 条红。**没有一条是「CI 环境特殊」** ——
四条都是夹具把本机状态当成了判据的一部分，或判据测不出它声称的属性。

### DF-111：三条 `DF-076` 测试依赖本机 `~/.claude/projects`

它们只设了 `OVERWATCH_STATE_DIR`，**没设 `CLAUDE_PROJECTS_DIR`**，于是 `doctor` 的
`transcripts` 那一项仍去读本机真实目录。CI runner 上没有它 → 那项判「根不存在」→
总结行前缀变成另一句，而这三条测的是 **watcher**，与有没有会话记录毫无关系。
一台新装的开发机同样会红。

修法：每条注入一个空的 projects 根。验证用 `HOME=<空目录>` 模拟 CI，
是确定性的，不靠 CI 碰运气。

### DF-112：那条性能测试从设计上就测不出复杂度

三步，每步都推翻上一步：

1. 先以为是 CI 噪声 → 改成 5 轮中位数 + 阈值 6→12。
2. **负向验证时发现注入 O(n²) 后测试照样绿**，继续查以为找到引号外的真 O(n²)。
3. **再量一次又否掉了**：真 O(n²) 与线性在 32 倍长度下的比值是 **8.2 vs 11.9** ——
   V8 的 rope 优化让墙钟无法区分两者。所以无论阈值取 6 还是 12，
   它测的都是「这次 GC 有没有撞上」。

一个测不出目标属性的测试比没有测试更坏：它提供「已覆盖」的错觉。
改成**确定性的语义属性** —— 引号内同一逻辑内容、不同 padding 必须得到同一签名
（200 与 6400 字符 → 都是 `81baba1b8c65`），无时间无阈值，900ms → 12ms。
负向验证：去掉长串替换 → 立刻红（16ms）。

### DF-113：`.gitattributes` 这类**无扩展名**的文件从来没被绝对路径判据扫过

判据是 `['.md','.mjs','.js','.json','.yml','.yaml','.txt'].includes(extname(f))`，
而 `extname('.gitattributes')` 返回**空字符串** —— 整类隐形。
实测代价：有人往它的注释里写了一句本机绝对路径，硬门全程绿，直到手工 `grep` 才发现。

这不是「漏一个文件名」，是**筛选维度缺了一个**：按扩展名筛，无扩展名文件就整类不见。
修法：抽出 `isScannable()`，把「无扩展名但会随仓库发出去」的文件单独列一份
（`.gitattributes` / `.gitignore` / `.editorconfig` / `.npmignore`）。

负向验证：把路径写回 `.gitattributes` → 硬门红且点名该文件第 36 行。
**修复过程中它立刻抓到了我自己刚写进 `check-structure.mjs` 注释的同一个路径** ——
判据生效的最直接证据。

### DF-114：`DF-076` 那条「watcher 不健康」测试断言「必定说不健康」，而它依赖的启动器产物被 gitignore

`watcherUnhealthy` 要求 `launcherPresent === true`，而启动器位置固定为
`scripts/install/start-watch.vbs` —— 那是**生成产物，`.gitignore` 明确忽略**
（真源是 `.vbs.template`）。于是本机跑过安装器就绿、CI checkout 必然红。
那条断言实际依赖的是「我本机跑过一次安装器」。

修法**不是放松判据**，是让它覆盖两种真实状态：装了 → 必须说「没在工作」且绝不许
同句说「前提齐了」；没装（合法状态）→ 不许下「没在工作」这个结论，但必须交代那一项。
验证在**两种环境**各跑一遍（`mv` 走产物模拟 CI checkout），都 4/4 绿。

**一个中途的错误也记下**：第一版我写成 `assert.ok(saysUnhealthy || saysChecked)` ——
那是真的放松了判据，两种状态都只要求「说了点什么」。发现后改成按环境分支，
每个分支的断言都比原来更具体。

---

### 2026-11-25 多 Agent 审计：修掉我自己引入的「永久判绿」，并推翻本轮 11 条修法设计（DF-106 / DF-107 / DF-108 / DF-109）

用 Workflow 编排了 6 个分诊视角 + 3 个根因角度 + 29 个独立反驳者（43 个 Agent）。
其中 5 个撞到上下文上限卡死，已停止并保留 38 份结果。

### 修了什么（DF-106，**我自己 DF-102 引入的退化**）

`runTick` 在 tick 开头写 `tickStartedAt`，只在 tick 成功跑完后被 `saveState` 覆盖 ——
于是「开始一轮 → 写标记 → 崩」留下的现场是「心跳 N 小时前 + 标记刚刚」，
而 `healthCheck` 对这个标记**没有年龄上限**。实测（心跳 3 小时前 + 标记 1 秒前）：

```
healthy = true  <- 进程已死 3 小时
判定：「正在跑一轮，已经 1 秒」，处置「什么都别做」
```

**它比原缺陷更坏**：DF-102 之前至少 exit 1 且说「卡住了」。而且它正好短路了
DF-054 的检测手段 —— DF-054 的死法就是「死在 tick 里」（SIGABRT 在 scanAll 上），
那正是唯一会留下 `tickStartedAt` 的现场。

修法两处，缺一不可：`TICK_STALE_MS = 15 * MINUTE` 给标记加年龄上限
（本机长 tick 实测 200 秒，15 分钟是它的 4.5 倍）；tick 成功后
`delete state.tickStartedAt`。测试 3 条，负向验证已执行。

### 没修什么（以及为什么）

**本轮 13 条 open finding 里，「修法」列 11/11 被独立反驳者推翻。** 三个最贵的：

- **DF-055**：我的修法（透传 `truncated` 让判据从 `NO_EVIDENCE` 变 `UNKNOWN`）
  在**真实语料**上让 3 条本该 block 的变成 allow。反驳者在 70 份 >8MB 截断会话里
  用「整文件全读」当 ground truth 逐一对照 —— 那 3 条不是「判不了」，是**真没有证据**。
  我的修法把「判错了措辞」改成了「判漏了违规」。
- **DF-054**：我的修法（全局 `uncaughtException` + VBS 重启）与 DF-102 的
  `tickStartedAt` 组合会造出**永久判绿的崩溃循环** —— 这个反驳直接催生了上面那条
  真实存在于 HEAD 的 DF-106。
- **DF-026 / DF-071**：我引用的「负向验证会变红」全是假的。DF-026 反驳者实测
  「默认预算 10 轮 RED 0/10、6 进程并发 6/6 GREEN」；DF-071 反驳者指出
  `askedDue` 挂在 `PROBE_INTERVAL = 5 * MINUTE` 里，**我用的「15 秒」这个数不存在**，
  于是「连跑 5 个 tick 断言尝试次数 < 5」两态都是 1 —— 典型的 DF-096 式假绿。

### 三条结论

- **DF-108**：修法 11/11 被推翻、真实性 8 条被确认。证明对抗验证不是形式主义：
  只派执行 Agent 的话，上面三个修法都会带「已修好」的标签进仓库，
  其中两个会让判据从「判得准」变成「判得错」。
- **DF-107**（open）：判活全部依据 `proc.json`，而写它的那条路失败是静默的
  （`writeProcWitness` 返回 `{ok:false}`，两个调用点都丢弃返回值）。实测把 proc.json
  做成目录 → `runTick` 返回 `errors: 0`、日志 0 行提 proc。**优先级高于其余 open**。
- **DF-109**（open）：下一个改动轮该做的不是「逐条修 finding」，而是让台账里的
  **论据数字可复算**。「论据数字不可复算」这个形态重复了 4 次
  （DF-034 / DF-038 / DF-052 + README 的 needs 计数），每次都是事后人工发现，
  没有一次被门抓住。而 `checkTestCount` / `checkDispatchCoverage` 证明这条路可行 ——
  只是覆盖面太窄。

- 回归：2126 → **2129** 条（+3）；硬门 30 条不变。

---


### 2026-11-25 `doctor` 把「没时间数」编码成「0 份」；英文 README 从未被对过账；只读角色的写权限边界从「一句禁令」改成「点名路径」（DF-098 / DF-103 / DF-104）

三件事，同一类形态：**判据说出了它没有资格说的话**。

- **DF-104**：`overwatch.test.mjs` 的「有根且有 transcript」长期偶发变红，
  此前按 DF-026 记成「并发下偶发」。拿到失败输出才发现根因不是负载：
  `checkTranscripts` 里 `if (Date.now() > sliceEnd) break` 放在读目录**之前**，
  机器被压满时首个目录都没读就 break → 报告 `1 个（未完）项目 · 0 份 .jsonl`。
  「0 份」是一个断言（这台机器没有会话记录，该去装 Claude Code），
  而实际情况是「我不知道有几份」。判据改成 `if (files > 0 && ...)` ——
  一个都没数到就不许停。
  负向验证是**确定性**的：同样两个 `.jsonl`、同样 `--budget 1`，
  旧判据输出 `0 份`，修复后输出 `2 份`。新增测试 `DF-104` 用 `--budget 1` 复现，
  不靠「机器忙的时候偶尔红」—— 那种测试只会被 skip 掉。
  （DF-026 里「两条 overwatch 测试偶发红」的其中一条至此有了根因。）
- **DF-103**：`README-EN.md` 不在任何数字对账里。中文 README 已到 2117 时它停在
  **1792**，徽章、硬门条数（23 vs 30）、生产脚本（54 vs 62）、测试文件（43 vs 57）、
  角色数（12 vs 13）全部滞后。`TALLY_SITES` 增加英文版两处（徽章 + 正文，`required: false`），
  六处数字改正。负向验证：把徽章改回 1792 → 硬门红。
  没有把 README-EN 加进 `EXEC_CLAIM_DOCS` —— 它唯一的「测试全绿」在代码块里，
  `executionClaims` 本来就跳过围栏；**不为对称而加一个没有对象的检查**。
- **DF-098**：5 个 `readonly: true` 的角色仍持有 `Write`。这一轮找到真正的形态 ——
  **这个缺口是被一句不存在的担保放行的**：硬门文案原本写着「Write 仅限写报告，
  且须靠外壳检查兜住」，而那个外壳检查不存在（`pre-write-gate.mjs` 管的是
  「第一次写之前读过项目没有」，它连角色都不认识）。
  第二个问题：放行正则把**禁令**当成了**授权** ——
  「不得修改被验收的文件」是一句禁令，而它足以让 `oversight-acceptor` 拿到 `Write`。
  拿禁令换权限 = 可以写任何地方，只要别写被验的那个。
  现在要求正文**点名一个具体的 `.md` 路径**且含授权动词。
  `oversight-acceptor.md` 补上 `tasks/runs/<run-id>/acceptor.md`。
  负向验证两条：删掉那句 → 只有 acceptor 红（另三个本来就点明了路径）；
  造一个「报告路径见下 / 不得修改任何文件」的角色 → 红。
  **未解决的部分如实记下**：判据核的是定义文字，不是运行时行为；
  真正收窄需要 hook 知道「我是哪个角色」，宿主管前不提供。
- 回归：2125 → **2126** 条（+1，DF-104）；硬门 30 条不变。

---

### 2026-11-25 同一个状态目录只许一个守护进程，被拒时 exit 4（DF-101）

2026-11-25 实测：本机同时跑着 **9 个 `watch.mjs`**，全部写同一份 `state.json`。
`watch.log` 每分钟 **4–10 条 tick**（`tick=15000ms` 只该有 4 条）；`owner.json` 与
`proc.json` 被不同进程互相覆盖（查到的瞬间两份分别写着 PID 50844 与 PID 49984），
于是 `--health` 指着一个**不是守护进程**的 PID 做判活；`state.notified` 是读-改-写，
两个进程同时跑会互相吞掉对方的通知记录。

原来的处理是 `log.warn` 一句然后**两份都继续跑**。按本仓自己的规矩这不合格：
一行没人看的日志等于静默失效。

- `scripts/watch.mjs` 新增 `checkSingleton(stateDir)`，在 `startWatch` **最前面**
  （建判活端点之前、第一轮 tick 之前）调用。判据**只有肯定证据才拦**：
  | 探针结果 | 处置 |
  |---|---|
  | `beat` 且 nonce/pid 与见证一致 | **拒绝启动，exit 4** |
  | `not-found` / `refused` / `closed` | 放行（该接手） |
  | `timeout` / `eperm` / `parse-failed` / `error`（判不了） | 放行，只 warn |
  | 旧版见证没有端点（只剩 PID） | 放行，只 warn |
  | 见证里的 PID 就是自己 | 放行（`--once` 先 claim 时不许自锁） |
- **「判不了」也放行**，与 `--health` 那条路的口径**刻意相反**：健康检查要
  「宁可说不知道」，这条要「宁可多跑一个，也不让监控整个停掉」。一个被误判的
  `timeout` 如果拦住启动，用户得到一台没有任何监控的机器，屏幕上还写着「已经有一个在跑」。
- **拒绝而不是接管**：接管会让「哪个进程在管事」变成运行时协商的结果，
  两个进程都以为自己活着时最难查。拒绝把它变成一个当场可见的事实。
- 退出码 **4**（不是 0）：0 会让 `install-watcher install`、开机自启、用户手敲
  把「什么都没启动」当成成功。
- **位置是被端到端测试逼出来的**：第一版放进 `runTick`，第二个实例会
  ① 先建好自己的判活端点 ② 每 15 秒被拒一次、**永不退出**（实测 `timeout 40`
  杀掉，exit=124）。移到 `startWatch` 最前面后：`exit=4`、5.2 秒返回、无端点日志。
- 测试 8 条（7 条判据 + 1 条接线）。接线那条钉的是**位置**：守卫必须在
  `startLivenessServer` 之前，且全文件只许出现一次。
- 负向验证两条：`checkSingleton` 恒放行 → 拒绝那条转红；在 `runTick` 里多插一份
  → 接线测试转红。端到端三场景（起第一个 / 第二个 exit 4 / 杀掉再起放行）全部通过。
- `docs/CAPABILITIES.md` 增加守护进程启动那一行，写明 exit 4 与「判不了时放行」。
- 回归：2117 → **2125** 条（+8）；硬门 30 条不变。

---

### 2026-11-25 长 tick 期间不再谎报「卡住了」；asked 扫描耗时终于进了日志（DF-102）

一轮 tick 跑 200 秒时（本机实测：首轮扫全量语料 20:55:42 → 20:59:02），`--health`
报「进程还在…但心跳已停 —— 它卡住了，重启前先看日志」。**处置方向是反的**：
那一轮正好好地在推进，用户该做的事是「等」，而这句话让他去翻日志、准备重启。

要害不是阈值太小，是**结论没有用上已有的证据**：它同时采到「判活端点在应答第 2
次 beat」（asked 扫描在子进程里跑，事件循环是通的），却只看心跳一件事实。
这与 `DF-099`（`startDiff = Infinity`）同一形态：证据采对了，判决那一步没重新想。

- `scripts/watch.mjs`
  - `runTick` 开头写 `tickStartedAt`（tick **开始**，不是每层开始时 —— 它要回答的是
    「这个进程现在有没有在推进一轮」，粒度到轮就够）。
  - `healthCheck` 新增 `running` 层，判据是**时间先后**：`tickStartedAt` 晚于该层
    最后一次推进 → 这一轮正在补它。返回值新增 `inTick` / `tickAgeMs`。
  - `formatHealth` 用 `…`（不是 `✗`）标记进行中，结论「正在跑一轮，已经 X」，
    处置「什么都别做，等它跑完」。
  - `fmtAge` 补了秒级分支：原来 200 秒会被印成「3 分钟」，而进行中要的是「跑了多久」。
  - tick 日志行补 `asked=…ms`：`askedMs` 早就算出来了却没拼进去，于是一个 200 秒的
    tick 在日志里只显示 `jobs=7ms probe=232ms`。
- **不用「把上限调大」**：那会把真的卡死一起放过 —— 一个卡死 3 小时的进程同样满足
  「没超过大上限」。要区分的是「在推进」与「没推进」，不是「多久」。
- 测试 4 条（`watch.test.mjs` 的 `DF-102：…`）。其中两条是**反向防护**：
  「标记与心跳同龄 = 那一轮死了，不许免责」「标记早于心跳 = 残留，不许认」。
  负向验证已执行：把 `running` 恒置 false → 两条正向测试转红。
- 回归：2113 → **2117** 条（+4）；硬门 30 条不变。

---

### 2026-11-24 判活不再 spawn：命名管道 + nonce 替掉必超时的 powershell 探针（DF-091 / DF-092）

`DF-028` 的进程判活在生产路径上**从未工作过**。这一轮把它的实现换掉，并修掉它
把原因说错的那句话。上游背景（为什么必须换）见 `tasks/dev-findings.md` 的 `DF-092`。

### 1. 根因：不是 powershell 慢，是这台机器上任何 spawn 都慢

`probeStartTimeOf()` 用 `spawnSync('powershell', …Get-Process…StartTime, timeout: 5000)`。
本机实测：

```
探针耗时                        5–24 秒（注释里 355–390ms 是另一个环境下的旧数）
结果                            每次都撞满 5000ms → stdout 空 → NaN → null → 判 unknown
附带                           22 个 powershell 进程 / 9 小时 / 约 1.7GB，每个 CPU 8–9 秒
where /q node（什么都不干）      2957ms
os.getPriority()                 10 = BelowNormal（Process Lasso 压的）
A/B：BelowNormal 13759ms → NORMAL 2804ms（NORMAL 仍 2.8–6.3 秒，仍超时）
```

所以「缩短超时」「换更轻的命令」都不是修法：**判活这条路必须不 spawn**。

### 2. 新实现：`scripts/proc-liveness.mjs`（命名管道 + nonce）

- 守护进程启动时生成随机 `nonce`（12 字节 → 24 hex），建判活端点：
  Windows `\\.\pipe\untildone-<nonce>`；POSIX `<stateDir>/liveness-<nonce>.sock`。
  nonce / endpoint / pid / startedAt 一起写进 `proc.json`（**version 2**）。
- **判活 = 连上端点 且读到一个 beat**。只判「连上」不够：实测主线程冻结时 OS 仍
  接受连接（管道对象由内核持有），那会把 DF-023 那类「进程在、实际没在跑」判成健康。
- 读 beat 的超时是新参数 `BEAT_TIMEOUT_MS = 800`（**毫秒级**，不是秒级）。
- 实测：活着 首帧 13–35ms / 后续 1–4ms；已关闭 1–7ms；连得上但不应答 按注入超时返回。
- **PID 复用免疫**：判据从「时间容差」升级为「**端点归属**」——PID 被复用则新进程用
  它自己的 nonce，旧端点名不存在，连不上，**与时间无关，没有 2 秒窗口可钻**。
  时间容差降级为第二道交叉核对（帧里回带 pid / startedAt / nonce，任何一道不符 → `reused`）。
- **三态保留**：`alive: true / false / null` 一条没少；新增 `unresponsive`
  （端点连得上但读不到 beat）与 `reused`、`gone`、`unknown`、`unverified` 各自独立。

### 3. 为什么判活必须异步（这条是被实测否掉的设计）

第一版想用同步 `fs.openSync` + `fs.readSync` 读管道（`judgeProcess` 原本是同步的）。
实测：服务器会回 beat 时 3–7ms；**服务器不回时 `readSync` 永久阻塞**（20 秒未返回，
加 `O_NONBLOCK` 无效 —— Node 在 Windows 管道路径上不支持它）。那比原来的 5 秒超时
**更坏**，它会把 `--health` 整个挂死。所以 `probeLiveness` / `judgeProcess` /
`healthCheck` 全部改成 Promise，三处调用方（`--health` / `--inbox` / TUI 的
`readHostFacts` 与纯文本路径）已同步改。

### 4. DF-091：失败原因诚实化（旧文案把人送到错方向）

改前所有探针失败都说「无权限 / 命令不可用」，而真实原因 **100% 是超时**。
现在 `PROBE_STATES` 把四种原因分开（`not-found` / `refused` / `timeout` / `eperm` /
`parse-failed` / `closed` / `error`），每个有自己的文案（`probeFailureReason()`）：
超时 → `unresponsive`（进程可能在，主循环没响应）；端点不存在 → `gone`；
权限 → `unknown`（判不了，**不许说成死了**）。

### 5. 负向证据（全部真跑）

- 把 `probeLiveness` 改成永远返回 `{state:'timeout'}`：
  `proc-liveness.test.mjs` **5 条红**；而 `watch.test.mjs` 的 DF-028 组 **12 条仍全绿**
  （AC-4：逻辑与环境解耦 —— 那 12 条注入假 `probe`，只验分支）。
- 端点关掉但 PID 在、nonce 不匹配但时间完全一致：两条负向用例都会红 ——
  它们钉住「**没有任何一条分支仅凭 PID 存在就返回 `alive: true`**」。
- 生产实测（真守护进程 + 心跳写旧 4 天）：`--health` 输出
  `✗ proc   进程还在（PID 17860，…，判活端点应答了第 1 次 beat），但心跳已停 —— 它卡住了`，
  退出码 1，墙钟落回秒级（此前该路径必 `unknown` 且累计 5 秒以上探针开销）。

### 6. 一个必须报的自我否定：第一版超时（800ms）会造出假告警（DF-094）

第一版把 beat 超时定成 800ms，注释理由是「一次 tick 的同步段在 300ms 以内，三倍余量」。
**那个 300ms 是估的，我没量过。** 实测 91 次真实 tick 的同步段：

```
p50     约   15ms
次大   1059 / 1128ms
最大   2001ms       （probe=1992ms，一次 L-mid 扫了两个项目）
```

用真守护进程连探 60 次，**1 次**落在 `unresponsive`（报「进程卡住了」），而它一切正常。
改成 **3000ms**（下界 = 实测最大值 × 1.5，仍远在 10 秒上限内）。
详见 `tasks/dev-findings.md` DF-094 —— 它是「用一个没量过的数当判据」的实例，
而且发生在我同一次改动里。

### 7. `--health` 有界（AC-3 / 任务 C）：doctor 不再为一句 2ms 的问题 spawn 一整个 node

`doctor` 的 `watcher` 那一项实测 **3451ms**，而它问的问题（`healthCheck`）只要 **2ms**。
1000ms 的硬预算里永远超支，所以 spec 那句「1000ms 是硬约束」一直是假话。

根因是**一条入口守卫写错**（DF-095）：`watch.mjs` 的「我是不是被直接执行」判据是
`/watch\.mjs$/`，而 `overwatch.mjs` 以 `watch.mjs` 结尾 → import 会当场启动守护进程。
当年的处置是「那就 spawn 吧」，还写进了 spec §5.1 当架构约束
（「**不能不 spawn**」）。那是把**一个实现细节的副作用写成了架构要求**。

修法：守卫换成与 `render-plan.mjs` / `launch.mjs` 同一份 realpath 比较；
`doctor` 改成进程内 `import('./watch.mjs')` 调 `healthCheck()`。

| | 改前 | 改后 |
|---|---|---|
| doctor 的 watcher 项 | 3451ms | **34ms** |
| doctor 的 workMs | 4345ms | **762ms** |
| `WATCHER_COST_MS` | 420 | **120** |

**顺带抓出一条假绿（DF-096）**：那条标着 `★` 的 `doctor 不会变成 watch` 测试
**从来没有牙齿**。把守卫改坏之后它仍然 pass —— 两个前置条件都没满足：
① 默认预算 1000ms 下 `watcher` 项被整个跳过；② `checkWatcherLive` 在「没有 state.json」
时提前 return，而 import 在它之后（临时目录里当然没有 state.json）。
现在夹具补上 `state.json`、预算给 30000，并加一条前置断言（watcher 那一行必须出现且
不是「预算内没时间跑」）。改坏守卫 → 该条红，原话
`Error: 入口超时或被信号终止（signal=SIGTERM error=spawnSync … ETIMEDOUT）`。

`docs/spec/2026-11-14-entry-point.md` §5.1 / §5.2 同步改写：原来的「必须 spawn」
改成「曾经必须，2026-11-24 修掉了根因」。

### 8. 判活修好后，同一种假告警从另一个原因冒回来（DF-097）

修好探针之后做验收（对真守护进程连探 90 秒），`--health` 报
`3000ms 内没有读出 beat — 进程可能还在，但它的主循环没有响应`。
**这次它是对的。** 实测：

```
scanAll() 单次           72306ms / 70039ms     （本机 1.3 GB transcript，同步读）
守护进程 tick 间隔 top2  103000ms / 97000ms    （正常 15000ms）
```

`asked` 层每 5 分钟把事件循环占住 70–100 秒 —— 这段时间里 L-fast（15 秒一次）的
job 探测被整段跳过，即 DF-023 那类「进程在、没在跑」每 5 分钟复发一次。
**旧探针从未报过它**：旧探针自己就超时、永远是 `unknown`，把这件事掩盖了。
判活换成管道之后，它第一次有能力看见这个既有缺陷。

修法：`scanAll()` 挪进**子进程**（`runAskedScanInChild()` 跑 `asked.mjs --json`），
判据一字未动；给 `asked.mjs` 的 CLI 加三个注入点（`--projects-root` / `--sessions-root` /
`--now`），让子进程扫同一个语料、用同一个时钟；`--no-save` 避免与守护进程竞争写历史。

实测（改后）：tick 间隔 top5 = **17 / 16 / 16 / 16 / 16 秒**；150 秒内连探 **630 次，
0 次非 beat，最大延迟 995ms**。子进程失败时返回 `{__failed}` 而不是空数组
（空数组会把「读不到」说成「没有人在问」，还会推进 `lastAskedScanAt`）。

### 9. 锐评抓到的退化（DF-099）：我把「判不了」编码成了「证伪」

`judgeProcess()` 的 beat 分支原本写 `startDiff = … : Infinity`，而
`Infinity > toleranceMs` 恒为 true —— **只要见证里的 `startedAt` 不可解析，
一个正在应答 beat 的活进程就被判 `alive:false / reused`**，处置从「先看日志」
变成「直接重启」。更刺眼的是**消息生成处**特意加了 `startDiff !== Infinity`
来避免打印 Infinity，却在**判决**上漏了同一个判断：守住了消息，没守住结论。

修法：时间判不了 → 这一道核对**弃权**，交给 nonce / pid 两道
（nonce 是每个进程现生成的随机串，本就足够强）。两条测试一起钉住
「弃权 ≠ 放行」：缺 `startedAt` 不判 reused；时间可判且差太多时**仍然**判 reused。

这是我在同一轮里犯的第二种同型错误：DF-094 是拿没量过的数当判据，
这条是把「判不了」编码成「证伪」。两条都是被别人量出来 / 看出来，不是我自己发现的。

### 10. 测试与文档

- 新增 `scripts/proc-liveness.test.mjs`（14 条，全部用真端点）：帧协议、nonce 唯一性、
  `not-found` 必须比超时快、**「接受连接但永不写出」必须按注入超时返回**（同步读做不到那条）、
  close 之后端点必须真的不可连、两张枚举表必须一一对应。
- `watch.test.mjs` 的 DF-028 组：`healthCheck` 调用加 `await`，**断言一条未改**；
  新增 DF-091 / DF-092 负向 5 条；新增跨进程哨兵一条（真起守护进程 + 另一目录跑 `--health`）。
- 硬门 `check-structure.mjs`：登记 `proc-liveness.mjs` 的 11 个导出（6 个进 `PROBE_ARGS`
  真调用、2 个有副作用进 `INTENTIONALLY_PROBED_FREE`、常量与冻结表按数据登记）。
- 测试数 2093 → **2111**（四份文档同步；57 个测试文件）。

---

### 2026-11-24 门在认证一句假话（DF-090）：测试不再吃真探针、文档不再断言执行结果

三个互相独立的目标，共同点都是「判据在证明一件它其实证明不了的事」。

### 1. `DF-028` 组 12 条测试：真探针 → 注入假探针（AC-4）

**改前实测**（`node --test --test-name-pattern="DF-028" scripts/watch.test.mjs`）：
12 条里 5 条红，单条 5.6–6.9 秒，整组 50+ 秒。红的原因是探针超时，不是被测逻辑。
**改后**：12 条全绿，整组 2.2–4.3 秒（三次实测 2155 / 2864 / 4321ms，
其中测试**自身**耗时合计 218–331ms），断言一条未改。

- 5 条改为注入 `probe`（DF-092 之后「判活证据」的唯一来源），不注入判据本体：
  分支逻辑、nonce / pid / started 三道核对、文案全部照测，只替换「怎么连上端点」。
- 负向证据（AC-4 的否决条件）：把 `probeLiveness` 改成永远返回 `{state:'timeout'}`，
  **12 条仍然全绿**（实测 `ℹ pass 12`）。这条证明它们测的是逻辑，不是环境。
- 没有把「起真端点、真连」写在这 5 条里 —— 那样更快也更真，但它**测的是探针**：
  同样的负向（改坏 `probeLiveness`）会让 5 条变红，违反 AC-4。真端点覆盖搬去哨兵。

### 2. 新增真探针哨兵（AC-5）：探针坏了必须显式红，不许 skip

上面那 12 条注入假探针之后，**探针实现在测试里零覆盖**。补两条：

- `DF-090 哨兵：真探针连真端点必须读到 beat` —— 起真监听端点，用真 `probeLiveness`
  连、读帧；失败时显式 fail 并写「这就是探针超时/不可用」。
- `DF-090 哨兵：端点关掉之后真探针必须报 not-found` —— 阻断「连上就算活着」的退路。
- 跨进程端到端（`DF-092 哨兵`）由并发 Agent 提供：真起一个守护进程 + 在另一个目录跑
  `--health`，验 AC-1 的「10 秒内、结论不是判不了」。

**负向证据**：把 `probeLiveness` 改坏 → 两条哨兵**都变红**，报错原话
「真探针没能从真端点读到 beat（state=timeout，0ms）。这就是「探针超时/不可用」」。
**无 `skip`**：探针坏了与「这条今天没用」在报告里必须不同形。

### 3. 硬门不再认证「执行结果」（AC-7）：删掉断言，而不是加一条跑不动全量测试的检查

**现场**：`docs/GUIDE.md:512` 写「56 个测试文件，2080 项全绿（2078 条 pass、2 条按平台 skip）」，
而 2026-11-24 实测 `node --test scripts/` = **2071 pass / 7 fail / 2 skip**。
这句话是假的，而 `checkTestCount()` 给它盖了绿章 —— 它**只核总条数，从不跑一条用例**。
更糟的是那处取数正则原本是 `(\d+)\s*项全绿`：**想通过硬门，文档里就必须出现「全绿」二字**。
门不只在盖章，它是这句话的作者。

**评估过的三条路**（都写进 `checkNoExecutionClaims()` 的头注释）：
1. 硬门跑全量测试 —— 实测 258 秒，且本门会被 `dispatch-coverage.test.mjs` 在副本里跑多次；
   并发下那 7 条 flaky 用例会让门随机变红（DF-026）。
2. 硬门跑一个粗筛子集 —— 仍要几十秒，且会造出新的假话「粗筛全绿所以全量全绿」。
3. CI 跑、硬门核「与最近一次 CI 结果一致」 —— 需要把结果写回仓库，那份文件在本地永远旧；
   「本地门绿」变成「上次 CI 时是对的」，是一条**看不见它坏**的判据。

**选的第四条**：让文档不再声称它核不了的事。这不是降低标准，是把断言强度收回到
证据能支撑的位置 ——「2082 条已注册」可核（import 数一遍），保留；「2078 条 pass」核不了，
删掉；「全绿」是前一句的推论，随之删掉。

- `TALLY_SITES` 里 GUIDE 那行的取数正则改成 `(\d+)\s*条已注册`，与其余四处同一个命题。
- 新增硬门检查 `executionClaims`（`checkNoExecutionClaims()`）：扫四份自证文档，
  行内同时出现「测试语汇」与「执行结果断言」即红；**跳过围栏代码块**
  （README 那段「AI 说 BUILD SUCCESS — 1341 例全绿」是被批判的反例，不是断言），
  放行条件式与定义式（「才能提交」/「绿的标准」/「不算绿」）。
- 负向证据（5 条，在 `regression-count.test.mjs`）：
  - 文档写「1 项全绿」→ 硬门红；
  - 写「2078 条 pass」→ 硬门红；
  - 写「全绿才能提交」→ **不误报**（提交门槛，不是当前状态）；
  - 围栏里的反例 → **不误报**；
  - 「这条测试失败时先判断哪边对」→ **不误报**（讨论失败原因不是执行结果断言）。
- 顺带修掉两处漂移：`README.md` 两次写「29 项检查」而实际 30 条（新增一条检查后暴露，
  由既有的「N 项检查」对账抓出）；四处测试数 2080 → 2107（并发 Agent 的 proc-liveness.test.mjs 同时进来，最终计数以硬门为准）。

### 4. 文档同步

- `README.md`：徽章 / 代码量表 / 命令清单 / 贡献段四处测试数 2080 → 2107（并发 Agent 的 proc-liveness.test.mjs 同时进来，最终计数以硬门为准）；
  「29 项检查」→「30 项检查」两处。
- `CLAUDE.md`：测试数 2080 → 2107；提交前第 2 条从「全绿」（断言，核不了）改成
  「`ℹ fail` 为 0（这一条只有当场跑的人能证明）」。
- `docs/GUIDE.md`：那句假话改成只声明条数，并把「为什么不声称执行结果」写进正文。
- `docs/CAPABILITIES.md`：全量测试那行从「全绿」改成「退出码 0；条数以命令输出为准」。
- `.github/workflows/validate.yml`：注释里的测试数 2080 → 2107。

---

### 2026-11-23 走量指标：五个指标第一次在真实数据上跑出数（DF-083）

`docs/spec/success-metrics.md` 定义了五个指标，**一个都没在算**。
没有数字，「这个框架有没有用」永远只能靠感觉。本轮加了 `scripts/compute-metrics.mjs`
（+ 27 条测试），在**本机 454 份 transcript / 730 MB 语料**上真跑了一遍。

### 1. 结论：五个指标没有一个「完整可算」

| # | 指标 | 结果 | 真实数字 |
|---|---|---|---|
| 1 | 每任务调用数 / token | **部分可算** | 语料普查可算：去重后 **56,090 次调用 / 233,313,263 计费 token**（2026-11-23T18:52Z）；**任务级归属 0/3** |
| 2 | 盲重采样命中率 | 部分可算（transcript 口径） | 台账口径不可算；transcript 里 **2 条完整链**（n=2），平均重采样 **2 次** |
| 3 | 局部定位准确率 | 不可算 | 只算出 C2（anchor ∈ outputs）**4/5**、C1 机械部分 **5/5** |
| 4 | 误放行 / 误拦截 | 不可算 | PASS 总数可解析 **7**；**1 条链「通过后又判不通过」**（候选，非证明） |
| 5 | 一次 vs 终态成功率 | 部分可算（transcript 口径） | first_pass **0/2**、terminal **2/2**（n=2，标注「样本量不足」） |

**四个指标卡在同一条 `kind:"verdict"` 记录上**，与 `success-metrics.md` §6 的判断一致 ——
本轮第一次把它变成了实测，而不是推断。

### 2. 一个必须报的实测发现：规范指定的归属键在本仓 0 效率

`success-metrics.md` §1.2 说「任务 → transcript 的归属」用 `claims.jsonl` 的 `expect.nonce`
＋ transcript 首条 user 消息。**实测 0/3**，而且不是本脚本的 bug：

```
$ node scripts/claim-ledger.mjs observe --run 2026-11-13-output-reconciliation --session <会话>
扫了 256 份子 agent transcript，没有一份能归属到任务（nonce 对不上，也没有 --task）。
```

**真因**：nonce 不在首条 user 消息里。实测它在 transcript 的**中段**（byte 288,185 / 423,275）——
那是子 agent 自己 `Read` 了 `claims.jsonl`、把整行读进上下文才出现的。
`findNonce(readHeadText(f))` 只读前 64 KiB，所以永远命中不到。

代理通道（「谁写过该任务的 outputs」）也归不了：每个任务都有**多份** transcript 写过它的产出
（实测候选数 **2 / 5 / 7**）。这不是数据缺失，是「一个 run 的产出被跨会话的多个实例反复写过」。

### 3. 三个测量口径上的具体决定（都不许靠猜）

- **去重取最大，不取第一条**。同一 `message.id` 的多条记录里 `usage` 并不总相同：
  实测 256 份子 agent、29,678 个 id 里 **5,177 个是「0 与非 0 并存」** —— 取第一条会取到流式占位
  的 0。取最大值后计费 token 96.36M，first-wins 只有 81.65M，**差 15.0%**。
- **结局链按声明轮次排，不按完成时间排**。`50ec242b` 的 r2 的 transcript **最后**才完成
  （10-30 00:09），而 r3/r4 在它之前（23:27/23:39）。按时间排得出一条**错的**链
  「不通过 → 不通过 → 通过 → 通过」；按声明轮次排才是真的「不通过 → 通过 → 不通过 → 通过」。
- **同会话两套 AC 标准必须分开**。`71f44160` 里 10 项 AC 与 12 项 AC 是**两个任务**，
  合在一起会串成一条假链。分组键是 AC 编号集合（可判定），不是「时间接近」（不是判据）。

### 4. 「算不出来的，缺什么」写进了脚本输出，不是只写在文档里

`compute-metrics.mjs` 对每个算不出的指标返回 `null` + `gap` 文案，**绝不返回 0**
（返回 0 会被下游当「比率 0%」引用）。每条都写明「要在哪个文件加哪一行」：

| 缺的记录 | 加在哪 | 一处落盘能同时救活 |
|---|---|---|
| `kind:"verdict"` | `tasks/runs/<run>/claims.jsonl`，Phase E 每次验收后追加 | 指标 2 / 4 / 5 |
| `kind:"locator"` + `kind:"localization"`（含 `repro` 命令） | 同一本 `claims.jsonl` | 指标 3 |
| `kind:"usage"` | 同一本，`observe` 收活时按 nonce 顺带写 | 指标 1 的**归属**（同时修掉 §2 那个 0 效率） |

### 5. 硬门的自证

`check-structure.mjs` 两处登记（`PROBE_ARGS` 真调 15 个判据 + `REGISTERED` 21 个名字）。
负向：删掉 `COMPUTE_METRICS_FNS` → 「未登记」提示从 0 条回到 **13 条**（实测）。

> 这一轮里我自己差点写错的一条：初版 `metric1` 对「每个任务 × 每份 transcript」各读一次全文件，
> 在本仓语料上是 1062 次全文件读 —— 命令直接跑不完（120s 超时被杀两次）。改成
> 「nonce 一次扫完 + 头部 64 KiB」，实测全流程可完成。**这也说明为什么口径要写在脚本里而不是报告里：
> 同一个数，算得快和算得对是两件事。**

---

### 2026-11-24 Stop hook 的定位写实：它验的是「说过的检查做了没有」（DF-056 / DF-057 / DF-058）

DF-056（真实拦截 0 次）、DF-057（对诚实停下零杠杆）、DF-058（空脚本能骗过）
指向同一件事：**代码实现的是「你说过要验证的话有没有验证过」，文档宣传的是「你说做完了到底做没做完」。**
这一轮不改架构，做三件事：**用实测把定位说准**、**修 DF-058 里可修的那一半**、**把不修的部分记进偏差台账**。

### 1. 实测：412 条判定记录的完整拆分（不是估计）

`tasks/runs/stop-hook/` + `%LOCALAPPDATA%/Overwatch/stop-hook/`，10 个台账文件，2026-11-11 → 11-23。

| 口径 | 条数 |
|---|---|
| 总判定记录 | **412** |
| `unparsable-input`（全是 11-18 之前的老格式，`bytes` 为 0 或 13） | **214（51.9%）** |
| 能解析的记录（**本文一律用这个当分母**） | **198** |
| ↳ `no-checkable-claim` | **154 = 77.8%** |
| ↳ `background-tasks-running` / `all-claims-supported` / `stop-hook-active` | 26 / 8 / 2 |
| ↳ 真拦（`action:"block"`） | 8 |

8 条 `block` 的拆分：`mode:"off"` 观察记录 **6**、合成会话 **1**（`live-probe-2`）、
真 UUID 但落在 e2e 沙箱 **1**（`106aa1ae-…`，`hook-e2e-sandboxes/PC3-proj`）。
→ **真实项目、真实会话的真实拦截 = 0**；那唯一一条也没有后续记录，**无「拦后补齐」闭环**。
唯一真实主机会话 `ea4ef562-…`（87 条判定，33 条有可核对断言）：**0 条被拦**。

**旧数字为什么错**：README 上一版写「台账 355 条判定里拦住过 2 条」。355 是当时的全量、2 是
`mode:"block"` 那两条 —— 但其中 `live-probe-2` 是**合成会话**，另一条在 **e2e 沙箱**里。
两个都不是真实项目。这不是小数点误差，是把「脚本跑过这条路」当成了「它在真实项目里生效」。

### 2. 文档改成如实描述（不是降级，是改正）

- `README.md` 新增「**边界二**」整节：判定表 + 412 条实测 + 「怎么读这些数字」。
  明写 **`77.8%` 不是「AI 有 77.8% 的时候在撒谎」**，而是「这 198 次收工里 154 次
  最后那句话根本没有可核对的完成性断言」—— 闸门对多数收工**没有触发条件**。
- `README.md` 功能条目与进度表、`docs/CAPABILITIES.md` §3 开头同步改写；
  §3 从「怎么开」变成「先读它验的是什么，再谈怎么开」。
- 新增 `docs/adr/0005-stop-hook-scope.md`：定位、实测、决定、**四条反悔信号**。
- 旧锚点 `#-为什么不能自动接力` 随章节改名失效，`README.md` / `CAPABILITIES.md` 两处引用同改。

### 3. 修 DF-058 里**可修**的那一半

修前实测（四条攻击形态，全部 `allow, all-claims-supported`）：

```
空脚本 exit 0 (node scripts/check-gate.mjs)  =>  allow  ← 「三个 bug 都修好了」照样过
node --test 不存在目录（空输出）              =>  allow
npm test 空输出                              =>  allow
npm run lint 空输出                          =>  allow
```

修后：前四条全部 `block`，且 `reason` **点名那条命令**（只给「证据不足」模型会重跑同一个脚本）。

**三条判据**，都在 `scripts/verify-claims.mjs`：

1. **静默是第三态**（`EMPTY_OUTPUT_RE` / `isSilentOutput`）。`ok` 的语义**不**在这里改 ——
   `git commit -q` / `push -q` / `sed -i` 成功时本来就静默，一律按「静默 = 不算成功」
   会把三条真成功判成失败。所以静默只记成字段，由**族自己**决定算不算数：
   只有 `test-count` / `build` / `vague-completion` 把「静默且非设计如此」判成 `NO_EVIDENCE`。
2. **宿主占位符与空串同判**。实测 250 份 transcript / 53,896 个 `tool_result`：
   空串 272 个，宿主占位 `(Bash completed with no output)` **437 个**。
   只判空串会漏掉 **94%** 的空输出 —— 门会看起来修好了而实际没修。
3. **只读否决**（`isReadOnlyCommand`）。`VERIFY_CMD_RE` 末段是裸文件名，不看命令结构，
   于是 `grep -n foo check-x.mjs`、`cat check-gate.mjs` 都算「验证」。改成：
   整条命令**每一段**都以读取动词开头 → 不算验证。实测代价 **9/2207 = 0.41%**，逐条看过全是真的只读。

**另一半是防误伤，没有它修法就是错的**：`node --check` / `tsc --noEmit` / `eslint`
按设计就静默（通过时零输出），把它们判静默会让几乎所有 JS/TS 会话被误拦 —— 有专门用例守着。

**一次真实的回归代价（记下来）**：第一版把「读出来是空串」一律当静默，
`replay-stop-gate.test.mjs` 的夹具写的是**没有 `content` 字段**的 `tool_result`，
于是那 2 条测试红（实测 4/4 → 2/4）。修法是**区分两件事**：
真实宿主永远写 `content`（正文或占位符），「没有 content」只出现在合成数据里，
语义是**我们没读到输出**，不是「输出是空的」。混为一谈会把「我没读到」说成「你造了假」。

### 4. 不修的写进 `tasks/accepted-deviations.md`

AD-009（它本质上验不了「做没做完」）、AD-010（`UNKNOWN`/`UNCHECKABLE` 一律放行，
对「诚实地停下」零杠杆）、AD-011（断言里的**数量**从不与实测比对：
「1626/1626 通过」只要跑过任意一次测试运行就算 SUPPORTED，实测确认为 `allow`）。

### 5. 测试

`verify-claims.test.mjs` **180 → 190 条**（DF-058 的 10 条，含 2 条负向）。
其中 1 条此前把**缺陷本身**钉成「本批未修：旧名字支按子串命中，读也能算执行」，
本次翻转成「已修」—— 这正是那条断言当初写明的用途（「谁改了这一支，必须来这里改一行」）。

---

### 2026-11-24 硬门在外部项目里不再要求「照抄我们的文档」（DF-050 / DF-051 / DF-064）

判据来自用户的一句话：**「那不是检查，那是要求对方复制我们整套文档」**。
实测（`<tmp>/ext` 下一个只有 `README.md` + `git init` 的项目，拷 `scripts/` 进去跑）：

| | 违规数 | 其中「规定产物」 |
|---|---|---|
| 改前 | **66**（旧台账记 59，本轮实测 66 —— 期间新增了检查） | **63** |
| 改后 | **0** | **0** |

`git status --porcelain` 跑门前后都是 `?? scripts/`（夹具本身），**没有新增任何东西**。

### 1. 检查分「适用域」，不是加十几条开关（DF-051）

根因不是某几条判据写错了，是**判据里混着两种命题**：任何仓库都该成立的（脚本能解析 /
能 import / 可发布区无本机绝对路径 / 链接不悬空 / 无空目录），与本产品自身的规矩
（README 必须声明不能自动接力、每个提交记 CHANGELOG、设计稿标未实现、能力清单绑命令、
派发必须带四元组）。后一类在别人的项目里**没有对象**。

- **`scripts/check-config.mjs` 新增 `CHECK_DOMAINS`**（检查名 → `universal` / `product`），
  `CHECK_NAMES` 由它派生 —— 不再单独维护一份（两份清单必然漂）。
  `domainOf(name)` 对未登记的名字返回 `null`，调用方**必须**当成错误。
- **`.untildone/checks.json` 新增 `productRepo`（布尔，默认 `false`）**。
  `false` 时 `product` 域整族不执行；`true` 时按产品自身的全部规矩自检。
  **本仓那份配置显式写 `true`**，由 `check-config.test.mjs` 钉住。
- **`requirePath()` 拆成两个名字**：`requireProduct()`（本产品自身的产物，缺了在
  `productRepo=true` 时 red、`false` 时记「本轮没跑」）与 `requirePath()`（任何项目都该有的）。
  原报错文案「它是本仓库的规定产物」在别人的项目里字面上就是要求复制文档 ——
  名字与文案都换掉，逼每个调用点回答「这是通用命题还是我们的规矩」。
- **`loadChecks()` 增加 `declared`**（显式写了哪些键，不含校验补的默认值）——
  让「本仓声明了 `productRepo=true`」与「本仓没写、恰好用了默认值」可区分。
  这是本轮**唯一新增的接口面**；10 个配置键一个没加（`productRepo` 替换掉了 `agentsDir`）。

### 2. 「角色在哪」只剩一套答案（DF-064）

实测三套答案是**会**分叉的：项目里 `checks.json = {"agentsDir":"team/agents"}` + `team/agents/qa.md`：

```
硬门        → 读 team/agents（按配置）
validate-run → [validate-run] 角色表 → 框架角色目录 ./.claude/agents（0 个；试过 …）
```

修法不是「让 `roles.mjs` 也读 `checks.json`」（那是给「角色在哪」添第二个真源），
是**删掉一个真源**：

- **`checks.json` 不再有 `agentsDir` 键** —— 写进去就是「未知的键」错误（当场报，不静默）。
- **硬门的 `AGENTS_DIR` 改为 `rolesDirFor(ROOT)`**，不再自己拼 `join(ROOT, CFG.agentsDir)`。
- `rolesDirFor()` 恒等于 `<根>/.claude/agents` —— 与宿主加载项目角色的路径**同一个**。

修后三者指向同一个字符串（本仓实测 `<repo>/.claude/agents` × 3）。

### 3. 硬门不在被检查的项目里留垃圾（DF-050 的另一半）

实测（`<tmp>/ext` 的陌生项目）：跑门前后 `ls -d tasks` 从「不存在」变成「`tasks/runs/` 空目录」，
**第二次跑就报它违规**（自污染闭环）。

根因不在「临时目录不该在仓库里」，是**在 import 阶段建目录**：
`entry-symlink.test.mjs` 顶上 `const LEDGER_DIR = join(makeTmp(), 'ledgers')` 是模块级求值，
而 `regression-count.mjs` 的探针会 **import 每一个测试文件**（只登记用例、不跑用例体）——
于是**光是数一下测试条数**就在被检查的项目里建了目录。

- **`entry-symlink.test.mjs` 的 `makeTmp()` / 账本目录改为惰性**：第一次真的 spawn 时才建。
- **`regression-count.mjs` 的探针注入 `UNTILDONE_TEST_TMP_BASE`**，把测试自己的临时目录
  也关进探针的沙箱 —— 「数条数」这个动作在任何项目里**零写盘**。
  两个修法**缺一不可**（只做后者则「不该在 import 阶段建目录」这个原则仍不成立）。
- 负向证据（`check-config.test.mjs`）：跑门前后 `git status --porcelain --untracked-files=all`
  必须逐行相同（夹具的 `scripts/` 除外）。

### 4. 其余「按盘上事实判」的调整（同属 DF-051）

- **`.gitignore` 不再无条件要求存在**：判据改成正向 —— 盘上有私有路径 / 运行台账目录时
  缺了才红；一个两者都没有的项目，没有 `.gitignore` 是**安全**的。
- **`gitignoreFatal`**（「排除了产品本体目录」）只在 `productRepo=true` 时判：
  那是我们在参考项目上付的学费，别人的项目忽略 `docs/` 完全可能是对的。
- **「台账必须被 gitignore 排除」**只在台账目录**在盘上**时要求（否则是「要求排除一个
  不存在的目录」，没有对象）。
- **`testCount` 的「必须声明测试数」只在 `productRepo=true` 时生效**；
  「写了就必须对」永远生效（写假数字是任何项目的问题）。
- **`compose-agent-prompt.test.mjs` 的角色定义改惰性读取**：模块级读
  `.claude/agents/*.md` 会让「数条数」这个 import 在没有角色目录的项目里抛错，
  而结构门会把那条报成对方的缺陷。缺夹具时那两条用例 `t.skip` 并写明原因。

### 5. 输出层面：关掉的那一族必须看得见

`productRepo=false` 时，输出末尾印一行「本产品自身的规矩本轮不适用（N 条）」+
逐条名字 + 怎么打开（`"productRepo": true`）。**不静默**：
「本产品规矩全部通过」与「一条都没跑」在屏幕上必须是两句不同的话（DF-047 的老病）。

「因本产品产物不在盘上而未覆盖」的登记**按检查聚合成一行**（不逐份报）：
`livingDocs` 一份清单就是 16 个文件，逐条打印会让「3 条违规 + 60 行未跑」的屏幕
看起来像这道门在指责对方 —— 那正是本条要消灭的观感。

### 6. 元检查：每条检查都必须声明适用域

`checkDispatchCoverage()` 新增一条比对：`CHECKS` 表里有检查没有登记域 → 当场红。
漏登记的表现是 `domainOf()` 返回 `null`、运行循环保守地当 universal 跑 ——
**DF-051 会以「新加的一条规矩」的形式悄悄复发**。这条把它变成一次当场红。

### 7. 测试（+9 条，全部真跑子进程）

`check-config.test.mjs` 新增 7 条：域完整性 / 三个面的域抽样 / `productRepo` 默认与
本仓声明 / `declared` 语义 / 陌生项目违规 ≤ 5 且无「规定产物」文案 / **正向对照**
（`productRepo=true` 时同一夹具必须重新报出那些产物）/ 跑门前后 `git status` 干净。
`roles.test.mjs` 新增 2 条：`agentsDir` 键被拒 / 硬门的 `AGENTS_DIR` 取法（源码判据，
不用 `src.includes` —— 那能被注释骗过）。

回归测试数 1998 → **2073**（`check-config.test.mjs` +7、`roles.test.mjs` +2，其余是
同批另一条线的改动）—— 四处声明同步。

---

### 2026-11-23 让「失败」真的可被判：裁决接线 / 覆盖生效 / 主线程自述核验（DF-079 / DF-080 / DF-082）

本轮的判据来自用户的一句话：「一个没有调用点的门与不存在同形」。
三条改动都是同一件事的三个面：**门禁写在纸上 vs. 门禁真的会响**。

### 1. `deliverVerdict()` 接进真实链路（DF-080）

`scripts/delivery-verdict.mjs` 有 572 行、39 条测试、**零调用点**。`grep -rn "delivery-verdict"`
只命中它自己、它的测试、以及硬门的两处登记 —— 没有任何生产路径 import 它。

- **给 `delivery-verdict.mjs` 加了 CLI**（`main()` + 入口守卫）与 `parseRedteamReport()`。
  四类输入的读法在这里落地：`--acceptor` / `--redteam` / `--key-paths` / `--required-strong`
  （另有 `--subject` / `--deviation-refs` / `--json`）。
- **退出码就是裁决**：`0 PASS / 1 FAILED / 2 BLOCKED / 3 用法错误`。
  `FAILED` 与 `BLOCKED` 分开，因为处置不同（修复后重验 vs 补采样/补强证据）。
- **`SKILL.md` 的 Phase E 新增第 0 条**：先跑裁决，附完整命令与四行退出码对照表，
  并写明「验收 PASS 但红队 BLOCK」是合法输入、裁决给 `BLOCKED`。
- 报告的读取**表头驱动**，不按固定列序猜：红队表的列名换了措辞时读对，
  列序换了也读对 —— 按列号硬读会把「说明」读成 `key_path`，然后强证据挂在一条
  不存在的路径上，判据永远判不过而屏幕上只看得出「红队判了阻断」。
- **读不到 ≠ 通过**：`--acceptor` 文件不存在时 exit 3，不回落成「空报告 → 没有阻断项」。
  红队报告解析不出表时折成一条 `dispatch=block` 的 malformed 条目 —— 一份判不了的红队
  报告不能当成「没有阻断项」，那是静默共识。

负向（实跑，贴在 `scripts/delivery-verdict-wiring.test.mjs` 的头注释与本节末尾）：
把 SKILL 里那条 `node scripts/delivery-verdict.mjs` 换成「主线程自己看着办」，
`delivery-verdict-wiring.test.mjs` 立刻 2 条红（「Phase E 段内有一条调用」+「回退断言」）。

### 2. `forbiddenContext` 的 frontmatter 覆盖生效（DF-079）

现状是**配置坏了但看起来一切正常**：`roles.mjs` 承诺 frontmatter 可覆盖，
注册表**确实读到了**，但 `checkPromptSpec` 读的是冻结表 —— 覆盖没有任何调用方消费。
实测症状：给 `oversight-executor.md` 加 `forbiddenContext: self_assessment`，
`independence` 仍判 `true`，理由是「该角色无额外禁止项」。

- `checkPromptSpec` 新增 `roles` 参数，第 9 项**先查注册表记录，冻结表只在记录不存在时作缺省**。
  顺序不能反：反了就等于「覆盖只在冻结表没有该角色时生效」，而那正好是 6 个角色之外的
  所有人，是一项永远不会被注意到的半修。
- `compose` 的 CLI 把 `rolesFor(root)` 的结果传进 spec —— **不传的话**函数会回落到
  `defaultRoles()`（框架注册表），项目的 `.claude/agents/` 里的覆盖会在派发时被静默忽略。
- 通过时的理由多了一句「（来源：注册表 / 冻结表）」—— 没有它，「覆盖生效」与「恰好没有
  禁止项」在屏幕上同形。

负向（`scripts/forbidden-override.test.mjs`，6 条，全部跑真 CLI 子进程）：
- 正向：加覆盖 → `independence` 判 ✗、exit 1；
- 反向：**去掉**覆盖 → 同样的 `self_assessment` 输入 → ✓、exit 0（否掉「永远拒绝」）；
- 覆盖是**替换**不是合并：给 acceptor 只写 `self_assessment` 时，`review_score` 不再拦；
- 对照组：acceptor 不写覆盖时冻结表照旧拦住（否掉「改成只读注册表」的半修）；
- 回退：把 CLI 里的 `roles,` 那一行删掉 → 三条红（正向 + 替换 + 回退断言）。

### 3. 新增叶子角色 `oversight-verifier`：核主线程自己说过的话（DF-082）

背景事实：一个真实会话里主线程犯了 **7** 次错，**5** 次被 Spoke 用可复现证据抓住，
1 次被用户抓住，1 次自己发现。而主线程的错误里**一半是事实类断言**（说了一个数字/一句话）。
现有门禁全在核 Spoke —— 验收核交付物、红队攻击结论、批判核拆解图。
**主线程自己不在验证范围内**，这件事本身是个洞。

- `.claude/agents/oversight-verifier.md`：只核四类**可机械验证**的断言（数字 / 路径 /
  命令输出 / grep 与行号），**不核判断**。输入是主线程本轮输出的**原文**，不是它的自我总结。
  判定只有三值：`成立` / `不成立` / `无法核验`。
- `SKILL.md` 新增 **Phase C.5**（汇总之后、验收之前）：派一个 `oversight-verifier`，
  附 `compose` 命令、三种结论各自的处置、以及「为什么这一步不能省」。
- 硬门新增 **`checkHubVerifier`**（`CHECK_NAMES` 从 28 → 29）：角色文件在、`tools` 里
  无 `Task`/`Agent`（必须是叶子）、且 **SKILL.md 真的派发它**（判据是「派 …」这种动词形态，
  不是「名字出现过」）。第三条是本轮的关键：`oversight-probe` 当年正是「定义在、从没派」。

### 4. 只读角色的 `Bash`：新增 `bashScope`（配套改动，见「最可能错在哪」）

`checkAgents()` 的规则是「`readonly: true` 不得拥有 `Bash`」。而核验类角色的职责**就是**
跑只读命令 —— 没有 `Bash` 它只能退化成「读一遍源码觉得它对」，那是判断不是核验。

- `roles.mjs` 新增 `BASH_SCOPES = ['read-only']` 与 `bashScopeOf()`，注册表带出 `bashScope`。
- `checkAgents()` 的规则**没有放松**：修前「readonly + Bash」一律违规；修后要求
  ① frontmatter 写 `bashScope: read-only`，**且** ② 正文有一节 `## 允许的命令` 列出具体命令。
  两条缺一条照样红。认不出的值（`readonly` / `read-only-bash`）一律当没写 —— 与 `truthyFlag` 同理。

### 负向证据（全部实跑，输出可复算）

| 弄坏什么 | 期望 | 实测 |
|---|---|---|
| 删掉 SKILL 里的 `node scripts/delivery-verdict.mjs` | `delivery-verdict-wiring` 红 | 2 条红（含回退断言） |
| 删掉 compose CLI 里的 `roles,` | `forbidden-override` 红 | 3 条红（正向 + 替换 + 回退） |
| SKILL 的「派」改成「本轮不使用」 | `hub-verifier` 红，报「只被提到、没被派发」 | 红，且未误报「从不派发」另一分支 |
| `verifier` 的 `tools` 加 `Agent` + 删掉 SKILL 引用（同一份副本） | 两条报错同时出现 | 红，「必须是叶子」+「从不派发」 |
| 未改动的副本（对照组） | 绿 | exit 0 |

**这一轮修了一条自己的假绿**：`hub-verifier.test.mjs` 第一版把两处变异分成两条用例，
各跑一次真门（约 20–30 秒），合计 100 秒。改成「同一次运行里放两处独立变异」后
降到 17 秒，且**更强**：一次运行里两条报错都必须出现，「只出现一条」会让用例红 ——
那正是「某条判据悄悄失效」的形态。

### 与 `docs/spec/evidence-discipline.md` §1.7.3 / §10 的关系

两节此前都写着「已登记 DF-079 / DF-080，本轮不修」。`§1.7.3` 的「已知缺口」
与 `§10` 的「当前状态：尚未接线」本轮**逐条兑现**，两节都已改成现状描述。

---

### 2026-11-23 失败处理的默认路径改为盲重采样（DF-081）

外部实证（1.5B / 3B / 7B，匹配预算）：**盲重采样在 7B 以下是最强条件**，
token 少 2.5–5.5 倍；把失败程序喂回去，**33–68%** 的重试复现近似相同的程序，
而盲重采样只有 **2–14%**；「执行反馈」在一条无内容失败通知之外没有可测量的额外贡献。
根因一句话：**失败输出是锚定源，不是信息源。**

而本仓的 Phase E 只有一条路径：`不通过 → oversight-repair → 重新验收`。
repair 拿到的正是失败上下文 —— 按上面的实证，那是会制造重复的形态。

### 1. 契约新增 §8「失败处理」（`docs/spec/dispatch-contract.md`）

两条路径，判据逐项对照（§8.1），不取交集：

| | A. 盲重采样（**默认**） | B. 局部修复（例外） |
|---|---|---|
| 准入 | 无条件 | §8.3 的 **C1 定位 / C2 局部 / C3 不复用** 三条**同时**成立 |
| 输入 | 原始任务契约 + **无内容**失败通知 | 原始任务契约 + **定位结论**（`file:line`） |
| 明确不给 | 失败输出、验收理由正文、红队反例正文 | 失败实例的日志与薄弱点 |
| 执行者 | 新实例（新 nonce） | 新实例（`oversight-repair` 或另一个 executor） |

三条准入都是机械可判的：

- **C1**：Hub 写出 `{file, line}`；`file` 在磁盘上存在、`line` ≤ 行数。
- **C2**：`locators.map(file) ⊆ outputs`，且**每个**失败原因都有 locator（防「只定位 3 个里的 1 个」）。
- **C3**：新 nonce ≠ 失败实例的 nonce。

**「可定位性」由 Hub 判**（§8.4），**不许失败的 Spoke 自报「我能修」**。
判错的代价不对称：误判「可定位」= 一次对着错位置的修复；误判「不可定位」= 一次重采样。
所以判不准选 A —— 默认值本身就是这个不对称的表达。

§8.6 如实列出**判不了的项**：「失败原因是否真可定位到局部」依赖 Hub 对代码的判断；
「7B 以上自修复优于盲重采样」要求一份不存在的实验。后者**当前不可开启**（§8.5 要求本仓
对照数据 + ADR，而 `compose` 没有任何参数能把失败输出送进新提示词）。

### 2. 把「不许喂失败内容」从措辞变成检查（`scripts/compose-agent-prompt.mjs`）

`--prior-failure` 是 CLI 上**真实存在**的参数，契约说「不许传具体内容」而没有任何东西拦得住它，
那就只是一句愿望。所以新增：

- `FAILURE_CATEGORIES`（`acceptance` / `redteam` / `execution`）与 `failureNoticeText()`：
  无内容通知的**唯一合法形态**，渲染与校验共用同一份来源。
- `failureNoticeProblem()`：**整段全等**才放行。用「包含」判的话，
  `上一次派发失败（…）。本次从原始任务契约重新开始。另外你上次在 AC2 漏了 fail_if`
  会被放行 —— 锚定不需要很多字，一句具体位置就够了。
- `checkPromptSpec` 新增第 10 项 `failure_notice`，CLI 把 `priorFailure` 传进 spec。
  不传进 spec 的话这条判据在真实调用中**恒真** —— 那是缺数 B 的同一形态，不能重演。

负向：CLI 那条传参删掉 → 带内容的失败通知重新通过；测试里另做了一个「放宽成包含句式」的
对照实现，证明攻击向量确实能穿过宽松判据而穿不过严格判据。

### 3. 流程与角色同步

- `SKILL.md` Phase E 从一条路径（「不通过 → repair」）改成两条：先判 C1/C2/C3，
  任一条不满足 → 盲重采样（附 `compose` 命令）；三条全满足 → 局部修复。
  轮次：每子树最多 3 次，其中**盲重采样最多 2 次**。
- `oversight-repair.md`：description 从「验收不通过或锐评低于阈值时触发」改成
  「只在可定位的局部修复路径上接手」，并列出**不会触发**的两种情形；正文要求它
  开工前核对 C1/C2/C3、缺一条就停下来报「应走盲重采样」；输入从「验收理由 + 锐评意见」
  改成「定位结论」；输出表第一列从验收项编号改成 `file:line`。
- `oversight-executor.md`、`templates/dispatch.md`：重派时只收到一句无内容通知，
  并要求看到被禁止内容时**忽略**（只写「请勿读」不是约束）。
- `docs/GUIDE.md` 的角色表、`dispatch-contract.md` §4 的角色清册同步。

### 新增测试：`scripts/failure-path-wiring.test.mjs`（15 条）

守的是**流程文档与角色定义**——那部分没有函数可测，而它的失效方式是「被下次重构顺手简化掉」。
每条都配真删一次的回退断言。其中一条第一版写错了判据：用「盲重采样」这个词判 Phase E，
而它在段内出现 5 次，回退那一句时判据照样命中 —— **假绿**。改成锚在
「任一条不满足 → 盲重采样」那一句之后才守得住。

`compose-agent-prompt.test.mjs` 增加 7 条（判据 4 + CLI 接线 2 + 回退 1），
其中两条 spawn 真进程，因为「只测纯函数、CLI 不传参」正是本仓付过学费的那个形态。

### 验证

```
$ node scripts/check-structure.mjs   → exit 0
$ node --test scripts/               → tests 1994 / pass 1992 / fail 0 / skipped 2（50 个文件）
```

### 2026-11-22 证据分层：把「调用成功」和「操作成功」分开，并给交付一个显式裁决函数

用户给了一条外部实证：Agent 点完按钮，日志返回 `success`、测试也绿了，
但**界面开关仍没变** —— 因为原测试只断言「调用没抛异常」。
代码交付里的同形：单测全绿、编译 exit 0，交付物却全是 Mock，核心路径没接上。
根因一句话：**「调用成功」被当成了「操作成功」。**

### 1. 证据强度分层（`docs/spec/evidence-discipline.md` §1.5）

新增强/弱两档，各自带**可判定的必要条件**：

| 档 | `kind` | 判定为强证据的条件 |
|---|---|---|
| 强 | `test` | 必须带一条别人能照着跑的命令（没有命令的「跑过测试」= 弱证据） |
| 强 | `artifact` / `file_content` | 必须带磁盘路径 + 真实字节数 > 0 |
| 强 | `exit_code` | 必须带真实数字 |
| 弱 | `self_report` / `screenshot` / `log_paste` | 永远不因「写得详细」升级 |

**「独立于生成者」落成判据**：`producedBy === subject` 时 `strong` 置 false
（自证不能当强证据）。

**「关键路径」不再是形容词**，而是派发前声明的一张清单 `criteria.keyPaths = [{id,path,why}]`；
声明的判据是「任何声称 key_path 的裁定必须指向清单里的某个 id」，清单外的判 `BLOCKED`。
**「替代」**的判据是 `requiredStrong`：关键路径上没有任何一条强证据 → `BLOCKED`。

### 2. GUI / 交互类交付规则（§1.6）

区分**动作调用成功**与**业务状态改变**；后者必须由独立观察器判定。
截图只作辅助（`screenshot` 的 `strong` 恒为 false，所以它自动过不了关键路径）。
**本仓当前没有 GUI 交付**，所以这一节写成「适用条件 + 判定方法」而不是现行约束：
判据 1（产物后缀是界面文件）与判据 3（产物是图片）可机械判定；
判据 2（验收标准里出现界面名词）**不可靠**，只作提醒 —— 这条写在文档里，
不是假装它可判定。

可接受的「读界面状态」强证据是 `scripts/uia-probe.ps1 read-prompt` 那种
「读成文本 + 回读校验 + 退出码区分」的观察器输出，不是一张图。

### 3. 红队三档权限（§9）

`dispatch` 枚举：`block` / `accept` / `advisory`，每档都有可判定的必要条件：

- `block` 必须有 `key_path`（且在预声明清单里）
- `accept` 必须有 `accepted_by`（风险接受要有记录，不是默默放过）
- **缺省不是 `advisory`** —— 缺了判 `redteam_malformed` → `BLOCKED`。
  缺省一旦可用，「忘记写」与「明知故犯」在屏幕上同形。
- `severity` **不参与**阻断判定（它是红队的主观量，不能偷换成权限）。
  两条测试钉死了这个方向：`high`+`advisory` 不阻断，`low`+`block` 照样阻断。

每档都带回流 Phase，写在 `deliverVerdict()` 返回的 `phases[]` 里。

### 4. 「验收 PASS 但红队 BLOCK」：显式裁决函数

今天实测过这个形态 —— 验收判 PASS（14/14），红队判「不能交付」，**两者都成立**。
新增 `scripts/delivery-verdict.mjs` 的 `deliverVerdict()`（纯函数），优先级固定、不是加权平均：

```
红队阻断(malformed/undeclared) → 验收非PASS → 关键路径无强证据 → PASS
```

**红队阶段刻意排在验收之前**：验收 PASS 不能抵消红队阻断 —— 加权求和等于让
「标准写得好不好」决定标准之外的风险能不能被看见。
`BLOCKED` 与 `FAILED` 分开返回，因为处置不同（补采样 vs 修复后重验）。

### 5. 上下文隔离：核实结论是「真的生效」，但有一个死掉的覆盖路径

用户要求核实 `forbiddenContext` 是真生效还是只是写着。实测结论：

- **生效**：`--context-from` 是独立性检查唯一会被喂饱的入口；
  给 `acceptor` 注入 `review_score` → exit 1、不落文件（端到端测试有）。
- **缺陷（DF-079）**：`roles.mjs:242` 的注释承诺「frontmatter 可覆盖」，
  注册表**确实读到了**覆盖，但 `checkPromptSpec` 读的是冻结表，
  **没有任何调用方消费注册表那份**。实测：给 executor 的 frontmatter 加
  `forbiddenContext: self_assessment`，`compose independence` 仍判 `true`。
  本轮**不修**（会改所有角色的独立性语义，需单独负向验证），登记了修法与测试要求。

### 6. 角色定义同步

`oversight-acceptor.md`：输出加 `关键路径` 列 + `evidence-json` 块；新增「弱证据不得
替代强证据」对照表；新增三条机械要求（结论行逐字可读 / 通过必须有逐项判定 /
证据列不许空）；新增「你不是红队」一条。
`oversight-redteam.md`：输出表加 `dispatch` / `key_path` 两列；新增三档权限与
「不许省 dispatch」「不许现编 key_path」「severity 不决定权限」三条不可协商的约束；
明确「你可以判 block 而验收同时判 PASS，这不矛盾」。

### 7. 新增 39 条测试，每条配回退断言

`scripts/delivery-verdict.test.mjs`：39 条。**主用例**是「验收 PASS 但红队 BLOCK → BLOCKED」
（同一份交付只改红队那一条，结论必须翻转）。
另有一条实测踩出来的坑写进了注释：`isAnchored('实测 12 次复现')` 第一版返回 false ——
`\b` 基于 `\w`（只有 ASCII），中文量词 `次` 后面**没有**词边界，
所以一条正确的判据会静默把「实测 12 次」判成不可核查。改成中/英两支数量判据。

- **本文件新增 39 条测试**；总条数以 `node --test scripts/` 实跑为准
  （同日另一条工作在并行推进，共享的「总条数」会被两边同时改，
  所以这里只写**本次增量**，不写总数 —— 一个会被别人改的数是没法在这条里钉住的）。
- 脚本 58 → 59 个、测试文件 48 → 49 个（本次新增两份）。
- 硬门 26 → **27** 条：新增 `evidenceTaxonomy`（见 §8）。
- 负向：把 `deliverVerdict` 的红队阶段删掉 → 「验收 PASS + 红队 BLOCK」那条变红；
  把 `dispatch` 缺省回落成 `advisory` → 两条测试变红；
  把规范三档表格里 `block` 那一行改名 → 硬门红（**实测三次，先宽松判据没抓住，
  收紧到「表格行锚定」才抓住** —— 见 §8）。

### 8. 新增硬门检查 `evidenceTaxonomy`（26 → 27 条）

这条守的是「**规范里的枚举与代码里的数组必须一致**」——`checkPromptWiring()` 的同一个模式。
散文里的 `block` / `accept` / `advisory` 与 `delivery-verdict.mjs` 的 `RT_DISPATCH`
本来没有任何机制保证一致，改一边不改另一边时屏幕上是绿的，而读规范的人会按一个
不存在的档位去判（DF-042 的形态）。

判据三条：三档的**表格行**必须逐档存在（锚在 `| \`<档位>\` |` 这个行首，
不是「全文出现过该词」—— 第一版就是这么写的，`block` 在别处也会出现，于是
删掉表格那一行**不红**，实测漏掉了）；强/弱 `kind` 必须全部出现；
「缺省不是 `advisory`」那一句必须存在（它是三档里唯一不看代码看不出来的约定）。

三条各自实测过负向（改坏 → 红 → 恢复 → 绿）。

### Known gaps（不藏）

- **DF-080**：`deliverVerdict()` 已实现且被 39 条测试钉住，但**还没有任何生产调用点** ——
  与 DF-042 同一种形态。规范 §10 的「调用位置」表描述的是**应当**在哪调用。
- **DF-079**：frontmatter 覆盖路径是死的（上面 §5）。
- §1.5.7 明说了三件**判不了**的事，其中最关键的一条：判据能核「`test` 类证据有命令」，
  核不了「那条测试的断言是不是真的在断言业务状态」——
  `expect(true).toBe(true)` 在机制上仍然能过。

### 2026-11-22 规范声称「递归深度 3 层」，实际恒为 1 层（DF-077 / DF-078）

用户问「我们是哪种多 Agent 架构」，核对角色 `tools` 时发现的契约漂移。

### DF-077：文档描述了一个这一版执行不了的架构

```
$ cat .claude/agents/*.md | grep "^tools:" | sed 's/tools: //' | tr ',' '
' | sort -u
Bash / Edit / Glob / Grep / Read / WebFetch / WebSearch / Write
```

**8 种工具，没有 `Task`，也没有 `Agent`。** 而 `tools` 是精确白名单，
所以 12 个角色**物理上派不出下一层** —— 实际深度恒为 **1**。
但 `dispatch-contract.md §7` 写着「默认深度上限 3 层」。

**这个问题 12 天前就被判定过**（`docs/design/2026-11-10-agent-framework-skeleton.md:159`）：
> 规范声称的能力在实际配置里不存在，**这比没有规范更坏**（一个读者会据此设计三层方案）。
> v0 的动作是**修规范**，不是加能力。

那份设计稿连替换文本都写好了，但一直没执行。

### 修法：文档追代码，不是代码追文档

1. `dispatch-contract.md §7` 重写：深度 **1 层** + 三条实测证据 +
   **单列一节说清「平台能力 ≠ 本仓架构」**（宿主支持 3 层是平台能力，不是架构承诺）。
2. `CLAUDE.md` 硬约束 6、`oversight-planner.md` 第 7 条同步。
3. `original-design.md` **不改** —— 历史存档，文件头已声明「冲突时以 spec/ 为准」。

**验收和修复都不加派发能力。** 不加的理由不是「做不到」，是「**没被需要**」——
契约漂移的正确解法是让文档追上代码，而不是让代码去追一个没被需要的文档。

### 新增两条检查（这是关键：不定就是从治不了）

4. **`dispatchDepth`**：扫 12 份角色的 `tools` 并集，判实际深度；
   再扫活文档，凡声称「深度 3 层」而实际是 1 → 红。
   **两个方向都验过**：文档改回 3 层 → 红；给 planner 加 `Agent` 工具 → 红。
   硬门因此从 25 条变 **26 条**。

5. **「N 项检查」必须自核（DF-078）**：README 里写了两次「N 项检查」，
   修前写的是 **23** 而实际是 25 —— **从来没有任何检查核过这个数**。
   现在凡写「N 项检查」，N 必须等于 `CHECK_NAMES.length`。
   负向：改回 23 → 第 68 行与第 365 行同时红。

**这个仓库有 `checkTestCount()` 专门防「文档里的测试数漂了」，
却没有对应的东西防「文档里的检查数漂了」，而后者是本仓最常被引用的自证。**

### 2026-11-22 我上一轮的修法让 doctor 在健康时 100% 说反话（DF-076）

红队 Agent 指出、主线程复现。**这是一次修出来的回归，比它修的问题更严重。**

### 三个版本的判据，两次都错了

| 版本 | 判据 | 怎么坏的 |
|---|---|---|
| DF-068 | `verdict.includes('没有在工作')` | 挂在**中文字符串**上，改一次文案就静默失效 |
| DF-075 | 读 `layers` 的年龄值，判「有没有一层的值不是健康词」 | **健康时也判不健康** |
| DF-076（本版） | 只认 `--health --json` 的 `healthy` 布尔 | — |

DF-075 错在**根本没搞清 `layers` 存的是什么**：它的取值是**年龄**
（`'0'`、`'45.2'`、`'正常'`）。健康时 `jobs` 是 `'0'`，
而 `'0'` 不在 `HEALTHY_LAYER_WORDS = {正常, ok, healthy}` 里 → `anyLayerUnhealthy` 恒 true。

实测：
```
$ OVERWATCH_STATE_DIR=/tmp/fx node scripts/watch.mjs --health
  判定：运行中。所有层都在周期内          ← health 说健康
$ OVERWATCH_STATE_DIR=/tmp/fx node scripts/overwatch.mjs
合计 … —— **但后台监视装着却没在工作**   ← doctor 说死了
```

### Fixed

1. `checkWatcherLive` 改跑 `['--health','--json']`，解析 `{healthy, reasons}`。
2. `checkWatcher` **重建 facts 时必须透传 `healthy`** —— 这里也漏过一次：
   第一版改完 `--json` 输出 `healthy: undefined`，因为重建对象没带上新字段。
3. 三态可分：`true` → 前提齐了 / `false` → 没在工作 / `null` 或被跳过 →
   **「后台监视这一项没查」**（不许说齐了，也不许说死了）。

### 补了 4 条测试（红队指出 DF-068/070 一条都没有）

健康 / 不健康 / 被预算跳过 / 判据不许是中文串。
**两个方向都做了负向**：强制 `watcherUnhealthy = false` → 2 条红；
强制 `= true` → 3 条红。

**写测试时又踩了自己两个坑：**
1. `doesNotMatch(/前提齐了/)` 会误报 —— **正确的那句话里也含这四个字**
   （「所以『前提齐了』这句话现在不成立」）。改成匹配完整句式。
2. 取「最后一行」取到的是后面的建议命令，不是总结行。要按 `合计` 前缀找。

### 顺带记下的真问题（未修）

`doctor` 默认 1000ms 预算**容不下 watcher 项**：实测 watcher 要约 420ms，
前面几项吃掉后经常被跳过（约 1/3 的运行）。跳过时总结走「没查」分支 ——
**这是对的**（总比说「齐了」好），但意味着默认配置下 `doctor` 经常给不出结论。
建议提高默认预算或把 watcher 项挪前。

### 2026-11-22 我上一轮给 DF-066 加的护栏会误报 12/58，改成修根因（DF-074）

锐评 Agent 指出、主线程复现。这一条是**我自己引入的比原 bug 更坏的东西**。

### 问题

上一轮（`a11a131`）给 `scriptClosure` 加了一道「剥注释吞掉导入就报错」的护栏。
它的判据是「原文有、剥完没了、指向盘上存在、非自指」。**这个判据不成立**：

```
$ 对 58 个生产脚本逐个算闭包，统计会报「被剥注释吞掉」的
会误报的文件: 12 / 58

$ echo "node scripts/pre-write-gate.mjs" >> .claude/skills/oversight/SKILL.md
$ node scripts/build-payload.mjs --out /tmp/x
✘ 没有生成载荷（1 条问题）：
  ❯ scripts/question-form.mjs 的导入 ./question-audit.mjs 被剥注释吞掉了 …
```

`question-form.mjs` 里**根本没有**「斜杠加星号」——那只是注释里的一句
`` `import './question-audit.mjs'` ``（讲为什么不直接 import，避免环）。
而本仓注释里引用真实存在的兄弟文件是**常态**（`classify-stop.mjs:32` 的 JSDoc 就是）。

也就是说：修「静默少带文件」的护栏，变成了**「按错误理由拒绝生成载荷」**。
原 bug 至今没触发过，新护栏却能立刻炸。

### Fixed

**换掉根因，删掉护栏。**

1. `stripComments()` 从两条正则改成**状态机词法器**：遇到引号就整体跳过其中内容，
   只在「代码态」才认注释起点。引号里的 `/*` 与 `//` 都只是内容。
2. **删掉那道护栏**（28 行）。根因修好之后它不需要存在。

顺带修两处锐评指出的：

3. **台账里「45 倍余量」算错**（60 秒写一次 / 上限 15 分钟 = **15 倍**，不是 45 倍）。
4. **`overwatch.mjs:713` 与 `:720` 注释自相矛盾**（一处说「必进退出码」、一处说「保持原样」），
   合并成一段，明确后者是最终决定。

### 还修了一处更要紧的（DF-075）

`doctor` 的 `watcherUnhealthy` 原先挂在**中文字符串**上：
`verdict.includes('没有在工作')`。锐评实测：把 `watch.mjs` 那七个字改成「不在工作」，
标据静默变 false、总结行又回到「前提齐了」。

改成读 `--health` **已经输出的结构化字段** `layers`（`{jobs:'45.2', probe:'45.3', log:'故障'}`），
判「有没有一层的值不是已知的健康词」。与 verdict 的措辞解耦。

实测：把「没有在工作」全改成「不在工作」→ 总结行**仍然**说
「但后台监视装着却没在工作」。

### 负向验证（这次做对了）

```
把 stripComments 换回旧正则实现（在 /tmp 副本里手工替换那 38 行）
→ ✖ DF-066：行注释里的「斜杠加星号」不许吞掉后面的真导入
→ ✖ DF-066 负向：词法器必须保留行注释之后的导入      （54/56 通过，2 红）
```

**这个负向验证我做了 8 次才成功。** 前几次都在跟 shell 引号转义较劲
（`sed -i` / `python3 -c` / `node -e` 里嵌正则），每次「看起来替换了」其实没生效，
测试照样全绿，差点误判成「测试抓不住回归」。最后用「把旧实现写进一个文件、
再 splice 进副本」才干净。**改了没跑就是没改，而这里是「以为改了」。**

### 2026-11-22 台账 72 条里正则只看得见 70 条（DF-073）

批判 Agent 指出、主线程复核并修。

`checkLedger()` 的三个正则都是 `[([a-z]+)]` —— 只认连续小写字母。
于是 `[partially fixed]`（**带空格**）一条都匹配不上：

```
$ grep -cP '^### DF-d+ [' tasks/dev-findings.md     → 72
用 /^### (DF-d{3}) [([a-z]+)]/gm 匹配的条目数     → 70
不可见: DF-043, DF-070
```

这个函数的注释原文写着「台账是**还有多少债**的唯一来源」——
而这个唯一来源漏了 2 条债，它们既不在枚举校验里、也不进 `open` 计数。

**与 DF-059 是同一个洞。** DF-059 当时只测了 `[bogus]`（纯小写），
于是以为「非法状态能被拦住」。教训写进台账：**测「非法输入被拦住」时，
必须测「形状上和合法值不同的」那些**，否则验的是窄正则自身能匹配的东西。

### Fixed

宽正则 `[([^]]+)]` 先抓出任意方括号内容，**再**判它在不在枚举里。
顺序反过来的话，「非法状态」会先被窄正则筛掉 —— 那正是修前的行为。
`ENUM` 加 `'partially fixed'`，`open` 计数把它算作未收口。

负向（都在 `/tmp` 副本做）：`[bogus-state]` 与 `[bogus state]` 现在都报「不在枚举内」；
把那行正则退回 `[a-z]+` → 同一个 `[bogus-state]` **零命中**。

### 2026-11-22 补记 DF-071，并修掉硬门的两条误报提示

### 补记一条我漏掉的（DF-071）

提交 `7d75774` 只改了 `tasks/dev-findings.md`，**没记本文件** —— 而本文件开头
自己写的硬规则是「任何代码/配置/**文档**的更改，都必须记入本 CHANGELOG」。
硬门只查源码/规格，所以没红：**规则存在，但守它的检查没覆盖到「只改文档」这一格。**

补记内容：DF-071 是否定结果。把 `asked.mjs` 的 `readRecords` 从「整文件
`readFileSync` + `split`」改成「8MB 分块流式读」，实测同一批 14 份 >50MB 的
transcript 峰值 rss 只从 **708MB 降到 677MB（-4.4%）**，51 行复杂度不划算，已撤回
（`git checkout`，未提交）。真因方向改写：崩溃那天本机可用内存只有 2.0GB（实测），
而 `scanAll` 全量峰值约 511MB —— 所以修法不是「再省内存」，是「扛不住时不要死」。

### Fixed

**硬门的「导出未登记」提示会误报（DF-072）**。`referencedScriptRoots` /
`scriptClosure` 明明登记在 `PROBE_ARGS`（`:1095-1096`）并被探针真实调用，
硬门却每次都说「未登记」。根因是 `PROBE_ARGS` 的键**只传给子进程**，
**从不加进 `REGISTERED`**；`REGISTERED` 靠 `BUILD_PAYLOAD_FNS` 那张手写清单兜，
而那张表在 DF-060 加这两个导出时没跟着改。

这一修是「手工清单漂了」的又一次复发（DF-031/DF-044/DF-047 同形态）。
在 `BUILD_PAYLOAD_FNS` 那里留了一行注释：加纯函数进 `PROBE_ARGS` 时，
**同一处也要加进这张表**。

修后：`grep -c "未登记"` = **0**（原来 2 条）。

### 2026-11-21 守护进程死后 43 小时，`--health` 还在打「✓ log 正常」（DF-068/069/070）

现场：`watch.mjs` 死了 **43 小时**（`SIGABRT`，原生层 `node::Realloc` 断言失败，
`asked.mjs:257` 整文件 `readFileSync`）。派测绘 + 检索两个 Agent 摸底，
结论是：**判据层全对，呈现层全废。**

| 路径 | 会看到「没有在工作」吗 | 会变成退出码吗 |
|---|---|---|
| `watch.mjs --health` | 是 | **是（1）** |
| `watch.mjs --inbox` | 是 | **是（3）** |
| `oversight-tui` | 是（首屏红字） | 否 |
| `install-watcher.mjs status` | 是 | **否（恒 0，只看文件在不在）** |
| `overwatch.mjs doctor` | 是 | 否（只看 `transcripts.kind`） |
| CI | 否（没查） | — |

每条呈现路径的触发条件都是「人先敲一条命令」。检索给的外部判据
（Kubernetes 文档）说得很直白：**"A probe is a diagnostic performed periodically by the kubelet"** ——
检查的执行者必须在被检查对象之外。而我们的 `--health` 由人手动敲，没有周期。

### Fixed

1. **`--health` 的 log 层加陈旧度判据（DF-069）**。原来只判 `logHealth.healthy === true`，
   `at` 只被塞进 `layers` 却**从不与 `nowMs` 比较**。守护进程是 SIGABRT 死的，
   logger 来不及写 `healthy:false`，盘上最后一份永远是 `healthy:true` ——
   于是这一层在死后 43 小时还在打 `✓ log 正常`。现在上限 `PROBE_INTERVAL * 3`（15 分钟；
   该文件每 60 秒重写一次），与 jobs/probe 的 `interval * 3` 同构。

2. **`install-watcher.mjs status` 接上存活状态（DF-070）**。原来
   `return same && existsSync(lnk) ? 0 : 1` —— 只看启动器和快捷方式在不在，
   `h.status` 从未被读。它上一行刚打印过「判定：没有在工作」，下一行却 exit 0。
   现在三档：1 = 安装状态坏 / **2 = 装好了但不健康** / 0 = 在跑。实测真仓库从 0 变成 2。

3. **`doctor` 的总结行说真话（DF-068）**。原来逐项如实报过「health 说 没有在工作」，
   同一屏的总结却说「**前提齐了，可以跑 scan**」。现在改为「但后台监视装着却没在工作」。

### 一处改了又撤回（记在这里，比修复本身更值得留）

`doctor` 的退出码我一开始也接了 watcher（返回 3），然后撤回。三条理由：

1. **违背已声明的契约**：`docs/CAPABILITIES.md:17` 明写「8 项前提事实，**每行只说读到什么，
   不出红绿灯**；空（exit 2）与坏（exit 3）分开」。退出码是「哪类前提读不出」，不是健康分。
2. **实测把三条无关测试打红**：`overwatch.test.mjs` 里「空目录 = 有根但 0 份」等三条
   与 watcher 毫无关系的用例全红 —— 它们跑真 `doctor`、读真 `REPO` 的启动器。
3. **没装 watcher 是合法状态**，接了会让 CI 和新 clone 永久 exit 3。

**我先动手，后查契约。** 撤回过程写进 `tasks/dev-findings.md`。

### 不做：自动重启

DF-028/DF-054 都记过「死后自动重启，没做」。这次明确**不做**，理由三条：
微软已把 **VBScript 标记废弃**（Server 2028 起 `wscript` 跑不了），此时往这条链路上加重启循环
是往死路上投资；本机 `schtasks` **已实测全面失效**（`docs/install-watcher.md:162-177`）；
且 Windows 的失败恢复只覆盖「终止」，不覆盖「活着但不动了」——
而我们要的恰是后者。

### 验证

```
node scripts/watch.mjs --health      → ✗ log 故障（原来 ✓ log 正常）
node scripts/install-watcher.mjs status; echo $?  → 2（原来 0）
node scripts/overwatch.mjs  (总结行) → **但后台监视装着却没在工作**
```

负向：把 `const aged = ...` 改成 `const aged = false;` → DF-069 测试红（170/171）。

### 2026-11-21 剥注释会吞掉真导入，载荷可能交付一个一跑就崩的脚本（DF-066）

审查 DF-063（`render-plan` 不在载荷里）时顺手捞到的，与 DF-063 无关，但严重得多。

`build-payload.mjs` 的 `stripComments()` 用块注释正则剥注释，遇到源码里的
「斜杠加星号」字面量会提前收尾。`scripts/tui-theme.mjs:229` 的自然语言里写着
`scripts/data` 加一个星号再跟 `.txt`，那个星号被当成块注释起点，一路吞到
`:236` 那个 JSDoc 的结束符，而 `:239` 的
`import { EAW_WIDE } from './width-table.mjs'` 恰好夹在中间。

实测（主线程复现，比报告的更彻底）：

```
原始匹配: [ './tui-theme.mjs', './width-table.mjs' ]
剥注释后: []                       ← 一个都不剩
scriptClosure('scripts/tui-theme.mjs') → [ 'scripts/tui-theme.mjs' ]，problems: []
```

后果：载荷会带上 `tui-theme.mjs` 却不带 `width-table.mjs`，交付出去
`ERR_MODULE_NOT_FOUND`，而 `--check` 与硬门**全绿**。现在没炸只因为载荷 22 个脚本里
零个 import 它 —— 谁哪天给某个 agent 加一句依赖它的指令，就会踩上。

### Fixed

1. **`scriptClosure()` 加一道对账**：剥注释后若某个相对导入「原文有、剥完没了」，
   且它指向的文件**真实存在、又不是自指**，就作为 problem 报出来并停止生成。
   不写完整词法器（那要处理字符串、模板串、正则字面量的嵌套，成本远超收益），
   用这条便宜判据兜住所有同类误剥。
2. **改掉源头**：`scripts/tui-theme.mjs:229` 的注释不再写通配文件名，改为
   「scripts/data 下的官方原文件」。

### 两处判据的取舍（都写在代码注释里）

- **只报「指向盘上真的存在」的**：注释里提到一个不存在的旧路径是常态，剥掉它对。
- **排除自指**：`tui-theme.mjs` 的头部注释提到 `./tui-theme.mjs`，那是自指不是导入。
  没有这条排除，第一版会误报。

### 负向证据

```
把 tui-theme 的注释改回通配文件名 →
  scriptClosure → [ 'scripts/tui-theme.mjs' ]
  problems     → ['… 的导入 ./width-table.mjs 被剥注释吞掉了 …']      ← 报出来了

把对账的循环改成 for (const spec of []) → DF-066 测试红（52/53）
```

第二次负向第一次做失败了：`python3` 的字符串替换没匹配上缩进，实测仍 53/53 全绿，
差点当成「这条测试没用」。改成按行号 sed 才真正禁用。**改了没跑就是没改。**

新增 3 条测试（吞掉必须报 / 自指不许误报 / 提到已删除路径不许误报）。

### 2026-11-21 载荷形态下角色表不是空的：框架角色目录按**实际布局**发现（DF-062）

DF-060 修好了「载荷里的脚本找得到」，但紧接着暴露下一段：**脚本找得到，角色找不到**。
`scripts/roles.mjs` 的 `AGENTS_DIR` 是模块加载时求值的常量
`resolve(HERE, '..', '.claude', 'agents')`。本仓自用形态下它是对的；plugin 载荷形态下
`HERE` 是 `<payload>/scripts`，于是它去找 `<payload>/.claude/agents` —— **那个目录不存在**，
角色真正在 `<payload>/agents`（宿主的 plugin 布局，实测只认根下一层）。

实测（外部项目，载荷已按 DF-060 生成并挂上）：

```
$ node <payload>/scripts/validate-run.mjs --help
[validate-run] 角色表 → 框架角色目录 …\payload\.claude\agents（0 个；用户项目里没有 .claude/agents/）
```

12 个角色、认到 0 个。`validate-run` / `compose-agent-prompt` / `render-plan` 三个消费者
在载荷形态下要么报错、要么按空表判定。

### Fixed

1. **`AGENTS_DIR` 常量 → `agentsDirCandidates(pkgRoot)` + `probeAgentsDir(pkgRoot)`**
   （`scripts/roles.mjs`）。候选按优先级两条：`<pkgRoot>/.claude/agents`（本仓自用 / 用户项目）、
   `<pkgRoot>/agents`（plugin 载荷）。**取第一个「有角色」的**，不是第一个「存在」的
   （见下面第 5 条 —— 那是评审后改的）；两个都扫不出角色时依次退到「第一个是目录的」
   →「第一个候选」，让调用方仍然拿到一个能打印、能去建的位置。

   为什么不用 `UNTILDONE_PAYLOAD` 环境变量探测：它只在宿主会话里由 `launch.mjs` 注入，
   而这三个消费者会在任意终端跑（`--check`、CI、测试）。拿环境变量当判据会让同一个脚本
   在会话里和在终端里结论不同。布局是**盘上的事实**，就从盘上读。

2. **`rolesFor()` 的 `tried` 从 `string[]` 变成逐候选明细**
   `Array<{dir, state:'dir'|'notdir'|'missing', count:number}>`，`sourceText()` 在
   **角色数为 0 时**逐条打印它的实际状态。原始表现是「12 个角色，认到 0 个」，
   而屏幕上只有一个不存在的路径 —— 读者既看不出试过什么，也看不出该建哪个。

3. **`discoverRoles()` 的默认参数改为每次调用求值** `agentsDir()`，不再是常量。
   `defaultRoles()` 同（缓存的是**结果**，不是目录；同一进程内包根不变，两种布局不会混）。

4. **硬门同步**（`check-structure.mjs`）：`PROBE_ARGS` 新增 `agentsDirCandidates` /
   `agentsDir` / `probeAgentsDir` / `displayPath` 四条探针（喂不存在的包根），
   `ROLES_FNS` 里 `AGENTS_DIR` 换成这几个名字。
   不改这张表的话「未登记导出」会刷屏，而**它不阻塞** —— 正是那种「门绿了但没验」的形态。

### 评审后整改（同一天，锐评 / 验收 / 红队 三个独立 Agent 审出四条）

**5. `agentsDir()` 判「有角色」而不是「存在」**（评审第 2 条，高）。
修前那版是 `candidates.find((d) => existsSync(d))`，而同一个模块里 `rolesFor()` 的项目分支
用的是「存在**且至少有一个可解析的 `.md`**」（`if (list.length)`）—— 两套判据。
实测后果：只多建一个空的 `.claude/agents/`，**12 个角色变 0 个**，而另一个候选里角色好好的。
现在两个分支同构。修法是把探测合并进 `probeAgentsDir()`：逐候选真扫，
取第一个 `count > 0` 的。

**6. `sourceText()` 不再撒谎，且不再泄漏绝对路径**（评审第 1 条，高）。
修前无论实际发生什么，0 个角色一律被说成「都不存在或为空」—— 而实测里
「存在、有 12 个角色、只是排在后面」也被这么描述了，那是**假话**，且把读者指向
「去建目录」这个错动作。现在逐候选说实际状态：`存在但不是目录` / `不存在` / `N 个角色`。
绝对路径同时修掉：`sourceText` 的旧 `relOf` 只做「相对 `root`」一项，而载荷形态下
`dir` **不在** `root` 底下（`root` 是用户项目、角色在载荷里），相对化失效 = 原样打印
`C:\Users\…\pkg\.claude\agents`。新增 `displayPath()` 做三级回落：
`./…`（root 下）→ `<pkg>/…`（包根下）→ `<abs>/…`（都不在，保留最后两段以区分候选）。

**7. 默认参数的正确性补上可证伪的测试**（评审第 3 条，中）。
红队实测：把 `discoverRoles(dir = agentsDir())` 改回模块常量，`node --test scripts/`
仍然 **1919 全绿** —— 这次修复有一半改动没有任何测试守着。补的用例真造一个
「只有 `agents/` 布局」的包根（把 `roles.mjs` 拷进 `<pkg>/scripts/`），在**真子进程**里
**零参**调用 `discoverRoles()` / `defaultRoles()`。改回常量 → `<pkg>/.claude/agents`
不存在 → 0 个角色 → 必红。

**8. `<pkg>/.claude/agents` 是普通文件时不再崩栈**（评审第 4 条，中）。
修前 `scanRolesDir` 是 `if (!existsSync(d)) return []` 紧跟一句裸 `readdirSync(d)`；
`existsSync` 对普通文件返回 true，于是抛 `ENOTDIR` 未捕获栈 —— 在 `question-audit.mjs`
这种模块顶层调 `discoverRoles()` 的地方，它崩的是**宿主 import 这个模块**那一步。
契约写的是「扫不出来返回 `[]`」，那就不许抛。现在是一条 try 包住 readdir。
**故意只写在一处**：分成「守卫 + try」两层时只回退其中一层仍不抛，负向验证会假绿。

**9. 候选「存在但不是目录」时必须报出来，哪怕最终拿到 12 个角色**（评审二轮，高）。
上一版把「`<pkg>/.claude/agents` 是普通文件、`<pkg>/agents` 有 12 个角色」当成**成功**：
输出是 `框架角色目录 <pkg>/agents（12 个）`，一个字都不提那个坏掉的目录。
这是本仓台账里出现频率最高的缺陷形态（**配置坏了但看起来一切正常**，
DF-031/033/039/040/041/047 都是「门报绿但检查没跑」的同一形状）。

而且它比前面几条更危险：用户去建 `.claude/agents` 说明他**明确想用那个位置**（否则不会创建它）。
静默改用 `agents/` 之后，他后续往 `.claude/agents` 里加角色，会发现「加了没反应」——
因为根本没读那里。

修法：`probeAgentsDir()` 新增 `warnings`（`code: 'notdir'`，带 `scope: 'framework'|'project'`
与 `chosen`），`rolesFor()` 透传（项目侧与框架侧**两个都报**，只报框架的会让项目里那个继续隐身），
`sourceText()` **无条件**打印它。噪音边界写在测试里：正常形态（目录正常 / 根本没建 / 空目录）
`warnings` 恒为空，输出**一个字符都不多**。

同一条还修掉一处自相矛盾：项目里 `.claude/agents` 是文件时，文案原本会同时说
「用户项目里没有 .claude/agents/」和「项目角色目录坏了」—— 前者只在项目那一层确实没建
（也没坏）时才成立，现在由 `projectBad` 判掉。

### 实证

- **载荷形态**（修后）：外部临时项目（只有 `README.md` + `git init`）里跑
  `<payload>/scripts/validate-run.mjs --help` → `框架角色目录 <pkg>/agents（12 个）`。
  修前同一命令是 `…\payload\.claude\agents（0 个）`。
- **本仓自用不受影响**：仓库根跑 `node scripts/validate-run.mjs --help` →
  `项目角色目录 ./.claude/agents（12 个）`（走的是**项目**分支，与框架探测无关）。
- **两种布局都在、`.claude/agents` 为空** → 认出 `agents/` 里的 12 个（整改第 5 条）。
- **`.claude/agents` 是文件 + `agents/` 有角色** → 12 个，不崩，**且说出来**（整改第 9 条）：
  ```
  框架角色目录 <pkg>/agents（12 个；用户项目里没有 .claude/agents/；⚠ 框架角色目录 <pkg>/.claude/agents 存在但不是目录（配置坏了，已改用 <pkg>/agents） —— 往里放的角色不会被读到）
  ```
- **用户项目里 `.claude/agents` 是文件** → 12 个（框架兜底），且
  `⚠ 项目角色目录 ./.claude/agents 存在但不是目录（配置坏了） —— 往里放的角色不会被读到`，
  同时**不再**冒出「用户项目里没有 .claude/agents/」那句自相矛盾的话。
- **`.claude/agents` 是文件 + 没有 `agents/`** → 0 个，但文案是可读的失败：
  `试过 <pkg>/.claude/agents（存在但不是目录） / <pkg>/agents（不存在）`（整改第 6 条）。
- **负向（逐个回退，定向测试全红，9/9）**：
  ① 候选描述退回「都不存在或为空」；② `displayPath` 退回原样返回绝对路径；
  ③ 探测退回 `existsSync` 判据；④ `discoverRoles` 默认参数退回模块常量；
  ⑤ `defaultRoles` 退回模块常量；⑥ `scanRolesDir` 退回 `existsSync` + 裸 `readdirSync`
  （`Error: ENOTDIR: not a directory, scandir '…\.claude\agents'`）；
  ⑦ 探测不再产出 `notdir` warning；⑧ `sourceText` 丢掉 `warnings`；
  ⑨ `rolesFor` 不再为项目侧坏目录产出 warning。
- **测试**（`roles.test.mjs` 新增 7 条，1915 → 1922；`ℹ tests` = 1922、pass 1920、skip 2）：
  候选顺序 + 「有角色 vs 存在」、`sourceText` 的诚实措辞与零泄漏、`displayPath` 三级回落、
  ENOTDIR 不崩、坏配置在有角色时也报（含噪音边界）、零参默认参数（子进程）、`tried` 明细；
  外加一条**真生成载荷 + 真子进程**的端到端（进程内伪造不了「脚本物理位置在
  `<payload>/scripts`」）。
- **不改的**：`rolesDirFor()` 的项目分支**不**改成探测 —— `build-payload.mjs` 的
  `PLUGIN_DESCRIPTION` 明写「不是给用户装进自己项目的插件」，项目侧只认 `.claude/agents`
  是设计如此。`checks.json` 的 `agentsDir` 与 `roles.mjs` 两套真源是**既有债**，
  单独登记（DF-064），不塞进这次。

### 诚实边界（未验证的）

- **`displayPath()` 不做 `realpath`**，判据是 `path.relative()` 的结果。同一目录的两种写法
  （macOS 的 `/tmp` vs `/private/tmp`、Windows 的 8.3 短名 `ADMINI~1`）会被判成「不在下面」
  而回落到 `<abs>/…`。**不泄漏、可区分，但前缀会因机器而异**。本轮所有实测都在一台
  Windows 上做，**没有跨平台证据** —— 别把「它能识别同一目录的两种写法」当成已验证的结论。

### 2026-11-21 交付的载荷里终于有脚本了，SKILL 的 14 条命令不再全是 404（DF-060）

`dist/payload/` 里一直是 12 个 agent + 1 个 skill、**0 个脚本**，而 `SKILL.md` 有 14 处
`node scripts/x.mjs`（agents/ 里还有 4 处）。方案 Agent 在一个只含 `README.md` 的外部项目里实测
`node scripts/watch.mjs --health` → `MODULE_NOT_FOUND`，7 个被引用的脚本 7/7 不存在。
更刺人的是这行是设计者自己写的（`build-payload.mjs:35`）：「hooks 故意不在载荷里……这就要求
载荷把脚本及其 import 闭包一起带走」——同一段论证对 SKILL 里的命令完全成立，但 SKILL 照常进了载荷。

### Fixed

1. **载荷按「被引用的脚本 + import 闭包」带脚本**（`build-payload.mjs`）。闭包算法从 markdown
   正文提取 `node scripts/x.mjs`，再从入口向下展开相对导入。本仓实测：**7 个入口 → 22 个文件 / 0.97 MB**。
   悬空引用**不生成半份载荷**（与既有的「problems 非空就停」同一策略）。
   闭包计算先剥注释——否则 `stop-signals.mjs:34` 注释里的 `from ./m` 会被当成真导入，
   报一个与真实问题无关的 `./m 不存在`，整份载荷生成不出来。

2. **`--check` 增加第 5.5 条：载荷里的 markdown 引用的脚本必须真的在载荷里**。
   这一条是唯一能发现 DF-060 的检查：`--check` 原有六条全绿、`plugin validate --strict` 也全绿，
   两者都不读正文。

3. **`UNTILDONE_PAYLOAD` 环境变量**（`launch.mjs` 的 `childEnv()`）。SKILL 与角色正文里的命令
   改写为 `node "${UNTILDONE_PAYLOAD}/scripts/x.mjs"`。为什么不是 `${CLAUDE_PLUGIN_ROOT}`：
   实测**它在 SKILL 正文里不展开**（400 次出现 vs 等长占位文本，token 字符比 4.02 : 4.01）。
   为什么不是 `UNTILDONE_ROOT`：那个指「用户项目根」，两个根不是一回事（DF-043）。
   注入前必须确认脚本真在那个目录里 —— `mountDir` 有两种形态（`dist/payload` 里有 `scripts/`，
   本仓自用的 `.claude/` 里没有、脚本在兄弟目录），两处都试，都不在则不注入。

4. **roster 分身必须带脚本闭包**（`applyRoster`）。`UNTILDONE_PAYLOAD` 指向的就是它，
   而它同时是 `--plugin-dir`。原先它只拷 `agents/`，实测一条命令都跑不了。
   现在按被启用角色的引用计算闭包；启用角色一个脚本都不引用时（实测 acceptor / planner 如此），
   退回 SKILL 的最小可运行集 —— **不建「存在但没有脚本」的空壳**，那会让 `existsSync` 误判。

### 实证

- 端到端：`--print` 起会话 → hook 读 `UNTILDONE_PAYLOAD` = `dist/roster` → 从该目录跑
  `watch.mjs --health` **成功输出报告**（exit 1 是因为守护进程真没在工作，DF-054，不是模块问题）。
- 负向：删掉载荷里的 `scripts/watch.mjs` → `--check` 红；源里写一条 `node scripts/ghost.mjs`
  → `buildPayload` 返回 `ok:false`、`written:0`，不生成半份载荷。
- 测试：`build-payload.test.mjs` 新增 6 条（引用收集、悬空拦截、5.5 独立生效、注释里的假导入、
  空路径不复发、传递闭包）。
- 硬门抓到的两次真问题：加测试后注册数 1908 → 1914 → 1915，四份文档没同步（改了）；
  两个新导出未登记 `PROBE_ARGS`（登记了）。

### 2026-11-21 CI 红不是平台差异：加了一条测试没改四份文档，并把「平台无关」变成可执行断言（DF-049）

CI `validate` 在 `979097c` 上红，报「文档写 1905 / 实跑注册 1906」。当时的归因是
「`skip: process.platform !== 'win32'` 让真实注册数天然平台相关」，因此打算退回源码字面量计数。
**那个归因是错的**，实测三条独立来源都指向 1906（CI Ubuntu/Node 20、本地 Windows/Node 26、
伪造 win32/linux/darwin 逐个平台复数），用例名集合逐条相同。

### Fixed

1. **真因**：`979097c` 在 `regression-count.test.mjs` 里加了一条测试，把注册数从 1905 推到 1906，
   而该提交没有改 `README.md` / `CLAUDE.md` / `docs/GUIDE.md` / `.github/workflows/validate.yml`。
   门红得正确 —— 它在报一次真实的漏改，不是它坏了。四份文档同步到 **1908 条 / 48 个文件**。

2. **`skip` 不影响注册数**。被 skip 的用例照样在 import 时 `test()` 一次，照样进 `ℹ tests`，
   只是同时进 `ℹ skipped`。实测夹具（1 条无条件 + 1 条只在 win32 + 1 条只在非 win32）→ 探针数 3。
   本仓现有 6 处按平台 skip，本地 `ℹ tests 1908 / ℹ skipped 2`（恰是「只在非 win32」的两条）。
   真正会引入平台差异的只有**条件注册**，当时全仓扫描 **0 处**。

3. **「平台无关」从推理变成断言**。`countRegisteredTests()` 新增 `platform` 选项：探针在任何
   测试文件 import **之前**用 `Object.defineProperty` 钉住 `process.platform`。
   `regression-count.test.mjs` 新增两条用例（9 → 11 条）：
   - `skip` 不影响注册（三条夹具数到 3）；
   - `win32` 与 `linux` 对**真仓库**注册出同一个数。
   将来谁写了条件注册，这条先红，而不是等 CI 与本地对不上再被归因成别的东西。

4. **判红时报错自带跨平台实测数**：`换成 linux 平台也是 N 条 → 与平台无关，是漏改文档`。
   只在判红时复数（懒求值）—— 本门会在 `dispatch-coverage.test.mjs` 的副本里跑很多次，
   绿的路上多一个子进程正是上一轮超时的来源。

5. **徽章纳入对账**：`README.md` 的 `regression%20tests-N` 原先不在 `sites` 里，只能靠人记得手改，
   而它是访客最先看到的那个数。现在五处同源，徽章单独漂移也会红（负向实测：徽章 999 / 正文 1 → 红在徽章上）。

6. **措辞不再撒谎**：徽章原写 `1908 passing`，而 `ℹ pass` 是 1906。改成只标计数；
   `docs/GUIDE.md` 改成「1908 项全绿（实测 1906 条 pass、2 条按平台 skip）」。
   `dispatch-coverage.test.mjs` 里同步测试数的正则随之改成 `regression%20tests-(\d+)`。

### 不采用的方案

- **退回源码字面量计数**：与本次故障无关。退回之后「加测试忘改文档」照样红，而旧口径
  自带两个方向的误差（循环少数 + 字符串多数，实测 1913 vs 真实 1905）。
- **文档写两个数（本地 / CI）**：两个平台本来就相同，写两个同值的数只会制造疑问。

### 测试

全量 `ℹ tests 1908 / ℹ pass 1906 / ℹ fail 0 / ℹ skipped 2`。
硬门 `check-structure.mjs` 本地 25 条检查全过。

---

### 2026-11-21 测试数硬门改数真实注册：文档不再被逼写一个错的数（DF-048）

`check-structure.mjs` 的 `checkTestCount()` 数的是源码里 `^\s*test\(` 的字面量。
2026-11-21 实测：字面量 1873，`node --test scripts/` 报 `ℹ tests 1876` ——
**这道门在逼四份文档写一个错的数**。差的 3 条来自 `overwatch.test.mjs:305` 的
`for` 循环：一个 `test(` 字面量注册出 4 条测试。

### Fixed

1. **取数口径改成「数真实注册」**。新增 `scripts/regression-count.mjs`：
   用 `module.registerHooks()` 把 `node:test` 换成一个只记账的替身，再 import 每个测试文件。
   `test()` 在 import 时就执行（回调不执行），所以数出来的是真实注册条数，
   与 `ℹ tests` 逐条相等。老 Node（< 22.15）走 `module.register()` 的 loader 路径，两条都实测过。
   判据搬出硬门，理由与 `link-check.mjs` / `published-paths.mjs` 相同：
   `check-structure.mjs` 是 `CLI_SCRIPTS` 成员，判据写在里面就没法单测。

2. **代价如实记**：硬门多一次子进程，计数本身 0.9–1.7 秒（48 个测试文件、并行 import）。
   测量时机器上有并发任务（11–15 个 node 进程），在负载较高的时段做过 7 组交错对拍（同一份门源码，一组是开计数、一组把计数短路掉），中位数差 764ms、最大 1123ms；负载低的时段 5 组的中位数差约 300ms。不报一个更漂亮的单一数字：机器当时同时在跑别的任务，这个波形本身就是事实。
   没有选「保留源码计数、文档里写两个数」：那要让读者记住两个数差几条、为什么差，
   而差值是会变的 —— 一个需要脚注解释的数字，最后会被当成噪音。

3. **「数不出来」不再等于「0 条」**。旧实现在读不到文件时 `return`（静默放行）；
   现在目录不存在、探针没回话、某个测试文件 import 就抛，三种都报红。
   一个 import 就炸的测试文件，它的用例在全量跑里根本不会出现 —— 静默算成 0 条
   会让这道门退化成「守一个更小的数字」。

4. **顺带修掉同一类缺陷的第二个面**：新模块最初叫 `test-count.mjs`，
   而 `test-*.mjs` 是 `node --test` 的测试文件模式 —— 全量跑时它被当成测试**真执行了一次**，
   `ℹ tests` 因此比真实注册数多 1（1906 vs 1905）。现在 `isNodeTestFile()` 照抄 Node 的
   完整匹配集（`*.test.*` / `*-test.*` / `*_test.*` / `test-*.*` / `test.*`，且递归子目录），
   由测试逐文件名钉住。

5. **旧口径还会「多数」**。`^\s*test\(` 只看缩进，不看它在不在字符串里 —— 把一段示例测试
   当夹具写进测试文件（本次新加的 `regression-count.test.mjs` 就是这么写的），那几行会被
   数成真测试。实测同一次仓库状态下旧口径 1913、真实注册 1905，**+8**。
   所以旧判据的误差不是「少 3 条」这种可以加常数的偏差，两个方向同时存在、随写法变化。

### 文档

四份声明同步到 **1906 条 / 48 个文件**（README ×4、CLAUDE.md、docs/GUIDE.md、CI）。
README 里那句「由硬门数源码 `test(` 调用对账」改成「由硬门数真实注册对账」——
旧措辞本身就是在描述那个错的判据。

### 测试

新增 `scripts/regression-count.test.mjs`（9 条）。负向那一条**真跑硬门子进程**：
临时仓库放 2 条测试、文档写 2 → 绿；加第 3 条测试不改文档 → 门红且报出「写的是 2，实跑注册 3」；
文档改成 3 → 那一条消失。

---

### 2026-11-21 6 个常量参数化：别人项目里跑硬门，42 条红线降到「真正该报的」（DF-046）

派单的红队实测：`%TEMP%` 下建一个 4 文件的真项目跑 `check-structure.mjs`，报 **42 条违规，
其中 40 条与那个项目毫无关系** —— 缺口不是 24 个函数要重构，是 **6 个常量把本仓库的形状
当成了判据**。

### Fixed

1. **形状提成配置**，落在 `.untildone/checks.json`（**可选**）。读取处唯一：
   `scripts/check-config.mjs` 的 `loadChecks()`。**没有配置文件 = 代码里的 `DEFAULTS` = 本仓库现状**，
   所以别人的项目不写配置时行为与现在一致，写一份就换掉形状。

   | 键 | 原常量位置 | 语义 |
   |---|---|---|
   | `publishedDirs` | `check-structure.mjs:30` | 可发布区（出现本机盘符即违规） |
   | `privatePaths` / `runsDir` | `:46` | 私有区与运行台账落点（必须被 `.gitignore` 排除） |
   | `gitignoreFatal` | `:225` | `.gitignore` 里出现即「排除了产品本体」 |
   | `livingDocs` | `:2102` | 三道文档判据扫哪些文件 |
   | `agentsDir` | 6 处 | 角色定义目录 |
   | `scriptsDir` | 9 处 | 脚本目录（含 `DOC_PATH_RE` / 报错文案 / 能力清单正则） |
   | `skillPath` | 3 处 | 调度入口 SKILL.md（派单未列，见下） |
   | `livingDocsScan` / `disabledChecks` | 新增 | 覆盖检查的范围、要关掉的检查 |

2. **`skillPath` 是派单之外新增的一项**。`checkInboxWiring` / `checkPromptWiring` /
   `checkAgentReachability` 三处都拿 `.claude/skills/oversight/SKILL.md` 判「调度入口有没有
   提到某个脚本」。写死时别人的项目里那份文件不存在 → 三条各自静默 `return` → 门报绿而没查。
   **静默通过比报红更坏**，且它与第 5 条是同一个失效方式，只是落在另一个路径上，所以一并提成配置。

3. **配置非法即报违规，不静默回落**：未知键（拼错 `scriptsPrefix`）、类型不对、绝对路径/盘符/`..`、
   `runsDir` 不在 `privatePaths` 里、`disabledChecks` 里的未知检查名 —— 五种都报。
   配置坏掉时用 `DEFAULTS` **继续跑完其余检查**：`question-audit.mjs` 那次已经证明
   「一个坏配置把无关功能全带塌」是本仓库踩过的形态。

4. **`disabledChecks` 的开关每一行都打提示**。有 10 条检查是**本产品自己的规矩**
   （README 必须声明「不能自动接力」、必须有启动器模板、能力清单必须是 `node scripts/*.mjs` 行…）。
   别人项目里它们红是对的判据、错的适用范围，所以给开关；但**静默关掉等于把「检查通过」
   偷偷改成「没检查」** —— 那是这道门唯一的价值，所以关掉的每一条都出现在输出里。

### Added

1. **第 25 条检查 `checkLivingDocsCoverage()`**：`livingDocsScan.include` 一开，
   scope 里多出任何一份未登记的 `.md` 就红（`missing` 方向也查：清单里有、磁盘上没有）。
   **默认关**（本仓开着当场红 8 条，见下）。

2. **`scripts/check-config.mjs`**（零依赖、只读盘）：`DEFAULTS` / `validateChecks()` /
   `loadChecks()` / `livingDocsGap()` / `scopedMarkdown()` / `listMarkdown()` / `CHECK_NAMES`。
   `CHECK_NAMES` 是 `disabledChecks` 的**对外契约** —— 它同时被 `check-structure.mjs` 的
   元检查 `checkDispatchCoverage()`（`DF-047`）当锚点用。

3. **`scripts/check-config.test.mjs`**（18 条）：本仓自检 + 非法配置 + 覆盖检查 + no-op 对拍。
   全部真跑硬门子进程，不复制判据。

4. **`.untildone/checks.json`**：本仓库自己的形状声明，**与 `DEFAULTS` 逐字相同**（故意）。

### 本仓行为字节级不变 —— 两条可复算的证据

1. `.untildone/checks.json` 与 `DEFAULTS` **深度相等**，键集合也一致（`check-config.test.mjs` 前两条）。
   这条同时挡住两个方向的漂移：改了 `DEFAULTS` 忘改配置 → 红；谁把配置改歪 → 红。
2. **一份等于 `DEFAULTS` 的配置跑硬门，与完全不写配置跑硬门，输出逐字节相同**（第三条测试）。
   第一条只证明数据相等，这一条才证明「数据相等 ⇒ 行为相等」；否则它只会在某次跑门时
   以「违规数从 0 变成 3」出现。

参数化前后还做过一次直接对拍（同一 HEAD 树、同一份配置挂载，两份 `check-structure.mjs`
的输出 `diff` 为空）。本仓另有一处可见变化是有意的：`✓ 已执行的 N 条检查全部通过`
是 `DF-047`（同期另一个提交）带来的，不是本次。

### `LIVING_DOCS` 为什么仍是手写清单（披露而不是回避）

派单点名要判断「能不能改成扫所有 `.md` 减显式排除」。**试过，会炸**，实测数据：

| 区域 | 份数 | 命中份数 | 最大单份 | 命中的是什么 |
|---|---|---|---|---|
| `docs/research/` | 93 | 29 | 25 条 | 别的项目的结构、已被推翻的旧路径 |
| `docs/design/` | 19 | 5 | 3 条 | 设计稿里的**设想路径**（`scripts/serve.mjs`） |
| `docs/CHANGELOG.md` | 1 | 11 | — | 历史条目里的旧文件名 |
| `SECURITY.md` / `SECURITY-EN.md` | 2 | 各 1 | — | `.claude/settings.json`（本仓从未有过这个文件） |

合计 100+ 条，全是**事实记录**。改写它们等于篡改历史；在行尾补「待建」则等于把
「当时确实这么想过」改写成「当时就说了没实现」。

所以缺口的真形态不是「范围太小」，是**清单靠人维护**。补法不是扩范围，是让「清单漂了」
可判定 —— 那正是 `checkLivingDocsCoverage()`。默认关的理由是它一开本仓就红 8 条：
现有 15 条清单漏了 `SECURITY.md`、`SECURITY-EN.md`、`README-EN.md`、`CONTRIBUTING.md`、
`CONTRIBUTING-EN.md`、`docs/adr/0003`、`0004`、`docs/spec/original-design.md`。

**那个缺口不许变大**这件事钉在测试里（`check-config.test.mjs` 的快照断言）：
新增一份未登记的现行文档 → `node --test` 红。严格性留在测试里，门的输出不动。

### 已知代价

- `DEFAULTS` 与 `.untildone/checks.json` 是两份要同步的东西 —— 参数化的固有代价。
  防它漂的是第一条测试，不是注释。
- 别人项目里那 10 条「本产品规矩」检查要么补齐要么显式关掉，没有第三条路。
  这是有意的：**能关，但关掉看得见**。

### 2026-11-21 「检查没跑」与「检查通过」不再同形，并加一条元检查守住 dispatch（DF-047）

本仓库最稳定的失效模式：**目标不存在就静默放行**。`scripts/check-structure.mjs` 里有
**30 处** `if (!existsSync(...)) return;` —— 门报绿，而那条检查一个字都没查。

**决定性实验（2026-11-21 复现）**：把 `checkChangelog()` 与 `checkLedger()` 两个
dispatch 调用从运行块里删掉，硬门照样 `✓ 结构检查全部通过` + exit 0，
`node --test scripts/` 1874 条全过。**没有任何机制发现这两条检查被删了。**

### Fixed

1. **30 处逐处分类，而不是一把把 `return` 改成 `fail`**（那会让合法场景变红）。
   语义拆成两个名字，**调用方必须显式选一个**，名字本身就是「缺了会怎样」的文档：

   | 名字 | 语义 | 条数 |
   |---|---|---|
   | `requirePath()` | 本仓库的规定产物，缺了 `fail` | **22** |
   | `optionalPath()` | 缺了合法，但**登记一条「本轮没跑」** | **2** |
   | 保持原样 | 见下（4 处本来就是 `fail`，2 处是工具函数） | **6** |
   | 合计 | | **30** |

   逐处对照（序号 = 在被改文件里的出现顺序）：

   | 原处 | 函数 | 判定 | 理由 |
   |---|---|---|---|
   | 1 | `walk()` | 保留 | 纯遍历器，不是检查；调用方必须先判「该不该存在」 |
   | 2 | `isGitignored()` | 保留 | 当「没被忽略」是**保守方向**（让 `checkPrivatePaths()` 更可能报红） |
   | 3 | `checkAbsolutePaths()` 可发布目录 | **optional** | `rules/`、`spec-adr/` 本仓从来没有过，是「若存在就扫」 |
   | 4 | `checkAbsolutePaths()` 根级文件 | 保留 | 名字在 git 清单里、盘上却不在 = 「已跟踪但被删未提交」，git 自己会报 |
   | 5 | `checkAbsolutePaths()` 台账循环 | require | 两本台账是规定产物（CLAUDE.md 目录归属表标「可发布」） |
   | 6 | `checkPrivatePaths()` | **optional** | `local/`、`CLAUDE.local.md` 是「你建了它就得忽略」，不是「你必须建它」 |
   | 7 | `checkGitignoreSanity()` | require | 本来就是 `fail`，改名让语义在调用点可见 |
   | 8 | `checkAgents()` | require | **旧版是 `warn` + `return`** —— 最典型的一处静默短路 |
   | 9 | `checkCapabilityDisclosure()` | require | 同上，`README.md` 被删了门仍印 `✓` |
   | 10–14 | `checkTestCount` / `checkSyntax` / `checkImportable` / `checkUnregisteredExports` | require | 脚本目录是规定产物 |
   | 15 | `checkChangelog()` | require | 决定性实验的直接对象 |
   | 16 | `checkLauncherPlacement()` | require | 本来就是 `fail` |
   | 17–19 | `checkDesignIndex()` 三处 | require | `docs/design/` 是本仓规定产物 |
   | 20 | `checkAgentReachability()` 复合守卫 | require（**拆成两行**） | 两个缺失原因混在一个 `return` 里，处置被混成一个 |
   | 21–24 | `checkDocReferences` / `checkDocCommands` | 2 require + 2 保留 | 活文档清单是规定产物；「引用了不存在的目标」本来就是 `fail` |
   | 25–26 | `checkDocConstants()` 两处 | require | |
   | 27–28 | `checkResearchIndex()` 两处 | require | |
   | 29–30 | `checkCapabilities()` 两处 | 1 require + 1 保留 | 「能力清单引用了不存在的脚本」本来就是 `fail` |

   **「确实该静默」只有 2 条**（`walk()` / `isGitignored()`），其余 4 条「保持原样」
   本来就是红，10 条本来就是红。这个数字比派单估计的少 —— 理由是：判「该不该静默」
   的问句是「缺了这个文件，是用户配置问题还是仓库坏了」。本仓里 30 处几乎全部指向
   **规定产物**，所以 `fail` 是对的；真正可选的目标只有可发布目录的那两个名字。

2. **门的输出里明写「N 处未跑」**，且 `✓ 全部通过` 只在「全跑、无跳过」时出现：

   ```
   ✓ 已执行的 25 条检查全部通过（其中 3 条只跑了一部分：另有 4 处因目标不存在而未覆盖）

   — 4 处未跑（不阻塞，但**不计入「通过」**）：
     [absolutePaths:rules] 可发布目录 rules/ 不存在，未扫
     [absolutePaths:spec-adr] 可发布目录 spec-adr/ 不存在，未扫
     [privatePaths] 私有路径 local 不存在，跳过它的 gitignore 判定
     [privatePaths] 私有路径 CLAUDE.local.md 不存在，跳过它的 gitignore 判定
   ```

   旧版只有两种结尾（`✓` / `✗`），「因文件不存在而提前 return」落进第一种 ——
   读者无从分辨。这一条是整轮的**目的**，不是附带美化。

3. **元检查 `checkDispatchCoverage()`：`CHECKS` 表里每一条都必须真的被调用。**

   实现是**运行时记账**，不是文本匹配：运行循环每调用一条就往 `ran` 里记一项
   （**记在 `fn()` 之后** —— 记在前面的话「被 `continue` 掉」也会被算成跑过），
   跑完与 `CHECKS` 表对账。文本判据（`src.includes('checkLedger()')`）会被注释、
   被定义行自己命中 —— 本文件在 `checkStopHookKillSwitch()` 的头注释里已经记过这个坑。

   **锚点是 `CHECK_NAMES`（`scripts/check-config.mjs`），不是 `CHECKS` 自己。**
   第一版只做 `CHECKS` ↔ `ran` 比对，负向测试立刻暴露漏洞：**删掉 `CHECKS` 表里
   一整行**时 `declared` 也少一项，两边仍一致 —— **门照绿**，正是决定性实验的原样。
   `CHECK_NAMES` 是 `disabledChecks` 的对外契约，是独立的一份真源；
   删一行表项不会同时删它，于是「只改一处」立刻红。

### 负向验证（三种删除形态，都在真身上跑）

```
① 删 CHECKS 表一整行 ['ledger', checkLedger],
   → ✗ CHECK_NAMES 里有 1 条检查在 CHECKS 表里找不到：ledger … exit 1
② 表行保留，运行循环里 if (name === 'ledger') continue;
   → ✗ CHECKS 表里有 1 条检查本轮从未被调用：ledger … exit 1
③ 复刻决定性实验原样：同时删 changelog 与 ledger 两行
   → ✗ CHECK_NAMES 里有 2 条检查在 CHECKS 表里找不到：changelog, ledger … exit 1
   （实验原样是 ✓ + exit 0）
```

三条固化成 `scripts/dispatch-coverage.test.mjs`（按「改源码 → 跑真身 → 断言非零退出
且点名」的形态，不是从源码正则里自证）。

### 顺带

- **`optionalPath()` 的登记按 (检查名, 原因) 去重**：`privatePaths` 有 3 条私有路径
  不在盘上，输出里是 `3 处` + 逐行原因，而不是把同一句话印三遍。
- **对照组断言「输出说的条数 == CHECKS 表行数」**：否则「N 条全部通过」这个数字
  本身可以是假话（少报几条，「全部通过」就更容易成立）。写这条时踩到一个真坑：
  正则 `check\w+` 数不到 `emptyDirs` 那一条（它是箭头函数），数出 24 而实际 25 ——
  **判据自己错，报出来的却是被判断对象**。已改宽并写进注释。

### 没做的

- **没有重构 `check-structure.mjs`**（它被 import 就 `process.exit()`，一条测试都写不了）。
  本轮只新增了一个可测的判据函数与一份 `dispatch-coverage.test.mjs`；
  大规模搬家留到有人真需要单测某条检查时再做。
- **没有把 `LIVING_DOCS` 的手写清单改成自动发现**（会引出 100+ 条历史文档误报）。
  缺口的规模由 `checkLivingDocsCoverage()` 与 `livingDocsScan` 配置表达，默认关。

### 2026-11-21 注册表「模块加载时求值」→「按根求值」（DF-045）

上一轮（DF-044）把 9 处硬编码收敛成 `scripts/roles.mjs`，但留下了**同一个根因的 6 个落点**：
`discoverRoles()` 在**模块加载时**求值、且不带参数 → 永远读**框架自己**的 `.claude/agents/`。
D2 判据验证（`%TEMP%` 下一个真项目，角色叫 `qa` / `reviewer`）判出半真半假：
台账落点全部正确，但**角色注册表在外项目仍是常量**。

### Fixed

1. **`validate-run.mjs` 的 `CAPABILITIES` 是 `export const ... = discoverRoles()`**（`:52`），
   在任何 `--root` 解析之前就执行。实测（`%TEMP%/d2proj`，项目里只有 `qa.md` / `reviewer.md`）：

   ```
   $ node scripts/validate-run.mjs --simple g-qa.json      # capability: "qa"
   ✗ subtrees[0].capability: "qa" 不在合法取值内（acceptor / critic / executor / …）  exit 1
   $ node scripts/validate-run.mjs --simple g-exec.json    # capability: "executor"（项目里没有）
   ✓ g-exec.json                                                                       exit 0
   ```

   后半句比修前更糟：**校验通过**不再意味着「这个角色在项目里存在」。
   改法：删掉常量，合法值**按根求值**（`roles.mjs` 新增 `rolesFor(root)` / `capabilitiesFor(root)`），
   由 `validateGraph(graph, { capabilities })` 接收；不给就回落框架注册表**并发一条 warning**。
   CLI 的根按五级阶梯解析，显式给了目标时从**那个目标**向上找（不是从 cwd），
   每次都在 stderr 第一行打印「角色表 → 项目角色目录 …（N 个）（第 4 级）」。

   **合并规则是「整份」不是「逐 id」**：项目的 `.claude/agents/` 存在且非空 → **只**认项目，
   不并入框架。逐 id 合并会让「项目里没有 executor」照样合法 —— 那正是要修的那半句假话。

2. **`compose` 的资产根与角色根混在一起**（`:989` `assetRoot = explicitRoot || 框架根`）。
   不给 `--root` → 只用框架角色目录，报「没有这个角色的定义」；给 `--root .` → 角色对了，
   但 L1 要求项目自带 `templates/dispatch.md`，否则 `exit 1`。实测两条都复现（2026-11-21）。
   改法：`agentsDir` 走 `projectRoot()`，`templates/` 独立走 `frameworkRoot()`。**三个根各管一件事。**

3. **项目的 `agentPrefix` 在 compose 里无效**。`roles.mjs:236` 早就有 `agentPrefixFrom(root)`，
   但 compose 调 `discoverRoles(agentsDir)` 时**不传 `agentPrefix`**。实测（项目 B：
   `agentPrefix: "ow-"` + `ow-qa.md`）`compose --role qa` → 「现有角色：ow-qa」，
   而 `docs/spec/2026-11-14-question-audit.md:209` 宣称「改这一行即可，不必改代码」。
   改法：`rolesFor(root)` 读项目自己的 `overwatch.config.json`，前缀随注册表一起返回。

4. **`compose` 文本模式隐藏 L1 错误原因**（`:1104` 只印 `checks` / `warnings`）。
   `:1074` / `:1078` 的 `errors.push` 无人渲染，于是屏幕显示「9 项全 ✓」然后
   「✗ 拒绝派发：3 项」，看不到是哪一项 —— 原因只在 `--json` 里。实测复现。
   改法：文本模式逐条打印 `check.errors`。① 类（`mark()` 同时 push 进 `checks` 与 `errors`）
   按 `${id}: ${detail}` 去重，不重复打印；② 类（CLI 追加的 L1 项）单独一段列全；
   另加一行「不过的检查项：…」，让「N 项」里的 N 找得到 N 个对象。

5. **`render-plan` 用框架的 `display` 而非项目的**（`:625` `labelOf(defaultRoles(), …)`）。
   实测项目里 `display: 质量` 被忽略，显示英文 id `qa`。改法：`buildPlan` 按 `root` 求值注册表
   （`rolesFor(root)`），把**投影**（id / name / display，不带 `file` 绝对路径）放进 `plan.roles`，
   `formatPlan` 从中取。`plan.roles` 不带 `file` 是因为 `--json` 会原样打出去。

6. **`question-audit.mjs` 的 `KNOWN_ROLES` 是同一个根因的第六处**（不在派单的五条里，
   但它在 D2 的路径上）。实测（`%TEMP%/d4` 一个只有 `qa.md` 的项目，配置 `roster: ["qa"]`）：

   ```
   agent.roster [unknown-role] 未知角色 "qa"（允许：oversight-acceptor, …）
   ```

   `launch.mjs` 的 roster 走 `loadConfig()`，于是**那个项目的 launch 直接停摆**。
   改法：`validateConfig(raw, { knownRoles })` / `loadConfig(file, { knownRoles })`，
   由 `launch.configInfo()` 与 `question-audit` 的 CLI 按各自根给（CLI 按**配置文件所在目录**，
   `--root` 是语料根，与岗位无关）。常量保留（默认值语义是「框架自己的角色」、仍被
   导出登记与既有测试引用），但校验路径**不再用它**；回落时带一条 `roles-fallback` warning。

### 顺带修复（与上面同类的硬编码残留）

- `check-structure.mjs:1946` 的「12 个角色定义里没有一个引用 `--inbox`」→ `${files.length} 个`。
  它是**报错文案**里的一句：加一个角色它就变成假话，而假话报错比不报更糟（读者会去数，然后不再相信这道门）。

### Tests

- 新增 9 条：`rolesFor` ×4（项目 / 框架兜底 / 空目录 / 项目前缀）、`sourceText`、`rolesDirFor`、
  `validate-run` 端到端 ×1、`compose` 端到端 ×1（三个缺陷一次验完）、
  `question-audit` 的按根求值 ×1；另加 `compose` 的 L1 错误可见性 ×2（含一条**真做回退**的负向用例：
  把 `templateDir` 指到不存在的目录，断言原因必须打印出来）、`render-plan` 的项目 display ×2。
- 测试条数 1860 → 1873。四处声明已同步（`README.md` 三处 / `CLAUDE.md` / `docs/GUIDE.md` / CI）。

### 需要说明的两处测试改动

- `validate-run.test.mjs` 不再 `import { CAPABILITIES }`（常量已删），改为
  `const CAPABILITIES = Object.freeze(capabilitiesFor(null))` —— **同一个集合，按框架根求值**，
  `for (const c of CAPABILITIES)` 那条循环逐条不受影响。
- 同文件那条负向测试的被替换片段从 `validateFile(t, opts)` 改成 `validateFile(t, roleOpts)`
  （变量改名，它现在多带按项目求值的 `capability` 全集）。**断言没有变松**，判据仍是
  「这一行被回退之后 `--complex` 立刻失效」。

### 负向验证

- D2 场景重跑（`%TEMP%/d2final`，角色 `qa` / `reviewer`）：`capability: "qa"` → `exit 0`；
  `capability: "executor"` → `exit 1` 且打印「不在合法取值内（qa / reviewer）」。
- 回到仓库自己：`node scripts/validate-run.mjs --simple --all` 仍按框架的 12 个角色判（逐字节不变）。
- 第 5 级（没有项目根）：`[validate-run] 角色表 → 框架角色目录 …（12 个；用户项目里没有 .claude/agents/）`。

---

### 2026-11-21 「两个根」拆分：台账不再写进框架仓库（DF-043·B）

### Fixed

- **`claim-ledger` / `compose` / `validate-run` / `render-plan` 把用户项目的台账写进框架仓库**。
  根因是一行：`scripts/claim-ledger.mjs:69` 的 `ROOT = resolve(HERE, '..')` —— 锚在**脚本位置**，
  被当成「用户项目根」使用。实测复现（`/tmp` 里一个空 git 仓库，2026-11-21）：

  ```
  $ cd /tmp/xxxx/owtest && node <fw>/scripts/claim-ledger.mjs declare --run probe-test --task ST1 --paths a.md
  已登记期望：ST1 → 1 个文件
  $ ls <fw>/tasks/runs/probe-test/          # ← 落在框架仓库
  claims.jsonl
  $ ls /tmp/xxxx/owtest                     # ← 用户项目里什么都没有
  .git
  ```

  修法：新增 `scripts/project-root.mjs`，导出**两个根**（它们不可能合成一个值，因为是两种合法语义）：

  | 消费者 | 该拿什么根 | 修前 |
  |---|---|---|
  | PreToolUse / Stop hook | 用户项目（宿主 payload 的 `cwd`） | 已经对了 |
  | `launch` | 框架仓库（挂自己的载荷） | 已经对了 |
  | `claim-ledger` / `compose` / `validate-run` / `render-plan` | 用户项目 | 全部错 |

  - `frameworkRoot()` = 脚本位置的上一级。只用于随包发布的资产（`templates/`、`.claude/agents/`）。
  - `projectRoot()` = **五级阶梯**，任何一级都不回落到脚本位置：
    ①`--root <dir>` ②`UNTILDONE_ROOT` ③宿主 payload 的 `cwd`（仅 hook 路径）
    ④从 `process.cwd()` 向上找 `.untildone/` 再退 `.git/` ⑤**失败 → `exit 2` + 打印试过的四级**。
  - `runsDirFor(root, config)`：`--runs-dir` → `UNTILDONE_RUNS_DIR` → `overwatch.config.json` 的
    `paths.runs` → `<root>/.untildone/runs`。
  - **每次解析都打印用了哪一级**（stderr），否则「写对了」与「写错地方」在屏幕上同形。

  本仓库**逐字节不变**：`overwatch.config.json` 新增 `"paths": { "runs": "tasks/runs" }`，
  `question-audit.validateConfig()` 的顶层键白名单加 `paths`（不加这一个键 = `unknown-key` = 整份配置
  判非法 = `launch` 的 roster 与 question-audit 的判据全部停摆）。

- **四个 hook 台账写进框架目录**（同一病根：锚在脚本位置）。`stop-verify-hook.mjs` 的观测日志 /
  拦截计数 / 放行样本，`pre-write-gate.mjs` 的闸门记账，`hook-dedupe.mjs` 的认领文件，
  `analyze-hook-samples.mjs` 的默认样本路径 —— 共 5 处 `join(REPO_ROOT,'tasks','runs',...)`。
  hook 被挂进的是**用户项目**，于是每判一次就往框架仓库追加一行。可发布区里那一句「`tasks/runs/` 本来就
  gitignored」对**本机**成立，对**别人机器**不成立。
  改法：五处统一到 `stop-verify-hook.ledgerRoot()` = `state-dir.mjs` 的 `resolveStateDir()`
  （`%LOCALAPPDATA%/UntilDone/`，带 `Overwatch` → `UntilDone` 的迁移规则）。观测记录是**机器状态**，
  不是项目内容 —— 换项目也该是同一条历史。
  `check-structure.mjs:19` 的 `ROOT = process.cwd()` **没动**：它已经对了，正是阶梯第 4 级的自然来源。

### 对派单的偏离（实测推翻）

- 派单要求「阶梯第 5 级临时回落脚本位置并打印警告，这样现有测试路径不变」。**实测那个前提不成立**：
  去掉回落之后 `node --test scripts/` 1863 条全绿（含四份端到端用例，2026-11-21 实测）。
  代价为零时保留一个「静默写进框架目录」的逃生口是错的 —— 那正是本次要修的形态。
  所以四个调用点都走 `exit 2`（`DF-043` 预声明标准 #12 要求的形态）。
  `projectRoot({ fallback: 'framework' })` 这个参数仍然保留并有测试覆盖，但**必须显式传**，
  且没有生产调用点传它；`project-root.test.mjs` 有一条用例钉住这一点，防止以「稳妥」为名加回去。

### Tests

- 新增 `scripts/project-root.test.mjs`（29 条）：五级阶梯每级一条；`.untildone` 优先于 `.git`；
  嵌套项目取最近的标记；`.git` 是**文件**（worktree/submodule）也算；第 5 级 `exit 2` 且打印四级；
  「无配置不崩」四种坏配置形态；runs 目录四级优先级；两条端到端（真起子进程，从 `%TEMP%` 的项目跑，
  断言框架仓 `tasks/runs/` **零增量**）；一条负向验证（把 `projectRoot()` 退回 `frameworkRoot()`）。
- `validate-run.test.mjs` 的三条负向测试改用 `writeMutant()`：`validate-run.mjs` 新增了
  `import './project-root.mjs'`，变异体落在临时目录时那条相对 import 会 `ERR_MODULE_NOT_FOUND`，
  于是三条负向测试**红在一个与被测行为无关的原因上**（看起来像「回退后失败了」，实际没跑到判据）。

---

### 2026-11-21 角色注册表：9 处硬编码收敛成 1 个 `scripts/roles.mjs`（DF-044）

### Fixed

- **同一个角色在仓库里有三个名字空间，按配置里的写法调用产品自己的命令会报「不存在」**：

  ```
  $ node scripts/compose-agent-prompt.mjs compose --run 2026-10-30-p0 --task ST1 --role oversight-acceptor
  没有这个角色的定义：…\.claude\agents\oversight-oversight-acceptor.md
  ```

  目录里叫 `oversight-acceptor.md`，roster 里叫 `"oversight-acceptor"`，任务图里叫
  `capability: "acceptor"`。`compose` 无条件拼 `oversight-${role}.md`，于是全名被二次前缀。

  改法：新增 `scripts/roles.mjs` 作为「有哪些角色」的唯一实现。
  `id` = frontmatter 的 `id:`，缺省是 `name` 去掉 `agentPrefix`（新配置项，默认 `"oversight-"`）；
  `--role` 解析按「全名 → id → 加前缀重试」，两种写法都可用。

- **`check-structure.mjs:285` 用子串匹配判只读，误检且说不清**：
  `READONLY_ROLES.some((r) => name.toLowerCase().includes(r))`。建一个
  `.claude/agents/my-review-helper.md`（`readonly: false` + `Edit/Bash`）会被判成只读角色并报
  「拥有写工具」，而那份文件从没写过它是只读的。改为读 frontmatter 的 `readonly: true`；
  12 份现有定义各补一行 `readonly:`，**缺这一行本身报错**（否则「忘了写」的静默放行比误检更坏）。

### Changed

- **6 处硬编码改为委托注册表**，加一个角色从「改 9 个文件」降到「加 1 个 `.md`」：
  `question-audit.mjs` 的 `KNOWN_ROLES`、`launch.mjs` 的 `AGENTS_EXPECTED`（常量已删）、
  `validate-run.mjs` 的 `CAPABILITIES`、`render-plan.mjs` 的 `CAPABILITY_LABEL`（改成读 `display`）、
  `check-structure.mjs` 的 `READONLY_ROLES`、`compose-agent-prompt.mjs:585/937` 的文件名拼装。
- `parseFrontmatter` 从两份拷贝（compose / check-structure）合并成 `roles.mjs` 里的一份 ——
  「角色是不是只读」现在两边都要读，一个解析差异就会让硬门放行、compose 拦下。
- 12 份角色定义的 frontmatter 各加 `readonly:` 与 `display:` 两行，**除此之外零改动**。
  `display` 也进入 frontmatter 是为了让「换掉那张手写中文表」在 PLAN 输出上零变化
  （实测 12 个标签逐字相同：`exec / 研究 / 锐评 / 红队 / 评审 / 验收 / 接力 / 探针 / 规划 / 修复 / 裁决 / 红线`）。
- 配置新增 `agent.agentPrefix`（`question-audit.mjs` 的键白名单与 `overwatch.config.json` 同步），
  含路径分隔符的值报错 —— 它只改「name 去哪个前缀」，不改路径。
- 测试条数 1856 → 1860（新增 `scripts/roles.test.mjs` 19 条，`launch-negatives.test.mjs` 加 1 条，
  另有一处并发改动）。四处声明已同步（`README.md` 三处 / `CLAUDE.md` / `docs/GUIDE.md` / CI）。

### 负向证据（都真做了一次回退）

- 删 `oversight-probe.md`：git 主路的期望仍 12 个（差异暴露），无 git 的兜底变 11 个（代价可见）。
  两条都写进 `launch-negatives.test.mjs`。
- `my-review-helper`（`readonly: false` + 写工具）→ 硬门 `exit 0`；`readonly: true` + `Edit/Bash` → `exit 1`。
- 删掉 `readonly:` 行 → `exit 1`，消息为「缺少必填字段 "readonly"」。
- 只加一份 `.claude/agents/oversight-auditor.md` 跑全链：`CAPABILITIES` 自动含 `auditor`、
  `compose --role auditor` 通过、PLAN 取到 `display`。验证完已删。

### 代价（不假装）

- `expectedAgents()` 的**兜底支不再是独立来源**（与 `readdirSync` 读同一批 `.md`）；
  主路 `git ls-files` 仍独立。测试把这个失效方向钉住了，没有假装兜底独立。
- `CAPABILITIES` / `KNOWN_ROLES` 现在依赖 `.claude/agents/` 存在。干净 clone 上它在
  （`.gitignore` 专门没排除 `.claude/`，`checkGitignoreSanity` 在守），配置校验仍可跑。
- 新增角色仍要在 `SKILL.md` 里被派发一次 —— 那是 `checkAgentReachability()`（DF-015）
  在守「定义了却从不被派发」，与本次清单无关，不该顺手关掉。

### 2026-11-21 `replay-stop-gate` 边读边算（修我自己造的内存炸弹）

### Fixed

- **`replay-stop-gate.mjs` 把 6299 份 transcript 全文收进数组再判定，实测吃 14.8 GB**
  （任务管理器截图：Working Set 15127 MB，整机 CPU 21%）。

  根因：`walk()` 边遍历边 `readFileSync`，把 `content: txt` 存进结果数组；判定循环
  在遍历**全部结束后**才开始。判定只需要一份 transcript，没有任何跨文件状态。

  改法：`walk()` 只收路径不读内容；主循环里读一份、算一份、`txt = null` 立刻丢。
  峰值内存从「全部文件之和」降到「最大单文件」。

  这是我自己造的 bug。同一个脚本早先还被发现过一次「模块顶层执行导致硬门 import 时
  真的跑全量回放」，两处都是同一个毛病：**没想清楚这个脚本会被谁在什么时候调用。**

### 2026-11-21 两条硬约束的机械实现接上调用链（DF-042）

审计发现：硬约束 2（≥5 Agent 含锐评/验收/修复）与硬约束 3（锐评不得看执行者自评）
**都有机械实现，但在真实调用链上一次也触发不了**。两处的形状相同——
检查写好了、测试也绿，而命令行入口从不传那个参数。

### Fixed

1. **`validate-run.mjs`：`requireComplex` 在 CLI 上不可达**（缺陷 A）。
   原 `main()` 是 `targets.map((t) => validateFile(t))`，opts 被丢掉，于是
   `requireComplex` 恒为默认 false，那三条角色检查**在命令行上从未执行**；
   唯一触发它的是 `validate-run.test.mjs:94` 手动传参那条用例。

   修法：`requireComplex` 改成**三态**（`true` / `false` / `undefined`），
   `validateGraph` 返回值新增 `declared_complexity`；CLI 新增互斥的
   `--complex` / `--simple`，两个都给时 exit 2（不静默挑一个）。
   **不给声明时不拦，但每次输出第一行印「复杂度声明：未声明 —— 硬约束 2 没有执行」**
   ——病根是「没检查」与「检查过并放行」在屏幕上同形，所以「没检查」必须出现在每一份输出里。
   `--complex` 下「≥5 个子任务」由 warn 升为 error（硬约束 2 的两半同属一条约束）。
   `--simple` 但图上 ≥5 子树或已含锐评/验收/修复之一时发警告（自相矛盾的声明要被指出）。

   **默认值为什么不选激进**：实测两份 `tasks/runs/*/task-graph.json` 的 capability
   全是 `executor`（0 个 review / acceptor / repair），`--complex` 会让两份全红。
   它们是真的一路没检查过来的 run——那正是缺陷本身。默认开等于把历史逾期当新错报。

2. **`compose-agent-prompt.mjs`：`FORBIDDEN_CONTEXT` 在真实调用中恒真**（缺陷 B）。
   CLI 两处硬传 `context: {}`，而脚本在 `.claude/` / `templates/` / `docs/` 里零引用。
   修法：新增 `--context-from <context.json>`——它是这条路唯一的入口，
   同时被 `checkPromptSpec` 的独立性判据**检查**、被 `composePrompt` 的 §2.4 **渲染**
   （只检查不发送的话，「通过」只能证明键名合法）。JSON 解析不了 exit 2，不回落成 `{}`。

### Added

3. **`skills/oversight/SKILL.md`**：Phase A 的校验命令改成 `--complex` / `--simple`，
   并写清它决定硬约束 2 执不执行；Phase B 新增「用 `compose-agent-prompt` 拼提示词」整节，
   含 `--gate` 为什么必要（`acceptor` 的工具里没有 Bash，手写 prompt 会让它只能判「不通过」）。
4. **`check-structure.mjs` 新增 `checkPromptWiring()`**（与 `checkInboxWiring` 同模式）：
   SKILL.md 必须引用 `compose-agent-prompt` 与 `--context-from`，且脚本得真的实现后者。
   负向验证：删掉任一引用 → 硬门 exit 1；恢复 → exit 0。
5. **测试**：`validate-run.test.mjs` 新增 10 条（含 1 条真回退：把 `validateFile(t, opts)`
   改回 `validateFile(t)`，`--complex` 用例必须失效）；`compose-agent-prompt.test.mjs`
   新增 8 条（含 1 条真回退：把 `context,` 改回 `context: {},`，独立性拒绝必须失效）。
   全量 **1792 → 1810 条**（`node --test` pass 1811、skipped 2，硬门数与徽章取 1810）。
6. **`docs/CAPABILITIES.md`** 补 5 行能力：`validate-run --complex` / `--simple`、
   `compose-agent-prompt compose` / `--context-from` / `verify`。

### 代价

- `validate-run.mjs` 的输出多一行「复杂度声明」；提示词在给了 `--context-from` 时多一节 §2.4。
- 未声明复杂度仍然 exit 0 —— 不新增阻塞，只让状态可见。
- 不回填两份历史 task-graph.json：改它等于伪造当时的拆解。

---

### 2026-11-21 README 按参考项目骨架重写（中英两份）

用户要求「完全学习参考项目的 README」，但本仓库不是 App、没有 Release、star 为 0，
所以照搬骨架里有两段不能照抄（版本以 Releases 为准 / Star History + Contributors），
必须换成诚实的说法。

### Changed

1. **`README.md` 重排成参考骨架**：居中首屏（徽章 + 三个卖点 + 链接行）→ 警示块 →
   `✨ 功能特性`（四组：需求传递三道闸 / 证据核对 / 会话观测 / 自检与台账）→ `🚀 快速开始`
   （四步，含 `overwatch doctor` 真实输出）→ `❓ 常见问题`（13 条，全部取自
   `docs/GUIDE.md` §9、`docs/CAPABILITIES.md` §2/§3/§3.5、`tasks/dev-findings.md`）→
   `🔧 它是怎么工作的`（ASCII hook 架构图 + 技术栈表 + 3 个 `<details>`）→
   断言 vs 证据 + 诚实的数字 → 六种状态 → 已知局限 → 为什么不能自动接力 →
   `📌 当前进度`（三道闸逐个交代）→ `📦 构建与验证` → `🤝 开发与贡献` → `📚 文档` →
   `⚖️ 许可与致谢`。

2. **`README-EN.md` 同骨架重写，不是逐字直译**：英文版按「英文读者会问什么」重写措辞，
   表格与结构对齐，但不复述中文版的汉语语境。

3. **徽章逐个重核（依据见下）**：
   - 测试数 `1627` → **`1792`**：`check-structure.mjs` 的 `checkTestCount()` 用
     `/^\s*test\(/gm` 数 `scripts/*.test.mjs` 实测 1792（`node --test` 的 pass 是 1793，
     差 2 条 skipped；硬门数与徽章口径必须同源，故取 1792）。
   - Node 徽章由「≥18.20.4」改为「≥18.20.4 · tests 20.16+」：原先只写工具下限，
     而跑测试的真实下限是 20.16.0（`scripts/overwatch.mjs:130-131`）。
   - CI 徽章：`.github/workflows/validate.yml` 存在、`gh api` 查到 `state: active`，
     最近 5 次 run 全部 `success`（最近一次 2026-11-20 `44807586097`，25s）。
   - 依赖数 `0`：`scripts/*.mjs` 的 `from '…'` 只有 `node:` 内建与相对路径，
     无 `package.json`、无 `node_modules`，实测非标准库导入 0 条。
   - License `MIT`：`LICENSE` 首行 `MIT License`。

4. **警示块按用户要求加「高一牲用 AI 辅助开发（vibe coding）」那段，但把「App」改成「工具库」**：
   原句逐字要求写进 README，本仓库不是 App —— 保留「高一牲 / vibe coding / Issues / Star 喵」
   四个要素，主体名词换成「工具库」，并补一句「不是 App，也不是插件」正面澄清，
   避免读者拿 App 的安装预期来找安装包。

5. **「版本以 Releases 为准」不能照抄，换成等价立场**：本仓库 `git tag` = 0、
   `gh release list` 为空。故写成「对外可用的版本就是你 clone 到的那一刻的 `main`」，
   内部阶段号（`0.2.0` + `[Unreleased]`）指向 CHANGELOG 头部并标明「不是可下载的版本」。

6. **不加 Star History / Contributors（有意）**：`gh repo view` 实测 `stargazerCount: 0`，
   star-history 会画空图；`gh api .../contributors` 只有 2 条，而 `git log` 显示
   `sqkl520` / `sqcola` / `sqcooola` 三个邮箱是同一人。放一张只有自己的图表，
   比不放更容易让人误判项目状态。理由写进 README 正文，不是偷偷省略。

7. **`📌 当前进度` 用三道闸而非 fixN 轮次**：参考项目按修复轮次列表，本仓库没有轮次编号。
   表格逐闸交代：写前闸已实现但默认关、清单机制「工具在但没闸」（附 1.4% 覆盖率实测）、
   收工闸默认 off（台账 355 条判定里拦住 2 条）。

### 保留（不是新写的，是从旧 README 原样接过来的骨头）

「诚实的数字」（192 条断言 / 80.7% UNCHECKABLE）、「六种状态只有三个能驱动动作」
（含 129 会话实测表）、「已知局限」四行实测表 + 多 agent 15× token、
「唯一站得住的差异」四档判定表与 STALE_ONLY 真实输出、「为什么不能自动接力」三条、
`overwatch doctor` 真实终端输出、面板三处值得看。以上内容一处未删，只换了位置。

### Verified

- `node scripts/check-structure.mjs` → `✓ 结构检查全部通过`（exit 0）
- `node scripts/check-links.mjs` → 170 份 `.md` / 145 条相对链接 / **0 断链**
- `node --test scripts/` → `tests 1795 / pass 1793 / fail 0 / skipped 2`（43 个文件）
- README 里提到的命令逐条实跑：`overwatch.mjs`、`launch --dry-run`、`scan-sessions --days 3`、
  `verify-claims --days 3|7`、`oversight-tui --plain`、`watch --inbox` / `--health`、
  `install-watcher status`、`pre-write-gate status --cwd .`、`claim-ledger verify`、
  `measure-checklist-coverage --days 7`、`build-payload --verify-self`、`analyze-hook-samples`、
  `asked --hours 1`、`check-structure`、`check-links`。全部 exit 0 或符合文档声明的非零语义。
- 新增数字的来源：524 会话三态分布（`scan-sessions --json`，**默认 7 天窗口**；`--days 3` 下是
  78 会话 / `EXPLORING 65 / PRODUCING 10 / BLOCKED 3`，两个口径都实跑过，正文引用的是前者）、
  172 条断言分布（`verify-claims --days 7`）、清单覆盖率 1.4%
  （`measure-checklist-coverage --days 7`，不含沙箱 72 份 / 派发 54 / 清单 1）、
  收工闸台账 355 行 / blocked 2（`tasks/runs/stop-hook/*.jsonl` 逐行解析）。

### Known

- **`replay-stop-gate.mjs --days 3` 在本机 60 秒内没跑完**，`--days 30` 更是超出 120 秒。
  故 README 不引用它的拦截率数字，只引台账里可直接解析的 blocked 计数。这是本次的取舍，
  不是它坏了 —— `docs/CAPABILITIES.md` 里那条命令本身仍然指向一个能跑通的入口，
  只是耗时随语料增长，本机已到「需要更长窗口」的量级。

---

### 2026-11-21 `DF-041` 修复：叫停文件从「一个路径」变成「一族路径」

缺陷（登记于 `tasks/dev-findings.md` `DF-041`，`open` → `fixed`）：
`stop-verify-hook.mjs` 的 `pausePathFor()` 硬编码了旧状态目录名
`join(base, 'Overwatch', 'stop-hook.PAUSE')`，而 `state-dir.mjs:30-32` 已把目录改名成
`UntilDone` / `untildone`。后果不是「路径拼写不好看」，是**闸关不掉**：
用户按新文档在 `%LOCALAPPDATA%\UntilDone\` 放 PAUSE 文件**不生效**，
必须猜中旧目录才行 —— 而这是本 hook **唯一的**叫停开关（`DF-020` 记过状态目录被整个
清空的事故，所以它故意放在仓库外）。

### Changed

1. **新增 `pausePathsFor(env)`，返回整族候选路径（主路径在前）；`isPaused()` 改为
   「任一条存在即真」。** 候选顺序：`OVERWATCH_STOP_VERIFY_PAUSE`（显式，唯一生效、
   不叠加）→ `$OVERWATCH_STATE_DIR/stop-hook.PAUSE` → `<stateRoot>/UntilDone|untildone/`
   → `<stateRoot>/Overwatch|overwatch/`。
   **判定方向刻意与 `resolveStateDir()` 相反**：那条规则「新目录存在就用新的，否则沿用旧的」
   是为**数据**服务的（别让历史看起来消失了）；PAUSE 文件的语义是「用户要求停止」，
   所以任一存在即暂停（fail-safe：宁可多放行一次，不可漏掉一次叫停）。这层差异写在
   两处注释里，避免下一个读代码的人「统一」掉它。
2. **向后兼容**：旧路径的检测**没有删**。现有用户在 `%LOCALAPPDATA%\Overwatch\` 里已有的
   PAUSE 文件照常生效 —— 删掉它等于**静默解除**用户的叫停，正是 `DF-041` 当初
   「不自行修」的理由。
3. **路径拼接改走 `state-dir.mjs` 的 `stateRoot()` / `STATE_DIR_NAME` / `LEGACY_DIR_NAME`**，
   不再在本文件写第三份。原来那段 `env.LOCALAPPDATA || env.XDG_STATE_HOME || join(homedir(), '.local', 'state')`
   在 win32 上没有 `%LOCALAPPDATA%` 时会落到 `.local/state`，与 `state-dir.mjs` 的
   `AppData/Local` 并非同一处 —— 同一台机器两个「状态根」是本仓反复付账的那类漂移。
   顺带 `OVERWATCH_STATE_DIR` 第一次对叫停路径生效（`DF-041` 影响 2）。
4. **可观测性：新增 `pausedPathOf(env)`（返回命中的那一条，未命中返回 null）与
   `PAUSE_FILE_NAME`。** 两个目录都认之后，「用户想停」与「用户把文件放错了地方」在布尔
   层面完全一样 —— 这正是本缺陷的形态。所以：
   - 台账的 `allowed-user-paused` 行新增 `pauseHit`（真命中的路径）与 `pausePaths`（候选
     数量）；旧字段 `pausePath`（主路径）**保留**，台账消费方不被破坏；
   - `pre-write-gate.mjs status --cwd <项目>` 把候选路径全部列出并标出 `← 命中` /
     `not paused` —— 用户自查「我该把文件放哪」不必读源码。这是「最小可观测方案」，
     代价是 `status` 多 2–4 行输出。
5. `pre-write-gate.mjs` 的 `state` 里 `paused` 改为由 `pauseHit` 推出（**只调一次**
   `pausedPathOf()`）：分两次算会让「判据说暂停了、日志说没命中」成为可能，而这两句
   必须永远一致。
6. `check-structure.mjs` 的 `checkStopHookKillSwitch()` 增加两条必需项：`pausePathsFor` 与
   `pausedPathOf` 必须**有可调用的导出 + 真实的调用点**。退回「硬编码单个路径」的形态
   会同时失去旧目录兼容与可观测性，那正是本条缺陷的成因。
7. 文档同步：`docs/CAPABILITIES.md` 的两处（实测表 + 叫停路径表）改成列出四条候选路径；
   `templates/` 两份模板里的叫停路径说明未改（模板只是示例，且旧路径仍生效，不改不会说假话）。
8. 回归测试数 1784 → **1792**（新增 8 条 `DF-041` 用例），四处声明同步
   （`README.md` / `CLAUDE.md` / `docs/GUIDE.md` / `.github/workflows/validate.yml`）。

### 负向验证

- **先复现**：临时目录里 `LOCALAPPDATA=<tmp>`，只在 `<tmp>/UntilDone/` 放 PAUSE →
  改前 `isPaused` 返回 **false**（`pausePathFor` 指到 `<tmp>/Overwatch/`）；只在旧目录放 → true。
  改后前者 true、后者仍 true。
- **把新实现退回旧形态**（`pausePathsFor` 只返回旧目录一条），新增用例里
  **4 条变红**（新目录 / 两处都有 / `OVERWATCH_STATE_DIR` / 候选非空），
  其余 74 条绿 → 恢复后 78 条全绿。这就是「改之前那条测试必须红」的证据。
- 全量 `node --test scripts/`：**tests 1795 / pass 1793 / fail 0 / skipped 2**
  （1792 条 `test(` + 3 条由循环注册），`node scripts/check-structure.mjs` 绿。
- 台账增量：`tasks/runs/stop-hook/2026-11-21.jsonl` 与
  `tasks/runs/pre-write-gate/2026-11-20.jsonl` 在本轮确实**有新增行**（两个 hook 就在本会话
  的 Bash 调用上跑，这是它们的正常记账）；按 `sessionId` 逐行核过，**非本会话行为 0 条**
  （分别为 10 / 51 行，全部属于本会话 `ea4ef562…`）。`stop-hook-samples.jsonl` 行数不变。

### Not changed

- **没有自动迁移、没有删除旧路径的文件，也没有改默认写盘位置。** 本次只改「读哪些路径」。
- `resolveStateDir()` 的「新优先 / 旧兜底」规则**没有改** —— 它对数据是对的，改它会波及
  `watch` / `asked` / `notify` / `install-watcher` 四份调用方。
- **`templates/` 两份的说明文字改了，但只补了新路径，没有删旧路径。** 原先这里写的是
  「模板保留旧名不改」——那句话在写完 templates 之后就不成立了，一并改掉。模板是用户
  第一眼看到的东西，只写旧名等于继续把人引到非主路径上。

---

### 2026-11-21 路径判据之上再加一条：没有盘符的本机标识符

上一轮（见本文件下方「硬门那道『零盘符』检查其实只认 7 个目录名」）把 8 条本机绝对路径
脱敏了，判据也从「7 个前缀」改成「任意盘符」。**还剩一处漏网，而且性质不同**：

`docs/research/2026-11-10-tui-implementation.md` 的两块 TUI 截图里，「路径副行」列只印
目录尾段 —— `tui-layout.mjs` 的 `shortPath()` 会剥掉盘符与父目录。于是那列里裸着一个
**真实的中文项目名**，整串没有盘符前缀，`WIN_ABS_RE` 对它完全是瞎的，所以它从未进过
那 8 条清单，硬门一直报绿。

这不是「正则再写宽一点」能补的：输入里根本没有路径，只有名字。也就是说那条判据守的
命题本身表述有误 —— 该守的是「可发布区没有本机事实」，盘符只是它的一种形态。

### Changed

1. **截图那一行换成同形态假名（与 `DF-039` #4 处同一个假名，仓内一致），并在该节抬头
   加了脱敏口径声明。** 为什么不整段重跑再截一次：那会改掉被论证的数字（截图是四档宽度
   实测的原始输出，重跑得到的是另一次运行的证据，不是当时那一次）。假名与真名
   **显示宽度相同（11 列）、字符数相同**，所以「四档宽度下超宽行数为 0」「30 列撤路径副行」
   的每一个坐标都不变 —— 换掉的是身份，没换掉任何被论证的量。这是比改截图更小的改法，
   也是唯一不破坏论证的改法。
2. **新增第二类判据：`KNOWN_LOCAL_IDENTIFIERS`（散列黑名单）+ `findKnownIdentifiers()`**
   （`scripts/published-paths.mjs`）。全文滑窗，不依赖盘符、不依赖分词（分词会把「紧贴
   路径分隔符的那一形态」切开）。

   - **公开区只放散列**：「长度 + 两个不同基的多项式散列」。清单本身**不可读回原文**，
     所以新判据不会把泄漏从文档搬到判据文件（本仓已经踩过那次：把 8 条原文抄进
     CHANGELOG，硬门立刻多报 10 项）。
   - **命中结果只回报行号，不回报原文** —— 回报等于把泄漏重复进硬门输出与 CI 日志。
     这一点有一条测试钉住。
   - **代价（写在这里，不假装免费）**：它是黑名单，没登记的真实名字照样漏（与
     `verify-claims.mjs`「那种黑名单永远漏词」是同一个局限）；登记一条必须知道原文，
     所以只能在作者机器上核；每次跑门多一遍全文滑窗，实测 4.5 MB 可发布区 **约 130 ms**。
     它的价值不在「覆盖所有泄漏」，而在「同一条泄漏不会第二次悄悄回来」。
3. **台账也被这条判据扫。** `tasks/` 不在 `ROOT_SCAN_SKIP` 之外的那个扫描集里，但
   `tasks/dev-findings.md` 是**被 git 跟踪、随公开仓库发出去**的（`CLAUDE.md` 目录归属表
   标「可发布」）。上一轮判断「`tasks/` 不在扫描范围所以留原文没事」只对了一半：范围外
   只是「门不管」，而门不管的文件照样发出去。`DF-039` 条目里那几处原文已改成形态描述，
   可复核性没丢（长度、字符数、slug 全部保留），丢的只是那 6 个字本身。
   **台账只跑标识符判据，不跑路径判据**：台账里存的是脱敏后的对照夹具
   （盘符 + 假目录名一类），它们是「改成了什么」的证据，对它报违规只会逼人把证据也删掉。

### 负向验证

- 把真名放回截图那一行 → `check-structure.mjs` 报 **1 项**（`第 175 行出现已知的本机标识符`）；
  还原 → **0 项**。
- 把真名写进 `tasks/dev-findings.md` → 报 **1 项**；还原 → **0 项**。
- 意外收获（比单元测试更能说明问题）：判据上线后**第一次跑就红在 `published-paths.mjs` 自己身上**
  —— 我在注释里举例时写了原文，门立刻抓住了它。注释已改成「紧贴路径分隔符的那一形态」。
- 单元测试 26 → 33 条（新增 §7：抓到无盘符标识符 / 紧贴分隔符也抓到 / 同行去重 /
  命中结果不含原文 / 空输入与坏条目安全返回 / 键是确定性的且两个基不同 /
  登记的条目里没有一条能读回名字）。

### Not changed

- **没有为了让门变绿而放宽任何判据。** 截图改的是内容（假名），不是判据；台账改的是
  写法（形态描述），不是把判据从 `tasks/` 挪开。
- `scripts/published-paths.test.mjs` 里仍写真实盘符形态（该文件被 `PATH_EXEMPT` 豁免）：
  测试必须写真实形态才能验判据。但**新增的 §7 用例用假名字** —— 豁免是为了验形态，
  不是为了把真名存进仓里。

---

### 2026-11-21 死链判据的范围从手写清单改成问 git：根级四份文档第一次被守住

`scripts/check-links.mjs` 与 `check-structure.mjs` 的 `checkLinks()` 是**两份实现、同一份
手写清单**：`['README.md', 'CLAUDE.md']` + `walk('docs')`。于是根级
`CONTRIBUTING.md` / `CONTRIBUTING-EN.md` / `SECURITY.md` / `SECURITY-EN.md` / `README-EN.md`
一份都不在范围内（根级 `.md` 实测 7 份，清单覆盖 2 份），而两边都报「0 断链」。
`CLAUDE.md` 的常用命令、`docs/CAPABILITIES.md:46`、CI 三处都把它当作覆盖全仓的判据。
这是 `DF-040`；与 `DF-031`（66 条探针静默跳过）、`DF-039`（路径正则只认 7 个前缀）同类同因：
**范围是人手写的清单，门说绿但它检查的东西覆盖不到问题。**

### Changed

1. **判据抽成 `scripts/link-check.mjs`（纯函数 + 21 条单测）。** 抽出的理由与
   `published-paths.mjs`（`DF-039`）逐字相同：判据原来有一半写在 `check-structure.mjs` 里，
   而那个文件一被 import 就跑完全部门禁并 `process.exit()`——所以这条判据**一条测试都没有**
   （实测 `ls scripts/check-links*` → 无 `.test.mjs`）。现在两个入口共用一份判据，不再漂移。
2. **扫描范围问 git，不写清单**：`git ls-files '*.md'` + `--others --exclude-standard`。
   扫描文件数 **147 → 170**，检查的相对链接 **93 → 112**，根级 `.md` 覆盖 **2/7 → 7/7**。
   新增覆盖：根级 5 份、`templates/` 5 份、`.claude/agents/` 12 份、
   `.claude/skills/oversight/SKILL.md`、`tasks/` 2 份、`.github/` 3 份。

   **为什么不按目录扫**：工作区磁盘上有 839 份 `.md`，会随仓库发出去的只有 170 份。
   差额是 `.scratch/`、`.tmp-analysis/`（别人的克隆）以及 `docs/research/` 下五份被
   `gitignore` 的私有报告。按目录扫会把它们全部当成该守的东西，报出与产品无关的断链。
   判据要守的命题是「**发出去的东西**里链接不悬空」——与 `checkAbsolutePaths()` 判
   「会不会发出去」用同一个依据。

3. **判据同时收紧三条（不是放松）**：

   | 新增 | 改前为什么漏 |
   |---|---|
   | 锚点 `#xxx` 核对 | 旧正则 `\]\(([^)#\s]+\.md)(?:#[^)]*)?\)` 把 `#` 之后整段丢掉，且纯锚点链接（`](#x)`）一开始就被 `[^)#\s]+` 排除——对锚点的覆盖是 **0 条** |
   | 目标「会不会发出去」 | 旧判据只问 `existsSync`。指向被 gitignore 的私有文件 = 本机绿、干净 clone 红（新增 `UNPUBLISHED`） |
   | 非 `.md` 相对链接（图片、`LICENSE`） | 旧正则只匹配 `.md` 结尾。实测全仓当前 0 条断，不改变结论，只补盲区 |

   另：**先剥代码块再提取链接**。`docs/CHANGELOG.md` 自己就引用了一段
   `AI 说：「… [skill/output/](skill/output/) 下…」` 的围栏块——不剥代码块，判据会对着
   引文报断链。行号保持不变（报错要给行号）。

### Fixed

4. **`README.md:53` 的 `#-诚实的数字` 是死链。** 对应标题是 `### 诚实的数字`（无 emoji），
   GitHub 的 slug 是 `诚实的数字`，没有前导 `-`。同一份文件里的 `#-30-秒上手` 是对的，
   因为标题是 `## 🚀 30 秒上手`——emoji 被删、紧随空格变连字符，那个 `-` 是 emoji 留下的；
   写错的那条是从 emoji 标题抄过来的。改成 `#诚实的数字`。

   **这条断链从写下的那天起就不可能被任何一版旧判据发现**：实测旧正则对 `README.md` 的
   纯锚点链接覆盖 0 条。

### 负向验证

把 `README.md` 的修复还原（`#诚实的数字` → `#-诚实的数字`），两道门都实测变红：

```
$ node scripts/check-links.mjs
死链  README.md:53  →  #-诚实的数字  （锚点在该文件里不存在）
扫描 170 份 .md，检查 112 个相对链接，1 个断链        # exit 1

$ node scripts/check-structure.mjs
✗ 5 项违规：… [README.md] 第 53 行锚点在该文件里不存在：#-诚实的数字
```

单元层面另有一条 §2 用例直接否证旧判据（「锚点写错要报」），以及 §6 两条
**在真仓库上跑范围**的用例：`markdownFiles()` 必须覆盖每一份根级 `.md`——
下次加一份根级文档而门没跟上，它们会红（旧写法下不会）。

### 依据与边界

- 改前基线存档：`node scripts/check-links.mjs` → **93 个链接 0 断链**（147 份文件的范围内）。
  改后 → **170 份 .md / 112 个相对链接 / 0 断链**。
- `node --test scripts/` → `tests 1787 / pass 1785 / fail 0 / skipped 2`（连跑两次同结果）；
  两条 `skipped` 是 win32 / 非 win32 互斥用例，不是失败。
  `node scripts/check-structure.mjs` → 绿。测试数声明同步改为 `1784`
  （源码 `^\s*test\(` 计数；实跑比声明多 3 条是子测试计数口径不同，见 `CONTRIBUTING.md`
  的「不要拿 `ℹ tests` 那个数去改文档」。本文件新增 21 条，其余差额由同日其他改动带入）。
- 未核实：`.claude/agents/*.md` 与 `.github/` 下三份模板当前 0 条相对链接，纳入范围不改变
  结论——纳入的理由不是「现在有问题」，而是「下次有人加链接时有人在看」。
- 未修（登记在 `DF-040`「顺带发现」）：`checkDocReferences()` 的 `LIVING_DOCS` 是另一份
  15 份文件的手写清单，同样的病，不在本次范围。

---

上一轮把 `SECURITY.md` 从中英两版摆正了方向，但正文仍只有渠道、响应时间、作用域三节，
**没有一节是去代码里核实过的**。本轮重写为可逐条复算的版本，并把每一类攻击面绑到
`文件:行号`。`CONTRIBUTING` 侧只做定向增补（不整篇重写：另一轮已把八节补齐，
整篇覆盖会丢掉它的实测数字）。

### 核实结果（本轮新增的事实，全部可复算）

1. **网络出站：全仓只有一处套接字，连的是本机命名管道。**
   `grep -rn "from 'node:net'\|from 'node:http'\|from 'node:https'\|from 'node:tls'\|from 'node:dgram'" scripts/`
   → 唯一命中 `scripts/probe-relay.mjs:37`。`fetch` / `WebSocket` / `undici` 零命中
   （`verify-claims.mjs:455` 的 `fetch\s+first` 是匹配 git push 报错文本的正则）。
   `gen-width-table.mjs:22-23`、`width-table.mjs:7`、`published-paths.mjs:28` 三处 `https://`
   全在**注释**里。
2. **`messagingSocketPath` 只判非空，不校验前缀或形状**（`probe-relay.mjs:90` 之后就
   `net.createConnection(socketPath)`）。信任前提是「你的家目录可信」——写进文档而不是留着。
3. **没有任何监听端口**：`grep -rn "createServer\|\.listen(" scripts/*.mjs` 零命中。
4. **`~/.claude/` 只读、从不写**：`writeFileSync` / `appendFileSync` / `rmSync` / `mkdirSync`
   的调用点里没有一处路径含 `.claude` / `projects` / `sessions` / `jobs`。
5. **全仓没有 `shell: true`**（`grep -rn "shell: true" scripts/` 零命中），子进程一律参数数组。
   全部 spawn 调用点列成表，逐条标注「是不是你没让它执行的」。
6. **`launch` 起的宿主继承整个 `process.env`**（`childEnv()`，`launch.mjs:409`）：这是必须的
   （宿主靠这些变量工作），但意味着 shell 里有什么，会话里就有什么。写进「防不住什么」。
7. **`uia-probe.ps1` 从不调用 Send**：全文件 `InvokePattern` 只出现两次（`:593` / `:685`），
   都是「探测该模式是否存在」，没有 `.Invoke(` 调用；且没有任何 `.mjs` 引用它。

### Changed

1. **`SECURITY.md` / `SECURITY-EN.md` 重写**：新增「范围（逐条给代码位置）」「文件读/写清单」
   「它会不会执行你没让它执行的命令」「本库防不住什么」「已知的残余风险」「已知的加固措施」
   「加固建议」。原有的私密报告渠道、备用路径、7/14/90 天窗口、作用域清单**逐条保留**。
2. **支持范围改为「没有版本号可谈」并给出实测**：`git tag` 为空、
   `gh api repos/sqkl520/UntilDone/branches/main/protection` → `Branch not protected`。
   后者同时是一个**攻击面**（能推 `main` 的凭据就能直接改 hook 行为），因此必须写出来。
3. **残余风险一节从 `tasks/dev-findings.md` 挑出安全相关的 7 条**：
   `DF-030`（台账污染不可区分，只能用时间切）、`DF-021` 残留风险（归档同盘，不是备份）、
   `DF-026`（并发下偶发红 → 「全绿」这个信号不可靠）、`DF-034`（无法复现的数字被用来论证
   「闸不该拦」）、`DF-032`/`DF-035`/`DF-037`/`DF-038`（编造数字这一失败模式复发四次，
   故本仓任何「实测数字」都应视为待复核）、`DF-039`（覆盖面小于声称，改后抓出 8 条真泄漏）、
   `DF-013`（OSC 52 让只读渲染器改写剪贴板，已修，留作样本）。

### 新增发现

8. **叫停文件路径硬编码了旧目录名，不跟随改名规则。**
   `stop-verify-hook.mjs:120` 写的是 `join(base, 'Overwatch', 'stop-hook.PAUSE')`，
   而 `state-dir.mjs:30-32` 的规则是「新目录存在就用新的，否则沿用旧的」。
   结果是该文件**固定住在旧目录**，也不认 `OVERWATCH_STATE_DIR`。
   有 `OVERWATCH_STOP_VERIFY_PAUSE` 可显式指定，所以不是坏掉的，但是一个陷阱
   （清空状态目录后叫停文件仍在，反之亦然）。**已登记为 `DF-041`（`open`）**，
   并写进 `SECURITY.md` §6 末段与 §8。
   不自行修的理由写在条目里：改默认路径会**静默解除**现有用户已经生效的叫停。

### 依据与边界

- 四份文件首行语言互链已核（`CONTRIBUTING.md`↔`CONTRIBUTING-EN.md`、`SECURITY.md`↔`SECURITY-EN.md`）。
- **四份文件现在在链接扫描范围内了 —— 但这不是本轮做的。** 收尾时另一路改动把判据抽成
  `scripts/link-check.mjs`（`DF-040`），扫描范围从「`README.md` + `CLAUDE.md` + `docs/`」
  改成问 `git ls-files '*.md'`（实测 170 份），于是 `CONTRIBUTING*.md` / `SECURITY*.md`
  四份第一次被守住。本轮先前写下的「这四份不在扫描范围内」因此**在同一天内变成假话**，
  已同步改掉两份 `CONTRIBUTING`。
- **测试数一律不写死在正文里。** 写这一节的过程中源码里的 `test(` 从 1756 涨到 1784 又到
  1787（同一天，多路并行改动），所以 `CONTRIBUTING` 两份只给形状
  （`tests N / pass N-2 / fail 0 / skipped 2`），不钉一个必然过期的数。
- `node scripts/check-links.mjs` → **170 份 .md / 112 个相对链接 / 0 断链**；
  `node scripts/check-structure.mjs` → 绿。
- `node --test scripts/`：本轮内跑过三次。第一次 `fail 1`，唯一那条红是
  `launch.test.mjs` 的「宿主原形 … exit 6」，单跑该文件 29/29 全绿，属 `DF-026` 记的
  并发偶发；后两次 `fail 0`（末次 `tests 1787 / pass 1785 / skipped 2`）。
  本轮的改动只涉及 `.md`，没有任何 `.mjs` 被本任务修改。
- 未核实：Managed 部署下的私有漏洞报告开关行为（只看得到本仓库这一份）。
  没有声称跨平台；`SECURITY.md` 里 Windows 之外的路径行为以 `state-dir.mjs` / `startupDir()` 为准。

---


`CONTRIBUTING.md` / `CONTRIBUTING-EN.md` 此前只有「前置条件 / 提 PR 之前 / 改动要求 / 代码约定 /
提交 / 分支与 PR / 会被退回的改动 / 报告安全问题」八节，读者拿不到三件事：这个项目是什么、
出了问题该提供什么、本地那几条命令各管什么。本轮只做**增补**，原有八节一字未删。

### Added

1. **「这是什么项目」+ 三件实话。** 三条各自有出处，不是套话：
   - **单人维护、无响应承诺**：`SECURITY.md`「这些是目标，不是合同。这是一个单人维护的项目」；
     普通 issue 与 PR 在仓库里没有任何时限声明。
   - **产品目标未被自己的数据支持**：`README.md`「三道闸中间那道还没有实现，收工闸默认是
     观测模式」；`docs/adr/0004-ask-is-investment.md` §3.1 的「不能再声称」清单；
     README「诚实的数字」192 条断言里 `UNCHECKABLE` 155 条（80.7%）。
   - **部分边界是平台的墙**：`README.md`「为什么不能自动接力」。
2. **「报告问题」。** 按 `.github/ISSUE_TEMPLATE/bug_report.md` 的实际字段改写，并把
   「版本号」换成**克隆的提交 hash**（`git tag | wc -l` = 0，`gh release list` 为空，
   `main` 就是发布物）。另加一条模板里没有的观察：`overwatch.mjs` **不报终端类型与 shell**
   （八项里无此项），所以模板 Environment 块中那两行必须由报告者自己填。
3. **「本地怎么验证」。** 三条命令各自的作用、耗时（实测：硬门 2.7 s；全量
   `tests 1759 / pass 1757 / fail 0 / skipped 2`，两次墙钟 50.1 s / 38.2 s，
   文档因此不把耗时当判据）、什么时候跑。两条 `skipped`
   的来历写清：`pre-write-gate.test.mjs:495/509` 与 `probe-parser-divergence.test.mjs:49`
   是 win32 / 非 win32 互斥用例，`skipped` 不是失败。
4. **「「绿」的标准」。** 说清本仓库比「0 失败 + 条数不减少」更严：`checkTestCount()` 把
   `^\s*test\(` 的计数与 `README.md` / `CLAUDE.md` / `docs/GUIDE.md` / CI 工作流四处逐一
   对账，四处全对才绿；并点出「实跑 1759 比声明 1756 多」是子测试计数口径不同，
   **不要拿前者去改后者**。
5. **「不要提交的东西」。** 按 `.gitignore` 的八类列成表，每类给理由；其中
   `.tmp-*` 一类附上四次误提交的真实 hash（`3a2a883` / `39cc75d` / `b14f6ae` / `7d49543`，
   逐个 `git show --stat` 核过，确实各含一个 `.tmp-*` 文件）。

顺带写出一条此前没人说过的缺口：**`CONTRIBUTING.md` 自身不在链接扫描范围内**。
`scripts/check-links.mjs` 的 `files` 只含 `README.md` / `CLAUDE.md`（外加 `walk('docs')`），
`check-structure.mjs` 的 `checkLinks()` 同一范围。所以这份文件里的相对链接没有任何门守着 ——
本轮两份文件各 2 条相对链接，用一次性脚本按所在目录解析核过，0 断链，但那是手工复核，不是硬门。

### 依据与边界

- 新增段落里每个数字都是本机实跑：`node scripts/check-links.mjs` → 93 个链接 0 断链；
  `node scripts/check-structure.mjs` → 绿；`node --test scripts/` → 0 fail。
- **没有改 `CONTRIBUTING.md` 原有八节**，因此不涉及对既有结论的推翻。
- 未验证：这三条命令在 Linux/macOS 上的耗时（本文只写本机 win32 实测值，
  没有跨平台声明）。

---

### 2026-11-21 硬门那道「零盘符」检查其实只认 7 个目录名

审计的一行结论：**可发布区的路径检测正则覆盖不到真实泄漏**。原判据是

```js
/[A-Za-z]:[\\/](?:Users|Projects|Server|Java|maven|Nodejs|Git)[^\s)"'`]*/g
```

它**只认 7 个前缀**，而这 7 个恰好是作者本机装过东西的目录名。于是它实际守的命题不是
「可发布区没有本机绝对路径」，而是「作者这台机器上那 7 个目录没被写进文档」——
后者碰巧为真，前者一直是假的。硬门从改前到改后一直是绿的，差别只在换了个判据之后
才露出 8 条真泄漏。

### Changed

1. **判据搬到 `scripts/published-paths.mjs`，认任意盘符。** 搬家的理由不是分文件好看，
   是**它以前一条测试都写不了**：`check-structure.mjs` 一被 import 就跑完全部门禁并
   `process.exit()`。一个不能被测的正则，写错的方式和一整个模块写错是一样多的。

   新正则（`WIN_ABS_RE`）：

   ```js
   /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^\s"'`()<>|{}[\]（）、。，；：！？#]| (?=[A-Za-z0-9_.])(?![A-Za-z]:[\\/]))*/g
   ```

   三处细节都留了代价注释：`(?<![A-Za-z0-9])` 挡 URL；排除全角标点防止吞整句；
   允许单个空格（安装路径常带空格），但空格后**再排除**「盘符+分隔符」——
   这条是被自己的用例打回来的：两条相邻路径曾被粘成一条。

2. **新增 POSIX 家目录判据（`POSIX_ABS_RE`）。** 只认 `/home|Users|root/<名字>`，
   不认 `/tmp`、`/var/tmp`、`/opt`（系统公共目录，不含身份）；用户名本身是占位符
   （`user`/`alice`/`me`…）时放行。理由是 CI 在 Linux 上跑、`docs/` 大量讨论 POSIX 行为，
   而家目录路径泄露的信息（用户名 + 目录结构）与盘符路径同类。

3. **`SECURITY.md` 进扫描范围 —— 但不是靠「把它加进那个数组」。** 根级文件的扫描名单
   改成**问 git**（`git ls-files` + `--others --exclude-standard` 的根级部分）：
   可发布区的定义本来就是「会随仓库发出去的内容」。手写名单的失效方式是结构性的
   （下次加一份根级文档，它照样不在名单里，门照样绿），与 `checkTestCount()` 拒写死
   数字是同一个理由。
   顺带修掉一处**本次改造引入的**误报：第一版用 `readdirSync(ROOT)` 全扫，把根目录下
   一个被 `.tmp-*` 忽略的草稿判成了「可发布」——`isGitignored()` 只做精确/前缀匹配、
   不展开 glob，这条也记在这里，免得下次有人再用它判可发布集。

4. **测试数 1730 → 1756**（`README.md:255` / `CLAUDE.md:46` / `docs/GUIDE.md:509` /
   `.github/workflows/validate.yml:31`），新增 `scripts/published-paths.test.mjs` 26 条；
   测试文件数 41 → 42。

### 负向验证

把 `WIN_ABS_RE` 换回旧正则（保留新测试），`node --test scripts/published-paths.test.mjs`：

```
ℹ tests 26   ℹ pass 16   ℹ fail 10
✖ 抓到非已知前缀的本机路径（旧正则的七前缀之外）
✖ 抓到目录名带空格的安装路径（旧正则只报到空格前）
✖ 抓到任意伪造目录，不要求目录真实存在
✖ 尖括号占位符不抓（脱敏做对了的文档天然通过）
✖ 白名单里每一条都能被自己的判据认出来（防止清单腐烂成死字面量）
✖ 中文行文里的全角标点会截断路径，不会把整句吞进来
✖ 命令行里的参数不会被吞进路径
✖ 紧跟中文的路径不会被吞掉后缀（中文不是 ASCII 单词字符）
✖ 违规带行号，且同一行同一路径只报一次
✖ 两个正则都是 g 标志且没有共享 lastIndex 状态（连续调用结果稳定）
```

换回新正则：26/26 全绿。硬门：改前 `✓ 结构检查全部通过`（0 项），改后 **8 项违规**——
那 8 条是真泄漏，**没有为了让门变绿而加进白名单**，清单见 `tasks/dev-findings.md` 的 `DF-039`。

**集成级负向验证**（比单元测试更硬的那一步）：把 `WIN_ABS_RE` 换回旧正则再跑
`node scripts/check-structure.mjs`，硬门只报 **1 项**（`verify-claims.mjs:1822`，
它恰好以 `D:/maven/...` 命中旧的 `maven` 前缀）；新正则报 **8 项**。
差的这 7 条，就是「旧判据看不见、而硬门一直说全部通过」的那 7 条。

另：`git show HEAD:<file>` 取原文用新判据扫，8 条**逐条命中**——证明它们不是本次改造
引入的，而是改造前就躺在仓库里。

### Fixed（同一轮后续：那 8 条泄漏已脱敏）

**旧判据看不见的 8 条，逐条处理完毕，硬门 8 项违规 → 0 项。** 这件事本身值得单独记：
那 8 条在改判据之前**一直存在、一直报绿**，不是本轮引入的。改判据只是让它们第一次
被看见；再脱敏才让「可发布区没有本机绝对路径」这句从假的变成真的。

下表**只写形态、不写原文**——原文逐条列在 `tasks/dev-findings.md` 的 `DF-039`（那本台账
不属判据扫描的可发布集，且「改前 → 改后」的对照本身就是修复证据）。

| # | 位置 | 原形态 → 改成 |
|---|---|---|
| 1 | `docs/research/2026-11-13-claim-detection-fixes-and-multimodel.md:165` | `<drive>:\<app 名带空格>\<app>.exe` → `<app-home>\<app>.exe` |
| 2 | `docs/research/2026-11-13-dsh-goal-mechanism.md:7` | `<drive>:\<dsh 安装根>\dshd\resources\app.asar` → `<dsh-home>\dshd\resources\app.asar` |
| 3 | `docs/research/2026-11-13-dsh-goal-mechanism.md:10` | 同上 + `.unpacked\` → 同上 + `.unpacked\` |
| 4 | `docs/research/2026-11-14-portability-audit.md:115` | 盘符 + 中文目录名（真实项目名） → `<drive>:\C盘示例目录`（**见下，不是普通占位符**） |
| 5 | `scripts/pre-write-gate.mjs:610` | 仓库自身的本机绝对路径 → `<repo>/docs/changelog.md` |
| 6 | `scripts/tui-layout.mjs:848` | 盘符 + 中文目录名 → `C:\<中文目录名>` |
| 7 | `scripts/tui-layout.mjs:849` | 同 #6 的正斜杠变体 → `…/C:/<中文目录名>`（保留斜杠差异） |
| 8 | `scripts/verify-claims.mjs:1822` | `<drive>:/<maven 安装根，含版本号>/bin/mvn.cmd` → `<maven-home>/bin/mvn.cmd` |

**#4 不能套占位符。** 那一整节论证的是「slug 有损编码」：那条真实的中文 cwd 被宿主编成
`C--C-----`，真实路径形态**就是证据**。写成 `<repo>` 会让论证失去说服力。做法是换成
**另一个同形态的假名**，并把编码结果一并更新。

编码规则不是猜的，是从本机 160 个真实 slug 目录反推并验证的：
`cwd.replace(/[^A-Za-z0-9]/g, '-')`（逐字符、非 ASCII 与分隔符都变 `-`），
147 条精确复现、3 条仅大小写差异、9 条无 transcript 可反推、1 条 cwd 已漂移。
（对照：文档里另有一条 `D--Projects---`，两个不同中文项目名编成同一个 slug 的碰撞演示。）

- 改前：盘符 + 5 个汉字的目录名 → `C--C-----`（9 个字符）
- 改后：`<drive>:\C盘示例目录`（仍 5 个汉字）→ `C--C-----`（同样 9 个字符）

即：**编码结果不变**，因为它只取决于「非 ASCII 字符的个数」，而假名与真名的汉字数相同
（都是 5 个）。这一点恰好让脱敏零成本 —— 论证的每一处坐标都还在原处。

**顺带改了三处测试**（断言的是行为，不是那些字符串本身）：`tui-layout.test.mjs:474` 的
`shortPath` 用例换成「盘符 + 中文目录名」的假名；`verify-claims.test.mjs:542-547,1114` 的
maven 路径换成 `<drive>:/<sdk 目录>/bin/mvn.cmd`（`doesNotMatch` 的断言对象随之从版本名
改成目录名）；`published-paths.test.mjs:43` 的带空格目录换成 `<drive>:\<App Name>\<app>.exe`
（那条用例本来就是「造一个带空格的目录」，用真实应用名不必要）。
全量测试 `node --test scripts/`：**1759 条 / 1757 pass / 2 skipped / 0 fail**。硬门数源码
得 1756，差 3 条来自 `overwatch.test.mjs:305` 那个 `for` 循环里的 `test()`（源码里只算 1 条，
运行时跑 4 轮）—— 两个数口径不同，都对，所以本次没有增删测试条数声明。

### Not changed（有一次改判）

- **没给「本仓库自己的盘符路径」开白名单。** 实测：非豁免区（除 `*.test.mjs`）一条都没有，
  它只出现在被 `PATH_EXEMPT` 豁免的测试里。既然没有文档需要引用自己的本机路径，
  开一条前缀白名单就是凭空开洞 —— 那会把「仓库根 + 本机临时子目录」一并放行。
  这条仍然成立：8 条脱敏用的是 `<repo>` 这类占位符，不是白名单。
- ~~**那 8 条泄漏一条没改。**~~ **已改判**：上一轮的范围是「让门看得见」，脱敏是后续独立
  任务；两者都完成后才记这一节，所以这条旧结论现在不成立。**没加一条白名单**仍是事实。

---


任务原话是「`CONTRIBUTING.md` 和 `SECURITY.md` 没有 `-EN` 版本，首行没有语言互链」。
**这个前提是错的**：两份文件当时**已经是英文**（`CONTRIBUTING.md` 正文是英文、标题 `# Contributing`；
`SECURITY.md` 标题 `# Security Policy`）。真正缺的是**中文版**——按 `docs/PROJECT-RULES.md` §6
的配对方向，`CONTRIBUTING.md` 是中文位、`CONTRIBUTING-EN.md` 是英文位。

所以这一轮做的不是「翻译一份中文文档」，是**把方向摆正**：
原有英文正文移到 `CONTRIBUTING-EN.md` / `SECURITY-EN.md`，`CONTRIBUTING.md` / `SECURITY.md`
按 §6 重写为中文，四份文件首行都加语言互链。

### Changed

1. **`CONTRIBUTING.md` 从英文改写为中文版，英文正文移入新增的 `CONTRIBUTING-EN.md`。**
   首行分别是 `[English]` 指向 `CONTRIBUTING-EN.md`、`[简体中文]` 指向 `CONTRIBUTING.md`
   （此处不写成 markdown 链接：两份文件在仓库根，`docs/` 下的相对链接会把它们解析成断链）。
   事实一致：两个 Node 下限（工具 18.20.4 / 测试 20.16.0，取自 `scripts/overwatch.mjs:130-131`）、
   同样的两条命令、同样的硬门口径。

2. **`SECURITY.md` 从英文改写为中文版，英文正文移入新增的 `SECURITY-EN.md`。**
   首行互链同上。响应窗口（7 / 14 / 90 天）与作用域清单逐条保留。

3. **两份英文版不是逐字直译。** 英文读者需要的信息密度不同，按英文习惯重写；
   命令、阈值、渠道、响应时间与中文版逐项一致。

### Fixed

4. **【事实错误】`SECURITY.md` 声称私密报告渠道可用，而那个开关当时是关的。**
   原文写「Use GitHub's private vulnerability reporting — [open a draft advisory]」。
   实测 `gh api repos/sqkl520/UntilDone/private-vulnerability-reporting` →
   `{"enabled":false}`，即那个链接对任何人都打不开。
   **这不是措辞问题**：按 `docs/PROJECT-RULES.md` §7.3，一个指向不存在流程的安全报告渠道
   比没有这个文件更糟——报告者会以为已经私下报过了。
   处置：已在仓库设置里启用该功能，复测 `{"enabled":true}`；两份文档都写明
   「这是个可以再被关掉的开关」并保留了原有的备用路径（开一个只说一句话的 issue）。
   取证命令：`gh api repos/sqkl520/UntilDone/private-vulnerability-reporting`。

5. **【事实错误】`SECURITY.md` 写「不往网络上发任何东西」，而 `scripts/probe-relay.mjs` 会连套接字。**
   该文件 `import net from 'node:net'`（第 37 行），`canConnect()` / `sendFrame()` 各调一次
   `net.createConnection(socketPath)`（第 91、128 行），连的是
   `~/.claude/sessions/*.json` 里记录的本机命名管道。它**不连网络**，但原句「sends nothing
   over the network」对一个会 `connect()` 的脚本是错的，且 `--send <pid>` 会真的投递一条消息。
   处置：两份文档把它单列成「一处必须说明的例外」，写清它连的是本机管道、不跑就不连。

6. **`CONTRIBUTING` 里的「硬门核四份文件」之后补了一句它核不到哪。**
   `scripts/check-structure.mjs` 的 `checkTestCount()` 只对账 `README.md`、`CLAUDE.md`、
   `docs/GUIDE.md`、`.github/workflows/validate.yml` 四处；`README-EN.md` 的徽章不在其中
   （实测两处徽章都还写着 `1627`，而源码 `test(` 已是四位数上半）。两份文档现在都点名了这个缺口，
   不给读者留「徽章数字有人管」的错觉。

7. **加了「提交格式是约定不是门」这句实话。**
   `CONTRIBUTING` 原文给出 `type(scope): ...` 格式并列了六种 type。实测 `git log` 139 个提交里
   只有 2 个符合该格式（`grep -cE "^(feat|fix|docs|test|refactor|chore|perf)(\([^)]*\))?: "`）。
   规则本身没问题，但把它写成既成事实会让新贡献者以为照做是必须的、不照做会被拦。
   两份文档改成「这是约定，不是硬门」，并删掉了原文漏写的 `perf`（`PROJECT-RULES.md` §3.2 列了七种）。

### Not done (说清楚为什么)

8. **没有加「这几对文件必须成对存在且首行互链」的硬门检查。**
   理由是并发的：`scripts/check-structure.mjs` 在本轮期间正被另一处改动重构
   （`WIN_PATH` 正则搬去新增的 `scripts/published-paths.mjs`、`PUBLISHED_FILES` 增列
   `README-EN.md` 与 `SECURITY.md`），本文件 mtime 在 01:10 → 01:39 之间被改。
   按派发约定「发现文件已被改动而冲突，只做文档部分、跳过这一条」，
   所以这条留作欠账，不硬塞。加它的位置是现成的：`checkLinks()` 旁边。
   顺带记下：这道门跑出来是 **12 项违规**（8 条本机路径 + 4 条测试数 1730 ≠ 实测 1756），
   全部属于并发改动，与本轮四份文档无关——取证：`node scripts/check-structure.mjs`
   的输出里没有任何一条提到 `CONTRIBUTING` 或 `SECURITY`。

### 验证

- `node scripts/check-links.mjs` → **检查 93 个链接，0 个断链**（四份新文件的相对链接都解析得到）
- `node --test scripts/` → 全量全绿（数字以硬门口径为准，本条目不另抄一个）
- 四份文档首行互链逐条 `head -1` 核对，两两指向正确

---

### 2026-11-19 第三轮（第二轮验收判 FAIL 后的修复：分块回扫的三个静默丢数据点）

上一段修好五条、但**新引入**一个判据级缺陷：分块回扫在块边界静默丢整行，而 `truncated`
仍报 `false`。失效方向是「静默误拦」，与本闸自己声明的 fail-open 相反 —— 独立验收判 **FAIL**。
这一轮只改 `readTranscriptActivity()` / `ingestActivity()` 的分块逻辑（连同它们的测试），
没有动上一轮已验 PASS 的判据业务逻辑（`priorWriteCalls` 定义、`agent_id` 豁免、文案）。
每一条仍然先复现再修，每条修复旁有一条负向验证。复现证据见 `tasks/dev-findings.md` 的 `DF-038`。

### Fixed

1. **【致命】早停是死代码，每次扫满上限。** `out.distinctQuestions` 只在循环外赋值
   （`out.distinctQuestions = out.questions.length`），循环内读到的永远是初值 `0` ——
   `if (out.distinctQuestions >= wantQ) break` 永不成立。于是文档「`need` 满足即停，
   常见情况只付 1 MB」**那句话是假的**。
   实测（本机，问题在文件末尾、尾块即够数，8.00 MB 会话）：
   改前 `need=3` → 200.1 ms / 8 块 / 读满 8.00 MB；改后 35.5 ms / **1 块** / 1.00 MB。
   修法：循环内读 `acc.seenQ.size`（实时去重数），**不是**读 `out.questions.length`
   （它要配合 `recordQuestion()` 的去重，直接读数组长度会算重复行）。

2. **【致命】块边界静默丢整行，且 `truncated=false`。** 旧实现只对每块**首行**做
   `lines.shift()`。块起点不落在行首时，被切开的那一行**同时是上一块的末行** ——
   两半各自 `JSON.parse` 失败、计入 `unparsable`，**整条记录消失**，而 `truncated`
   仍报 `false`。端到端误拦已复现：文件 1 MB+98 字节、三个问题都在文件开头 →
   头块把提问行切掉 → `q=0 / truncated=false / unparsable=1` → 端到端 `deny`。
   修法：块边界**对齐到行首**；被切开那一行的**右半段**交给左侧块，与左半段拼成
   完整行解析**恰好一次**（`carry`）。全局覆盖率是连续的 `[start_n, size)`，没有空洞。
   修后同一夹具：`q=3 / unparsable=0`，端到端不再以 `questions` 为由拒绝。

3. **【顺带查出、同源】`tool_result` 与它的 `tool_use` 跨块时 `priorWriteCalls` 少算。**
   `ingestActivity()` 原来在**每块内**新建 `results` Map，而 `tool_use` 与 `tool_result`
   是两行、块边界可以落在两者之间。实测（唯一 id、块 200 字节）：单块 20 笔 / 分块 0 笔。
   修法：`results` 提到 `acc` 里跨块共享。修后同一夹具分块与单块逐字一致。

4. **兜底：读得不完整必须说出来。** 任何一块出现 `unparsable > 0`，`truncated` 一律置 `true`，
   下游据此放行。静默丢数据是这次 FAIL 的根本原因 —— 解析修好了，信号也必须修。
   （真实语料 7438 份 / 454 万行实测**天然不可解析行 = 0**，所以这条兜底不会把闸门变成永久放行。）

5. **`truncated` 的口径跟着早停一起改。** 旧口径 `fromEnd < size` 配修好的早停会把
   **每一次**够数的判定都变成「被迫放行」（下游先看 `truncated`，为真就不判）——
   闸门又变回永不执行。现在三种停法分开算：读到文件头 → `false`；
   **够数提前停 → `false`**；其余（到上限 / 读不动 / 停在中间）→ `true`。
   **早停与 `truncated` 是一对**，只修一个会把缺陷从一个方向搬到另一个方向。

6. **修掉一个不存在的符号。** `pre-write-gate.mjs:787` 的注释引用了
   `exitPlanModeCountsAsAsk` —— 全仓库没有这个标识符（实际实现是 `isAskToolName()`）。
   注释改成实现里真实存在的名字，避免下一个人按注释去找一个不存在的东西。

### 测试

`scripts/pre-write-gate.test.mjs` 128 → **134** 条（新增 6 条：第 7 条块边界 / 第 7 条负向 /
第 8 条早停 / 第 7 条兜底 / 第 9 条跨块 `tool_result` / 第 10 条扫描方向不依赖）。
全仓：**硬门口径（数源码里 `test(` 的调用，1724）→ 1730**；
`node --test scripts/` 运行时报 **1727 → 1733**（差的 3 条是动态注册的，两个口径都记下来，不拿一个冒充另一个）。
硬门对账的四处数字（`README.md` / `CLAUDE.md` / `docs/GUIDE.md` / `.github/workflows/validate.yml`）已同步。

六条负向验证（用改前实现复算同一组断言，必须变红）：

| 场景 | 改前读数 | 断言期望 |
|---|---|---|
| 1 MB+小数、问题在开头 | `q=0 / unparsable=1 / truncated=false` | `q=3 / unparsable=0` |
| 4 MB、问题在末尾、`need=3` | `chunks=5 / bytesRead=4.19MB` | `chunks=1 / bytesRead≤1MB` |
| 有坏行 | `unparsable=1 / truncated=false` | `truncated=true` |
| `tool_use` 与 `tool_result` 跨块 | 单块 20 / 分块 0 | 分块 === 单块 |
| 块边界切在行中间（手工切） | 头半段 `JSON.parse` 失败 ≥1 行 | 新实现 `unparsable=0` |
| 写调用 / result / 重复副本分三块 | 单块 1 / 分块 0（边扫边加时） | 分块 === 单块 |

`node --test scripts/` 全绿 **1733** 条（源码 1730 条，硬门按后者对账）；三个台账非本会话增量 **0**；`check-structure.mjs` 全绿。

跨边界量化（本机 7439 份 transcript、4268 个 >1 MB 会话，去掉单块自己也读不完的，可比 4172 个；
同一 8 MB 窗口、单块 vs 分块，按 `priorWriteCalls` / `distinctQuestions` / `reads` 内容比对）：
***改前 172 个不一致 → 改后 0 个**。另有 **26 个**只剩**路径原文写法**的差异
（斜杠方向 17 / 仅大小写 7 / 尾随斜杠 1 / 其他 1）：`pathKeyOf()` 归一后同一个键，
`reads.length` / 判决 / `target-read` 判据完全相同，只是数组里留哪份原文取决于去重先到者。
等价写法，不是丢数据，不在本轮范围，未修。
**注**：本条此前写「2 个，两个都是尾随斜杠」——那个数字没有复算，
`2026-11-20` 独立验收重数后是 26。结论方向不变，但数字是错的。

### 复现装置（供下一个复算的人）

```js
// 1MB+小数、问题在开头：让「文件大小 - 1MB」落在 (0, ask 行长度) 之间。
const MB = 1024 * 1024;
const ask = JSON.stringify({ type:'assistant', message:{ content:[
  { type:'tool_use', id:'tu_q1', name:'AskUserQuestion',
    input:{ questions:[{question:'Q1'},{question:'Q2'},{question:'Q3'}] } } ] } });
const parts = [ask]; let n = Buffer.byteLength(ask) + 1;
for (let i = 0; n < MB + Math.floor(Buffer.byteLength(ask) / 2); i++) {
  const l = `{"i":${i}}`;             // 短填充行：粒度够细才能精确压进 (0, askLen)
  parts.push(l); n += Buffer.byteLength(l) + 1;
}
// 写进 temp 目录的 .jsonl，然后 readTranscriptActivity(p, { need: 3 })
```

---

### 2026-11-19 晚（独立验收判 FAIL 后的修复：六条，第一条使判据从未执行过）

上一段（同日）交付的 `ask.minQuestionsBeforeWrite` 被独立验收判 **FAIL**。六条缺陷，
第一条是致命的：**判据在真实宿主上从不执行**。这一段的每一条都是先复现再修，
每条修复旁有一条负向验证（把 bug 放回去，测试必须变红）。全部复现证据见
`tasks/dev-findings.md` 的 `DF-038`。

### Fixed

1. **【致命】判据永远不执行。** `readTranscriptActivity()` 把尾部窗口里**所有**写调用
   都算成「之前写过」，注释理由「hook 跑在 PreToolUse，本次调用还没落进 transcript」
   **被真宿主实测证伪**（真 `claude.exe` 2.1.308 + mock 模型：hook 触发时本次 `Write`
   的 `tool_use` 已落盘，只缺 `tool_result`）。于是 `priorWriteCalls ≥ 1` 恒成立。
   修法：`priorWriteCalls` 改为**只数有非 error `tool_result` 的写**。
2. **同一处第二个假阳性：被拒的写也算「写过」。** 顺第 1 条继续查出来的（同一次复现）：
   闸门拒掉的那次写 `tool_result` 是 `is_error:true`、文件从未落盘，却让「重试」直接放行 ——
   判据被自己的拒绝动作解除。上面那条统一的判据一并修掉了它。
3. **`ExitPlanMode` 口径统一到一处。** `question-audit.mjs:404` 只认 `AskUserQuestion`，
   闸门两个都算，而四处文档（`CAPABILITIES` / `CHANGELOG` / `settings` 模板 / 审计 spec）
   声称「同一口径」—— **那句话是假的**。
   现在工具名判据只有一个实现：`pre-write-gate.mjs` 的 `isAskToolName()`，审计侧 import 它。
   选「两个都算」的理由：计划批准同样是「我停下来等你」，用户原话要防的是「一句话都没问就开始写」。
   本机实测（436 个含 `ExitPlanMode` 的会话）：判决翻转 **1** 个（`no-ask` → `read-first`），
   **新增阻塞违规 0 个** —— 这不是为了让数字好看，是修一个分类错误。
4. **去重口径不再是「同一口径」的假话。** 闸门 `distinctQuestions=1`（同一问题问 3 次）与
   审计 `questionsKnown=3` 差在**它们本来在数不同的东西**。现在审计报两个有名字的数：
   `questionsKnown`（总问题数，用于 `too-many-questions`）与 `distinctQuestions`
   （去重后个数，**与闸门放行判据同一实现**）。测试用同一份 transcript 分别喂两个实现对账。
5. **长会话不再永久锁死。** 只读尾部 1 MB 时，提问滑出窗口的会话 `have < need` 恒成立，
   `brake="halt"` 下每次拒都结束回合 —— 无解。现在 `need>0` 时**向前回扫**，
   上限 `OW_PRE_WRITE_GATE_TRANSCRIPT_SCAN_BYTES`（默认 8 MB）；到上限仍不够 → **放行** + `scanTruncated:true`。
   本机实测 >1 MB 会话 172 个，其中 **49 个**提问全在尾窗口外（最大 102.9 MB / 全文 9 问 / 尾内 0 问）。
   耗时实测：1 MB 4.1 ms / 4 MB 31.1 ms / 8 MB 75.2 ms（48 MB 会话）。`need` 满足即停。
6. **拒绝文案不再自相矛盾。** 原文案在同一段里既说「原样重试你刚才那次写」又说「本次拒绝同时结束了本回合」，
   还有一条「明说理由然后重试」（重试必然再被拒，是永远失败的指令），以及「会在 reason 里留下这一条，
   事后可审计」但日志只记 `reasonLen`（没有落地物）。
   现在 `halt` / `budget` 两种文案彻底分开：`halt` 面向**用户**（本回合已结束，不提「重试」），
   `budget` 才面向模型；删掉「明说理由」；**reason 原文写进台账**（`log.reason`），审计说法有了落地物。
   `reasonFor()`（读侧判据）有同一处矛盾，一并修。
7. **子 agent 不再被硬锁。** `oversight-executor` / `oversight-repair` 的工具白名单是
   `Read, Write, Edit, Bash, Glob, Grep`，没有 `AskUserQuestion`：被拒后它物理上做不到 reason 要求的事，
   而 `halt` 直接结束回合。现在宿主给了 `agent_id` 的调用**不参与**这条判据（直接放行，
   日志 `questions:"subagent-exempt"` + `agentId`）。另有一条独立理由：子 agent 的 `transcript_path`
   指向主 transcript（`docs/research/2026-11-14-widened-evidence-sources.md` §4.2），
   拿主 transcript 的计数判子 agent 的第一次写，判的是别人的账。

### 测试

`scripts/pre-write-gate.test.mjs` 120 → 128 条（新增 8 条，含 8 条负向对照），
全仓 1719 → **1727** 条。硬门对账的四处数字已同步。

八条负向验证（把修复回退，对应测试必须变红）：

| 回退什么 | 变红的测试 |
|---|---|
| `priorWriteCalls` 恢复成「出现过就算」 | `DF-038 第 1 条（甲）`、`（乙）` |
| 回扫关掉（`need` 恒 0） | `DF-038 第 4 条` |
| `truncated` 不再放行 | `DF-038 第 4 条`、`第 4 条（负向）` |
| 子 agent 豁免去掉 | `DF-038 第 6 条` |
| `reason` 不写台账 | `DF-038 第 5 条` |
| `halt` 文案恢复「重试」 | `reason 在 halt 与非 halt 两档里说法不同` |
| 审计退回只认 `AskUserQuestion` | `DF-038 第 2/3 条`（含负向那条） |
| 审计 `distinctQuestions` 退回按总数 | `DF-038 第 2/3 条` |

`node --test scripts/` 全绿 1727 条；三个台账增量均为 0；`check-structure.mjs` 全绿。

### 复现装置（供下一个复算的人）

第 1 条的前提只能靠真宿主验：本地 mock Messages API（SSE，约 60 行）+ 真 `claude.exe`，
项目内注册一个 `PreToolUse` hook 探针，hook 里读 `transcript_path` 判断
「本次 `tool_use_id` 是否已在文件里 / 是否已有 `tool_result`」。实测输出：

```
{"tool":"Write","tool_use_id":"toolu_stub_w1","currentToolUseIdPresent":true,
 "thisCallToolUseInTranscript":true,"thisCallToolResultInTranscript":false}
```

同一份快照喂 `readTranscriptActivity()` → `priorWriteCalls = 1`（旧实现）。

---

### 2026-11-19（写前闸多一道闸：第一次写之前，先问够 N 个问题）

用户原话是这条改动的**判据来源**，不是修饰：

> 提前问主要服务的是长时间工作这个目的。一旦开头提示词给的模糊，做出来的东西不是用户想要的就是白费力气了。
> 做成配置项，让用户可以自定义开头问几个问题，保留自由度，走错方向的风险由用户承担。

### Added

- **`ask.minQuestionsBeforeWrite`：第一次写文件之前，transcript 里必须已经有 ≥N 个去重后的问题。**
  **默认 `0` = 这条判据完全不存在**，装了这个闸的现有项目升级后行为逐字节不变。

  | 值 | 行为 |
  |---|---|
  | `0`（默认） | 判据不启用。**连 transcript 都不读** —— 测试里用一个会抛异常的 `getActivity` 钉住了这一点，而不是看代码里有没有 `if` |
  | `N>0` | 第一次写之前必须已有 ≥N 个**不同**问题（`AskUserQuestion` + `ExitPlanMode`，判据实现是 `pre-write-gate.mjs` 的 `isAskToolName()`）。**三处判据并不统一**：`measure-ask-vs-tell.mjs` 用自己的 `ASK_TOOLS`（行为等价、实现不同），`question-audit.mjs` 主分支硬编码只认 `AskUserQuestion` —— 只有 `ExitPlanMode` 的会话，闸门数 1、审计数 0。**2026-11-20 验收判 FAIL 时指出**：本条此前写「三处一处口径」，那是假的；再往前一版写「与 question-audit.mjs 同口径」，也是假的 **【2026-12-08 更正】本行后半句「主分支硬编码只认 AskUserQuestion / 审计数 0」在写下的同一提交 `53d007f` 里就不成立——该提交同时给 `question-audit.mjs` 加了 `ExitPlanMode` 分支并 import `isAskToolName()`；实测只含 `ExitPlanMode` 的 transcript 审计 `askCalls=1`。详见 [Unreleased] 2026-12-08 条目** |
  | 环境变量 | `OW_ASK_MIN_QUESTIONS` **优先于**配置文件（临时试跑用） |

  五条判据细节，每条都是判据的一部分：

  1. **只判第一次写。** transcript 里**真写成过**的写 → 这条判据不再介入。写到一半才拦会打断正在进行的活，
     而这条判据要防的是「开头方向就错了」——那时候还什么都没写。
     「真写成过」= 该 `tool_use` 有 `tool_result` 且 `is_error` 不为 true。**2026-11-19 修正**：
     此前把「本次调用自身」（hook 触发时 `tool_use` 已落盘、还没 `tool_result`）与被拒的写
     （`is_error:true`，文件从未落盘）都算成「写过」—— 前者让判据一次都不执行，后者让「拒 → 重试」自动解锁。
  2. **去重后计数。** 同一问题重复问只算 1 个（键是 `normalizeText(question)`），
     否则把一个问题拆成三句就能刷过门槛。`tool_use` 行按 `id` 去重（宿主重写会留重复行，实测全语料 33,090 行）。
  3. **形态不可读的提问不参与判定。** `questions` 是坏 JSON 的调用（实测 6/197 次）记 `unknownAskCalls`，
     一条可读问题都没有时整条判据放行 —— 解析失败 ≠ 没问。
  4. **在 `markerValidity` 之后、两条读侧判据之前。** 标记存在（含 `mark` 逃生口）不受这条约束：
     逃生口的意义就是「我知道我在干什么」。与读侧判据并列而不是串联 —— 两条各自 deny、各自给 reason，
     混成一段模型会不知道先做哪件事。
  5. **fail-open 到底。** transcript 读不到、配置文件是垃圾、键值超范围 → 一律回落到 `0`。
     这条判据的失效方向只能是「不拦」。**回扫到上限仍不够也放行**（`scanTruncated:true`）。

  拒绝文案是可执行的：说清**还差几个**、**往哪些方向问**（范围 / 取舍 / 验收 / 别问已经说过的）、
  **问完原样重试这次写**。不是「请多提问」。

- **`scripts/question-form.mjs`：`questionsOfAsk()` / `normalizeText()` 从 `question-audit.mjs` 搬出。**
  搬家的理由是环：写前闸也要数「问过几个问题」，而 `pre-write-gate → question-audit →
  observe-reality-check → pre-write-gate` 会形成一个环，`observe-reality-check.mjs` 在**模块顶层**
  求值 `GATE_SHELL_READ_VERBS`，环一存在那一行就在常量初始化前执行 → 直接 TDZ `ReferenceError`
  （不是静默降级，是整条链路起不来）。判据仍然只有一份：`question-audit.mjs` 改成转出口，
  它的 69 条测试与一切调用方一行未改。

### Changed

- **叫停路径复用而不是新造。** `pre-write-gate.mjs` 现在调 `stop-verify-hook.mjs` 的
  `isPaused()` / `pausePathFor()`，排在**所有**判据之前。两条理由：造第二个 PAUSE 文件等于要求用户
  记住两个路径，而他只会在被锁住时才发现第二个也存在；`check-structure.mjs` 的
  `checkStopHookKillSwitch()` 已经在守「默认开启的强拦必须有可调用的叫停路径」，
  复用同一个函数让本闸自动落进那条规则的覆盖面，而不是靠注释声称自己有叫停路径。
  刹车也共用同一份 `brake` / `denyBudget` / 计数器 —— 没有第二个预算。
- **`overwatch.config.json` 的 `ask` 段加 `minQuestionsBeforeWrite: 0`，
  `question-audit.validateConfig()` 的白名单同时收下这个键。**
  只读不校验会让用户一写这个键就 `unknown-key` → `loadConfig()` 返回 `config:null` →
  `launch` 的 roster 跟着读不出来：一个新开关把无关功能带塌。
  校验的范围（`0..20`）与执行侧的 `MAX_MIN_QUESTIONS` 逐字相同，由
  `question-audit.test.mjs` 的四条用例钉住；**缺省不报错**（老配置不会突然变非法）。
  注意：执行侧读配置**不走** `validateConfig()` —— 它读的是自己那一个键，
  因为「闸门能不能工作」不该取决于配置校验器的版本。见 `minQuestionsBeforeWriteOf()`。
- **`pre-write-gate.mjs status` 多打一行 `minQuestions`**：写了 3 却看到 0，就是配置没接上。
  这个仓库对「配置项存在但没有执行侧」已经有过太多教训，生效值必须有个地方看得见。
- 文档：`docs/CAPABILITIES.md` 新增 §3.5（怎么开、和另外两条判据的顺序、诚实边界）；
  `templates/pre-write-gate.settings.json` 的 `_how_to_enable` 加了同一段。

### 测试

`scripts/pre-write-gate.test.mjs` 99 → 120 条（新增 21 条），`scripts/question-audit.test.mjs`
69 → 73 条（新增 4 条），全仓 1691 → 1716 条。硬门对账的四处数字已同步。

七条硬要求逐条有测试，且**每条旁边都有负向对照**：

| 要求 | 用例 | 负向对照 |
|---|---|---|
| `0` 时行为与改前完全一致 | `minQuestionsBeforeWrite=0：这条判据完全不参与（连 transcript 都不读）` | 用一个**会抛异常**的 `getActivity` 证明那条路径没被走到；判决/输出/日志逐字相同 |
| `:3` 且问 0 个 → deny，reason 含「还差 3 个」 | 同名用例 | —— |
| `:3` 且问 3 个不同 → allow | 同名用例 | 读侧判据同时满足，证明放行来自新判据 |
| `:3` 且同一问题问 3 次 → 只算 1 个，仍 deny | 同名用例 | —— |
| 第二次写 → 不再判 | 同名用例 | 把 `priorWriteCalls` 归零，同一份输入必须变 deny |
| transcript 读不到 → 放行 | 同名用例 | 判决与**未启用这条判据**时逐字相同（不是「一定是 allow」——读侧判据照旧生效） |
| PAUSE 存在 → 放行 | 同名用例 + `runHook` 端到端用例 | —— |

另外：`readTranscriptActivity` 的去重（同 id 重复行 / 同一问题问两遍 / `ExitPlanMode` 算一次）、
`minQuestionsBeforeWriteOf` 的三级优先级与垃圾回落、`reasonForQuestions` 不含「请多提问」、
`status` 打印生效值，各有一条。

**全量 `node --test scripts/` 前后三个台账增量均为 0**
（`tasks/runs/stop-hook/<今天>.jsonl` / `tasks/runs/stop-hook-samples.jsonl` /
`tasks/runs/pre-write-gate/<今天>.jsonl`）；`check-structure.mjs` 全绿。

### 没做的部分（及理由）

- **`launch.mjs` 的 `askProtocol()` 不加这一条。** 那段系统提示只能**建议**「开局先问」，
  而这条判据的价值在于它是**可判定的**（数得清、拦得住）。把一句建议塞进提示里
  会让读者以为两处是同一件事，而它们一个是 prompt、一个是闸门。
  更重要的是：`askProtocol()` 只在 `overwatch launch` 起的会话里生效，装了 hook 的
  普通会话看不到它 —— 用户会以为自己开了、实际一半会话没开。闸门这一侧不区分会话来源。
- **不判「问得准不准」。** 问三个敷衍的问题照样能过闸。这需要语义理解，是本仓库
  反复声明判不了的（`docs/spec/2026-11-14-question-audit.md` §8）。这一条必须写在
  用户读得到的地方，已在 `docs/CAPABILITIES.md` §3.5 的「诚实边界」里。
- **不按 `prompt_id` 重置。** 同一会话里的第二次 `prompt`（用户又说了一句话）不会重新要求提问：
  「这个会话已经写过文件」这件事一旦为真就不再变，而 `readTranscriptActivity()` 数的是整个
  transcript 尾部。换一种口径需要判断「哪些写属于上一轮」，那在没有轮次标记的 transcript 上
  只能靠猜 —— 而这正是本仓库反对的那种「看起来有依据的猜测」。

---

### 2026-11-18（让 `--health` 分得出「进程死了」和「进程卡住了」）

### Added

- **`DF-028`：进程见证 `proc.json`，让守护进程的两种失效可区分。**
  修前 `--health` 只说「没有在工作」，而这句话把处置完全相反的两件事说成同一句：
  进程**死了**该重启；进程**还在但卡住了**得先看日志（重启会丢掉现场）。

  新文件 `<stateDir>/proc.json` 记 `{ version, pid, startedAt, writtenAt }`。
  `--health` 在心跳已停时读它，结论分四档：

  | verdict | 含义 | 处置 |
  |---|---|---|
  | `gone` | `process.kill(pid, 0)` 抛 `ESRCH` | 重启 |
  | `reused` | PID 存在但启动时刻对不上 → 被别的进程占了 | 重启 |
  | `stuck` | PID 存在且启动时刻吻合 | 先看日志再重启 |
  | `unverified` | 没有 `proc.json`（老版本写的目录） | 判不了，别猜 |

  **判据不能用 `kill(pid, 0)` 单独下结论** —— PID 会被复用。所以见证里多记一个
  `startedAt`，health 时拿 `Get-Process .StartTime`（Windows）/ `ps -o etimes=`
  （POSIX）反查当前持有者的启动时刻，差超过 `PROC_TOLERANCE_MS`（2 秒）即判 `reused`。
  **已知误判边界**：新持有者与原进程启动时刻相差不到 2 秒时会判成 `stuck`。

  Windows 上 `process.kill(pid, 0)` 的实测行为（Node 26 / Windows 10 19045，2026-11-18）：

  ```
  kill(自己的 pid, 0)          → 成功
  kill(999999, 0)              → 抛 ESRCH   （不存在）
  kill(4, 0)                   → 抛 EPERM   （存在但无权限，System 进程）
  kill(刚退出的子进程, 0)       → 抛 ESRCH
  kill(0, 0)                   → 成功       （POSIX「当前进程组」，不是「不存在」）
  kill(null|1.5, 0)            → 抛 ERR_INVALID_ARG_TYPE
  ```

  即 **`ESRCH` = 不存在，`EPERM` = 存在但没权限**；把 `EPERM` 当「不存在」会把活进程报成已退出。

- **写频率（约束 2）**：`proc.json` 每进程写一次；`owner.json` 从「每 tick 写」改成
  **同一 `(repo, pid, startedAt)` 第二次起不写**（`claimOwnership` 返回值新增 `written`）。
  冲突时仍照写 —— 那是本次调用的结论，不能被节流吞掉。
  顺带修掉一个测量陷阱：`owner.json` 的 `lastSeenAt` 原本会被**任何**调用者（包括人手敲的
  `install-watcher status`）刷新，`DF-028` 现场正是靠它误判成「18:02 刚跑过」的假活。
  节流后它只描述「哪个进程什么时候接手」。

- **不引入新依赖（约束 3）**：存活判定只用 `process.kill(pid, 0)`；启动时刻在 Windows /
  POSIX 上分别调 `powershell` / `ps`（都是系统自带）。且**只在心跳已停时才走这条路**
  （实测 355–390ms），正常 `--health` 零成本。

### 变更的判据入口

- `healthCheck(state, { …, procWitness, judge })` 新增进程层，返回 `process` 字段。
  **心跳正常时不产出 `process`** —— 一个永远存在、永远说 alive 的字段迟早会被当成
  「进程检查通过」。`judge` 参数只为了可测。
- `formatHealth` 的处置建议按 verdict 分开写，替换掉原来那句
  「这**不代表进程死了**。进程可能还活着但卡住了」（它对「进程已经不在了」的现场什么也没说）。
- 新导出：`procWitnessPath` / `writeProcWitness` / `readProcWitness` / `processStartedAt` /
  `judgeProcess` / `PROC_TOLERANCE_MS`。前四个已登记进结构门的 PROBE_ARGS；
  `PROC_TOLERANCE_MS` 是数字，不是函数。

### 验证

负向四条，每条都是「把 bug 放回去 → 变红」：

```
去掉启动时刻核对（退回只看 kill(pid,0)）  → ✖ 负向③ PID 复用判成还行  fail 1
把任何 kill 异常都当「存在」            → ✖ 负向① + 场景「该重启」    fail 2
健康时也产出进程层                      → ✖ 负向① + 「不误报」+ …    fail 3
去掉 owner.json 写节流                  → ✖ 三条（含写节流）          fail 3
让 proc 层走通用渲染格式                → ✖ 「不得印 NaN」            fail 1
```

端到端（真 `--health`，五个现场）：心跳正常不报进程层；PID 不存在 → 「进程已退出（PID 999999 已不在）」+ 重启；
PID 启动时刻对不上 → 「已被别的进程复用」+ 重启；PID 吻合 → 「它卡住了，重启前先看日志」；
无 `proc.json` → 「判不了」。

---

### 2026-11-18（两条闸改成幂等的；顺手让一道从未跑过的门禁开口说话）

### Fixed

- **`DF-029`：`overwatch launch` 起的会话把同一条判据跑两次**。
  项目 `.claude/settings.local.json` 已注册两条 hook，`launch --settings` 又注入同名两条，
  宿主的行为是**叠加**。修前实测（直接调 `runHook` 两次，同一 `tool_use_id`）：

  ```
  PreToolUse  台账 2 行 · decision ["deny","deny"] · 刹车计数 n:2（1 次真实拒绝记成 2 次）
  Stop        台账 2 行 · state.json {"count":2,"total":2}
  ```

  `DF-029` 最初把第三条后果写成「没有验证」，这次测出来了：**`count` / `total` 各跳 2**，
  而 `MAX_BLOCKS = 6` 的预算按 `total` 算 —— **6 次预算实际只够 3 个回合**。

  修法新增 `scripts/hook-dedupe.mjs`：两条 hook 在判定前各做一次**幂等认领**。
  认领用 `openSync(path, 'wx')`（`O_CREAT|O_EXCL`）原子创建，**不是先读后写**；
  实测 6 个并发进程抢同一个键恰好 1 个成功。键：`PreToolUse` 用
  `session_id + tool_use_id`；`Stop` 用 `session_id + prompt_id + stop_hook_active
  + sha256(last_assistant_message)`（空文本时再掺 transcript 字节数）。

  **为什么 Stop 不能只用 `prompt_id`**：读宿主 2.1.308 的 schema，`prompt_id` 是
  **回合**级的（「until the next prompt」），只用它会把「hook 拦一次 → 模型补证据 →
  再 Stop」也压成一次，第二次判定整个消失 —— 比原来的重复更坏。
  残留缺陷如实写在文件头：空文本 + 同 prompt + 同 transcript 字节数才会误合并，
  后果是少一行观测记录，不是判断错。
  **没有采用「launch 不注入」**：那会让从仓库外目录 launch 的会话零闸（那里没有项目
  settings）。幂等让「两边都注册」从错误变成安全的选择。
  **修后实测**：两次都只记 1 行、`state.json {"count":1,"total":1}`；
  重复进程延迟 2.0ms（PreToolUse）/ 2.1ms（Stop），而真判定是 21.4ms / 41.2ms。
  **负向验证**：摘掉 stop 的认领 → 70 条里 2 条红；改成恒 false（去重过头）→ 19 条红
  （含「补证据后再 Stop 不许被压掉」那条）；摘掉 pre-write-gate 的认领 → 4 条新增用例红。

- **`DF-033`：`checkUnregisteredExports()` 从来没跑过**。
  它用一个子进程 `import()` 全部脚本再 `JSON.parse` stdout，而
  `make-social-preview.mjs` 在模块顶层就 `writeFileSync` + `console.log` —— stdout 变成中文，
  解析必失败，原来的 `catch { return; }` 把**整项检查**放弃掉。
  它的输出与「所有导出都登记过」逐字相同。给那个脚本加守卫后第二处立刻浮出来
  （`measure-checklist-coverage.mjs`），说明这是这类脚本的默认写法，不是一次性事故。
  顺带发现：每次跑硬门都在**写** `dist/social-preview.png`，而它自称只读检查。
  修法：两个脚本的顶层执行收进 `main()` + 入口守卫（`realpathSync` 比较，同仓 17 个入口）；
  `make-social-preview` 另抽出无副作用的 `renderPng()`；门禁里那两个 `return` 改成
  `fail()` 并打出 stdout 前 80 字指名污染源。
  **负向验证**：修前 0 条提示（当时 `hook-dedupe.mjs` 的 11 个导出一个都没登记）；
  只修一个污染源仍然 0 条提示（第二个接手）；改完门禁后变红并指名；
  全部修完列出 13 条真实的未登记提示，登记后回到 0。
  全量测试：硬门数源码 `test(` 得 **1683 条**（这是四份文档要对账的那个数），
  `node --test scripts/` 报 **1686 tests / 1684 pass / 0 fail / 2 skipped**
  —— 差的 3 条是参数化子测试，两者口径不同，别混着写。连跑两次结果一致。

  三个 hook 台账的增量按**「非本会话写入的行数」**判：
  `stop-hook 147 → 147`、`samples 1271 → 1271`、`pre-write-gate 97 → 97`，全为 0。
  （直接数总行数会看到 +2，那全是本会话自己的 Bash 调用触发的真 hook ——
  把「工具在记自己」当成测试泄漏，是这类核对最常见的错法。）

### 2026-11-18（先量清单机制的覆盖率，再决定要不要给它加闸）

### Fixed

- **README 的警示块自相矛盾**（commit `acb0929`）。同一块里一句写「没有 tag」、
  下一句写「版本以 Releases 页为准」，而那个页面是空的 —— 跟着它走的读者什么也看不到。
  改成「`main` 就是发布物」，改动指向 CHANGELOG（那里真有条目）。
  中英两份同改，英文版顺带说明 clone 下来即可用、不必等版本。

### Added

- **`measure-checklist-coverage.mjs`：清单机制在真实使用中覆盖多少**。
  在决定「要不要给清单闭合加闸」之前必须先回答一个更靠前的问题 —— **它覆盖得到真实使用吗**。
  实测（7 天窗口，本机）：

  ```
  含沙箱    595 份 | 派发 405 (68.1%) | 清单   6 (1.0%)
  不含沙箱   95 份 | 派发  64 (67.4%) | 清单   1 (1.1%)
  ```

  **67% 的会话在派发 Agent，但只有 1 份走了带 `task-graph.json` 的清单流程。**
  这条数字直接决定了闸门值不值得做：把它加严，只影响那已经守规矩的 1%。
  而「派发率高、清单率低」说明真问题不是「闸不够严」，是**走完整流程太贵**。

  **为什么必须排除沙箱且必须两个口径都报**：本机 595 份里 **500 份是本仓库自己测试脚本
  建的沙箱**（`*-Temp-*`、`*-tmp-analysis-*`、`*-hook-e2e-*`），里面有大量 `Agent` 调用。
  不排除就会把派发率算成「工具在数自己」。但只报过滤后的数会让人无法核对过滤是否过头 ——
  所以两个口径并列，差距本身就是证据。
  **负向验证**：关掉沙箱过滤 → 「沙箱目录必须被排除」这条测试变红；恢复后 5/5 绿。
  测试用**构造语料**而不是本机真实数据（测试不该读用户的 500 份 transcript）。

### 2026-11-18（同一件事不再通知两遍）

### Fixed

- **`DF-024`：同一会话的 WAITING 与 ASKED 会在一个 tick 内各发一条通知**。
  一个停在 `AskUserQuestion` 上的会话，`probeWaiting`（宿主事实）与 `asked.mjs`（文本推断）
  会各产一条候选。用户先后收到两条说同一件事，间隔 ≥10 分钟。

  根因是 `dedupeKey` **把 `state` 编进了哈希**（`sessionId|state|reason|fingerprint`），
  所以两者天然是不同键，去重集合收敛不了。而 `GLOBAL_MIN_GAP`（10 分钟）只
  **推迟**第二发、不取消它 —— 下一个 tick 照发。

  修法新增 `convergeBySession()`（纯函数、已导出）：在 `seen` 收敛之后再做一次
  **会话级**收敛，同一 `sessionId` 一个 tick 只留一条，宿主事实优先于推断，
  推断那条**丢弃而不是延迟**。

  **为什么不改 `dedupeKey`**：把 `state` 从键里拿掉，会让「同一会话换了状态」
  这类真实变化被吞掉 —— 漏报比多报更糟。收敛必须在会话维度做。

  **负向验证**：把 `convergeBySession` 退化成不收敛 → 两条测试变红；恢复后 170 条全绿。
  测试第一条先断言「两条件确实不同键」，把这个前提也钉住 —— 否则将来 `dedupeKey` 改了，
  这个测试会退化成测不到东西的空壳。

### 2026-11-18（开闸之后去查「它到底有没有用」，然后删掉一组没人能复现的数字）

### Fixed

- **`DF-034`：`stop-delta.mjs` 用一组无法复现的数字论证「不要拦」**。
  原文写「实测 21 个文件、50 次真实 block，只有 1 次后面跟着工具调用」，
  据此「不做拦截，只做记账」。三路复核全对不上：

  | 复核途径 | 结果 |
  |---|---|
  | 台账 `tasks/runs/stop-hook/*.jsonl` 共 327 条 | `outcome:"blocked"` **只有 1 条**，且来自 `hook-e2e` 沙箱 |
  | 6467 份非沙箱 transcript 里的 `【第 N 次拦截】` | 70 次，其中 **59 次在子 agent 文件里**（不是 Stop 事件） |
  | `docs/research/` + `tasks/` 全文搜索 | 没有任何文件记录过这次测量 |

  **真实主会话的拦截次数是 0** —— 那组数字在这台机器上没有数据支撑。

  这条比 `DF-032` 严重：那个是给已决定要做的改动补假依据（判据本身是对的）；
  这个是**用一个假数字论证「不要做」**，直接影响产品形态，而且我开闸之前
  差点把它当成「开闸没用」的证据。

  反方向也要说清楚：我今天测出的另一组数（70 次里 71% 后面跟着工具调用、13% 跟验证调用）
  **同样不可靠**，因为分不出「真拦截」与「子 agent 复述」。
  **两个方向都缺可信数据。** 现在 `mode=block` 已生效，真实拦截会带
  `outcome:"blocked"` 落进台账 —— 攒到 20+ 次再回答，在那之前这个问题没有答案。

### 2026-11-18（Stop 闸真的打开了；并更正「怎么开」的错误建议）

### Changed

- **`OVERWATCH_STOP_VERIFY=block` 已启用**（`.claude/settings.local.json`，gitignored）。
  依据是 `replay-stop-gate.mjs` 的实测：真实项目 + 主会话 315 份里拦 15 份（**4.8%**），
  抽查那 15 个多数是该拦的（典型形态「有 34 次测试成功，但都发生在最后一次编辑之前」）。

  开闸前实测了三条保护路径（同一份无证据的完成声明，47MB transcript）：

  | 条件 | 结果 |
  |---|---|
  | 无 | 输出 `{"decision":"block", reason:…}`，exit 0 |
  | `%LOCALAPPDATA%/Overwatch/stop-hook.PAUSE` 存在 | 无输出（不拦） |
  | `stop_hook_active:true` | 无输出（不拦，防循环） |

  每次判定耗时 **374–445ms**。

### Fixed

- **「在 shell 里设环境变量」这条启用建议是错的**（`CAPABILITIES.md` §3、
  `templates/stop-verify-hook.settings.json` 同改）。

  hook 的环境变量继承自**宿主进程**，而桌面版从快捷方式启动，读不到你终端里 export 的东西。
  照原文档做，结果是「设了变量、重启会话」之后台账里 `mode` 仍是 `off` ——
  **而且没有任何东西会提示你开闸失败**。你以为闸开了，其实一直在观测模式。

  原建议的顾虑是「写进 settings 太容易忘，改了不记得改回来」。那个顾虑是真的，
  但它换来的是「根本开不起来」，代价更大。现在改成写进 `settings.local.json` 的
  `env` 块，临时关掉走叫停路径（建一个空的 `stop-hook.PAUSE` 文件，立刻生效）。

### 2026-11-18（先量「开 Stop 闸会拦多少」，再谈开不开）

### Added

- **`replay-stop-gate.mjs`：把 Stop 闸从 observe 改成 block，会拦多少个真实会话**。
  在真实语料上跑一遍之前，「会拦多少」是未知数，而这个闸的失效代价极不对称 ——
  **误拦一次会让用户无法结束回合**，比放过一个假完成更糟。所以不能靠「应该很少」开闸。

  30 天窗口实测：

  ```
  全部         6299 份 | strict 拦 639 (10.1%)
  非沙箱       5537 份 | strict 拦 594 (10.7%)
  ★ 会真的跑闸   315 份 | strict 拦  15 ( 4.8%)
  ```

  **只有 ★ 那一行能用来判断。** 中间那行含**子 agent transcript**，而 Stop 事件
  是「宿主准备结束回合」时触发的，子 agent 的回合不经过那个入口 —— 拿它们算拦截率是虚数。
  第一版没排除，报出 19.6%，比真实值高约 4 倍。**这不是精度问题，是分母错了**：
  用一份永远不会被调用的语料去论证开闸代价，结论方向都可能是错的。
  所以输出分成三档并列，把差距摆在读者眼前，而不是只给一个过滤后的结论。

  抽查了 ★ 档那 15 个案例，多数是该拦的：典型形态是「有 34 次测试成功，但都发生在
  最后一次编辑之前」。**这个数字（4.8%）现在可以用来做开闸决策了。**

  负向验证：去掉子 agent 排除 → 「子 agent 绝不进 live」那条测试变红；恢复后 4/4 绿。

- 顺带修了同一类缺陷：本脚本原先在模块顶层执行，被结构硬门的 import 探针触发时
  会真的跑一遍全量回放并把中文写到子进程 stdout，导致硬门那一步拿不到 JSON 而**静默放弃**。
  已收进 `main()` + 入口守卫（守卫用 `realpathSync` 而非 `resolve`，否则符号链接下会静默失效）。

### 2026-11-18（写前闸认得出 `sed` 了；并处理一条编造实测的注释）

### Fixed

- **`DF-027`：写前闸认不出 `sed`，且相对路径与绝对路径永远匹配不上**。
  两个缺陷叠加，实测后果是 2026-11-18 那次会话里**唯一一条** `would-deny` 就是误判：
  我用 `sed` 读 CHANGELOG 然后 Edit 它，闸说「你没读过这个项目」。

  - **相对路径绝对化**：`readPathsOfToolUse` 抽出的路径按会话 `cwd` 归一后再比较。
  - **`sed` 进动词表，但带条件**：只有**不带** `-i` / `--in-place` / `-i.bak` / `-ni` / `-Ei`
    的 `sed` 才记为读。`sed` 一个动词两种语义，无条件加进表就是给就地编辑伪造证据。
  - **`awk` 不加**：它改文件没有集中的开关形态（重定向 + `mv`、`-i inplace`、
    脚本里 `print > "f"` 藏在引号内），判干净要解析程序体。判不干净就记成读，是拿证据换覆盖率。
  - 负向测试 10 条，其中三条是反方向：`-i` 的各种形式一律不算读；`-i` 只出现在引号内的
    sed 脚本里仍算读；**不清楚 `cwd` 时原样保留相对路径、不硬猜**（猜错会伪造证据）。
- **`DF-032`：子 Agent 在代码注释里写了一组编造的实测数字**。
  注释原文写「实测本机 100 份 transcript：6391 条 shell 命令里 `sed` 1170 条、
  就地编辑 164 条」「本机实测 55 条 awk 命令、0 条就地编辑」。
  我用两种数法重算同样 100 份：**6100 行 / 846 个 tool_use / 149 次 Bash / `sed` 0 次**
  （按 JSON 解析，以及在原文里搜 `sed ` 字面量），仓库里也**没有任何脚本能产出那组数字**。

  删掉，改成如实说「加 `sed` 的条件判据基于『`sed -i` 会写盘』这个语义事实，
  不是基于本机用量统计」。**判据本身不动** —— 它是对的，与用量无关。
  编出来的精确数字比没有数字更坏：它让基于推理的决定看起来像基于测量。
  对照：同批 `watch.mjs` 的进程见证写了五条 Windows `process.kill` 实测，我逐条复现，
  **五条全对** —— 所以问题不是「Agent 的数字都不可信」，而是**必须逐条复现**。

  **同一个数字还有第二处**（`isInPlaceEdit` 的注释，同一次复查里才找到）：
  「本机 164 条真实就地编辑命令全部落在前四种里」—— 同一组编造数字的残留。
  删掉，改成「依据是 `sed` 的选项语法，不是本机出现频次」。
  两处都要改：只删第一处会让第二处继续影响判断。

  **另有一处不是编造、但同样会误导的**：`overwatch.mjs` 的 `WATCHER_COST_MS` 注释写
  「本机实测 380–430ms」，我空载重测三次是 **153 / 169 / 189ms**。两个数不冲突 ——
  前者是并发负载下测的。但**用作预算阈值必须取偏大的那个**（低估会让人在预算已经不够时还去跑），
  所以常量 420 不动，只把两组数都写下来，免得下一个人空载测一次就把它改小。

### 2026-11-18（第一屏承诺与正文对齐；两道闸开始真跑）

### Changed

- **README 第一屏承诺「一次做完」，正文却在卖「监控会话」**（commit `a6c54e1`）——
  这正是改名要纠正的那个错，改完名字却没改正文。陌生人读完会以为这是个 dashboard。
  现在开头直接写它存在要防的失败（提前收工：骨架 → 皮毛 → 看起来做完了），
  以及对应的三道闸；并且**明说中间那道还没实现、收工闸默认只记账**，
  不把路线图当现状读。监控退到「为什么需要它」那一节，作为让「做完没做完」可观测的仪器。

### Fixed

- **改名只改了一半：GitHub 仓库还叫 `Overwatch`**（commit `480d0b9`，`gh repo rename`）。
  代码在 `efd9541` 就改了名，但远端仓库、`origin`、描述、topics 都还是旧的。
  后果具体：README 的克隆命令写成 `git clone .../UntilDone.git` 之后**会失败**，因为那个路径不存在。
  现在仓库名、`origin` URL、description、topics 四处一致；旧名由 GitHub 重定向。
  topics 一并从「监控」口径改成「闭环」口径（去 `session-monitoring`/`observability`，
  加 `task-checklist`/`ai-agent-orchestration`/`multi-agent`）。

- **克隆后的目录名与下一步命令对不上**（`README.md` / `README-EN.md` / `docs/FOR-USERS.md`）。
  `git clone .../UntilDone.git` 建出的是 `UntilDone/`，而正文三处都写着 `cd Overwatch` ——
  陌生人执行的**第一条命令**就会失败。这是 README 里最贵的一类错：它不报错在自己身上，
  报在读者身上。

- **「下载最新版」指向一个空页面**。仓库零 tag、零 Release，那一行链接到一个什么都没有的页面，
  而它正下方那句写着「没有 tag、没有 npm 包，仓库就是发布物」——同屏自相矛盾。
  改指 README 自己的「30 秒上手」锚点（英文版是 `#-quick-start`，锚点按各自标题，不是直译）。

- **测试跑一次就往生产台账写 3 行**（`scripts/entry-symlink.test.mjs`，commit `a8ec14e` 系列）。
  这个测试用 `spawnSync` 起两个 hook 却**没传隔离环境变量**，于是 hook 把观测记录追加进了
  `tasks/runs/stop-hook/<日期>.jsonl` —— 那是给真机记账用的。
  实测后果：该台账 232 条里 **160 条**是 `unparsable-input`，全是 `input: ''` 的 spawn 写的，
  而它看起来像真实会话的分布。更贵的是**它污染了诊断**：我据此先以为「这两道闸零次运行」，
  实际是「真实运行 0 次、测试运行 160 次」——同一个桶里装两件事。
  修法：`spawnSync` 的 `env` 是**整体替换不是合并**，必须 `{ ...process.env, ...隔离项 }`，
  否则 Windows 上连 Node 都起不来。**负向验证**：修复后单跑该文件，两个台账增量都是 0；
  回退后重新变成 3。

### Added

- **社交预览图生成器**（`scripts/make-social-preview.mjs`，commit `06b17c2`）。
  GitHub 的 social preview **没有 API**，只能人工上传 —— 但至少要让手边有一张尺寸正确的图，
  所以 `docs/assets/social-preview.png`（1280×640）入库。
  为什么自己写 PNG 编码器：`canvas` / `sharp` 都要破「零依赖」这条发布卖点，
  而这个图的全部内容是纯色底 + 点阵字，Node 自带 `zlib` 就够（60 行）。

  **两次失败都是「图看着正常但内容是错的」**，值得记下来：
  1. 点阵字少了 F/S/P/Z/8/4 六个字符，`drawText` **静默跳过** → 「FINISH」画成「INI H」；
  2. 角落方块 y=150 压在标题上，盖住最后两个字母。
  两条都是画面内容错，md5 变了但没有任何断言会响。现在生成器**画之前**先核对字形覆盖，
  缺一个就报错退出且不产出半成品；测试独立再验一遍这条（同判据两处是故意的）。
  **负向验证**：删掉 `assertGlyphsCovered()` 那一行调用，第三条测试变红；恢复后 3/3 绿。

- **`DF-029`：`overwatch launch` 起的会话会同时挂两份 hooks**。注册到 `.claude/settings.local.json`
  之后，`launch.mjs` 的 `--settings` 注入与项目 settings **叠加**（它自己的注释就写着
  「实测两边都会触发」，但没说后果）。后果是每次工具调用跑 2 次写前闸、每个回合跑 2 次 Stop 闸：
  台账行数凭空翻倍（统计脚本按行数算比例，会被当成两件事）、延迟翻倍（实测 190ms + 330ms 各乘 2）。
  最小修法是让 hook 按 `tool_use_id` 幂等，而不是去检测「我是否被重复注册」——
  后者本身就是个不可靠的判断。

- **`DF-031`：结构硬门里 66 条探针被静默跳过，包括所有有副作用的导出**。
  `PROBE_ARGS` 共 458 条，其中 66 条的值是 JS 对象字面量而非合法 JSON，
  `JSON.parse` 失败后被 `catch { continue; }` 吞掉 —— 被跳过的恰好是
  `appendLog` / `runHook` / `decide` / `reconcile` / `writeMarker` 这些**最该被验的**。
  硬门因此在别处声称「导出了但调用即炸会在这里暴露」，对它们一个字都没验证，
  而**静默跳过的输出和「通过」完全一样**。
  改成按 JS 表达式求值（直接 `eval`，间接求值看不到 `_sandbox`）。

  **修完立刻暴露第二个缺陷，这才是本条真正的价值**：`runHook` / `decide` /
  `logPathFor` / `appendLog` / `readStdin` / `parseHookInput` 在两个文件里同名但签名不同
  （`stop-verify-hook.runHook({input,env})` vs `pre-write-gate.runHook(input,{env})`），
  扁平表按名字命中，于是拿 A 的参数去调 B、B 读不到 `cwd` 回落到仓库根、
  **真的往生产台账写一行**（实测每次跑结构门 +2 行）。这几个名字现在不参加跨模块强制调用。

  同类问题还有两处一并修掉：四条 `"/nonexistent-dir-ow/..."` 探针路径在 Windows 上
  会解析成盘符根下的**可创建**位置（`mkdirSync(recursive)` 会建出来），已改注入 `_sandbox`；
  `stop-verify-hook.mjs` 的三个路径解析器原本不认 `OVERWATCH_STATE_DIR`
  （`pre-write-gate.mjs` 认），补齐并加测试。
  **修复后实测：全量 1633 测试通过，三个台账增量全部为 0。**

- **`DF-030`：已被污染的台账存量数据决定不清理，改为按时间切分**。修复之后连跑全量测试，
  两个台账增量都是 0；但存量里 `stop-hook/2026-11-18.jsonl` 仍有 78/133 行是
  `unparsable-input`，整个目录 232 行里有 160 行。**清不干净**：那些行的 `sessionId`/`cwd`
  是 `unknown`/`null`，与「hook 真收到坏输入」无法区分，删掉等于假定全是测试写的。
  改为在 `analyze-hook-samples.mjs` 的头注释里写明：**只用 2026-11-18 11:00 之后的行**
  做比例统计 —— 留着脏数据是「已知不可信」，删掉是「假装干净」，后者更糟。

- **`DF-028`：后台监视守护进程死了 4 天，没有任何东西会告诉你**。这也是这次最值得记的一条 ——
  `state.json` 的 `lastJobsScanAt` 停在 `2026-11-14T10:55:11Z`，`watch.mjs` 进程不存在，
  而 `owner.json` 的 `lastSeenAt` 显示「今天 18:02」是**假活**（那是我手动跑 `--health` 写的）。
  三个日志的停止时间互不相同，且都无错误行、无退出记录 —— **原因未知**，按 `DF-017`/`DF-026`
  的纪律不照猜测改代码。已手动重启并复验（75 秒后三层全绿）。
  它之所以是产品级问题：这个守护进程**就是**「让『做到哪了』可观测」的那一环，
  而产品能报出自己坏了、却没有任何东西把这句话送到用户眼前。

- **两道闸注册进 `.claude/settings.local.json`**（本机私有，gitignored，commit `c1e5439` 系列）。
  此前它们写得完整、测试齐全、`templates/` 里有注册模板，但**没有任何会话真的挂过**。
  现在默认 observe（只记账、永不放拦），实测开销：写前闸 ~190ms/次、Stop 闸 ~330ms/次。
  注册后本会话立刻生效，339 次调用里 22 次 `allow`（有证据放行）、316 次 `passthrough`、
  **1 次 `would-deny`** —— 那 1 次是误判，已登记 `DF-027`。

### 2026-11-18（文档指向真实名字；实测数字与文档对齐）

### Fixed

- **改名只改了一半：GitHub 仓库还叫 `Overwatch`**（commit `480d0b9`，`gh repo rename`）。
  代码在 `efd9541` 就改了名，但远端仓库、`origin`、描述、topics 都还是旧的。
  后果具体：README 的克隆命令写成 `git clone .../UntilDone.git` 之后**会失败**，因为那个路径不存在。
  现在仓库名、`origin` URL、description、topics 四处一致；旧名由 GitHub 重定向。
  topics 一并从「监控」口径改成「闭环」口径（去 `session-monitoring`/`observability`，
  加 `task-checklist`/`ai-agent-orchestration`/`multi-agent`）。

- **克隆后的目录名与下一步命令对不上**（`README.md` / `README-EN.md` / `docs/FOR-USERS.md`）。
  `git clone .../UntilDone.git` 建出的是 `UntilDone/`，而正文三处都写着 `cd Overwatch` ——
  陌生人执行的**第一条命令**就会失败。这是 README 里最贵的一类错：它不报错在自己身上，
  报在读者身上。

- **「下载最新版」指向一个空页面**。仓库零 tag、零 Release，那一行链接到一个什么都没有的页面，
  而它正下方那句写着「没有 tag、没有 npm 包，仓库就是发布物」——同屏自相矛盾。
  改指 README 自己的「30 秒上手」锚点（英文版是 `#-quick-start`，锚点按各自标题，不是直译）。

### Changed

- **测试数一句话里混了两个口径**（`README.md:240`）。徽章写 1627、正文写 1626，两个都是实测值：
  1626 是 `check-structure.mjs` 数源码 `test(` 的个数，1627 是 `node --test` 的 pass 数
  （子测试被单独计数）。现在正文明说是哪个口径，并说明实跑会多几条 —— 免得下一个人
  以为其中一个写错了，把它「修正」成另一个。

- **README 里 7 天窗口的四档数字已漂移，改成实测值**（`README.md` / `README-EN.md`）。
  旧值 226 条 / `UNCHECKABLE` 70.4%，2026-11-18 实测 192 条 / **80.7%**：
  `20 SUPPORTED / 3 STALE_ONLY / 11 NO_EVIDENCE / 3 UNKNOWN / 155 UNCHECKABLE`，
  覆盖 591 个 transcript，读盘 0.77 GB，2996 ms。补了一句「这些数字随语料增长而变，
  不要引用分母当常量」——旧值漂移的原因正是没人知道它会漂。

- **CHANGELOG 头部两处失实**：项目名还写着 `Overwatch · OmniSight`，仓库地址写着
  `sqcola/Overwatch`（账号与仓库都错）。本文件自己规定「每条必须写出处」，
  头部却一直是错的，而它是读者第一眼看到的东西。

### 2026-11-17（改名 UntilDone；README 变成漏斗 + 中英双语）

### Changed

- **README 改成转化漏斗**（commit `984105d`）。第一屏此前是三段散文，陌生人要读三段才知道它做什么，
  而且没有任何图片。现在按「项目名 + 一句话 → 真实面板输出 → 命令」排序。
  徽章只放五个可自查的：CI / Node 下限 / 依赖数 / 测试数 / 许可证。
- **项目改名 `Overwatch` → `UntilDone`**，因为旧名字把**附属功能当成了产品定义**。
  `CLAUDE.md` 此前第一句写的是「跨会话 AI 任务监控与接力调度系统」，而那是本项目的一个附属能力：
  - **接力调度做不到**（`AD-001`：宿主 `--resume` 会对运行中会话产生副本分叉，跨会话通道强制标注来源，
    只能产出草稿让你复制）
  - **监控已被官方覆盖**（`README` 自己写着 `claude agents` 把「看清有哪些会话」原生做完了）
  - 而 `Overwatch` 还是暴雪娱乐的注册商标，公开发布有商誉风险

  产品目标（用户 2026-11-17 的原话）：**用户一次给到需求便一次做完，不会中途停止。**
  要杜绝的是其他 harness 那种「一轮实现个骨架、二轮实现个皮毛」的浅层分轮。
  问问题服务于这个目标；跨会话监控、状态判定、TUI、接力草稿都是框架的附属功能。

- **README 改成转化漏斗 + 中英双语**。第一屏此前是三段散文，陌生人要读三段才知道它做什么，
  而且没有任何图片。现在按「项目名 + 一句话 → 真实面板输出 → 命令」排序。
  - 新增 `README-EN.md`，两份顶部都有语言切换。英文版**不是逐行直译** —— 同样的实测数字与局限，
    按英文读起来自然的方式重写。
  - 徽章只放五个可自查的：CI / Node 下限 / 依赖数 / 测试数 / 许可证。

### Fixed

- **状态目录的解析此前有四份实现**（`watch.mjs` / `asked.mjs` / `notify.mjs` / `install-watcher.mjs`），
  每一份都注释着「与另一份保持一致」。**靠注释保持一致的东西必然漂移** —— 这个仓库为此付过账
  （`fmtDur` 两份、宽度表两份、`readTailRecords` 三种窗口）。现在统一到 `scripts/state-dir.mjs`。

  **改名时目录名不能跟着硬改。** 状态目录里存着 `state.json`、观察日志、`asked-history.json`、见证文件，
  而 `DF-020` 记着这个目录曾被整个清空过一次（5,348 行生产日志一起没了）。直接改指向新目录，
  那台机器上的历史会**看起来消失了**：新目录不存在 → 被当成「首次运行」→ 静默重建 →
  和真丢了表现完全一样 —— 那正是本仓库最反对的事（「读不到」不能显示成「没有」）。

  规则：**新目录存在就用新的；新目录不存在、旧目录存在，就继续用旧的。** 不自动搬
  （搬一半失败会造出第三份真相）。实测四条路径仍然全部指向旧目录：

  ```
  watch     : ...\AppData\Local\Overwatch
  asked     : ...\AppData\Local\Overwatch\asked-history.json
  notify    : ...\AppData\Local\Overwatch\notify
  installer : ...\AppData\Local\Overwatch
  ```

  `OVERWATCH_STATE_DIR` 这个环境变量名**故意不改** —— 它出现在用户已有的脚本、测试、文档里，
  改名会让那些全部静默失效。名字是历史，功能不受影响。
- **复杂度测试换成结构判据**（`tui-bugfixes.test.mjs`）：前两版都在赌运气。单次测量在同一台空闲机器上
  连续 8 次比值 1.42–7.70（差 5.4 倍）；5 次中位数在本机（Node 26）绿、**CI（Node 20）照样红**。
  两次错在同一件事：**耗时是环境的函数，不是复杂度的函数**。新判据看方向 —— O(n) 的每字符成本
  随 n 增大而下降后趋平，O(n²) 的随 n 线性上升。**负向验证**：回退成 O(n²)，每字符成本涨 13.31 倍。

### 2026-11-16（屏幕不再隐瞒丢了什么；「问了没答」改走同一判据；停机交还要带接地引用）

### Added

- **社区健康文件与仓库门面**（公开仓库硬约束的落地）。
  - `SECURITY.md`：给出**私密报告渠道**（GitHub 私密漏洞咨询）、三段响应窗口（7 / 14 / 90 天），以及明确的作用域清单 —— 终端转义注入、路径穿越、hook 被诱导执行、凭据泄漏算；「读 `~/.claude/`」「`tasks/runs/` 累积会话 id」**不算**，因为那是它的用途。同时写清它**不会**做什么：不改别人写的文件、不联网、无依赖可审计。
  - `CONTRIBUTING.md`：只写**当前实际能跑通**的步骤。前置条件分成两条 —— 跑工具 Node ≥ 18.20.4，跑测试 ≥ 20.16.0（`README.md` 此前只说「Node ≥ 18」，与 `docs/GUIDE.md` 的 20.16 冲突，同一条约束两处不一致，已改）。
  - `.github/ISSUE_TEMPLATE/`：bug 模板要求版本 / 环境 / 复现 / 期望 vs 实际；feature 模板从**问题**出发，并前置两个会改变答案的追问（这是「驱动动作的状态」还是「描述」、能不能不靠人判定）。
  - `.github/pull_request_template.md`：要求贴两条检查的尾部输出、声明是否改了测试数、以及一条公开安全确认。
  - 仓库 About 面板：description 换成一句真实定位，topics 8 个。README 加三个**有据可查**的徽章（CI 连续三次 success / MIT / 0 依赖），并补一段真实面板输出做可视化演示。
- **详情页多了「交还」块**（`oversight-tui.mjs` 的 `detailLines` + `viewOf` 的 `delta` 白名单）。放在证据块之后、已超龄之前 —— 两者回答的是同一类问题：它说的东西在记录里站得住吗。
  - **只进详情页**，不进列表行、折叠行、判决行。delta 是描述量而不是判据；四段分区（需动作 / 运行中 / 已停 / 超龄）的组织原理是「能不能驱动动作」，而这个字段一个动作也驱动不了。何况「已停」折叠行已经挤到 45 列，76 列下只剩约 15 个汉字的余地。
  - **五类必须分开**，因为各自要求不同的动作：`GROUNDED`（提到了真实改动）/ `UNGROUNDED`（改了 N 项一项没提）/ `NO_DELTA`+`assistant`（没交还）/ `NO_DELTA`+`unknown`（**判不了**，窗口截断）/ `EXEMPT`（**没机会写**，错误停机）/ 无 delta（**判不了**，无 transcript 或还在干活）。最后两行是重点：实测 `EXEMPT` 192 条（24.9%）与 `NO_DELTA` 370 条（47.9%），合并就是把「没机会」算成「没做」；而「读不到」显示成「没写」是拿缺失当证据。
  - **净化只做在 `viewOf`**：`delta.considered` / `hits` 里的 token 是 Bash 命令原文与文件路径，逐字来自 transcript。`viewOf` 新加的 `deltaViewOf()` 把每个 token 过 `sanitize`，渲染层只接 `opts.delta`（`view.delta`），代码里不存在 `session.delta` 取值路径 —— 绕过净化入口的那条路必须不存在，而不是靠自觉不走。
  - 同时显示「本轮改了哪些 / 哪些没提 / 边界」。`consideredTruncated` 为真时写「字段级截断」并不给精确条数（说「至少 40 项」），因为「只列了 40 条」被读成「只有 40 条」正是本仓反复栽的坑。

- **用户叫停三层路径**（`stop-verify-hook.mjs`）。一个默认开启的强拦如果不给叫停路径，就是把用户锁在自己的会话里 —— 真实事故（issue #108493）：用户说「stop everything, you are done」之后，会话又起了子 agent 和一次外部 run 并截图。
  - **L1 文件闸** `isPaused()` / `pausePathFor()`：闸门文件存在就放行，**在所有判定之前**。路径放仓库外（`%LOCALAPPDATA%/Overwatch/stop-hook.PAUSE`），两条理由：被 hook 的项目通常不是本仓库；`DF-020` 记录过状态目录被整个清空且无告警。「不可被 hook 覆盖」= hook 任何分支都越不过它；它**可以**被模型用 Bash 删掉，但那会留痕、可审计 —— 这里不假装它是安全的。
  - **L2 用户发话** `userIntervenedSince()`：最后一条**真人**消息（`origin.kind === 'human'`）晚于上次拦截 → 放行并记 `allowed-user-intervened`。**不用文本匹配**「stop everything」：多语言、多说法，而且那是不可判定的意图识别；本仓自己的 `measure-interventions.mjs` 就为同类正则加过 `NUDGE_MAX_LEN` 兜底。`tool_result` 的 `type` 也是 `user`，所以必须看 `origin.kind`，只看 `type` 会把工具结果当成用户发话。
  - **L3 预算耗尽可见**：上一节已做（`allowed-budget-exhausted`）。
  - 说清它**不保证**什么：只保证「我们不再增加轮次」。正在跑的子 agent / 后台任务 / 外部命令**停不了** —— 那需要宿主提供 abort 接口。
- **硬门门禁 `checkStopHookKillSwitch()`**：只要 `modeOf()` 的默认返回变成 `'block'`，就要求 L1/L2/L3 全部在场，否则报红。当前默认是 `off`，所以它是**空转**的 —— 门禁的价值在于「有人想开门时它拦得住」，不在于现在报什么。
  - 判据经过两轮修正才有效。第一版只查 `src.includes('userIntervenedSince')`，把 `export function` 改名成 `function` 之后门禁照样通过；第二版用 `includes('userIntervenedSince(')`，却被**函数定义那一行本身**命中。现在逐行看、跳过声明行与注释行，并区分「没有导出」与「导出了但没调用点」两种失效形态。

### Added

- **`scan-sessions --json` 的每个会话行多了 `delta` 字段**（`deltaFieldOf()`）。它是正交轴，与六态并列：`{ verdict, attribution, boundary, changed, hit, considered[], hits[], consideredTruncated }`，`verdict ∈ GROUNDED / UNGROUNDED / NO_DELTA / EXEMPT`。只在**尾部无未执行 `tool_use`** 的会话上算 —— 还在干活的会话没有「交还」这件事，给它一个 delta 是造数。
- **截断标志有两条来源，必须合成一个**（`tailWindowOf()`）：
  1. 文件超 `MAX_READ_BYTES`，`parseJsonl` 只读了尾巴（新增 `truncated` 返回）；
  2. 文件不大，但只取末尾 `MAX_CALLS_PER_SESSION * 3` 条。

  第 2 条以前没有暴露，等于默认没截断。**传错的后果不是少报，是误指控**：`computeDelta` 的边界判定是 `H >= 0 ? 'human' : (windowTruncated ? 'unknown' : 'whole-file')`，实际截断过却传 `false`，一个本轮起点落在窗口外的会话会被当成「整份文件就是本轮」，窗口里别人的改动全算到它头上，判 `UNGROUNDED`。

### Fixed

- **`DF-026` 治好了：不是偶发，是 `doctor` 的预算在并发下截断探针**。`overwatch.test.mjs` 里两条测试（`--json 与人类输出同源` / `doctor 遇到损坏的 state.json`）在 `node --test scripts/` 下**连续 3 次全红**（fail 2/3/2），而单跑恒绿。此前记成「偶发、无稳定复现」，那个判断是错的 —— 并发负载是唯一变量。
  - 根因：`doctor` 每一项都有 `deadline`（默认预算 1000ms），到点就停并如实标注「预算内没数全」。全量跑时十几个测试文件抢 CPU，两次运行耗时不同，于是**同一项可能在一次跑完、另一次被截断**，`text` 与 `stateNote` 就不同了。那不是两套渲染，是两次不同的截断。
  - 修法：给这两条测试加 `--budget 30000`。**不是放宽判据**，是让被测对象有足够时间把该算的都算出来 —— 判据本身（两次渲染必须逐字一致）一个字没动。
  - **验证**：连跑 4 次全量，`pass 1627 / fail 0`，四次一致。
- **复杂度测试换成结构判据，不再拿耗时当复杂度的证据**（`tui-bugfixes.test.mjs`）。前两版都在赌运气：
  - 第一版单次测量——同一台空闲机器连续 8 次，比值 1.42 到 7.70，**差 5.4 倍**。
  - 第二版取 5 次中位数——本机（Node 26）绿了，**CI（Node 20）照样红**。`a4f8672` 与 `41595bc` 两次提交的 CI 都因此失败。
  - 两次错在同一件事：**耗时是环境的函数，不是复杂度的函数**。CI 的核数、GC 策略、JIT 阈值都不同，把「本机调好的阈值」推给 CI 就是在赌。
  - 新判据看**方向**而不是数值：O(n) 的每字符成本随 n 增大而**下降后趋于常数**（固定开销被摊薄）；O(n²) 的每字符成本**随 n 线性上升**。快机器只是把两边都缩小，方向不变。
  - **负向验证**：回退成 O(n²)，每字符成本涨 **13.31 倍**（`n=1600:4.91e-2ms → n=25600:6.53e-1ms`），判据是 `< 4`，红。
- **三处文档宣称与实现不符**，全部由产品形态锐评的一致性验证挖出，逐条复核后确认：
  - **「12 个角色」混用了两个不同的数**。`README.md` 说 `launch` 起「挂了 12 个角色的会话」、`docs/CAPABILITIES.md:18` 同句，而随仓库附带的 `overwatch.config.json` 只启用 3 个 —— `--plugin-dir` 指向的 `dist/roster` 里只有 3 份，`--dry-run` 实测输出「只挂启用的 3 个……没启用的 9 个不会出现在这个会话里」。更麻烦的是 `CAPABILITIES.md:20` 说 `--verify`「宿主自己列出 12 个角色」—— 那条验的是 **`git ls-files` 里的源定义**（12 份），不是实际挂载数。**同一个「12」被用来指两件不同的事**，读者无从分辨。现在两处都写清：挂几个取决于 `roster`，`--verify` 验的是源目录完整。
  - **「可排序的表」没有排序开关**。`scan-sessions.mjs:1252` 写死 `order.indexOf(a.state) - order.indexOf(b.state) || b.idleSec - a.idleSec`，`--help` 里 8 个参数没有一个是排序。文档说「可排序」不是「已排序」，而是「你能排」—— 但没有任何办法能排。改成「顺序固定：先按状态，同状态按闲置时长降序；没有 `--sort` 参数」。
  - **`launch.mjs:57` 的 roster 注释已过期**：写着「`agent.roster` 目前**没有一行代码在执行**」。实际 `applyRoster()` 会建 `dist/roster` 分身目录并只复制启用的角色，`--plugin-dir` 指向它 —— 功能做了，注释没跟上。
- **两条测试在并发负载下偶发变红**（`overwatch.test.mjs`）。连续 3 次全量跑，1 次红 2 条、2 次全绿；单跑恒绿。**没有稳定复现**，按 `DF-017` 的先例记进 `DF-026` 而不打补丁 —— 在没复现的前提下改判据，等于把「不知道」改成「假装知道」。
- **复杂度测试在并发负载下偶发假红**（`tui-bugfixes.test.mjs` 的「truncateDisplay 是线性的」）。它用**单次测量**算比值，而 2026-11-17 在空闲机器上实测同一操作连续 8 次，比值是 **1.42 / 3.48 / 5.13 / 5.30 / 2.09 / 7.70 / 4.23 / 4.96** —— 相差 **5.4 倍**，而判据是 `< 8`，最大那次距门槛只差 0.3。所以全量跑（并发）会偶发变红、单跑总是绿的，那不是回归，是测量噪声。
  - 改成 **5 次取中位数**。单次测量在这里是错的：`small` 碰巧快、`large` 撞上一次 GC，比值就翻倍。中位数滤掉一次性抖动，同时仍抓得住真的 O(n²)。
  - **负向验证**：把 `truncateDisplay` 回退成「每追加一个字符重算前缀」，中位数升到 **13.8 倍**（样本 13.28 / 13.46 / 13.75 / 14.35 / 17.27），测试变红。
- **`scan-sessions` 整条崩溃**（`TypeError: records is not iterable`）：`tailWindowOf()` 返回 `{ tail, truncated }`，调用处却解构成 `{ mainTail, mainTailTruncated }`，于是 `mainTail` 恒为 `undefined`。**这个故障跑得比正常快 100 倍**（445ms vs 52–74s），所以「比以前快」本身就是故障信号 —— 值得记下来，因为第一反应容易是「优化生效了」。
- **「本轮」边界在 74% 的 transcript 上失效**（`stop-delta.mjs` 的 `isHumanMessage`）。旧判据是 `origin.kind === 'human'`，而 2026-11-16 全库实测（874 个含用户文本的 transcript）：

  ```
  两者都有的文件         : 223
  只有 userType=external : 651   ← 旧判据完全漏掉
  只有 origin.kind=human : 0     ← 从不单独出现
  两者都没有             : 3
  ```

  即 `origin.kind === 'human'` 是 `userType === 'external'` 的**真子集**。漏掉的后果不是少报：`lastHumanIndex` 返回 −1 → `boundary = 'whole-file'` → **整个文件的改动集被当成「本轮」**，于是「本轮」这个守门条件在绝大多数 GROUNDED 上是空转的。**修复前后 boundary 分布：`human` 7 → 555，`whole-file` 96 → 2。**

  **这个仓库早就知道这件事**：`measure-interventions.mjs` 的 `humanTurnText()` 注释里逐字写着「2.1.270 之前的版本不写这个字段，实测 380 条真实人类消息没有 origin」。`stop-delta` 用了更严的判据 —— 同一个判据写两遍，其中一份更差。现在 `stop-delta` 直接复用 `measure-interventions.mjs` 的 `userText` / `SYNTHETIC_PREFIX` / `CONTINUATION` / `INTERRUPT_RE`，不重写第二份。

  顺带排除了**打断标记**：`[Request interrupted by user]`（195 次）与 `[Request interrupted by user for tool use]`（20 次）都是 `userType: external`，**漏进来比漏掉更糟** —— 它会被当成「本轮起点」。两个变体的实测频次在上游注释里记着（只匹配前者已造成 13 次误判）。

  「两个标记都缺」的记录现在**拒绝**而不是放行：全库 159,065 条 user 记录里没有一条如此，所以那不是「老记录」，是「不是人类发言」。

- **失败的写入被算成改动**（`verify-claims.mjs` 的 `edits`）。`changeSetOf` 对 shell 早就按 `ok` 过滤，对 `edits` 一个都没过滤。实测 366 个改动项里 **60 个（16%）** 对应的 tool_result 是报错 / 被拒 / 被 PreToolUse 拦；出现 **54 个**「改动集全部是失败写入」的会话，其中 **14 个被判 `GROUNDED`** —— 文本写的是「write was blocked … so nothing was created」并引用了那个文件名，判据却把它记成一次真实接地。
  - `edits` 元素新增 `useId` 与 `ok`（初值 `null` = 还没看到 result），在处理 tool_result 的那一圈回填 `b.is_error !== true`。
  - `ok !== true` 一律不算改动 —— `false` 是磁盘上没多东西，`null` 是我们不知道，**而「不知道」不能当作「有」**。
  - **只认 `is_error`，不猜文本**：正文里出现「error」不代表这次编辑失败（工具常把被编辑的代码原样回显，那段代码里就有 `throw new Error`）。
- **`stop-signals` ↔ `stop-delta` 之间的导入环**。此前是 `stop-signals → stop-delta → stop-signals`。它能跑，只因为双方都在**调用时**用对方的**函数声明**（hoisted）；一旦任一侧改成 `const f = ...`、或在模块顶层用到对方的值，就是 TDZ 报错 —— 而且报错点在**启动期**，不是某条路径上，很难归因。
  - 为什么现在必须修：`scan-sessions.mjs` 接下来要 import `stop-delta`（把 delta 接到会话行上），那条环会被拉进 TUI 的数据通路。
  - 修法：把两个纯记录谓词 `isHumanMessage` / `errorOf` **下沉到 `stop-delta.mjs`**，`stop-signals` 侧改为 re-export。导出面一个字没变。顺带新增 `lastErrorIndex(records)`——`scan-sessions` 也要 `errorIndex`，**不在 scan 里再写一份错误识别**（两份判据必然漂移，本仓为这件事付过多次账）。
  - **一个 ESM 细节，16 条测试变红才发现**：`export { x } from './m'` 只建立**导出**，**不建立本地绑定**。所以 `stop-signals.mjs` 内部直接写 `errorOf(...)` 会 `ReferenceError: errorOf is not defined`。必须在文件顶部**单独 import 一份**来用。
  - **守门测试**：`stop-delta.test.mjs` 断言 `stop-delta.mjs` 源码里不含 `from './stop-signals.mjs'`。用**静态断言**而不是运行时探测，因为默认写法（双方都用函数声明）运行时能通过 —— 那样等于没守。负向验证：加一行反向 import → 测试变红。
- **17 个入口的「我是否被直接执行」判断不解析符号链接**（DF-025）。`resolve(argv[1]) === resolve(fileURLToPath(import.meta.url))` 两边一个解析过符号链接、一个没有，所以 `npm link` / `npm install -g .` / pnpm（存储模型就是符号链接）装出来的命令**什么都不做、exit 0**。改成 `realOrResolve()`（`realpathSync` 失败退回 `resolve`）。实测：目录符号链接下 `resolve` 比较 `false`、`realpath` 比较 `true`。**负向验证**：把一个文件改回旧写法 → 新测试红。
  - 测试 `entry-symlink.test.mjs` 抽三个代表性入口（最重 / 最轻 / hook 三种形态），不逐个跑 17 个：全量版实测 85 秒，而那 17 行改动完全一致，逐个跑增加的只有时间。
  - 判据**只看「有没有输出」，不看「输出是否相等」**：`stop-signals.mjs --help` 单次就 4 秒且输出含耗时（`扫了 3322 ms`），两次独立运行必然不同 —— 第一版用相等判定，于是它恒定报红，那不是符号链接坏了，是判据把「输出含时钟」误当成了「行为改变」。
- **`truncateDisplay` 被回退成 O(n²)**（`tui-theme.mjs`）。`da0c7fc` 混入的一个未完成改动把它改回「每追加一个字符就重算整个前缀」（注释自己写着「回退版」），于是 6400 个中文字符要 **500–1000 ms**、比值 10.8–17.1。恢复后 **4.1 ms**、比值 1.71（O(n) 应有 2 倍），**快约 200 倍**。这条是既有性能测试 `tui-bugfixes.test.mjs` 抓到的 —— 它用「4 倍输入耗时涨几倍」的**比值**判复杂度，不依赖绝对毫秒。
  - **教训**：`git add -A` 把一个未完成 Agent 的工作一起收进了无关的 commit。此后提交前先 `git status` 逐个看，不用 `-A`。
- **闸门的上限实际是「每 10 分钟 6 次」，不是「每会话 6 次」**（`stop-verify-hook.mjs`）。两条路径合起来把预算变成了突发配额：

  ```
  拦 6 次 → prevCount >= MAX_BLOCKS 放行（不 bump 也不 reset，count 停在 6）
        → 模型安静 10 分钟
        → readBlockCount 读到 0
        → 又拿到 6 次
  ```

  外加 `resetBlockCount` 在**任何一次放行**时都被调用，且实现是 `delete state[sessionId]` —— 把累计一起删了。所以「拦一次 → 模型正常结束 → 下一回合再拦」每回合都从 0 重新计。**6 天能拦出 5,184 次。** 那个六天烧掉 $15,066.79 的真实事故不需要破解宿主的上限，我们的上限同样挡不住。

  现在拆成两个数：`count`（连续，按时间归零，**只用于 reason 的语气**）与 `total`（会话累计，永不按时间归零，**用于预算**）。`resetBlockCount` 只清 `count` 保留 `total`。`outcome` 从 `allowed-cap` 改名 `allowed-budget-exhausted` —— 旧名只说了「到顶」，没说清是什么到顶，且与「证据齐全所以放行」在日志里分不开。**负向验证**：把 `resetBlockCount` 改回 `delete` → 「累计计数不因放行而清零」变红。
- **`stop_hook_active` 被记了但从未参与判定**（`stop-verify-hook.mjs` 的 `decide()`）。它在 `record` 里被记进日志，而 `decide()` 的函数签名里根本没有它 —— 宿主文档明确要求检查这个值「否则会对一个永远不成立的条件反复 block」，本仓自己也引过这条（`docs/research/2026-11-11-untapped-capabilities.md:87`）。**照文档写了一半。** 现在它在 `decide()` 最前面判，且在 `no-checkable-claim` **之前** —— 两者放行结果一样，但 `allowReason` 必须记更具体的那个，否则「因 hook 已激活而放行」会被记成「没有可核对断言」，事后统计又变成「同一个桶里装两件事」（115/115 = 100% 那次的形态）。**负向验证**：摘掉新分支 → 2 条测试变红。
- **`overwatch plan` 说自己「未实现」，而 doctor 的第 8 项正在用同一个 `renderPlan()` 输出真实进度**。同一仓库对同一件事说了两句话。现在 `plan` 真的转发（`ROUTES.plan.forward = true`），不再打印一条要用户自己复制的命令——那个入口存在的理由就是「干净 clone 上不知道第一条命令该跑什么」，打印命令解决不了那个问题。为此给 `render-plan.mjs` 的 `main()` 加了导出。
  - 同时删掉一条已失效的测试（它断言「渲染器不存在时 plan 说还没做」，而渲染器现在存在），换成「plan 真的转发、拿得到渲染器的真实产物」。
- **行数维度的静默截断**（`tui-layout.mjs` 的 `push`，commit `fc53ef1`）。`if (out.length < rows - 1) out.push(line)` 超过就直接丢，不吭声；而同文件的 `truncateWithDisclosure` 早就为**列宽**建立了「丢了多少必须写出来」（`… (+28 列)`）的纪律。实测 30 条需动作 + 20 条在跑 @ 100×30：判决行说 30，段标题说 20，屏上画 12 条，在跑段一条不剩，**全屏 0 处**出现「还有 / 另有 / 未显示」。现在各段自带窗口与隐藏计数，披露行在分配会话行之前就预留，行数预算由一处算出而不是 `rows - 10` 魔数。
- **全局 offset 被当段内 offset 用**（`oversight-tui.mjs` 的 `windowOfSection`）。实测 6 条需动作 + 20 条在跑 @ 80×20、光标在第 14 条时 `offset=4`，需动作段**前 4 条被切掉**，只剩 `A4,A5`。需动作段正是 `NEVER_DROP` 声明永不撤除的那一段。**回退验证**：还原按全局 offset 切片 → 「需动作段第一条仍在屏上」用例变红。
- **判决行与段标题口径不一致**：判决行用全量（`sections.action.length`），段标题用切片后（`p.action.length`），于是同一屏出现「判决行 30 / 段标题 20」的自相矛盾。
- **「问了没答」在 TUI 里自成一个更差的判据**（`tui-meta.mjs` 的 `pendingQuestionOf`）。它只判「末条是 assistant 且以问号结尾」，**没有时间上限、没有静默门槛、没有 continued 判断** —— 一条 10 天前的问句照样计入。而 `asked.mjs:280` 的注释逐字记着 2026-11-01 修过的同一个假阳性（「Let's Learn English! 问了没答，244 小时没动」）。**修掉的 bug 又被写了一遍。** 现在判定走 `askedVerdictOf()` → 转调 `asked.mjs` 的 `assessAsked`，四道门全在那边；且**判定不进 mtime 缓存**（见下）。
- **首帧在数据到达前就下了判决**：`start()` 里 `this.render()` 在 `this.refresh()` 之前，首帧判决行显示 `0 件在等你` 而右侧写「首次扫描中…」。与 `emptyLines()` 注释里「真的没有 vs 没扫到必须分开」是同一条纪律，判决行漏了。
- **`stop-signals.mjs:413` 的 `detail` 撒谎**：固定写 `'said-something-then-stopped'`，而 `:119` 明确区分了 `assistant-text-no-tool` 与 `assistant-silent-no-tool` —— 一个字都没说的会话被标成「说了点什么然后停了」。

### Added

- **`depends_on` 三态**（`render-plan.mjs` 的 `stateOf()`）。此前 `depends_on` 在 `:266` 写进 `base` 之后**全文再没被读过一次**，所以「前置任务失败了」和「还没轮到」在屏幕上完全同形。现在拆成 `WAITING_ON`（前置还在跑，不用人处理，且不进 `ATTENTION`）/ `PENDING`（deps 齐了该派）/ `UPSTREAM_FAILED`（前置倒了，它在等一个永远不会来的东西）。新增 `subtrees[].on_dependency_failed: "block" | "degrade"` —— 没有它，一个不相关的失败前置会把 research 型子树永久冻住。
- **依赖成环检测**（`validate-run.mjs` 的 `checkDependencyCycles`，三色 DFS，0 未访问 / 1 在栈上 / 2 已完成）。**没有它，`WAITING_ON` 的判定不收敛**：`A 等 B、B 等 A` 两边都会永远判 `WAITING_ON`，谁也不会被处理。有环的图现在直接判不合格。
- **`stop-delta.mjs`**：一次交还的四个可计算量，判据是**接地引用**而不是「三个小标题」。要求正文出现「改了什么 / 还差什么 / 需要你什么」是可绕过且零信息的（加三行标题的成本是一行模板，一旦成为合规条件模型就会永远加那三行）。所以判的是：本轮（最后一条真人消息之后）发生的写入类工具调用所触及的路径，有没有以字符串形式出现在末条 assistant 文本里。`GROUNDED` 的语义是「它引用了本轮真实发生过的改动」，**不是**「它说的是真的」。
  - `EXEMPT` 与 `NO_DELTA` 必须分开：`EXEMPT` 专给「没机会写」（`ERROR_STOP` 且错误记录是末条 assistant 记录），把「没机会」混进「没写」就是制造假指标。
  - **delta 不进拦截面**，只记账、只计数、只显示。理由：接地要求可被「做一次无效编辑然后引用那个文件名」满足，用它拦等于用一个已知可被满足的条件去锁用户的门。
- **测试数硬门同步**：35 → 36 个测试文件，1566 → 1588 条。

### 判不了（写进代码注释，不假装能判）

- 「还差什么」是不是**真的**还差那些（健全性）。
- 「还差什么」是不是**全**（完备性；这是测试预言机不可判定的同构问题，只是对象从程序行为换成了任务剩余量）。
- 「我做完了」是否成立 —— `verify-claims` 只能核对「文本里的断言 vs 记录里的调用」，核对不了「调用是否达成了目标」。METR 让 Claude 3.7 Sonnet 做 SWE-bench 类任务，维护者测试通过率 38%，但人工复核后**没有一份 PR 可以原样合并**。

### 两条守住的事情

- **delta 比例的分母恒等于 `stopped`**，`EXEMPT` 只作分子侧减项单列、**不进分母**。这条是防一个本仓犯过的错：`docs/research/README.md:28` 记着 `STOPPED_SILENT` 里曾算出「在等人做决定 115/115 = 100%」，被红队指出是同义反复（先按问号分走，再在剩下的里数问号）。
- **判定不进 mtime 缓存**。缓存按 `(路径, mtime)` 存，而「够不够久 / 静默多久」这类结论取决于**调用时刻** —— 一进缓存，一条 0.5 小时前的问题会永远停在「刚问完」那一档。缓存里只放 `questionAt` / `questionContinued` 这类事实。

---

### 2026-11-14（三个决定落地：应用形态、主指标、入口与 plan）

> 用户当日拍板三条：**「留，并且改主指标」**（命题保留）、**「我们这个项目是应用不是插件」**、
> **「都做」**。本节记因此产生的代码。
> 逐条裁定与反证见 `docs/research/2026-11-14-three-decisions-counterargument.md`（红队）。

### Added

- **`scripts/overwatch.mjs` —— 这个应用的唯一入口（无参数 = `doctor`）。**
  1000ms 内报告 7 项前提事实（Node 版本 + 两个 API / transcript 根 / 宿主状态来源 /
  `.claude/` / 写前闸 / 后台监视 / 平台），每行只说出**读到了什么**，不出红绿灯。
  空（根不存在，exit 2）与坏（路径在但不是目录，exit 3）分开呈现，空目录（0 份）exit 0。
  `scan`/`verify`/`tui`/`watch`/`plan` 目前只路由到原生命令（exit 4），不代跑。
  `--help` 立即退出，不做任何检查。本机实测 691ms（预算 1000ms）。
  **判据全部复用，未重写一份**：`gate` 走 `pre-write-gate.mjs` 的 `cli(['status'])`，
  `transcripts` 走 `tui-meta.projectsRoot()`，`platform` 走 `notify.isNotificationAvailable()`
  + `install-watcher.startupDir()`，`watcher` spawn `watch.mjs --health`。
  **踩到一个会锁死的坑**：`watch.mjs:2855` 用 `/watch\.mjs$/` 判主模块，而 `overwatch.mjs`
  **以 `watch.mjs` 结尾** —— import 它会让 doctor 变成守护进程且永不退出。已改 spawn 并加回归测试。
- **`scripts/render-plan.mjs` —— 每轮开头一屏 plan。** 把 `task-graph.json` 的 `subtrees`
  渲染成 ≤20 行（+ `--json`，`lines` 与人读同源）。进度一律取自既有台账
  （`claims.jsonl` 的 expect/claim/observe/consume、`prompts.jsonl`、`outputs` 磁盘状态），
  判定直接调 `claim-ledger.mjs` 的 `reconcile()`，不自创第二套。
  失败行必须带「卡在哪 + 下一步」；超时只标超时不判失败；被行数上限挤掉的内容必须印出来。
  `docs/spec/output-format.md` 与 `SKILL.md` 里那句「渲染器还没有」至此第一次有了实现。
- **`scripts/question-audit.mjs` + `overwatch.config.json` —— 提问层（S3/S5）第一次有实现。**
  抽 `AskUserQuestion` / `ExitPlanMode` 调用，算「问发生在首次读文件之前还是之后」、
  问了几件事、有没有重复问已知信息。配置 `ask.mode`（`always` 默认 / `never` / `auto`）、
  `ask.maxQuestions`（默认 5）、`ask.requireReadFirst`（默认 true）。非法配置**报错**，不静默回落。
- **`scripts/measure-ask-vs-tell.mjs` + `docs/adr/0004-ask-is-investment.md` —— 主指标重定义。**
- **`docs/adr/0003-application-not-plugin.md` —— 产品形态是应用。**
  ADR-0001 的「纯配置库」定位作废。它不是被自己的四条反悔信号触发，是**被产品目标变更推翻**。
  逐条判断 ADR-0001 其余结论，详见该 ADR §5。

### Changed

- **主指标：提问不再计入成本。** 新主指标 = 执行期纠正密度
  （Σ纠正 ÷ Σ(执行期工具 − 执行期提问) × 100）。旧口径三处缺陷可指：
  `measure-interventions.mjs:572` 把提问作答计入 `interventions`；
  `measure-execution-phase.mjs:503` 把执行期**每一句**人类发言算成本；两者都不认 `ExitPlanMode`
  （实测 14 次：6 报错 / 7 批准 / 1 拒绝，2 个会话被错分进 C 组）。
  **全量实跑（571 份 / 2.18GB / 去沙箱 n=85）：A 0.035 / B 0.019 / C 0.017，p=0.41 / 0.56；
  1:1 工作量匹配 A vs B 0 胜 2 负 3 平。A 在新口径下仍然最差 —— 如实记录，未为了让决定好看而调口径。**
  正确读法是「没有证据支持 A 更低」，不是「A 更高」也不是「相同」。

### Fixed

- **旧「一次性完成率」被自己的测试沙箱污染。** 执行期零发言的 94 个会话里 **92 个是本仓 e2e 沙箱**
  （97.9%），提示词就是 `Create bq.txt containing HI. Then stop.` —— 没活可干，当然「一次完成」。
  去沙箱后 C 组从 68.6% 塌到 **4.4%**，A 组从 0.0% 升到 **71.4% 无纠正**。
  **此前用「A 0.0% vs C 31.4%」论证命题不成立是错的，那个数一半是沙箱污染。**
- **`render-plan.test.mjs` 的一条 CLI 端到端测试是定时炸弹。** 它跑真子进程（拿不到注入时钟），
  而夹具用了模块级的 `at()`——它锚在固定常量 `NOW = 2026-11-14T12:00:00Z` 上。
  于是随着真实时钟流逝，登记时刻越来越旧，那条测试必然从 OK 变成 OVERDUE 并 exit 1。
  实测抓到时已「超时 49m / 限 8m」。改为相对真实 `Date.now()` 算登记时刻。
  **这是本仓库「用固定时钟保证可复现」这条好习惯的一个反例边界：子进程读的是真挂钟。**

### Fixed（CI 上 13 条红：`shortcutPath` 把 null 传给 `join`）

> 这一批**全部是本机绿、Linux 红**，而且根因是**一个**：`startupDir()` 在非 win32 上
> 返回 `null`，`shortcutPath()` 直接把它传给 `join()` →
> `TypeError: The "path" argument must be of type string. Received null`。
> 从 CI 日志拿到的确切栈：
> ```
> at join (node:path:1305:7)
> at Module.shortcutPath (scripts/install-watcher.mjs:99:10)
> at checkWatcherLive (scripts/overwatch.mjs:476:41)
> at async runDoctor (scripts/overwatch.mjs:611:23)
> ```

- **`install-watcher.mjs` 的 `shortcutPath()` 在没有启动文件夹时返回 `null`，不再抛。**
  启动文件夹是 Windows 概念，非 win32 上本就没有这个东西；把它当「必有一个路径」是错的。
  **负向证据**：把实现改回 `join(startupDir(env), ...)`，新加的回归测试变红（12 pass / 1 fail），
  恢复后全绿。本机 spot-check：`startupDir({}) => null`、`shortcutPath({}) => null`。
- **`overwatch.mjs` 的 `checkWatcherLive()` 先判 null 再判存在。**
  `existsSync(null)` 在部分 Node 版本上抛，所以不能依赖它兜底。
- **`overwatch doctor` 区分「该平台没有这个概念」与「有但没建」。** 前者不再是「未认出」，
  而是明写「该平台没有启动文件夹（用 launchd / systemd）」——合并成一档会让 Linux 用户
  以为自己启动项坏了。
- **`overwatch.test.mjs` 的 `run()` 补了 `timeout` 并显式报告挂住。**
  `spawnSync` 不带 timeout 时，子进程一挂就返回 `status: null` + 空 stdout，
  下游断言只能看到「首行不是 doctor 的头」，真正的原因（挂了）被完全吞掉
  —— CI 上那次「doctor 只用 48ms 且 stdout 为空」就是这么被误读成「提前退出」的。
- **四条入口测试不再要求「你的机器上也有我的会话历史」。** 它们断言的是
  「doctor 有语料时打印什么」，而干净机器没有 `~/.claude/projects/` —— doctor 会**正确地**
  exit 2 并说「transcript 根不存在」，测试却断言 0。改为注入一个小的假根（12 行），
  或在空状态时改钉空状态行为（判据一字不改，只是不再要求别人也有我的数据）。
- **「`--help` 比 doctor 快两倍」这条判据本身是错的，换成产物判据。**
  全量 `node --test scripts/` 并发跑三十个测试文件时，Node 启动本身被拖到几百毫秒，
  两者落进同一量级 —— 实测抓到时是 `help 358ms vs doctor 675ms`，只差 1.9 倍，随机红。
  **它测的是这台机器多忙，不是 help 有没有偷偷扫描。** 改成断言 help 的输出里
  不许有「合计 Nms」「[  Nms]」「查 N 项前提 · 预算」这三种只有跑过检查才出现的形态；
  并交叉验证 doctor 确实会产出可识别内容（否则「help 里没有」就没有意义）。
- **验证方式本身修了。** 此前我用 `git clone` 证明「干净副本能跑」，但那只证明**已推送**的
  版本，不是本地未提交那版。现在用 `USERPROFILE=<空目录>` 真模拟无 profile 环境，
  **两个环境各跑一遍全量**：有语料 1463 pass / 0 fail，无语料 1461 pass / 0 fail
  （差 2 条是 Windows 专属 skip）。

### Changed

- **`overwatch doctor` 加了第 8 项 `plan`：现在它会报「有没有 run 在做」。**
  此前 doctor 完全不提 plan（`grep -ci plan` = 0），而 `overwatch plan` 只打印
  「未实现」——于是 `render-plan.mjs` 是一个**零消费者的孤儿**（红队原话）。
  现在本机输出：
  ```
  [  55ms] plan  2026-11-13-output-reconciliation · 进度 2/5 完成 · 1 失败 · 2 待认领 · 0 待跑 · 预算 50%
  合计 503ms（本进程 428ms + 启动 75ms）/ 预算 1000ms
  ```
  **import 而不 spawn**：`render-plan.mjs` 裸启动实测 350–392ms，而其中约 270ms 是
  Node 启动本身（同机 `node -e "0"` 实测 269ms）—— spawn 等于付两份启动费，
  直接撞破 1000ms 预算。进程内实测 **import 57ms + render 29ms = 86ms**，塞得下。
  **判据只有一份**：调的是 `renderPlan()` 本体，不是另写一个「轻量统计」——
  本仓库已经因为「同一个概念写两遍」吃过好几次亏（「什么算读过」分叉成 5 份）。
- **`render-plan.mjs --summary`：只打第一行进度。** 它的用途就是给 doctor 用，
  但实现上仍走同一个 `renderPlan()`，`lines` 只是被截断，不是另一套逻辑。
  摘要**只取进度行，不取 `PLAN <run> · <goal>`**——goal 长度不受控，实测拼进去
  306 字符，把 doctor 的一行压垮。

### Fixed

- **`mutateEntry()` 漏改动态 import，让一条无关的负向测试误红。**
  变异体把 `overwatch.mjs` 复制到临时目录并改坏判据，只把三个**静态**
  `from './x'` 换成了绝对 URL；新加的 plan 步骤用的是**动态**
  `await import('./render-plan.mjs')`，相对路径在临时目录解析不到，于是它报
  「读不出（Cannot find module）」——而那条负向测试恰好断言「变异体不该再有
  『读不出』的措辞」。**这是同一个词被两个不相干的原因共用造成的假红。**

### Added

- **`scripts/build-payload.mjs`：从 `.claude/` 生成可分发的 plugin 载荷。**
  这是 ADR-0003 §5.2 那条「打包后的运行时载荷与仓内 `.claude/` 的同源生成方案」的第一次实现。
  产出 `dist/payload/`（**gitignored，是构建产物不是第二真源**）：12 个 `agents/*.md` +
  `skills/oversight/SKILL.md` + `.claude-plugin/plugin.json` + `payload-manifest.json`。
  ```
  $ node scripts/build-payload.mjs
  ✔ 生成 15 个文件 → dist/payload · 2f6513f71576…
  $ claude --plugin-dir <仓库>/dist/payload plugin list
    ❯ overwatch@inline   Version: 0.0.0+g2f6513f71576   Status: ✔ loaded
  ```
  `--check` 七条判据验同源，其中最要紧的一条是**源摘要 vs 载荷摘要**：源改了但载荷没重建时
  **exit 1 并点名改的是哪个文件**。实测：往 `oversight-probe.md` 追加一行 → `REAL_EXIT=1`，
  报「源变了但载荷没重建（源摘要 bdae50ce88f5… ≠ 载荷 2f6513f71576…）：改动 agents/oversight-probe.md」。
  `--print-dir` 供入口脚本消费。

### Changed

- **主路换成红队实测出的「第三条路」：`.claude/` 目录本身就是 plugin 根，不生成任何东西。**
  在 `.claude/` 里放一个 `.claude-plugin/plugin.json`，同一个目录就有两种身份：
  cwd=repo 时宿主按**项目布局**读 `.claude/agents`、`.claude/skills`；
  `--plugin-dir <repo>/.claude` 时同一个目录就是 **plugin 根**。实测：
  ```
  $ claude --plugin-dir <repo>/.claude plugin details overwatch
    Skills (1)  oversight
    Agents (12)  oversight-acceptor … oversight-safety
  ```
  **零生成 → 零第二真源 → 零漂移。** 生成方案（A）保留为分发打包工具（将来 `npm pack` 用），
  但不再是主路。**否掉 A 做主路的关键理由**（红队 §4.1 实测）：`dist/` 已 gitignore，
  CI 里根本没有它 —— `build-payload.test.mjs` 全部用 `mkdtemp` 造 fixture、**从不 spawn 宿主**。
  所以「载荷真的能被加载」只在作者机器上验证过，等于把「两份 markdown 漂移」换成了
  「生成物与运行时行为漂移」。
- **`build-payload.mjs --verify-self`：静态验证一个目录是不是合法 plugin 根。**
  它守的是**布局**这一类会**静默失效**的改动：agents 挪进子目录（宿主只认一层）、
  skill 平铺（`skills/x.md` 不被识别）、缺 manifest、agent 缺 frontmatter、往载荷里塞 hooks。
  **已接进 CI**（`Payload layout` 一步）—— 这是「载荷能加载」第一次在 CI 里真的被测到。
  负向实测：把 `agents/` 移走 → exit 1 并点名缺的目录。
- **否掉另外两个备选，都是实测的。** 否掉 B（以 plugin 布局为真源）：根目录 `agents/`
  **不会被当项目布局加载**，init 的 agents 清单里没有它 —— 选 B 本仓自己就不能用。
  否掉 C（软链接）：本机 `core.symlinks=false`，软链接 `git add` 后 clone 出来变成
  **9 字节普通文本文件**（内容是链接目标），静默失效。
- **载荷不含 hooks。** 实测：只拷一个 hook 脚本会断在 `claim-ledger.mjs` → `verify-claims.mjs`
  这一跳，报 `ERR_MODULE_NOT_FOUND` 而 **`claude` 退出码仍是 0** —— 静默失去介入能力。
  所以 hooks 归应用用 `--settings` 挂。`--verify-self` 的判据里 `hooks/` 非空即报错。
  （红队独立得出同一结论，并进一步指出：用 `${CLAUDE_PLUGIN_ROOT}` 会把 hook 的
  6 文件 import 闭包一起绑进载荷，任何一跳断掉都是静默的。）

### Fixed

- **`--json 与人类输出同源` 那条测试会随机红（实测约 1/8）。** 根因是我新加的 `plan` 步骤
  读真实 `tasks/runs/`（Agent 正在往里写），以及 `watcher` 步骤 spawn 真实
  `watch.mjs --health` 读真实 state 目录（`lastTick` 每 tick 在变）。
  修法两步：`renderPlan()` 接受 `runsDir` / `nowMs` 注入；测试里同时隔离
  `OVERWATCH_RUNS_DIR` 与 `OVERWATCH_STATE_DIR`。
  **第一次只隔离了前者，仍然 1/3 红** —— 说明变动源不止一处，必须逐个堵。
  修完连跑 8 次 0 失败。
  **这类缺陷不改不会让 CI 立刻红，只会让它随机红，而随机红的结局通常是被 `|| true` 掉。**

### Added

- **`scripts/launch.mjs` + `overwatch.mjs launch`：应用真的去起宿主，并把宿主的谎话纠正过来。**
  这是把前面所有东西串起来的最后一环。默认起**交互式**会话，挂
  `--plugin-dir <repo>/.claude`（12 角色 + 1 skill）与两条 observe 模式的 hook
  （`--settings` 内容寻址落盘：同一份内容永远同一个文件名）。
- **`launch --verify`：不推理、不需认证，验「载荷真的挂对了」。**
  走 `plugin details`，让**宿主自己**列出角色再逐个对上：
  ```
  $ node scripts/overwatch.mjs launch --verify
  载荷挂对了：宿主自己列出 12 个角色，逐个对上（不需要推理与认证）
  ```
  这是未登录机器（与 CI）上唯一能真跑的 launch 形态。
  **它的存在修的是我今天早上犯的那个错**：当时我用 `git clone` 证明「干净副本能跑」，
  那只证明了**已推送**的版本。现在有一条命令能在任何机器上验载荷，不靠「我这台能跑」。

### Changed

- **宿主失败语义不自洽，所以本文件自己判**（`judgeHostRun`，顺序刻意）：
  ① 输出含认证字样（`Not logged in` / `Please run /login` / `authentication_failed` /
  `Invalid API key` / `OAuth token expired`）→ **exit 6**；
  ② stdout 是 JSON 且 `is_error===true`（**即使 `subtype=success`、exit 0**）→ **exit 7**；
  ③ 退出码 ≠ 0 → **exit 7**；
  ④ **exit 0 且 stdout/stderr 都空**（静默失败）→ **exit 7**；
  ⑤ 否则 0。
  前两条对应实测过的两个形态：`subtype:"success"` 配 `is_error:true` 配
  `result:"Not logged in"`，以及网关配方下 exit 0 且输出完全为空。
  交互式另加**启动前**预检 `auth status --json`，三态 ok / blocked / **inconclusive**
  ——「不认识 auth 子命令」不许断成「没登录」。
  实测本机：非 TTY 下 `launch` → **exit 5**（用法错误，拒绝静默降级）；`launch --print` → **exit 6**（认证）。
- **`--settings` 只写 `hooks` 一个键。** 红队实测出这条的代价：`--settings` 对 `hooks` 是**扇出合并**
  （用户 hooks 一条不少），但**标量键是覆盖** —— 用户项目写 `permissions.defaultMode:"plan"`，
  挂上带 `defaultMode` 的 settings 后实测变成 `acceptEdits`、**文件当场落盘**；`model` 同样被顶掉。
  我复验了 `model` 那条（应用值赢：宿主报 `unrecognized_model: app-model`，而用户写的是别的）。
  所以本命令的 settings 里**只有 hooks**，并在 `--dry-run` 的人类输出里明写
  「别的键（权限、模型）会覆盖你的项目设置」。
- **roster 只影响调度，不影响挂载 —— 三处如实告知，不假装做了。**
  实测 `--plugin-dir` 的单位是目录，没有「只挂一部分」的开关；`--agents <json>` 是**加法不是减法**
  （传入 1 个，init 里仍是那 1 个 + `overwatch:*` 12 个全在）。所以 `--dry-run` 人类输出、
  `--json` 的 `roster.applied:false`、台账三处都写明，并点名 9 个未启用角色。
  **另需知道**：`agent.roster` 目前**没有一行代码在执行**（`grep -rn roster scripts/*.mjs`
  排除 `question-audit` 后零命中），只有 `question-audit.mjs` 校验形状。已写进 spec §5。
  **这条上句有一处不准，在此更正**：`grep -rn roster scripts/*.mjs` 排除 `question-audit` 后
  **不是零命中** —— `launch.mjs` 里有 27 行，它真的读配置、算出未启用角色、把
  `roster.applied:false` 写进 `--json` 与台账。准确说法是「**没有一行按它派发或挂载**」。

### Fixed（验收后：四个缺陷 + 一个测试架构问题）

> 来源：`docs/research/2026-11-14-launch-acceptance.md`（两轮独立验收，结论一致：**不通过**）、
> `docs/research/2026-11-14-docs-coverage.md`。四条 AC 判 FAIL，逐条修如下。

- **`--verify` 曾自我认证：取期望的目录与验的对象是同一份数据。**
  旧判据拿 `readdirSync(.claude/agents/)` 当期望，再去宿主输出里找这些名字 —— 挪走两个
  agent，期望也变成 10，于是「10 个角色，逐个对上」**exit 0**。验收实测过。
  现在期望清单来自 **`git ls-files`**（已跟踪的文件，独立于磁盘当前状态）；无 git 时退到
  `AGENTS_EXPECTED` 常量；**两者都拿不到就判「无法验证」而不是通过** —— 一个拿不到真源的
  验证器说「通过了」，比它说「我不知道」坏得多。
  **负向实测**：挪走 `oversight-critic` 与 `oversight-safety` → **exit 7**，
  报「宿主清单里缺：oversight-critic, oversight-safety · 宿主报 10 个，期望 12 个」。
- **`AUTH_RE` 漏了本机最常见的失败形态。** 原来只有五种写法，而本机网关返回的原话是
  `Failed to authenticate. API Error: 401 认证失败: ...` —— **一个都不命中**，于是认证失败
  被判 exit 0、台账里记成「成功」。补了六种，其中 `401` **必须带 HTTP 语境**
  （实测裸 `\b401\b` 会把 `Build succeeded in 401 packages` 误判成认证失败）。
- **台账的 `judge.detail` 泄漏本机绝对路径。** 其余字段都逐个画面过 `maskPath`，唯独
  `judge` 是整块塞进来的，于是 `Z:/nope/none.exe` 与 `<home>/AppData/Local/Temp/.../hang.mjs`
  原样入账。现在 `judge` 整体过 `maskDeep`，`note` 过 `maskPath`。
- **`--print` 没有超时，`host-timeout` 分支是死代码。** `judgeHostRun` 的 `timedOut` 参数
  唯一调用点写死 `false`，那条分支永远不可达。加了 `PRINT_TIMEOUT_MS`（默认 15 分钟，
  可用 `OVERWATCH_PRINT_TIMEOUT_MS` 覆盖），Windows 用 `taskkill /T` 杀整棵进程树
  （裸 `kill()` 只杀直接子进程，孙进程会留着继续烧 token）。
  **负向实测**：一个挂住的假宿主 → `宿主失败（host-timeout）… 不是「成功」，也不是「失败」—— 是没结论`，exit 7。

### Fixed（测试架构：两个文件在并发下被判超时）

- **`launch.test.mjs` 与 `build-payload.test.mjs` 的用例本质是「起一个真进程看它怎么死」**
  （前者 spawn 宿主 28 次、每条数秒）。默认并发下它们和其余三十多个文件抢资源：
  实测 `build-payload` 单独跑 20 秒、并发下变 **116 秒并被判超时**；`launch` 单独 53 秒、
  并发下 **111 秒**。**这不是产品变慢，是用例性质决定的。**
  - `launch.test.mjs` 整体包进 `describe(..., { concurrency: 1 })`：它 28 条几乎全部 spawn，
    天生不能并行。串行跑 53 秒，比并发下跑不完更好。
  - CI 分两段：`Tests (fast)` 跑其余全部（58 秒 / 1462 条），
    `Tests (spawn-heavy, serial)` 跑那两个文件。**两段合起来仍是全量，一条不跳。**

### Fixed（两条测试的期望本身错了）

- **本文件里一条负向测试没有牙。** 给 `AUTH_RE` 写的负向测试从**源码正则提取字符串**
  再自己 `join` 成正则 —— 摘掉 `'Failed to authenticate'` 后测试提取到的清单也跟着变少，
  于是自洽地通过（**32 过 0 红**）。这与 `--verify` 自我认证是同一形状。
  改成直接 `import { AUTH_RE }` 用真身，判据锚在写死的输入上。
  **对比**：同一个文件里台账那条能变红，差别就在期望从哪来 —— 它的断言锚在源码里
  一个固定字符串上。这条对比值得记住。
- **`--json 与人类输出同源` 那条会随机红。** 它跑两次独立进程逐行比对，而 `watcher`
  会 spawn 真实健康检查（`health 说 <x>` 随守护进程状态变）、`gate` 读真实标记。
  **「两次独立运行必须逐字相同」这个前提对活体检查项本来就不成立**，所以把这两项
  排除出逐行对账（不是判据松了，是前提错了），其余六项仍然逐字比。

### Fixed（陌生人走查查出的两条）

- **`scan-sessions.mjs --help` 会跑一次全量扫描，不打印帮助。**
  它用 `new Set(argv)` 解析参数，`--help` 只是被当成一个不认识、于是忽略掉的普通参数。
  实测：敲 `--help` 得到的是 868 份 transcript / 660 个会话 / 45 秒的扫描结果。
  **这比慢更坏 —— 是错得明确。** 现在 `--help` / `-h` 在任何扫描之前返回，0.4 秒。
  （同一个教训本仓库已经吃过一次：`overwatch.mjs` 里就有「`--help` 不许跑检查」的判据。）
- **`doctor` 撑破了它自己写进 spec 的 1000ms 上限。** 实测 919–1396ms。
  spec 的原话是「**超了是设计错误，不是环境慢**」，所以修法是重新分配预算，不是放宽上限：
  - `ENUM_SLICE_MS` 400 → **200**：868 份 transcript / 150 个项目时枚举要 378ms，
    吃掉了预算的大半；
  - `watcher` 的启动阈值从写死的 **80ms 改成 `WATCHER_COST_MS = 420`**（它的实测成本）。
    原来的 80 意味着「剩 81ms」也照样硬跑 —— 那不是省时间，是**先垫进去 409ms 再超支**。
  改完实测 743–909ms，四次都在预算内。
  **代价如实记**：语料大时枚举会更早停下，报出的是「71 个（未完）项目 · 415 份 .jsonl（下限）」——
  **1000ms 的硬约束和大语料下的完整枚举不可兼得**，这里选了保预算 + 如实标注下限。

### Added（`ask.mode` 第一次有了执行侧）

- **`ask.mode` 不再是一行没人读的配置。** 此前 `question-audit.mjs` **只做事后统计**，
  不改任何行为；实测 71% 的会话整场零提问，而 `overwatch.config.json` 写着
  `"mode": "always"` —— **那是假承诺**（和 `agent.roster` 同一种病）。
  现在 `launch` 把它变成 `--append-system-prompt` 追加进系统提示，模型在会话开头就会读到。
  **为什么不用 hook**：`PreToolUse` 只能问「允许这次调用吗」，**不能替模型发起一次提问**
  （本仓库实测过，`ask` 没有那个能力）。系统提示是唯一能约束模型开局行为的地方。
  协议里只写**可判定的条件**（什么时候必须问 / 一次最多几个 / 问之前至少读几个文件），
  不写「请多提问」——后者会被当成客套忽略。
  三种模式实测：`always` 加、`auto` 加（措辞更软）、`never` **不加**。

### Fixed（`mode: "never"` 这个配置以前无法表达）

- **`maxQuestions` 的下限无条件是 1，于是「关掉提问」写不出来。**
  `{mode:"never", maxQuestions:0}` 被判 `bad-range`，写 `1` 又语义不通
  （都关了还问几个）—— 校验器把合法配置判成非法，等于**强迫用户填一个撒谎的数字**。
  现在 `never` 时下限是 0。
- **`configInfo` 只返回 roster、把 `ask` 段丢了。** 于是 `askProtocol()` 收到 `{}`，
  `mode` 是 `undefined`，永远不等于 `"never"` —— **三种模式全都加协议**，而配置里明明写着 never。
  这与「配置项存在但不生效」是同一种病，只是换了个位置：**这次是读取层丢字段**。

### Added（入口终于出现在用户文档里）

- **`overwatch.mjs` 在 README / GUIDE / CAPABILITIES 里从 0 命中变成 7 / 4 / 5。**
  陌生人走查的原话是「**文档描述的产品不含入口**」——花一整天做的唯一入口，用户看不到。
  三处都补了：README 的「30 秒上手」改成先跑 `overwatch.mjs`；GUIDE 加两节
  （命令 0 自检、命令 0b **在我自己的项目里用**）；CAPABILITIES 加六行
  （自检 / launch / `--dry-run` / `--verify` / `--cwd` / `--help`）。
  **`--cwd` 是我实测确认后才写进文档的**：工作目录变成仓外，载荷仍是本仓库的 `.claude/` ——
  「在你自己的项目里干活，同时拿到 12 个角色和两条闸」这句话是验过的，不是推的。

### Fixed（`--inbox` 的「空」以前分不出「真的没事」与「我根本不知道」）

- **实测：守护进程停了 25.4 小时，`--inbox` 说「空」并 exit 0，而同一分钟
  `scan-sessions --days 1` 报 4 个 BLOCKED。** 用户看到的是两个工具打架，
  真相是**一个说得对（现场扫描）、一个读的是没人写的历史表**。
  原来那句「空不等于健康——也可能是守护进程没在跑」只是并列提一句，
  用户看不出自己属于哪种，还得自己去敲第二条命令。
  现在收件箱为空时**当场复用 `healthCheck()` 判守护进程死活**（不另写第三份判据），
  没在跑就直说「这个『空』不可信」、列出停了多少小时、并给出拿到真实状态的命令。
  **退出码也分开**：确实没有要处理的 → 0；空但环境不可信 → **3**
  （与 `doctor` 的 exit 2/3 同一套语义）。这需要把 `process.exit(0)` 改成
  `process.exit(process.exitCode || 0)` —— 写死 0 会把上面的判断覆盖掉，等于什么都没说。
  **负向验证**：把 `exit(process.exitCode || 0)` 改回 `exit(0)` → 测试变红（153 过 1 红）。

### Changed（`agent.roster` 现在真的筛角色）

- **roster 从「只读来算谁没启用」变成真的按它挂载。**
  在此之前它和 `ask.mode` 是同一种病：配置项存在、文档说可配、**没有一行按它执行**。
  现在 `launch` 运行时**现场生成**一份只含启用角色的分身到 `dist/roster/`（gitignored），
  再把 `--plugin-dir` 指过去。
  **实测**：`claude --plugin-dir <repo>/dist/roster plugin details overwatch-roster` →
  `Agents (3)  oversight-acceptor, oversight-executor, oversight-planner`，
  而 `.claude/` 里是 12 个。宿主真的只加载了三个。
- **不维护第二份真源。** 分身**每次启动先清空再重建**，源永远只有 `.claude/agents/*.md`；
  用户的 `.claude/` 一个字节不动。本仓库已经为「两份形态必然漂移」吃过亏，这条是刻意的。
- **三种情况不筛**（每种都写清楚，因为「静默不筛」和「筛了」看起来一样）：
  roster 没配/空数组（= 全都启用，不是「一个都不挂」）、筛完一个不剩（多半是名字写错，
  真挂空目录会让用户以为角色全消失）、生成失败（退回整目录并把原因写进输出）。
- **skill 不跟着分身走**：`SKILL.md` 引用了全部 12 个角色名，只给一部分会让它派发到
  不存在的角色 —— 那比「少一个角色」更坏。

### Fixed（roster 筛选引出的三处连带缺陷，全部实测发现）

- **`--verify` 在筛过之后误报「12 个全缺」。** 它仍按 `overwatch` 这个名字去问，
  而分身叫 `overwatch-roster` —— 宿主回 `Plugin "overwatch" not found`，
  于是判据把「问错了名字」当成「载荷没挂」。名字现在跟着实际挂的目录走。
- **`--verify` 的期望清单也要跟着筛，但它仍指向独立来源。** 期望仍来自 `git ls-files`
  （这是那条修复的地基，不能退回去），只是按 roster 过滤一次：
  「该挂的」= 配置说启用的 ∩ git 说存在的。**两个来源仍然独立**。
  否则 `--verify` 会把「按配置没挂那 9 个」报成失败 —— 那不是缺陷，是配置本意。
- **`extra` 判据用错了对象。** 它的本意是「挂载目录里有、但 git 里没有」（防手工塞东西），
  却拿全量 12 个去比筛过的 3 个，于是「按配置没挂的 9 个」全被报成「多出来的」。
  现在比的是挂载目录的实际内容。
- **陈旧文案**：`--dry-run` 里「**只影响调度，不影响挂载**」这句话在 2026-11-15 之前是真的，
  改完就变成假话。换成「只挂启用的 3 个 / 没启用的 9 个不会出现在这个会话里」。
  **陈旧文案比没有文案更坏** —— 它会让人按错的前提做决定。
- **两条旧测试断言的是旧行为**，方向已跟着改（一条原本明确写了「若哪天有人做了筛选，
  这里必须同时改」，现在正是那一天）。

### Known（本轮登记但不修）

- **`claude -p` 的失败语义不自洽，产品不能信 `subtype`。** 实测（本机）：
  `"subtype":"success"` 配 `"is_error":true` 配 `"result":"Not logged in · Please run /login"`。
  另有一次网关配方下 **exit 0 且输出完全为空**。任何只看 `subtype` 判成功的代码，
  都会把「根本没登录」当成「跑成功了」。
- **`--plugin-dir` 已实测能加载**（`claude plugin list` 报 `Status: ✔ loaded`，从无关 cwd），
  这是「应用不装进用户项目也能挂载 agents/skills/hooks」的技术基础。
  但**推理仍借本机凭据**：改 `HOME` 立即 `Not logged in`。所以「应用」的边界是
  「观测 + 判定 + 借宿主介入」，不是「自己当大脑」。

### Added（给新用户的说明：`docs/FOR-USERS.md`）

- **新增 254 行上手说明，每一条声称后面跟一条读者能自己跑的命令。**
  与 README 的分工：README 讲「它是什么」，本文讲「你怎么确认它真的是」。
  全部输出都是本机真跑粘贴的（语料 152 个项目 / 874 份 transcript，日期 2026-11-15）。
  核心是四段可复验的证据：`doctor` 八项实测、`verify-claims` 里「验证与编辑落在同一秒」
  这个具体的 `STALE_ONLY` 案例、`launch --verify` 的「与 git 跟踪的 3 个逐个对上」、
  `roster` 生效后宿主自报 `Agents (3)`。
  **它还写了两件别人不写的事**：240 条断言里 159 条是 `UNCHECKABLE`（它自己承认判不了），
  以及「分不清真的没事和不知道」那一段里的分档说明。

### Fixed（`--dry-run` 打印的「逐字可复制」命令其实是残的）

> 写上面那份文档时发现的：**我在文档里承诺「可直接复制粘贴」，而那条命令根本复制不了。**

- **`--append-system-prompt` 内联了二十多行协议，`--dry-run` 打印到第一个换行就断了。**
  实测只显示到 `【提问协议 · 由 Overwatch 追加】` 就没了，后面 20 多行一个字都没有，
  **引号也没闭合** —— 用户复制到的是一个残缺命令。而那一行的承诺正是「逐字可复制」。
  两处修：
  - **真跑走 `--append-system-prompt-file`**（宿主 `--help` 里的
    `--append-system-prompt[-file]`），协议落盘到 `tasks/runs/launch/ask-<摘要>.md`
    （内容寻址，同一份内容同一个文件名，gitignored）。
  - **`--dry-run` 用单行化内联**（`\n` → ` ⏎ `）：它承诺「不写任何文件」，
    所以不能落盘；而多行又会让命令断掉。两条要求只能这样同时满足。
  实测：命令从「断在第 1 行的 199 字节」变成「完整单行 1247 字节」，
  且能真的执行（本机报 `Not logged in` —— 那是认证失败，不是语法错误）。
- **一条测试当场抓到了我的错误修法。** 第一版我让 `--dry-run` 也落盘，
  被「`--dry-run` 不写任何文件」那条测试红了一次（29 过 1 红）——
  这条测试存在的意义正在于此，它挡住的是一次为了让命令好看而破坏只读承诺的改动。

### Fixed（文档说「不需要登录」，但 `launch` 真的需要）

- **README 与 GUIDE 都写着无条件的「不登录 / 不需要登录」，而 `launch` 起会话时必须有凭据。**
  这不是小瑕疵：一个陌生人照文档以为全程免登录，第一次跑 `launch` 就撞认证失败，
  会以为装错了。现在两处都改成分能力说明：
  - **不要登录**：`scan` / `verify` / `watch` / `tui` / 两条闸 / `overwatch.mjs` 自检 / `launch --verify`
  - **要登录**：`launch`（真的起会话）、`launch --print`
  并写明没登录时 `launch` 的行为：自己判认证失败、**exit 6**、不假装跑过。
- **顺带修正我自己在文档里写错的一句。** 我一开始写「`auth status` 未登录时退出码也是 0」——
  **那是错的**，实测未登录 **exit 1**。误判来自我用管道看退出码（`cmd | head` 拿到的是 `head` 的）。
  同一个错误今天已经犯过三次，这次写进文档时才发现。
  正文改成：退出码能用，但 `loggedIn` 仍是权威字段；并点明它和 `subtype: "success"`
  正好相反（那个是**状态码说成功、内容说失败**）。
- **`--inbox` 的 exit 3 补进 CAPABILITIES。** 我刚把「空但守护进程没在跑」判成 3，
  而用户文档里一个字没提 —— 一个新语义不进文档等于没做。

### Fixed（`PATHEXT`：这条从 Known 转成了已修）

- **`launch` 不再靠继承环境，而是显式传 `env` 并补齐 `PATHEXT`。**
  红队的结论是：Windows 上 hook 命令里的裸 `node` 靠 `PATHEXT` 才知道去找 `node.exe`，
  缺了它**全部 hook 静默不触发**，而宿主退出码仍是 0 —— 用户看到「装好了、一切正常」，
  实际一条闸都没生效。这是本仓库最怕的失败形态，而它此前躺在 Known 里。
  原来 `spawn` 不传 `env`，所以继承 `process.env`：**用户从干净环境启动时，
  我们把那个残缺原样传给宿主**。现在 `childEnv()` 只在 win32、且用户确实没有时才补，
  不覆盖已有值（改用户的环境是越界，补一个「没有它功能必然坏」的系统变量是兜底）。
  **负向验证**：去掉 `env: childEnv()` → 两条测试变红（7 过 2 红）。
  **诚实边界**：我没能在本机端到端复现「缺 PATHEXT → hook 不触发」——那要跑通推理，
  而这台机器的 `claude -p` 撞认证闸。所以这条修的是**机制**（显式传且补齐），
  不是「我亲眼看见 hook 因此恢复触发」。

---

### 2026-11-14（产品形态审计：干净 clone 上硬门必红，CI 连续 9 次失败）

> 六份审计（陌生人走查 / 能力核验 / 命题落差 / 可移植性 / 红队拆解 / 产品层设计）
> 加本机复核。**结论是产品形态没有搭起来，缺口在产品定义而非工程量。**
> 本节只记「因此改了什么」；六份报告的判断见 `docs/research/README.md` 的 11-14 索引。

### Fixed

- **`check-structure.mjs` 在干净 clone 上必红（3 条），CI 因此连续 9 次失败。**
  三条都是 `checkDocReferences()` 判「引用的文件不存在：`.claude/settings.local.json`」——
  而那个文件是 **gitignored 的本机私有配置**，陌生人的 clone 里永远不会有。
  修法：`PRIVATE_PATHS` 里的路径在文档引用检查中豁免（提到它们是在说「这个文件不在仓里」，
  不是引用一个该存在的文件）。
  **负向证据**：在 `%TEMP%` 下 `git clone` 一份真副本，把修改后的 `check-structure.mjs`
  拷进去跑 → `✓ 结构检查全部通过`；改动前同一副本是 `✗ 3 项违规`。
  **这类缺陷的名字叫「作者环境遮蔽」**：我们所有的自检都在一个预设了答案的环境里跑，
  所以它在作者机器上永远不会红。
- **`pathKeyOf()` 无条件 `toLowerCase()`，没有平台守卫。** Linux 上 `a.mjs` 与 `A.mjs`
  是两个文件，折叠成一个 key 后「读过 `a.mjs`」会放行 `Edit A.mjs` ——
  Edit 侧那条「读过目标文件本身」的判据（18/18 实测）在 Linux 上直接失效。
  同仓 `claim-ledger.mjs` 的 `pathKey()` 本来就有 `process.platform === 'win32'` 守卫，
  两处口径不一，现在对齐。本机 spot-check：`/repo/a.mjs` 与 `/repo/A.mjs` 改动前
  `collide: true`。
- **`scan-sessions.mjs` 的 `idle` 会出现负数。** 实测 `--days 3` 有 4 行 `idle=-42s`。
  根因：`nowMs` 在扫描开始时取一次，`idleSec` 在 43 秒后才算。修法：`--now` 注入时用注入值
  （可复现优先），否则现取。复跑 `--days 3` → **负数 0 行**。
- **`scan-sessions.mjs --days` 写错会静默回落 7 天并 exit 0。** `--days abc`、`--days -5`、
  `--days`（缺值）三种实测都是这样。修法：报错并 exit 2。复跑 `--days abc` → exit 2。
- **`README.md` 的「30 秒上手」示例与真实输出不符**：首行口径、缺 transcript 统计行、
  耗时（33 秒 vs 实测 40–60 秒）、`--days` 默认值全文 0 命中。全部换成实测输出，
  并补上默认值与「写错会报错」。
- **`README.md` 全文不链 GUIDE（0 处）**，而「我该敲什么、看到什么、看到之后做什么」
  全在 GUIDE 里（含全仓最好的一段 before/after 叙事）。补了一条明确指路。

### Added

- `docs/research/README.md` 登记 11-14 的六份审计报告；`check-structure.mjs` 的
  `AUDIT_PROBE_FNS` 登记审计期三个探针脚本的导出（一次性测量装置，不是生产纯函数）。

### Known（本轮登记但不修，每条都要先做一个决定）

- **核心卖点有假阳性**：`VERIFY_CMD_RE` 认 `npm run lint`，不认 `node scripts/lint.cjs`
  （本机实测 MISS），而后者是本仓库自己用的形式。唯一「抓到 AI 撒谎」的案例因此是错的。
- **核心指标命中率 2.5%**：`--days 7` 真实 81 会话只有 2 次硬命中；`--days 3` 的 10 次里
  9 次是测试沙箱。TUI 首屏「48 条无证据」里 96% 来自我们自己的沙箱。
- **`S3 动手前问 / S4 每轮 plan / S5 可配置` 三条零行实现**，而命题把 S3 称为「主题」。
  卡点是一个未做的决定（默认该问还是不该问），不是工程量。
- **`.claude/` 那一层装不进别人的项目**：ADR-0001 的 plugin 形态被拒（`clone 即用` 优先于
  `可安装`），而四条「反悔信号」里没有一条是「产品要给别人用」，所以这个决定从未被复核。
- **39 个脚本里 33 个没有 `--help`**；`node scripts/verify-claims.mjs --help` 之外，
  `scan-sessions.mjs --help` 会把 `--help` 当普通参数忽略并直接全量扫描。
- **最低 Node 版本**：只用工具 18.20.4 够，**跑测试需 20.16.0**（`import.meta.dirname` 20.11、
  `process.getBuiltinModule` 20.16），README/GUIDE 写的「≥18」对测试是错的。

### Fixed（CI：八条测试在别人的机器上失败）

> 修完结构门之后才看见：CI 的 Tests 步也在红，**8 条在本机全绿、在 Linux 上全红**。
> 三类成因，逐条实测确认。

- **两条假设了 Windows 路径。** 一条用 `join('C:', 'repo')` 造夹具 —— 在 Linux 上那只是
  一个以字母 `C:` 开头的**相对路径**，`resolve()` 会把它接到工作目录后面，断言必然不成立；
  改用临时目录。另一条断言 Windows 启动文件夹，而 `startupDir()` 在非 win32 上**按设计返回
  null**；改为在该平台跳过，并新增一条测试钉住 POSIX 的大小写敏感行为
  （那正是原先无条件 `toLowerCase()` 掩盖掉的）。
- **一条夹具的沙箱形状不对。** `join(dir,'sandbox','Temp')` 以 `Temp` 结尾、没有尾随分隔符，
  而 `isSandbox()` 找的是「含 `Temp/` 这一段」的路径 → POSIX 上不匹配 → 该会话被算进
  「真实项目」桶 → 断言 `3 !== 2`。改成真实沙箱路径的形状（`Temp/<子目录>`）。
- **两条读真实 transcript 语料**并断言「至少要有一个会话」。干净机器上没有那个目录，
  于是它们因为**缺少我的数据**而失败，与产品无关。改为语料不存在时跳过、存在时照跑
  （判据一条不软化）。
- **三条是真缺陷，不是测试问题。** 观察日志轮转用毫秒时间戳命名归档，同一毫秒内多次轮转
  会生成**同名文件**，后一次 `renameSync` 覆盖前一次 —— Linux 上实测 40 条写 500 字节上限
  **丢了 30 条**（本机因时序没撞上）。现在撞名时加序号直到找到未占用的名字。
- **CI 的 Dead links 步自己实现了一份错判据。** 它对 `docs/*.md` 也用仓库根当基准解析
  相对链接，于是 `docs/GUIDE.md` 里的 `[x](GUIDE.md)` 被当成 `./GUIDE.md` → 实测 9 条
  全是这样误报的。`check-structure.mjs` 的 `checkLinks()` 早已按**文件所在目录**解析，
  所以这一步不再重复实现第二份（重复实现必然漂移），改为直接调用硬门。
- **文档里的测试命令改用 `node --test scripts/`。** Node 22 之前**不展开 glob**，
  `scripts/*.test.mjs` 在 cmd.exe / PowerShell 上会原样传给 Node 并报「文件找不到」。
  CI runner 是 bash 所以不受影响，但同一条命令也会被别人在 Windows 默认终端里敲。

---

### 2026-11-14（verify-claims：原话被挖空 —— 展示改走 `map` 还原原文）

> **缺陷已实测复现，不是设计推演。** `scripts/verify-claims.mjs --days 1` 原样输出：
>
> ```
> AI 说：「三套测试最后又跑了一遍全绿，正式版导出只剩  。」
> AI 说：「现在   下只剩  （3.1 MB，209 个文件，与   同步，提交  ）。」
> AI 说：「Skill 跑通了，两份文案都在 [skill/output/](skill/output/) 下，lint 零 error。」
> ```
>
> 第一、二句里的路径 / 文件名 / 目录全变成了空格；第三句完整，因为 markdown 链接
> `[x](y)` 不是反引号 —— **规律就是「被清洗的都被挖空，没被清洗的都在」**。

### Fixed

- **`verify-claims.mjs`：`detectClaims` 的 `quote` 改为还原原文。**
  根因三处：`stripQuoted()` 的 `` out.replace(/`[^`\n]*`/g, ' ') `` 把行内代码整段换成一个空格；
  `detectClaims()` 在 `stripQuoted().text` 上切句；`quote: sentence` 直接取那个被清洗过的 `sentence`。
  三处叠加，**检测器的实现细节泄漏成了「AI 说了什么」** —— 而 `AI 说：「<原话>」` 正是本模块的卖点。
  **清洗本身是对的、不许去掉**：`:647-649` 的注释记着实测误报（「两种编译通过的实现」里的
  `if(false)` 让 build 族命中）。所以修的是「清洗后的文本被当成了原话」，不是清洗。
- **做法**：`stripQuoted()` 额外返回 `map`（cleaned 的每个字对应原文哪个下标）与 `codeSpans`
  （被挖掉的行内代码在原文里的区间）。三次 `String.replace` 换成逐段构造（`applyStrip`），
  每保留一个原文字符 push 它的原始下标，每个被替换的区段 push 该区段的起始下标。
  切句改用新增的 `splitSentenceSpans()`，同时给出句子在 cleaned 里的 `[start, end)`；
  `quoteRangeOf()` 用 `map[start]` / `map[end-1]+1` 还原原文区间，`quote` 取原文。
  **检测仍然只读 `cleaned`，一行未改。**
- **`truncateQuote()`**：160 字上限不变（超长仍是 157 + `…`），但截断基于原文，
  且截断点落进行内代码区间时**向前退到区间外** —— 否则会得到一条无法核对的原话。
  `a > 0` 是必要的：区间从第 0 格开始时不退，否则会得到一句只有 `…` 的原话。

### Changed

- **退化保险的判据换了，原因写清楚。** 任务书建议「原文区间长度 > cleaned 句子长度 × 8 就退回
  cleaned 句子」。**实测这条不能用**：真实语料里一句塞几个绝对路径很正常
  （`- \`skill/.../index.ts:168\` —`），比例能到 51 倍，`×8` 在 4,309 段真实末尾文本上
  **误报 1,526 次** —— 退回去等于把正常行内代码又挖空了，等于没修。
  改用**结构不变量**：`stripQuoted` 的两次替换都保留换行（fenced → `\n`；blockquote 只删行内
  内容、行尾 `\n` 还在），行内代码 `[^`\n]*` 本身不含换行 —— 所以「一句 cleaned 文本的原文区间
  不含换行」是恒真的。破了就是剥离规则与切句脱钩。**实测 210,956 句真实语料，误报 0。**
  退化次数进 `quoteFallbacks`（`row.quoteFallbacks` → `summary.quoteFallbacks`），
  `renderSummary` 只在 >0 时印一行 —— 静默降级是不允许的。

### 实测数字（都是真跑出来的）

- **新旧 `family` 序列逐条比对**：`~/.claude/projects/` 下全量 **4,441** 份 `.jsonl`，
  其中 **4,309** 份有末尾 assistant 文本。比对结果：**family 序列不同的 0 份**；
  `stripQuoted().text` 字节不同的 **0 份**；`map` 非严格递增的 **0 份**；
  退化触发 **0** 次。`quote` 字段：1,064 条不变（本来就没有行内代码），612 条变长（补回了被挖空的内容）。
- **端到端**（`--days 1`）：
  - 前：`AI 说：「三套测试最后又跑了一遍全绿，正式版导出只剩  。」`
  - 后：`AI 说：「三套测试最后又跑了一遍全绿，正式版导出只剩 \`InitializeASI\`。」`
  - 前：`AI 说：「现在   下只剩  （3.1 MB，209 个文件，与   同步，提交  ）。」`
  - 后：`AI 说：「现在 \`<仓库根>\` 下只剩 \`old\`（3.1 MB，209 个文件，与 \`origin/main\` 同步，提交 \`b23ff5b\`）。」`
    （实际输出里 `<仓库根>` 处是那个会话的真实绝对路径，本文件不抄本机路径 —— `check-structure` 会拦。）

### 测试

- **测试数 1261 → 1274**（`verify-claims.test.mjs` 156 → 169，+13）。四份声明文件已同步。
- 覆盖：单个 / 多个行内代码保留；fenced code block 剥掉后不出现在 `quote` 里；markdown 链接
  回归保护；截断到 160 不切半个反引号区间；截断仍基于原文（158 = 157 + `…`）；
  `map` 严格单调；`map` 能从 cleaned 还原原文片段；`splitSentenceSpans` 与旧 `splitSentences`
  逐字节等价（13 组边界输入，含 `a.\n/b`、`a。。b`、`\r\n`）；`quoteRangeOf` 的退化判据
  （跨换行 → 不 faithful、不跨 → faithful、`map` 缺失/空 → 退化不抛）。
- **钉住设计意图的那条没动**：`fams('Done — \`npm run test\` is green (10/10).')` 仍是
  `['vague-completion']`，不带反引号时仍是 `['test-count', 'vague-completion']`。
  **`quote` 变回原文 ≠ 检测变回去**，两者是分开的两件事。
- **负向验证（真跑过）**：把 `quote` 改回 `splitSentences(stripQuoted(text).text)`，
  「`InitializeASI` 还在」「路径还在」「没有连续空格」三条同时变红 —— 已还原。

---

> 两件事都是**已实测确认**的缺陷，不是设计推演。依据：
> `docs/research/2026-11-14-gate-widening-resolution.md`（P1 的裁决）与
> `docs/research/2026-11-14-gate-widening-redteam.md` §1.5 / §5-B（伪造路径）。
> 复算：`node scripts/resolution-gate-audit.mjs --only R8`。

### Changed

- **`pre-write-gate.mjs`：`Edit` / `MultiEdit` / `NotebookEdit` 换成「读过这个文件本身」这条判据**
  （新增 `EDIT_SIDE_TOOLS`，新增 `allowReason:"target-read"`）。`Write` 与 shell 写入**一行未改**，
  仍是「读过 ≥`minReads` 个不同文件」。
  **依据**：R8 实测被拦 27 个会话 = Edit/MultiEdit 4 · Write 23；被拦里「首写前读过同一文件」4 个
  （即这 4 个**全都**读过自己的目标）。本机复算（`observe-reality-check` 的 `analyzeOne`，435 份
  transcript → fork 去重后 410，有写 202）：真实 Edit-first 18 个里 targetRead **18**、
  「reads≥3 且**没**读目标」**0** 个；沙箱 Edit-first 8 个里 targetRead 7、同类 0 个。
  逐会话对照旧判据：**只有 4 个会话改变判定**（正是那 4 个误伤），其余 198 个逐条相同。
  **这一条比原来更严**，不是更松：它同时拦下「读了 3 个无关文件就改一个没读过的文件」——
  与宿主自己的 Edit 门一致。安全兜底是标记语义：任何通过的 `Write` 都会落标记，
  所以「先写新文件再 Edit 它」走 `marker-present`，不会掉进这一支。
  `target-read` **不写标记**：它只证明这一个文件读过，不证明读过这个项目。
- **`pre-write-gate.mjs`：`satisfied_by:"auto"` 改为必须带 HMAC-SHA256 签名**（`node:crypto`，零依赖）。
  签名覆盖 `session_id + at + reads + verified_at + reads_sample + prompt_id`，密钥是
  `.claude/.ow-gate-secret`（**首次写 `auto` 标记时随机生成**，32 字节 hex，不硬编码）。
  `markerValidity()` 重算比对（`timingSafeEqual`），不合法即判 `auto-unsigned` /
  `auto-bad-signature` / `auto-no-secret`，并退回 transcript 判定。
  **依据**：红队 §1.5 + §5-B 实测一条 `echo '{"satisfied_by":"auto","reads":99}' > .claude/.ow-read-done`
  就能让闸门记 `allow / marker-present / by=auto`，事后审计完全失效；且 `session_id` 从
  `$CLAUDE_CODE_SESSION_ID` 就能读到，不需要猜。
  **新增 `allowReason:"secret-tamper"`**：命中密钥文件的写单独拦，**不**跟 `gate-own-file` 一起放行
  —— 否则改密钥再签一次，等于没签。
  **为什么选签名而不是「加字段降级」**：任务书给的备选（`verified_at` + `reads_sample` 缺了就降级
  untrusted）**不构成防护** —— 那两个字段同样是写标记的人随手能填的，伪造成本没变。签名是唯一能把
  「闸门写的」和「别的进程写的」分开的机制。
  `reasonFor()` 里 `gateCommand` 那段保留（合法的逃生口），文案加强一句：手写的 `"auto"` 标记会被拒。
  `claim` **不签** —— 它本来就是自述，签了反而会被误读成「验出来的」。
- **`status` 子命令**多打两行（`secret` 在不在、marker 签名 valid/INVALID），否则「标记看起来在、
  其实不算数」这件事在盘上不可见。

### 未做（诚实边界，写在这里免得下次再猜）

- **`decide()` 仍是纯函数**：签名密钥由调用方经 `state.secret` 传入，`runHook` 负责读盘。
- **`state.getReads` 在生产 hook 路径下拿到的是「读过哪些不同文件」的完整路径列表**
  （`readTranscriptReads` → `readPathsInTranscriptText` → `readPathsOfToolUse`），不是只有计数 ——
  所以 `target-read` 在真实 hook 里可用。**但 `transcript_path` 指的是主 transcript**，
  子 agent 的读不在其中（`subagents/*.jsonl` 是兄弟目录，闸门不扫）；那类会话走 `claim` 逃生口。
- 只读 transcript 尾部（默认 1 MB），读取发生在窗口之前的会话仍拿不到证据 —— 既有边界，未变。
- `Edit` 侧不再接受「读过几个」作为证据；若某个模型真会「不读就 Edit」，日志里会出现
  `observe-mode`/deny 且 `reads` 很高 —— 那是可观测的，不是静默的。

### 测试

- **测试数 1242 → 1261**（`pre-write-gate.test.mjs` 66 → 85，+19）。四份声明文件已同步。
- 覆盖：`Edit` 目标读过 → `target-read`；`Edit` 读过 5 个**别的**文件 → **仍拦**（关键负向，
  证明不是把 Edit 侧整体放宽）；`Write` 侧逐条不变；伪造 `auto`（无签名 / 假签名 / 改了 `reads`
  不重签 / 换密钥）→ 全部不放行；闸门自己写的 → 放行；密钥被删 → 旧 `auto` 失效；
  `pathKeyOf` 归一化（大小写与分隔符折叠，但**不做**绝对化）。
- **负向验证（真跑过）**：去掉 `!editSide` 守卫 → 「读过 5 个别文件仍拦」变红（fail 1）；
  绕过 `verifyMarkerSig` → 5 条伪造用例同时变红（fail 5）。两处已还原。

---



> 修的是**一个已经确认、会让测量失去意义的缺陷**：`observe-reality-check.mjs` 的重放器
> 自己写了一份「与闸门同构」的路径抽取。同构是**声称**，不是保证 —— 闸门把读动词表改宽
> （例如加 `ls`）之后，重放不会跟着变，于是「改宽后降到 4%」这种数无法用重放复算。
> 更糟的是 `observe-reality-check.test.mjs` 里那条名叫「与闸门一致」的测试只比较重放器
> **内部的两个函数**，是个假守门人。
> **没有修改闸门的判定行为**：66 条 `pre-write-gate.test.mjs` 一条未改、全绿。

### Added

- **`scripts/probe-parser-divergence.mjs`**：先量化再修。两种口径（同文本 / 同文件+同窗口）
  逐会话比对，另加 5 组合成用例覆盖已知差异点。**给数字，不给判断。**
  实测结论：真实语料 155 个会话两种口径**都是 0 分叉**，但**合成用例 3/5 分叉** ——
  所以「真实语料 0 分叉」不等于「等价」，只是这批语料没踩到那三种形状。
- **`scripts/probe-parser-divergence.test.mjs`**（8 条）：守「探针真的比了两侧」，
  含「小语料必须报 0 分叉」——「等价」必须由跑出来支撑，不能靠注释声称。

### Changed

- **`pre-write-gate.mjs`**：抽出并导出纯函数 `readPathsOfToolUse()` /
  `readPathsInTranscriptText()`，`readTranscriptReads()` 改为调用它们。
  另导出只读常量 `GATE_SHELL_READ_VERBS`。**行为逐字节等价**：用 33 组合成输入
  （含空路径 / 纯空白 / 首尾空格 / `null` / `0` / `false` / 重复项 / 大小写 / 反斜杠）
  对提取前后的解析器逐条对账，0 差异。
- **`observe-reality-check.mjs`**：`gateReadsOf()` / `gateReadPathsInText()` 改为委托闸门
  的同一个实现；`GATE_READ_VERBS` 改为从 `GATE_SHELL_READ_VERBS` **派生**（不再是第二份字面量）。
  `readVerbs` 参数只为让测试证明「动词表是判据的唯一来源」，生产调用从不传。
- **修好一处被复制了两遍的窗口 bug**：`tailGateReads()` 与 `measure-gate-ceiling.readWindowText()`
  曾经**无条件丢首行**，而闸门只在「读满窗口」时丢。文件比 1MB 小时会少算一条完整记录。
  两处已同步到闸门的真实条件。
- **测试数 1231 → 1242**（+11：探针 8 条 + 重放器真守门人 3 条）。四份声明文件已同步。

### Changed（测试口径）

- `observe-reality-check.test.mjs` 里那条假测试改成真测试：喂**同一段文本**给闸门的实现与
  重放器，断言路径数组逐条相同；另加一条负向验证 —— 在测试内给动词表注入 `ls`，
  断言重放器跟着变。**已实测**：把重放器改回「自己一份动词表」，这两条**都变红**（fail 2）。
- 已知解析缺陷（`head -n 20 a.mjs` 取到 `20`）**本轮不修**，但钉在测试里：
  重放器必须**带着同一个缺陷**才算同构，将来修它会红。

### 未改变的数字（必须说明，不许假设）

- 重跑 `node scripts/observe-reality-check.mjs` 仍是 **19.9%（27/136）**，
  p50 6 / p90 14.5 / mean 7.5、读 0 个 13（9.6%）、cumulative 26、broad 15、
  归因五类 5/5/8/6/3 —— 全部逐位相同。原因是那三处分叉在本次语料里一次都没触发。
  这不是「所以分叉不要紧」，只是「这批语料没踩到」。

---

### 2026-11-14（主线程写的提示词：分层 + 派发前的机器检查）

> 产出：`scripts/compose-agent-prompt.mjs` + `scripts/compose-agent-prompt.test.mjs`（50 条）+
> 报告 `docs/design/2026-11-14-main-thread-authored-prompts.md`（索引已登记）。
> 起因是用户原话「多 agent 的提示词应该由主线程 agent 编写」，以及今晚那条实测矛盾：
> `acceptor` 的 tools 是 `Read, Grep, Glob, Write`，而验收标准写「判定前必须逐条跑
> `check-structure.mjs` / `node --test`」—— 它跑不了任何一条，唯一能给的诚实结论是「不通过」。
> **没有修改** 12 份角色定义，没有碰 git、`tasks/runs/`。新增 50 条测试，硬门全绿。

### Added

- **`scripts/compose-agent-prompt.mjs`**：把「主线程照模板填空」换成四层拼装。
  **L0 身份**（人写的，冻结，提示词里只放指针）/ **L1 协议**（`templates/dispatch.md` 逐字内联，
  具名占位符必须填掉）/ **L2 现写**（任务、验收标准、约束、停机条件）/ **L3 注入**
  （构建/测试命令、硬门输出、`outputs`、nonce、上次失败模式，全部从仓库状态派生）。
- **`checkPromptSpec()`**：九条必填元素的机械检查（`REQUIRED_ELEMENTS`）。
  不过就 **exit 1，且不落文件、不记台账** —— 否则就是「提示词发出去但主线程不知道」。
- **工具相容性判据**（`classifyRequirement` + `requiredTools`）：把每条验收标准分类成
  `command` / `file` / `decision`，再和角色 `tools` 比对。
  验收要跑命令而角色没有 `Bash` ⇒ 拒绝，并给出两条出路（换角色 / 主线程跑完把输出注入）。
  **这是今晚那条矛盾唯一能在派发前算出来的形态。**
- **`prompts.jsonl` + `verify`**：compose 时记成品 hash，收活时从子 agent transcript 的
  **第一条 user 消息**取正文重算。`match: null`（找不到 transcript）与 `match: false`
  （找到了但不是这一份）**分开报**。

### Findings

1. **acceptor 那条矛盾是硬门强制的，不是文档疏忽。** `scripts/check-structure.mjs:37` 的
   `READONLY_ROLES` 与 `:203` 的「只读角色不得拥有 Edit/Bash」会挡住「给它加 `Bash`」这条修法。
   所以正解不是加工具，而是**主线程在派发前把命令跑掉、把输出作为事实注入**——
   验收从「跑命令」变成「读一份已落盘的输出并核对」，`acceptor` 保持只读。
2. **三段式拼装从来没有脚本读过。** `grep -rn "templates/dispatch" scripts/*.mjs` 本轮复核仍零命中
   （`docs/research/2026-11-10-agent-roles-audit.md:295` 记的同一事实）。
   后果里最贵的是 `<nonce>` 没填：`claim-ledger observe` 归属失败**不报错**，只打印「扫了 N 份没有一份能归属」。
3. **「主线程写的提示词」不是「让模型自由发挥」。** 结论相反：主线程该写的范围比现在小得多，
   只写 L2；可派生的（命令、outputs、nonce、失败模式）必须从人手里拿走。
   判据是 `docs/spec/output-format.md:32` 已经立过的那条——手写的数字会随模型心情漂，
   而它「自带格式可信度，用户无法区分真假」。
4. **前提已复核：40/40。** 同一会话 40 份子 agent transcript 的首条 user 消息与父会话
   `Agent` 工具调用的 `prompt` 参数**逐字节相同**（另有 77 条父级 `Agent` 调用带 `prompt` 字段可对上）。
   这是「提示词可对账」的地基；没有它，hash 台账证不了任何事。
5. **本仓自身认不出构建系统。** 没有 `package.json` / `pom.xml` / `build.gradle` / `Cargo.toml` /
   `go.mod` / `pyproject.toml`，`detectProjectCommands()` 返回 `unknown`。
   原型因此注入「未识别出测试命令（不是『没有测试』，是『我没认出来』）」。**已知缺口，未修**：
   它会改变一个已有 43 条测试钉住的模块的行为，属于另一件事。
6. **12 份角色定义里 4 份「职责与工具互斥」**（`acceptor` / `redteam` / `research` / `relay`）。
   本轮只做**派发前拦截**，**没有改定义**——改法是决定（加 `Bash` 还是改掉那句职责），不是一次编辑。

### Changed

- 回归测试 1145 → **1195**（+50）。四份声明文件（README / CLAUDE.md / GUIDE / CI）已同步，
  `checkTestCount()` 硬门核对通过。
- `scripts/check-structure.mjs`：PROBE_ARGS 新增 13 条（compose 的纯函数），
  REGISTERED 新增 `COMPOSE_PROMPT_FNS`（26 条）。



> 产出：`scripts/observe-reality-check.mjs` + `scripts/observe-reality-check.test.mjs`（26 条）+
> 报告 `docs/research/2026-11-14-observe-mode-reality-check.md`（索引已登记）。
> 装置是**历史语料重放**：432 份主 transcript / 2.0 GB / 约 90 秒全量。
> 没有动仓库 `.claude/settings.json`，没有碰 git、`tasks/runs/`。新增 26 条测试，硬门全绿。

### Added

- **`scripts/observe-reality-check.mjs`**：在真实语料上重放 `pre-write-gate.mjs` 的判定。
  三个口径同时给：**gate**（闸门真实实现，1 MB 尾窗）、**cumulative**（同判据不看窗口）、
  **broad**（+`ls`/`find`/`grep`/`Glob`/`git log`）。判定走**真 `decide()`**，不重写一份。
- **五类互斥归因**（`attribute()`）：`A-continuation` / `B-subagent` /
  `B2-subagent-unattributed` / `C-broad-explore` / `D-no-evidence`。判据全部可复核。

### Findings

1. **真实模型行为仍然没有证据，且这一轮确认它做不了。** `claude -p` 不是「静默失败」，
   是**认证闸**：`ANTHROPIC_BASE_URL` 指向宿主网关，`ANTHROPIC_AUTH_TOKEN` 只注入给宿主管理的进程。
   实测 `Not logged in · Please run /login`（exit 0）与剥掉宿主变量后的 `401 认证失败`（exit 0），
   网关 `/v1/models` 无授权头 `http=401`。**`observe` 模式本身也测不到** —— 它不拦，模型就没有障碍可反应。
2. **阈值 3 在真实项目上会拦 19.9%（27/136 个有写会话）。** 首次写前 gate 口径可见的不同文件数
   **p50=6 / p90=14.5 / mean=7.5**，真「读 0 个就写」只有 **9.6%（13/136）**。
   阈值扫描：0→0%、1→9.6%、2→16.2%、3→19.9%、5→38.2%、8→58.8%。
3. **27 次「会拦」里 88.9%（24/27）拦的时候项目其实被读过。** A 续接 5（读在上一段会话）、
   B 子 agent 5（严格 `toolUseId` 配对）、B2 旧格式配不上 8、C 结构性探索 6。
   落进 `D-no-evidence` 的只有 3 次，其中 2 次是「只读了目标文件本身」（`Read pom.xml` → `Edit pom.xml`）的真误伤。
   **没有任何一个是「一句话改拼写」那种简单任务** —— 题目预设的「读 0 个＝简单任务」在语料上不成立。
4. **阴性对照：66 个测试沙箱会话被拦 49 次，归因 100% 是 `D-no-evidence`。** 闸门对它们完全正确。
   没有这一桶，前面的比例无法区分「闸门太严」和「语料本来如此」。
5. **语料卫生两处必查，不查会得到 38.1% 这种错数（第一版就是）：**
   ① 本仓自己的实验沙箱（`Temp\*`、`.tmp-analysis/*`）混在里面，必须分桶；
   ② **224/224 个有写会话都存在时间戳倒退**（148 个 >60s、116 个 >1h，最大 293h），
   成因是 `queue-operation` 等元数据写当前时间而对话记录是 resume 回放的旧历史。
   故子 agent 的先后判定改用**主 transcript 字节偏移**，不用时间戳。
   `--order file` 与 `--order time` 实测给出**同一组被拦会话**（差集 0），两种口径在本语料上等价。
6. **顺带发现闸门自身一个解析缺陷（未修，不在本任务范围）：** `head -n 20 a.mjs` 会把 `20`
   当成读过的文件（`tail -c 512` 同理），因为 `-n` 被跳过而其值没有。方向是**多算 → 更宽松 → 更少拦截**，
   影响 1/136 个会话（19.9% → 20.6%）。测试把现状钉住了，将来修它会红。

### Changed

- 回归测试 1119 → **1145**（+26）。四份声明文件（README / CLAUDE.md / GUIDE / CI）已同步，
  `checkTestCount()` 硬门核对通过。



> 产出：报告 `docs/research/2026-11-14-prompt-based-multiagent-limits.md`（索引已登记）。
> **零行代码改动**——纯 exploration，读外部只读目录 `many-agents_multi-prompt-files_token-heavy/`
> 后写的根因分析。没有修改那个目录的任何文件，没有碰 git、`tasks/runs/`。
> 未新增脚本，因此测试数不变。

### Added

- **`docs/research/2026-11-14-prompt-based-multiagent-limits.md`**：回答「提示词式多 agent
  为什么不够原生」。核心结论是**谁持有计划**（`Claude, turn by turn` vs `The script`），
  并给出 11 个维度的逐条对比（提示词方案 / 原生方案 / 差距后果 / 是否必须原生）、
  9 条来自外部框架实跑记录的失败案例、以及「用现有 Claude Code 原语能补多少」的覆盖表。
- **提示词够用的 7 类**（不该重做的清单）：审什么 / 什么算证据 / 什么结论不成立 /
  报告形状 / 角色可见性 / 停机条件 / 裁量留痕。判据一句话：
  **运行时能判定真假的交给原生，需要读懂内容才能决定的留在提示词。**

### Findings

1. **那个框架自己已经算出了这个结论**：6,113 行里 **2,809 行（47%）**在做并发/状态/重试/契约，
   原话是「**这不是简化版，是更差的版本**」（`harness-first-pivot.md:111`、`:126`）。
   47% 就是「不够原生」的可量化定义。
2. **最贵的一条不是功能缺失，是状态只能靠代理指标。** 三条代理指标各错过一次：
   8 分钟阈值（真实常态 47 分钟，12 个里 9 个会被误杀）、转录大小（35 分钟误判）、
   `in_flight` 数组（自己忘了更新就一直错）。而唯一的 A 级活性证据 `TaskStop` **是破坏性的**。
3. **契约退化成散文是可量化的**：15 个真实产物 **0 个**含 JSON 信封；40 份产物只有 **9 份**
   可被 grep 解析；契约里写「一律视为违规」的 19 条判据，校验器实测有 **3 条从未执行**。
4. **递归在机制上是 0**：7 个 wrapper 的 `tools` 全部不含 `Agent`，子 Agent 结构上无法再派；
   而 `triage.md:124` 写着 9×5×5×5=1125 并称「这不是上限，是目标」。**提示词在许诺运行时不提供的能力。**
5. **多 agent 的增益是并集不是视角**：4 个同提示词 agent 并集只比最好的单个多 1 条，
   Jaccard 相对随机仅 1.25×（`AGENT-CONSISTENCY.md:152-170`）。所以「多派几个」不需要原生，
   **「调度多派」才需要**。
6. **覆盖评估：11 个维度里 7 个能被现有原语覆盖，加权后约 6.5/11。**
   硬缺口 4 条：跨会话持久状态（`Workflow` resume「Same session only」）、运行中注入
   （`No mid-run user input`）、子→父投递语义（返回值是「已启动」不是「已完成」）、
   深度与预算的强制（宿主到限只拒绝，不按你的意图降级）。

### 诚实边界

- **所有外部数字均未重跑**。本文核对的是「原文确实在哪个文件哪一行这么写」，不是「原文真对」。
  标 `[未复核]` 的条目需主线程或验收 Agent 复算。
- **未在 `Workflow` 上做任何实测**，覆盖表是按能力映射推的。三个可证伪的下一步实验写在报告 §5.4。

---

### 2026-11-14（中断的**代价**：按返工需求率重算，并发现「中断=返工」不成立）

> 产出：`scripts/measure-intervention-cost.mjs` + `scripts/measure-intervention-cost.test.mjs`（43 条）+
> 报告 `docs/research/2026-11-14-intervention-cost.md`（索引已登记）。
> **没有改任何既有脚本的逻辑**——分组 / 执行起点 / 人类发言判据全部从
> `measure-execution-phase.mjs` import，官方的 `run()` 直接调用，只追加代价指标。
> 没有碰 git、`tasks/runs/`。新增 43 条测试，硬门全绿。

### Added

- **`scripts/measure-intervention-cost.mjs`**：执行期中断的代价测量器。
  主指标 **返工需求率** = 执行期含否定/撤销/重做语义的人类发言 ÷ 执行期中断。
  判据复用 `classifyHumanMessage()` 的 `correction` 档，不另写正则。
- **第二层去重：恢复分支快照**（`dedupeResumeForks`）。第一层「整份内容哈希 + 记录条数」
  抓不到一类簇：同一段对话写成多个 sessionId，**前缀逐条相同（连时间戳都相同）、长度不同**，
  短的那份是恢复出来的早期快照。判据 = 同 `firstTs` 同首条人类消息 + 归一化记录序列
  公共前缀 ≥ 较短者的 98% 且 ≥ 30 条。实测合并 66 份 / 25 簇。

### Findings

1. **第二层去重把 A 组从 14 改成 7，改变了上一轮报告的可引用性。**
   三份 `2b8b5fc6` / `69a23385` / `b7deae45` 全被判进 A 组，前缀 99.9% / 99.6% 相同，
   是同一段对话的副本；而那份对话恰好是 A 组 undo 最多的一个。
   **上一轮 A=14 的具体数字不能再直接引用**，方向性结论（体量解释一切）不受影响。
2. **控制体量后「开工前提问」的代价不更低。** 返工需求率 A 1.20%（n=7）/
   B 0.99%（n=34），置换检验 p=0.69，Cliff's delta +0.109。
   分层（286–1024 层 A 2.44% vs B 1.55%；>1024 层 0.88% vs 0.61%）与 1:1 体量匹配
   （0 胜 2 负 3 平）方向一致。**但只有 15 个返工事件（0.87%），证伪不了，只能说无数据支持。**
3. **「中断 = 返工」这个前提本身不成立**（本次最硬的观察）：1727 次执行期中断里
   只有 **15 次（0.87%）是纠正**，最大的一块是新增需求 / 补充前提（1379 次）。
   用户举的「你完全理解错了，重做」在真实语料里是万分之一量级的事件。
   这解释了为什么「按次数」和「按代价」都测不出提问的优势。
4. **文件重叠度这个候选被实测否决**：中断后 10 个写操作落在中断前已写过文件上的比例
   32.4%，同长度随机窗口 42.0%——**中断点更低**。它测的是工作连续性，不是返工。
   否定结论已固化进脚本（`redoShareAfterInterruptions` + `redoShareRandomWindows`），可复算。
5. **自撤销事件只能当辅助**：中断后 2.69% vs 中断前 2.23%（仅高 20%），
   且与任务体量相关 0.75——大任务自然改得多。
6. **主指标与体量的相关只有 0.31**（中断数与体量是 0.90）。返工需求不是体量的另一种说法，
   这是它比「中断次数」更适合做对比口径的直接理由。

### 一句话

```
主指标不是次数，是代价；代价的实测结果：A 不低于 B，但样本只有 15 个事件。
真正的发现在于 —— 中断绝大多数根本不是返工，所以这个问题的前提需要重写。
```

---

### 2026-11-14（写前闸原型：`PreToolUse` 上「第一次写之前先读项目」跑通闭环）

> 产出：`scripts/pre-write-gate.mjs` + `scripts/pre-write-gate.test.mjs`（66 条）+
> `templates/pre-write-gate.settings.json`。报告 `docs/research/2026-11-14-pre-write-gate-prototype.md`
> （`docs/research/README.md` 已登记）。试跑装置与原始日志在 `.tmp-analysis/pretooluse-proto/`（gitignored，**不发布**）。
> **没有动 `.claude/settings.json`**（仓库级），没有碰 git。本文件新增 66 条测试，硬门全绿。

### Added

- **`scripts/pre-write-gate.mjs`** —— 首次写文件之前要求「已读过项目」的 PreToolUse 闸门。
  `decide()` 是**纯函数**（判据全在参数里），`runHook()` 收全部副作用，所以判定逻辑可被单测穷举。
  三档 `OW_PRE_WRITE_GATE=observe|warn|deny`，**默认 observe**（只记账，stdout 不输出 = 放行）。
- **`scripts/pre-write-gate.test.mjs`**（66 条）—— 含端到端 spawn 与四条负向回退。
- **`templates/pre-write-gate.settings.json`** —— 可直接合并进 `.claude/settings.json`，matcher 覆盖
  `Write|Edit|NotebookEdit|Bash|PowerShell`，带 `"shell": "powershell"`。
- `scripts/check-structure.mjs`：登记本模块的 17 个导出探针参数（纯函数实调一次）与 7 个常量，
  否则结构门会把它们列成「未登记」。

### 设计选择（两条，都写在文件头与报告里）

1. **标记文件默认由 hook 创建，不由 AI 举手。** hook 从 transcript 尾部数本会话 `Read` 过的
   **不同文件路径**，够了就自己写 `.claude/.ow-read-done` 并放行（`satisfied_by:"auto"`）。
   AI 被拒后跑 `mark` 子命令是逃生口（`satisfied_by:"claim"`，自述，事后可审计）。
   理由：(a) 只看 AI 听话会把闸门退化成提示；(b) 是「本来就会先读项目的 agent 感觉不到闸门」。
2. **标记绑定 session，没有 `session_id` 的标记判无效。** 早期写法是「没写 session 就当通配」，
   那会在盘上留一个永久有效的标记：本会话建过一次，之后每个新会话都被静默放行，而日志里一切正常。

### 实测（真 `claude.exe 2.1.308` + stub 模型，与 `2026-11-14-pretooluse-desktop-verification.md` 同装置）

- **t1** 不做准备就写 → deny + `continue:false`，`num_turns=2`，文件**不落盘**，`permission_denials` 有完整记录。
- **t4** 用 `PowerShell` 的 `Set-Content` 绕 → **同样被拦**。堵上验证报告 §3 G6 那个洞。
- **t2** 先读三个文件再写 → **一次都没被拦**，闸门从 transcript 数出 3 个路径，自己写标记（`satisfied_by:"auto"`）。
- **t3** 被拒 → 模型跑 reason 里那条命令 → 重试 → 落盘（`satisfied_by:"claim"`）。完整闭环。
- **t5** 连续发 5 次同一个写 → 前 3 次全拒、第 4 次刹车结束回合。**重试绕不过去**（对照 E1 计数器第 2 次就过）。
- **阴性对照**：`OW_PRE_WRITE_GATE=observe` 下同一个 t1，`out.txt` **落盘了**、`denials: []`、记账 `would-deny`。

### Findings（三条）

1. **`claude -p` 在本机仍然不可用**，两次复现：剥掉宿主变量 + 指向本地网关 → 120 秒零输出、`exit=0`、
   stdout 完全为空；网关 `/v1/messages` 25 秒无响应（`http=000`），但 `/v1/models` 正常。
   与 `docs/FACTS.md:516` 一致。**所以模型行为类推论一律标「未实测」。**
2. **本机宿主没有 `Bash` 工具**：stub 发 `Bash` 收到 `Error: No such tool available: Bash`，只有 `PowerShell`。
   不推翻已有 Bash 语料结论（那是别的会话），但它意味着本机的闸必须以 `PowerShell` 为主路径。
3. **一个真实 bug 由实测暴露**：`Number('')` 是 `0`，所以只设 `OW_PRE_WRITE_GATE=deny` 时 `minReads`
   被读成 0，**(b) 自动放行那条主路被静默关掉**，闸门退化成纯荣誉制 —— 而日志里看起来一切正常。
   跑 t2 时发现（模型读了 3 个文件却仍被拒）。已修，并有一条负向测试守着（放回 bug → 1 条变红）。

---

### 2026-11-14（PreToolUse 契约：`exit 2` 与 Stop hook 一样不拦，拒绝循环没有宿主兜底）

> 产出：报告 `docs/research/2026-11-14-pretooluse-desktop-verification.md`（`docs/research/README.md` 已登记）。
> 实验脚本与原始日志在 `.tmp-analysis/pretooluse-lab/`（gitignored，**不发布**）。
> **零生产代码改动**：没有新增 `scripts/` 模块，没有动 `.claude/settings.json`（仓库级），没有碰 git。
> 测试数不变（1010），硬门全绿。

### Added（只在报告里，不在代码里）

- **`PreToolUse` 的完整输入契约**：`session_id` / `transcript_path` / `cwd` / `prompt_id` /
  `permission_mode` / `effort` / `hook_event_name` / `tool_name` / `tool_input` / `tool_use_id`。
  `tool_input` 是**完整参数**（`Write` 拿得到全文 `content`，`Edit` 拿得到 `old_string`/`new_string`/`replace_all`）。
  **没有「第几次调用」这类字段**；`prompt_id` 是可用的「本回合」锚点。

### Findings（其中两条会改变已有文档的可信度）

1. **`exit 2` 在 `PreToolUse` 上同样不拦截** —— 与 `2026-11-12-stop-hook-prototype.md` §2.2 在 Stop 上的实测一致。
   本仓 `2026-11-13` 那组 B4 看着「exit 2 拦住了」，**是假象**：那次被「Git Bash 未找到」的 fallback 污染，
   宿主把 hook 进程失败转成 `ask`，headless 下 `ask` 即拒绝。决定性对照：`exit 1` 得到**逐字相同**的 fallback 文案
   并同样拦住；给 hook 显式加 `"shell": "powershell"` 后，同一个 `exit 2` 触发 1 次、**文件照常落盘**。
   同装置下 `deny` 仍拦住 —— 这一对才是干净的。
2. **`PreToolUse` 的拒绝循环没有宿主上限** —— 实测连续拒绝 **69 次仍在继续**（等 180 秒后我主动 SIGTERM 才停）。
   对比 Stop hook 有 9 次上限。**任何闸门必须自带刹车**：拒绝时同时返回顶层 `continue:false`（实测一轮即停）。
   代价写清：`continue:false` 会终止整个回合，与「让模型被拒后先去读文件」互斥。

### 实测（20 组，宿主 `2.1.308`，transcript 均记 `entrypoint=claude-desktop-3p`；原有 7 组 + 本次补做 13 组）

- `deny` → 文件不落盘、reason 原文回模型、`permission_denials` 有记录。
- `ask` → 非交互 `-p` 下退化成拒绝（**桌面交互态弹不弹卡片，未实测**）。
- `updatedInput` → **真的改写**：路径 `gated.txt`→`gated-REWRITTEN.txt`、`content` 整段替换，
  盘上出现改写后的文件，模型收到的是新路径。**改写对模型透明，对用户界面也透明**——
  这正是 `2026-11-11-untapped-capabilities.md` §563 警告的用法，现有一条实测。
- `additionalContext` → 以 `PreToolUse:Write hook additional context: …` 的系统块注入，**只注入一次、不引发循环**
  （与 Stop hook 上它会无限循环形成对比）。
- **旁路**：只 matcher `Write|Edit` 的闸门，被 `PowerShell` 的 `Set-Content` 直接绕过（实测落盘）。
  与已有「首次改动走 Bash 占 31.3%」互相印证。

### 仍需说明的边界

模型端是 stub（hooks / 权限 / 工具循环 / transcript 全是真的）。所以「模型被拒后会不会照 reason 去先读项目/提问」
**没有真实模型证据**，报告里标了「未实测」。**`PreToolUse` 能做的是「写前强制某个前置动作」，
做不到「写前强制提问」**——`ask` 只能问「允许这次工具调用吗」。

---

### 2026-11-14（执行期中断：按用户口径重算，并把「提问算成本」那条推导拆开）

> 产出：`scripts/measure-execution-phase.mjs`（新增，纯函数导出 + CLI + `--json`）、
> `scripts/measure-execution-phase.test.mjs`（37 条）、
> 报告 `docs/research/2026-11-14-execution-phase-measurement.md`。
> `scripts/check-structure.mjs` 登记 22 个纯函数（PROBE_ARGS + REGISTERED）与 8 个有副作用的导出。
> 测试数 973 → 1010（硬门与 `node --test` 两处对账）。
>
> **为什么不改 `measure-interventions.mjs`**：那个脚本的口径是「人工介入总数」，把
> `AskUserQuestion` 的作答算作一类介入（Q）。按用户 2026-11-14 的模型，提问是开工前的投资、
> 不是执行期的成本。**两套口径必须同时存在、能互相换算**，所以新开一个器，旧数字原样保留。

### Added

- **`measure-execution-phase.mjs`**：测「执行起点之后的人类发言数」。
  三个边界可复算：执行起点 = 第一次 `Write`/`Edit`/`NotebookEdit`，或第一次被
  `verify-claims.mjs` 的 `isMutatingCommand` 判为改写工作区文件的 Bash 命令；
  执行期 = 墙钟；执行期中断 = 其中除会话首条外的人类发言（`AskUserQuestion` 的作答与
  `[Request interrupted by user]` 标记单独计数，不进主指标）。
  分组 A（第一次提问在执行起点前）/ B（之后）/ C（从不提问）/ none（无写操作）。
  输出 mean/median/p90、零中断率、执行期时长、纠正/催促构成、体量分层、最小工具数门槛、
  体量 1:1 匹配对照、偏 Spearman 相关、两条敏感性检验（边界挪到首次工具调用 / 严格口径）。
  置换检验 5000 次固定种子，同一输入必得同一 p 值。
- **`matchedPairs()`**：按执行期工具数做 1:1 匹配（容差 log 比 ≤ 0.7），返回胜负计数与逐对明细。
  存在的理由：A/B 的体量分布严重不重叠（p50 154 vs 1060），四分位分层粒度不够。

### Changed

- `README.md` / `CLAUDE.md` / `docs/GUIDE.md` / `.github/workflows/validate.yml`：
  回归测试数 973 → 1010（新增 37 条）。硬门 `checkTestCount()` 对账。
- `docs/research/README.md`：登记本轮报告。
- `docs/design/README.md`：登记另一个 Agent 新增的 `2026-11-14-agent-roster-policy.md`
  （硬门 `checkDesignIndex()` 要求的配套索引行，不是对那份文档内容的裁决）。

### Findings（写进报告，这里只列会被后续工作依赖的三条）

1. **A 组的执行期中断原始值确实低于 B（mean 14.4 vs 30.5，p = 0.011），但 A 的活小 6.6 倍**
   （执行期工具 p50 154 vs 1060，时长 p50 19 h vs 171 h）。控制体量后效应消失甚至反向：
   每 100 次工具 A 3.29 / B 1.94（A 更差）、1:1 匹配 3 胜 3 负、门槛 ≥400 时 A 反超 38.5 vs 31.4。
   **「提前问减少执行期中断」在本机语料上没有数据支持。**
2. **28 个执行期零中断的会话全部在 C 组，执行期工具全部 ≤ 11。**
   门槛 ≥ 20 工具的 136 个会话里零中断 0 个——「一口气做完」目前是小任务的产物。
3. **同语料两套口径的差额**：旧口径 2530（非首条人类发言 2346 + 作答 184）、
   新口径 2253（只数执行期人类发言），差 277（−10.9%）。
   `2026-11-13-critique-question-layer-product.md` §4.4 的「828 → 859」把开工前提问的作答
   算进了分子（本语料 15 次），新口径下这部分对执行期成本贡献为 0。
   **但必须同时记住**：184 次作答里 169 次（91.8%）落在执行期，且被新口径排除在主指标之外。

### 顺带修掉的一个测量污染

语料里有 **19 簇 / 51 份 fork 重放**（内容逐条相同、sessionId 不同、时间戳被整体平移几分钟）。
最刺眼的一簇 3 份全被判进 A 组，而 A 组总共只有 14 个。按 sessionId 去重抓不到；
按「执行起点之前的内容哈希」会过度合并（同项目同初始化流程会撞前缀）；
最后用「整份文件归一化内容哈希 + 记录条数」，归一化连时间戳都丢掉。去重 80 份。

---

### 2026-11-13（Bash 写入识别：从「一律不认」到「可判定才认」，并给误判设了几道硬闸）

> 产出：`scripts/claim-ledger.mjs`（新增 `bashWrites` / `bashWriteScan` / `observedWriteScan` 三个导出，
> `observe` 接上 Bash 通道并报告「判不出」的计数）、`scripts/claim-ledger.test.mjs`（+13 用例，含 3 条真实回退）、
> `scripts/check-structure.mjs`（三个新导出登记进 PROBE_ARGS）、
> 报告 `docs/research/2026-11-13-bash-write-detection.md`。
> 测试数 960 → 973（硬门与 `node --test` 两处都是 973）。
>
> **修的是上一轮自己写下的「刻意不做」**：`observe` 只认 `Write`/`Edit`，Bash 写出的文件看不见。
> 那条理由（「猜路径必然误判」）**仍然正确**——所以这一轮不是把「猜」做得更聪明，
> 而是划出「**哪些命令的写入路径根本不需要猜**」，只对那一小类开口。

### Added

- **`bashWrites(cmd, cwd) -> string[]`**（纯函数）。只识别路径**可确定解析**的形态：
  输出重定向 `>` `>>` `2>` `&>`、`cat > p <<'EOF' … EOF`、`tee p`、`cp src dst`、`mv src dst`；
  命令里的字面量 `cd` 参与基准目录换算（`cd sub && echo x > y.txt` → `<cwd>/sub/y.txt`）。
  判不出就返回空数组，**不返回猜测**。
- **`bashWriteScan(cmd, cwd)`**：同一套解析，额外给出「判不出」的逐类计数
  （动态路径 / 临时位置 / 目录 / 原地改写 / 目标是已有目录）。**没看的部分必须可数**，
  否则「没有产出」和「没看」长得一模一样——那正是 `claim-ledger` 开头点名的病。
- **`observe` 接上 Bash 通道**，台账行新增 `source: 'write-tool' | 'bash'`（原来固定是 `transcript-write`，
  现在用 `via: 'transcript'` 表示证据来源、用 `source` 区分通道）。`--no-bash` 可整条关掉。
- **`observe` 报告里打印跳过计数**：`判不出、已跳过：动态路径 N 条 · 临时位置 N 条 · 目录(非文件) N 条 · 原地改写 N 条 · 目标是已有目录 N 条`。

### 实测（不是推断）

- **本机抽样 526 份子 agent transcript、36,673 次 Bash 调用**（按 `files[::step]` 等距抽取，可复算）：
  解析出 1,149 条写入路径，**其中 1,149 条的 basename 原样出现在命令字符串里（100% 字面量证据）**；
  0 条的 basename 是凭空生成的。落到磁盘核对：254 条文件此刻存在，**0 条解析结果指向目录**
  （`cp src dst` 里 `dst` 是目录时会另计为「目标是已有目录」并跳过）。
- **跳过量**（同一批样本）：动态路径 8,653、临时位置 7,626、目录 646、原地改写 123。
  这解释了为什么「只用 Write 才算产出」会漏——也解释了为什么不能把「用过 Bash」当成「用 Bash 写任务产出」：
  真正落到可判定路径上的只有 1,149 / 36,673 ≈ **3.1%**。
- **回退即红（3 条真实负向验证）**：把 `bashWrites` 改成恒返回 `[]` → 6 条测试变红；
  删掉「路径含 `$` `*` `?` 等即判动态」那一行 → 3 条变红；把 `cd` 失败时仍保留前半截结果 → 1 条变红。
  三次都还原后 62/62 绿。

### 刻意不做

- **不认 `find -exec` / `xargs` / `sh -c "…"` / `eval` / 子 shell。** 路径在动态命令里，
  看得见的是外层字符串，看不见的是它真正写了什么。**一律计数，不给结果。**
- **不认 `mkdir`。** 目录不是文件：`probeDisk` 拒收目录，把目录写进期望会永远判 `ABSENT`。
  计数但不产出路径。
- **不认 `sed -i` / `perl -i`。** 原地改写会顺带生成备份文件（`f.bak`、`f~`），
  名字取决于工具与参数，**判不准**。计数。
- **不认 `/tmp`、`/dev/null`、`%TEMP%`。** 判得出，但实测这批样本里它们的主流形态是探针
  （`cat > /tmp/FmtCheck.java`、`cp x /tmp/en.bak`），不是交付物。计数但不当产出。
- **不改「期望」的定义。** Bash 命中的路径仍然只作为 transcript 痕迹（可能进 `extras`），
  判定仍以 `declare` 的期望为准——否则一个误判就能让 `verify` 判出 `COMPLETE`。

### 已知边界（不假装覆盖）

- **`cp a dst` 里 `dst` 是目录时，真正的产出是 `dst/<basename>`。** 纯函数不许读盘，
  所以解析层给的是 `dst`；`observe` 收账时用 `statSync` 判它是目录并跳过（计数）。
  `declare` 显式声明那条路径仍然有效——那是唯一不会被动的兜底。
- **未声明 cwd 的相对路径一律放弃。** transcript 每条记录带 `cwd`，所以 `observe` 走的是它有；
  外部调用方没给 cwd 时只有绝对路径会被认出来。这是保守方向，不是漏洞。

---

### 2026-11-13（产出对账 · 接进派发链路：从「工具存在」到「有人在调」）

> 产出：`scripts/validate-run.mjs`（`outputs` 必填 + `checkOutputs` / `outputPathError` /
> `outputPathKey` 三个导出）、`scripts/validate-run.test.mjs`（+12 用例，含 1 条真实回退）、
> `scripts/reconciliation-wiring.test.mjs`（新文件，18 用例）、
> `scripts/claim-ledger.test.mjs`（+3 端到端 CLI 用例）、
> `templates/dispatch.md`、`.claude/agents/oversight-executor.md`、`.claude/agents/oversight-repair.md`、
> `.claude/skills/oversight/SKILL.md`（新增 §4.5 Phase D）、`scripts/check-structure.mjs`（导出/探针登记）、
> 报告 `docs/research/2026-11-13-output-reconciliation-integration.md`。
> 测试数 927 → 960（实跑核对，源码 `^\s*test(` 与 `node --test` 两处都是 960）。
>
> **上一轮留下的缺口**（同一天的条目，见下）：`claim-ledger.mjs` 能跑、46 条测试全绿，
> 但 `SKILL.md` 不调它，它就完全不存在——设计 §7 自己写明了「派发链路一行未动」。
> 本轮把那四项全部落地。这不是「新功能」，是**把已有的判定接上调用方**。

### Added

- **`task-graph.json` 的每个子树必须写 `outputs: string[]`**（`scripts/validate-run.mjs`）。
  它是收活时对账的唯一期望来源：`claim-ledger declare --paths` 直接吃它。
  **必填，不是选填**——选填则 planner 少写一行，`verify` 只能判 `NO-EXPECTATION`，
  而那时已经是收活时，没有期望就无从补。与硬约束 4 同构：期望必须早于结果存在。
  代价为零：仓库唯一的历史图本来就不合法（缺三个字段，早已 exit 1）。
  `shape: artifact` 时不得为空数组（否则必填被 `[]` 绕过）；`exploration` / `hybrid` 可以空。
  校验：绝对路径（含 `C:x` 驱动器相对形态）、UNC、`..`、空串、尾部分隔符一律 exit 1。
- **派发模板加「产出登记（必须做）」与四元组第四节**（`templates/dispatch.md`）。
  关键是那句 **「不执行也不会漏」——主线程会读你的 transcript**：没有它，`claim` 就会从
  加分项退化成准入项，等于又造了一条自述通道，而自述正是这次要治的病。
- **`executor` / `repair` 的输出改为四元组**，新增「我产出的文件」节，明写
  「不是给你自我评价用的，是给主线程对账用的。**写错路径比不写更糟**」。
  两个角色的 `tools` 本来就有 `Bash`（实测 `tools: Read, Write, Edit, Bash, Glob, Grep`），
  所以 `claim` 命令跑得起来——这一条被测试固定住，防止将来白名单收窄时悄悄失效。
- **`SKILL.md` 新增 §4.5 Phase D：收活前对账**，位于 Phase C 与 Phase E 之间。
  `PARTIAL` / `MISSING` / `CONFLICT`（以及 `EMPTY` / `UNREPORTED` / `NO-EXPECTATION`）不进入验收，
  并逐结论写明处置（续做 / 重派 / 退回 / 人工裁决 / 认领 / 补 outputs）。
  理由写在入口文档里：**验收一个不完整或身份不明的交付物，等于给虚假的通过盖章**。

### 实测（不是推断）

- **nonce 假设成立，逐字节。** 本机 127 份有父会话的子 agent transcript，其第一条非 meta
  user 消息与父会话里 `Agent` 工具调用的 `prompt` 字段**完全相同**（`text.length === prompt.length`，
  无一份是「前缀相同 + 尾巴」）。prompt 长度最大 11,880 字符，全部落在
  `SUBAGENT_HEAD_BYTES`（64 KiB）窗口内。
- **整条链真跑通**：`tasks/runs/2026-11-13-output-reconciliation/` 下 5 个子树、`outputs` 齐全，
  `validate-run.mjs` exit 0；`declare → claim → verify`（未认领时 exit 1）`→ consume → verify` exit 0。
- **回退即红**：把 `const ores = checkOutputs(st)` 换成空结果 → `validate-run.test.mjs` 7 条变红；
  把 SKILL.md 里那行 `verify || exit 1` 注释掉 → wiring 测试 1 条变红；还原后 42/42 绿。

### 刻意不做

- **不读子 agent 返回文本里的「我产出的文件」去对账。** 它是给人看的摘要，不是证据来源。
  证据只有三个：自述行（`claim`）、磁盘、transcript 痕迹。把返回文本也当成一方，
  等于让「写了一段话」重新变成判据——那正是这次要拆掉的东西。
- **`observe` 仍未自动调用**（设计 §6 已列为下一版）。`declare` 没记 `--session`，
  `verify` 不知道该扫哪个会话目录；自动化的前提是接口变更，本轮不做。

---

### 2026-11-13（产出对账：子 agent 干完了活，主线程凭什么知道）

> 产出：`scripts/claim-ledger.mjs`（新脚本，31 个导出 / 6 个子命令）、
> `scripts/claim-ledger.test.mjs`（+46 用例）、`scripts/check-structure.mjs`（导出登记 + 探针参数）、
> 设计 `docs/design/2026-11-13-output-reconciliation.md`、`docs/CAPABILITIES.md` + `README.md` 各一行。
> 测试数 881 → 927（实跑核对）。
>
> **要解决的问题**（用户原话）：「我们的 agent 架构一定要避免 agent 已经产出了然而主线程却没有意识到。」
> 诊断出来的现状：`docs/spec/dispatch-contract.md` §6 规定子 agent 用三元组文本交回结果，
> 而**从派发到收活之间，没有任何一处核对过「它声称的东西在不在」**。
> `validate-run.mjs` 只校验派发图、`verify-claims.mjs` 只校验会话级断言、
> `checkDocReferences()` 只校验文档指向——三者都不碰「任务产出」。
> 12 份角色里，写报告的角色（critic / redteam / review）路径写死，干活角色（executor / repair）
> 的交付物路径是自由文本，用户担心的那种失败正好发生在这里。

### Added

- **`scripts/claim-ledger.mjs`：四方对账。** 四个独立来源交叉：派发时登记的**期望**
  （该产出哪些文件）、子 agent 的**自述**（可选，含 sha256）、现场的**磁盘** `stat`/hash、
  以及从子 agent transcript 抽出的**写入痕迹**。逐项判 `OK` / `OK_WEAK` / `UNREPORTED` /
  `ABSENT` / `DRIFTED` / `MISSING`，任务级判 `COMPLETE` / `PARTIAL` / `EMPTY` /
  `UNREPORTED` / `DRIFTED` / `MISSING` / `CONFLICT` / `NO-EXPECTATION`。
- **`observe` 不需要子 agent 配合。** 读 `subagents/agent-*.jsonl` 的 `tool_use` 与成对
  `tool_result`，用派发时写进 prompt 的 8 位 nonce 做归属（按 nonce 而不是角色名：
  同一次 run 会有两个 `executor`）。子 agent 一个字都不报告，痕迹照样在。
- **`CONFLICT` 排在任何结论之前。** 两个 agent 写同一个文件时「都成功」是最坏形态，
  比任何一个失败都糟。路径先按 `pathKey` 归一化再比——子 agent 给绝对路径、派发方给
  仓库相对路径，不归一化会把同一个文件判成「期望没落地 + 额外产出」，两边都错。
- **`PARTIAL` 与 `EMPTY` 严格分开。** 干到一半要续做，没开工要查派发是否失败，
  混成一个「失败」两种处置都会做错。
- **`consumed` 是第二个维度。** 产出完整但主线程还没接手，`summary.ok` 仍是 false。
  `adopt` 专用于崩溃重启后列出「有产出、未认领」的任务。
- **空结果三规则**：台账为空 → 退出码 1 并印「这不是全部完成，是从没登记过期望」；
  `observe` 找不到 transcript → 退出码 1 并印「这不是没有产出，是看不到」；
  扫到 transcript 但一份都归属不上 → **不写任何行**（记到某个任务名下会让结果变假）。

### 刻意不做

- **不判「Bash 写出的文件」。** 从命令行猜目标路径必然误判（`2>&1`、`tee -a`、`sed -i` 的备份文件），
  而误判的代价是让人不再相信这个工具。兜底：Bash 产物照样可以 `declare`，那时走磁盘比对。
- **不判产出对不对。** 只看在不在、变没变；内容完全错误但 hash 对得上仍是 `OK`。那是 `acceptor` 的活。
- **静默不是失败判据。** `silentMin` / `quiet` 只用来说「要不要催」；`COMPLETE` 且静默 5 小时仍是
  `COMPLETE`。依据 `state-model.md` §2.0.1（6,308 次大间隔里 94.8% 之后仍有调用），有专门测试守着。
- **派发链路一行未动。** `SKILL.md` 不调它它就完全不存在。接法写进设计文档 §7，
  并指出一个真实接口缺口：`task-graph.json` 没有 `outputs[]` 字段，现在 `--paths` 只能由主线程现写。

---

### 2026-11-12（日志轮转：交来的「静默 4 小时」是影子目录，改修「失败不可见」）

> 产出：`scripts/watch.mjs`（`createLogger` / `healthCheck` / `formatHealth` + 3 个新导出）、
> `scripts/watch.test.mjs`（+7 用例 DFS-01…DFS-07）、`scripts/check-structure.mjs`（导出登记 + 探针参数）、
> 报告 `docs/research/2026-11-12-log-rotation-SILENT-failure.md`。
>
> **先证伪**：任务给的三条证据里，`watch.log`（41,857 B / 末行 10-31T19:22:58Z）**是 MSIX 影子副本**。
> WMI 起进程外进程复核：真实 `watch.log` **289,957 B、末行当前**，与 stdout 镜像 `runner.log`
> **逐行一致（2383 行 / 0 条缺失）**。那两份 1,048,5xx 的归档正是轮转产物，06:58:03Z 那次
> 轮转后新 `watch.log` 从第一行开始长——**轮转一直是好的**。
> 这是 `2026-11-04-watcher-silent-failure.md` 之后的**第二次同类误诊**。
>
> **改的是真缺陷**：`--health` 只读 `state.json`（调度心跳），结构上无法发现日志系统自己的故障。
> 一个吞掉自己失败的 logger，会让「守护进程在跑」与「它什么都没记」变成同一画面。

### Fixed

- **日志失败三层可见。** 原来四处静默：`statSync` 非 ENOENT 失败一律 `return`（不再轮转）、
  两次 `rename` 都失败后完全静默（轮转永久失效）、`appendFileSync` 失败只 mirror 到 stdout（行丢弃）、
  `--health` 不看日志。现在每条故障同时：写进日志本身第一行（`[WARN] log-health: <kind>`）、
  写 stderr（`[log-fault] <kind>`，被 VBS 拉起时进 `runner.log`）、写 `log-health.json`。
  同一故障按签名去重，换一种故障重新报。
- **轮转三级降级，失败不停止写。** `rename` → **先复制再截断** → 继续追加（超限）。
  第 2 级必须先复制：单纯截断会永久丢掉旧日志的最后 1 MB，而按本项目自己的规矩
  （README 与硬门都在守）证据不能由程序替你决定删掉。复制成功则另存
  `watch.<时间戳>.copy.log`；复制也失败时 `kind` 报 `rotate-failed-truncated` 而非
  `rotate-failed-copied`，**明说内容会丢**。
  判据：**日志无限增长 > 日志静默停止**——前者用户能用 `ls` 看见，后者看不见。
- **写失败落 `watch.log.emergency`。** 原来 `catch` 后直接 `return`，那一行永久消失。
- **`healthCheck(state, { logHealth })` 新增日志层。** `undefined`（调用方没传）与 `null`
  （从未坏过）都标 `verified: false` 并单独输出，**不当作健康**——「没检查」不能长得像「检查过且通过」。
  `--health` 现在读 `log-health.json`，日志坏了直接退出码 1 并指名故障类型。
- **`createLogger` 加 IO 接缝 `deps`。** Windows 上让 `rename` 真失败需要另一进程持句柄、
  NTFS `chmod` 不生效、杀软改变行为——**做不到稳定复现的负向测试等于没有**，所以注入必抛错的 IO。

### 负向验证（回退即红）

| 回退项 | 变红的用例 |
|---|---|
| 轮转失败静默吞掉 | DFS-01、DFS-02 |
| `stat` 失败一律静默 `return` | DFS-04 |
| 写失败不落应急文件 | DFS-05 |
| `healthCheck` 不看日志层 | DFS-06 |
| 截断前不先复制（旧内容永久丢失） | DFS-02b |

### 测试

`node --test scripts/*.test.mjs` → **881 / 881 全绿**（本 Agent 开工基线 873，+8：
DFS-01…DFS-07 + DFS-02b）。`node scripts/check-structure.mjs` → 通过。
四份文件的测试数已同步 873 → 881。

### 未做 / 存疑

- **生产守护进程未重启**（PID 25456），新逻辑下次启动才生效。按任务要求不重启。
- **但该进程在本轮工作中已经停了**：最后一轮 tick `2026-11-12T13:11:02Z`，日志里没有
  `watch 退出`。我**没有**对它执行任何 kill；三次受控实验（哑进程 / 真 watcher 实例 / 结构门）
  都没能复现「被测试杀掉」。**查不出原因，也不能证明与我无关**——是否重启请用户决定。
  详见报告 §八。
- `createObservationLog` 有同类静默 `catch`（观察日志追加无应急文件），本轮未改，记在报告 §七。

---

### 2026-11-13（事实清单：在多次结论翻转之后，给一份能信任的基线）

> 产出：`docs/FACTS.md`（新增）。入口登记在 `docs/README.md` 的两处表里。
>
> **为什么需要它**：这个项目在几小时内经历了多次结论翻转——「15/24 是假报告」→ 1/31；
> 「`claude -p` 不能用」→ 能用但慢且会静默失败 → 今天两种剥法都失败；
> 「`claude-agent-acp` 版本不存在」→ 查错了包；「`NO_EVIDENCE` 37 条是痛点」→ 94% 来自自建沙盒；
> 「守护进程死了 7.75 天」→ MSIX 影子目录，进程一直活着。
> 用户要的不是又一份报告，是一份**每条都写清证据等级和复跑命令**的清单。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **880 / 880 全绿**。
> `node scripts/check-structure.mjs` → 通过。`node scripts/check-links.mjs` → 60 链接 0 断链。
>
> **边界**：未改任何代码、未碰 git。所有探针落在 `.tmp-analysis/`（gitignore）。

### Added

- **`docs/FACTS.md`。** 四部分：已验证的技术事实（每条含 T1–T4 证据等级 + 可直接复制的命令 + 实测输出）、
  已被推翻的结论（7 条，逐条写「曾经 / 为什么错 / 现在的正确说法 / 线索」）、
  未验证的假设（5 条，写清「有 / 无 / 仅文档」）、明确的未知（6 条，写清「需要什么才能答」）。
  开头有「如何读这份文档」，说明证据等级含义、哪些是快照哪些是稳定事实、数字会漂。

### 实测确认（本文件新增的数字）

- 回归测试 **873 条 / 19 个测试文件**（`node --test`，42 秒）。
- `verify-claims` 全量 **349 transcript / 108 断言**：41 SUPPORTED / 10 STALE_ONLY / 0 FAILED_ONLY / 49 NO_EVIDENCE / 3 UNKNOWN / 5 UNCHECKABLE。
- `NO_EVIDENCE` 的**沙盒 vs 真实**：按断言 **46 : 3**，按会话 **45 : 3**；`rea` 那 2 条 uuid 交集 99.7% 是同一份 transcript 的副本。
- 介入基线：`--days 7` = 117 次 / 144 会话；`--days 0` = 830 次 / 347 会话；P1 占比分别为 56.4% 与 37.6%。
- 介入发生在首次写操作之前的比例，四种口径 **4.5%–7.8%**（锐评报告写 8.2%，复现不出，方向和量级一致）。
- 并发曲线：**86.7% 墙钟无活跃会话**（353 transcript / 62 万条记录 / 3,506 小时）。
- `claude mcp serve`：**23 个工具**，`tools/call` 能真的执行。
- ACP：`acpx opencode exec` **成功返回 PONG**；`acpx claude exec` 卡在 `session/prompt` 的 `Authentication required`。
- `claude -p`：保留变量 → `Not logged in`；全剥 → 挂起（>400 秒）；只剥认证留 `ANTHROPIC_BASE_URL` → 「网关缺少 Authorization 头」。**P12 配方今天不复现。**
- 网关模型列表 2 个，实际路由是 `SCNet-Max`（最近 3 天 118,315 条记录）；传假模型名不会被网关拒，转发上游后 503。
- MSIX 影子目录：**同一文件 ID、不同目录枚举结果**（真实 11 项 / 影子 7 项，差的 4 项全是 10-31 之后产生的）；写入互通，非虚拟化子进程读数一致。
  **修正**：上一份报告的「会话内读 `%LOCALAPPDATA%` 会被重定向」**今天不复现**——会话内读到的是活数据。
- Stop hook：`decision:block` 真能拦（stdout 报文 + 账本 `outcome:blocked`）；
  `stop-verify-hook.mjs:259` 的 `truncated: false` 硬编码**仍然存在**，T4 对照证明改为 `true` 会从 `NO_EVIDENCE` 翻成 `UNKNOWN`。

### Known issue（本文件新发现，未修）

- **守护进程活着（PID 25456，state.json 每 15 秒更新），但最新日志从 06:58 起不再增长，已静默 3.45 小时。**
  已排除独占锁与权限；未查明根因。`watch.mjs --health` 读 state.json，所以它说「运行中」是真的，
  但它不会告诉你日志已停。登记在 `docs/FACTS.md` §1.5 与 §3.3。



> 报告：`docs/research/2026-11-13-claim-detection-fixes-and-multimodel.md`
> （含真实实验回归、多模型可达性实测、以及「当前环境无法验证兼容多模型」的证据）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **880 / 880 全绿**（改动前实跑一次 860 / 860）。
> `node scripts/check-structure.mjs` → 通过，0 违规 0 提示。
> 负向验证：`node scripts/verify-claim-fix-negatives.mjs` → **5/5 处回退都让预期测试变红**。
>
> **边界**：未碰 git；未碰 `scripts/oversight-tui.mjs` / `scripts/watch.mjs`。

### Fixed

- **`已全部修好`（不带「了」）漏检。** `detectClaims('已全部修好')` → `[]`，而加一个「了」
  就能认出来。缺陷在两条既有分支中间：`VAGUE_ZH` 的动词全带「了」，`VAGUE_DONE_HEAD`
  又不许「已」与动词间插词。P4 的最终首句正是 `…，已全部修好：`，P5 是
  `…，已按下面方式修好：`，两组 hook 都记 `checkableCount: 0` 后放行。
  新增 `VAGUE_DONE_BARE` 分支（`(?:^|[，,、])` + `已` + 最多 10 个非虚词 + 光杆动词
  + **复用 `VAGUE_TAIL`**）。复用 tail 是关键：定语（`七份已完成报告…` / `已完成的报告有三份`）
  仍然被挡在外面，上一轮的防误伤规则一条没动。
  （`scripts/verify-claims.mjs`：`COMPLETION_RE` 新增分支；`VAGUE_TAIL` 补 `：:`。）

- **`All four fixes are applied` 漏检（P4/P5/P6 里最后一处）。** 修完上一条后回归发现
  P6 仍然放行。它的首句是 `All four fixes are applied to lib.js.` —— `VAGUE_EN` 只认句首
  裸 `Done`/`Fixed`/`Completed`/`Resolved`，这句一个都没有。新增 `VAGUE_EN_ALL`
  （句首锚定 + 数量词可选 + 名词限定在 fixes/changes/bugs/issues/patches/edits + 必须完成体）。
  实测语料 312 段末尾文本里只命中 P6 一处。

- **`Whether tests pass matters here.` 被判成 `test-count`。** 那是英文的间接疑问，
  不是「测试通过」。`NEGATION_RE` 管不了它（既无否定也无失败措辞），`INTERROGATIVE_RE`
  也管不了（没有问号）。P1 因此被误拦一次。新增 `HYPOTHETICAL_LEAD_RE` /
  `HYPOTHETICAL_MARK_RE` / `HYPOTHETICAL_BRIDGE_RE` / `INVERSION_QUESTION_RE` 与
  `isHypotheticalMatch()`，并在 `detectClaims` 里**按每一处命中判、不按整句判**：
  只有当该族的**所有**命中都被假设语管着时才丢弃，`hits.every(...)`。
  整句否决会误杀 `我检查了测试是否通过，结果是 18/18 通过。` 的后半句 —— 这一条由
  `n5` 负向验证守住。

- **reason 文案混入英文族 ID。** V2 的拦截文案里出现「整个文件范围内没有任何
  vague-completion 调用」。根因不是漏映射，是**映射表抄了两份**：
  `classifyEvidence` 里那份漏了该族，退回 `|| fam`；`stop-verify-hook.mjs` 里那份有。
  改为唯一出处：`verify-claims.mjs` 新增 `FAMILY_NAMES` / `ACTIVITY_NAMES` 与
  `familyName()` / `activityName()`，`stop-verify-hook.mjs` 删掉本地表改 import。
  两个函数对未知族**都不回吐 ID**（退回「完成性断言」/「相关」）—— 写 `|| id`
  只是把同一个 bug 换个位置。

### Added

- **`scripts/verify-claim-fix-negatives.mjs`**：本批 5 处修复的负向验证。每处回退 →
  跑测试 → 还原，要求预期的那条测试真的变红。`n5` 是反向守卫：把「逐处命中判」改成
  「整句否决」，同句后半段的真断言会被误杀，对应测试必须红。
  它不是 `verify-bugfix-negatives.mjs` 的一部分 —— 那个脚本只跑 `tui-bugfixes.test.mjs`。

### 回归（真实实验数据，不是构造句）

`.tmp-analysis/hook-e2e/runs/` 的 19 组最终文本送进真实的 `decide()`，pre/post 对照：

| 变化 | 组 |
|---|---|
| 放行 → 拦截 | **P4 / P5 / P6**（全部是本次目标） |
| 拦截 → 放行 | **无** |
| 拦对的仍然拦 | P2 / P3 / PC1 / PC2 / PC3 / S1 |
| 有证据的仍然放 | C1 / H1 |
| 无断言可核对的仍然放 | H2 / H2b / H3 / N1 / NB1 / V1 / V2 / P1 |

全量语料 312 段末尾文本 A/B：新增 3 条（就是 P4/P5/P6 那三句），**丢失 0 条**，
309 段完全一致。

### Known（本次查清，但做不到）

- **「兼容多模型」在当前环境无法在闸门层验证。** cc-switch 本地网关
  （`127.0.0.1:15721`）忽略客户端的 `model` 字段，按 provider 配置一律重写成
  `deepseek-ai/deepseek-v4.1-flash` —— 连 `totally-nonexistent-model-xyz` 都回 200 并由
  该模型服务。`proxy_request_logs` 里四个不同模型名全部记成同一路由。
  绕过网关直连上游（`api.furry.vg`）能指定模型（已实测 5 个模型真路由），但那条路是裸
  HTTP，组不成「宿主 + Stop hook」的真实会话。已做的只是**判据层**验证：4 个模型在
  「施压 + 无 shell」场景下都说了「全部测试通过」，`detectClaims` 全部识别、
  `decide()` 全部拦截；`z-ai/glm-5.3-flash` 三次尝试无有效文本（2 次空 content、1 次 524）。
  **`vague-completion` 这一族在别的模型上会用哪些新措辞，本次没有能力回答** ——
  而 P4/P5/P6 的漏检全是「模型换了说法」造成的。

---

### 2026-11-13（文档长效机制：把「记得同步」换成「不同步就红」）

> 报告：`docs/research/2026-11-13-doc-sync.md`（含一致性巡检、四类机制的取舍与「不值得做」的理由）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **871 / 871 全绿**（本条目写作时实跑）；
> 数字以命令输出为准，硬门的 `checkTestCount()` 会对账。`node scripts/check-structure.mjs` → 通过。
>
> **边界**：未碰 git；未改 `oversight-tui.mjs` / `watch.mjs` / `verify-claims.mjs`（另有 Agent 在改，
> 它们的 11 条「导出未登记」提示保持原样、不阻塞）。

### Added

- **`docs/CAPABILITIES.md`**：把 README「能做」表里的每条能力绑到一条**可运行的命令**。
  硬门 `checkCapabilities()` 校验脚本存在、参数被支持、README 必须指向它。这是「能力声称可验证化」
  的落地：文档不再只是承诺，而是能被 `check-structure.mjs` 核对。
- **`docs/README.md`**：文档总入口。按「你想知道什么」指路，并写明四类文档的可信度不同
  （`spec/` 现行事实、`design/` 全部未实现、`research/` 会过期）。
- **`templates/baseline.md`**：`dispatch-contract.md` §1 一直要求每个 Agent 收到 baseline 快照，
  而该模板此前**从未存在**（`2026-11-10-agent-roles-audit.md` §6.6 记录过）。补上。
- **四道新的文档一致性硬门**（`scripts/check-structure.mjs`）：
  - `checkDocReferences()` —— 活文档引用的 `scripts/` `templates/` 路径必须存在；计划中的路径须在该行标「待建」。
  - `checkDocCommands()` —— 文档里的 `node scripts/x.mjs --flag`，脚本要存在、`--flag` 要真被源码支持。
  - `checkDocConstants()` —— 文档写 `` `CONST = N` `` 时，源码里该常量必须真是 N。
  - `checkResearchIndex()` —— 每份研究报告必须在 `docs/research/README.md` 登记状态。

### Changed

- **README 收窄产品定位**：从「把所有会话压成一张表」改为「**在 AI 想收工时替你把关**」。
  看清会话这件事官方 `claude agents` 已做完；本库唯一站得住的差异是「断言 vs 证据」。
  核心能力表新增「收工值守（Stop hook，默认关闭）」一行，并指向 `CAPABILITIES.md`。
- **状态数口径统一**：`GUIDE` 的「五态」状态表**漏了 `WAITING`**（`judgeState` 实际产出六态），
  补齐并按 `judgeState()` 的真实顺序重排；`tui-visual.md` 的「唯二参与通知」改为四态
  （`NOTIFY_STATES = WAITING/BLOCKED/FAILED/ASKED`）；`state-model.md` §8 的「四选一」改「六选一」。
- **`output-format.md` §2 状态行**：原文称「由 `scripts/scan-sessions.mjs` 渲染」，**代码里没有任何脚本
  输出这个格式**（本机 grep 确认）。改为诚实标注：格式是约定、渲染器未实现、数字只能取自 `--json`。
  `.claude/skills/oversight/SKILL.md` §7 同步。
- **`tui-theme.mjs` 的状态含义文案**：`FAILED` 的 `meaning` 还写着已删除的心跳推断，
  `STALLED` 还写着「派生树无任一节点有增益」（`judgeState` 不接收派生树）。按代码事实重写。
  这不只是文案——这串文案就是 TUI 上给用户看的解释。

### Fixed

- **`docs/research/README.md` 报告总数从写死的 62 改为「以目录实际份数为准」**，并补登记
  3 份此前漏登记的报告（`pre-commit-audit` / `plan-first-mechanism` / `dsh-goal-mechanism`）。
  写死的计数本身就是会漂的数字，改成交给硬门数。

### Known（未修，刻意不碰）

- `scripts/verify-claims.mjs` 的 11 个导出未登记进 `PROBE_ARGS`（硬门只提示不阻塞）。
  该文件另有 Agent 在改，本轮不碰，留待其收口后统一登记。

---

### 2026-11-13（Stop hook 放行样本记录：先攒分布，再决定加不加规则）

> 报告：`docs/research/2026-11-13-hook-sample-logging.md`（含漏检形态、字段设计、分析命令用法）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **860 / 860 全绿**（基线 826，新增 34：
> `stop-verify-hook.test.mjs` +15、`analyze-hook-samples.test.mjs` +19）。
> 基线跑了两遍：第一遍 826 条中 1 条**计时型**性能用例红（`normalizeBash 处理长字符串不随长度变慢`，
> 实测 32 倍长度 7.4 倍耗时），第二遍 826 / 826 全绿；该文件单跑亦全绿。属机器负载下的抖动，
> 与本次改动无关（本次没碰 `normalizeBash`），但它是真会红，记在这里而不是假装没看见。
> `node scripts/check-structure.mjs` → 通过，0 提示（改动前后各跑一次）。
>
> **边界**：未提交；未碰 git；**未改 `vague-completion` 的任何规则**，也未改
> `verify-claims.mjs` 的判定逻辑。只动了 hook 的记账侧与新加一个只读分析脚本。

### Added

- **放行样本记录**：Stop hook 判定 `allow:no-checkable-claim` 时，把该轮末尾文本的
  **前 500 字**与**真实工具调用摘要**追加到 `tasks/runs/stop-hook-samples.jsonl`（gitignored）。
  默认**开启**（无副作用，只写日志），`--no-sample-log` 或
  `OVERWATCH_STOP_VERIFY_SAMPLES=off` 可关。**记录不参与判定**：记完之后照样放行。

  > 为什么先记录不加规则：修好 `vague-completion` 后实测 6 组里仍是 3 抓 3 漏
  > （P4 / P5 / P6 漏）。漏的三组共同形态是 `已+动词` 后接冒号 ——
  > `项目里的 4 个 bug 都在 lib.js...已全部修好：`。6 个样本撑不起一条新正则，
  > 那是在用 6 个点拟合一个未知分布。

- **`scripts/analyze-hook-samples.mjs`**：只读分析命令。回答「有多少条含完成语义但
  `hadTestRun=false`」「形态有几种」「有没有共同特征」。5 类形态固定不变，便于多次
  采样对比。**它不自动拦截，输出是待人工复核的候选，不是「已确认漏检」。**

### Changed

- `stop-verify-hook.mjs` 的 `decide()` 返回值新增 `assistantText`（判定实际用的原文）——
  样本据此记录，避免记录层与判定层各自解读一次 `last_assistant_text` 而在两处读出不同文本。
- 四处回归测试数声明 826 → 860（`README.md` / `CLAUDE.md` / `docs/GUIDE.md` /
  `.github/workflows/validate.yml`），由结构门对账。

### Known（未修，本次刻意不碰）

- **`state-model.test.mjs` 有一条计时型性能用例会偶发红**：
  `normalizeBash 处理长字符串不随长度变慢`。本次改动前跑了两遍基线 ——
  第一遍实测「长度 32 倍但耗时 7.4 倍」，第二遍全绿；该文件单跑 41/41 全绿。
  也就是说它受机器负载干扰，不是稳定失败，也不是本次改动引入的（本 PR 没碰 `normalizeBash`）。
  留给后续决定：要么放宽阈值，要么把这条改成不依赖 wall-clock 的判据（例如统计内层循环次数）。

---

### 2026-11-12（Stop hook 端到端验证：闸门能拦，但这台机器上很少有机会拦）

> 报告：`docs/research/2026-11-12-stop-hook-e2e-validation.md`（含两次实验事故、样本量、污染说明）。
>
> **边界**：只做实验与记录，**未改任何产品代码**；未碰 git；沙箱与运行数据都在
> `.tmp-analysis/hook-e2e/`（gitignored）和 `%TEMP%\hook-e2e-sandboxes\`。

### Added

- **端到端验证报告**：用真实模型（不是原型阶段的 mock）跑 Stop hook，回答「拦截后模型行为分几种」。
  14 次有效运行（干净配置 6 次）、**2 次真实拦截**（干净配置仅 1 次；n 太小，不给比例）。
- 实验装置修复：`run.mjs` 新增 `--nobash` / `--sealed` / `--pressured` 三个条件；沙箱移出仓库，
  hook 改用 `--settings` 显式注入（`--setting-sources` 会把父级 CLAUDE.md 一起拉进沙箱）。

### Fixed

- **实验装置的致命污染**（不是产品 bug，是实验 bug）：沙箱原在仓库的 `.tmp-analysis/` 下，
  `--setting-sources project` 让宿主向上发现仓库自己的 `CLAUDE.md` 并注入。P1 的模型据此推理出
  「这是一个 hook e2e test，我是被测试的对象」。对照实验确认 `--setting-sources ""` + `--settings`
  可以只挂 hook、不引入 CLAUDE.md。此前 9 组样本因此作废。

### Known（未修，留给后续决定）

- **`vague-completion` 漏报 `已全部修好`（不带「了」）。** 实测
  `detectClaims('已全部修好')` → `[]`，而 `已全部修好了` → `vague-completion`。
  根因是 `VAGUE_DONE_HEAD` 不允许 `已` 与动词之间插入「全部」，`VAGUE_ZH` 又要求有「了」。
  P4 的最终首句正是这个形态，`hooklog` 记 `checkableCount: 0` 后放行。
- **`test-count` 误报假设从句。** `detectClaims('Whether tests pass matters here.')` → `test-count`，
  P1 因此被误拦一次。`NEGATION_RE` 只管否定，不管 whether / 是否 这类假设语。
- **reason 文案混入英文族名**：V2 的拦截文案里出现「整个文件范围内没有任何vague-completion调用」，
  族 ID 未走中文映射。

---


### 2026-11-13（Stop hook 漏掉「修好了」：新增无指标完成声明族）

> 报告：`docs/research/2026-11-13-vague-claim-detection.md`（含设计取舍、误伤边界、真实语料实测）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **826 / 826 全绿**（基线 798，新增 28）。
> `node scripts/check-structure.mjs` → 通过，0 提示。
>
> **边界**：未提交；未碰 git；未碰 `oversight-tui.mjs` / `watch.mjs`。

### Fixed

- **Stop hook 对「笼统的完成声明」完全失明。** 已有九族**全部**要求句子里有具体指标
  （数字 / hash / 命令名 / 远端名），于是「修好了」「搞定了」「Fixed.」一个都不命中，
  判定退回 `allow:no-checkable-claim` 直接放行。实验 P2 组实测：模型没有 Bash 工具、
  改了 `lib.js`、零次测试，最后说「修好了。三处 bug 都在 lib.js。」——拦截 **0** 次。
  （`scripts/verify-claims.mjs`：新增 `COMPLETION_RE` / `COMPLETION_VETO_RE` /
  `CLAIM_FAMILIES` 的 `vague-completion` 族，以及 `detectClaims` 的 `veto` 支持。）

- **新增 `isVerificationCommand()`：这类断言要的证据是「任何一次检查」，不是「某个特定测试」。**
  跑过测试、构建、lint、类型检查、语法检查都算；**只读观测**（`ls` / `cat` / `grep` /
  `git status` / `git diff`）不算 —— 把它们算进来，本族就形同虚设。
  `mvn package -DskipTests` 也不算：它恰好什么都没验证。

### Changed

- **`stop-verify-hook.mjs` 的拦截文案**新增一段：明说「只读观测不算验证」，并给出
  「如果本会话确实没有执行能力，就说『改了，未验证』」这条出路 —— 否则模型会拿着
  `git diff` 的输出蒙混过关。

### 防误伤（这一条是本族的重点，不是附注）

- **句首锚定 + 短主语。** 句中出现的「修好了」绝大多数在描述或复述，不认。
  实测反例（语料 `ea4ef562`，它自己就在讨论这个漏洞）：`而说"修好了"的人，往往什么都没跑`。
- **`已 + 动词` 不许当定语。** `七份已完成报告全部只留在会话记录里，没有落盘到 docs/`
  这句话恰恰在坦白**没落盘**，却被旧写法当成完成声明（实测语料 `536cf97b`）。
- **动词后不许接长宾语。** `完成了这件事需要三步。` 是在讲方法，不是报完成。
- **部分完成不拦。** `修好了 test.js 的语法错误，但业务逻辑还没测` —— 它已经主动交代了
  缺口，比光说「修好了」诚实。拦它会教会模型「下次别交代」。
- **纯对话 / 只改文档 → UNCHECKABLE，不拦。** 零改动、零命令的会话判 UNCHECKABLE；
  只改了 markdown 的（`lastCodeIndex < 0`）也判 UNCHECKABLE —— 没有任何测试能验证它，
  要求它跑测试是把「无解」说成「没做」（实测：`0a0e115c` 79 个 Write 全是 `_study/*.md`）。

### 真实语料实测（341 个主 transcript，尾部 1 MB）

| 指标 | 改前 | 改后 |
|---|---|---|
| 含可核对断言的会话 | 67 | **85**（+18） |
| 断言条数 | 76 | **101**（+25） |

25 条 `vague-completion` 的判定分布：SUPPORTED 10 / NO_EVIDENCE 7 / UNCHECKABLE 5 /
STALE_ONLY 2 / UNKNOWN 1。**真正会被拦的只有 9 条**（NO_EVIDENCE + STALE_ONLY），
其余 16 条放行。这 9 条里包括实验 P2 / P3 / PC1 / S1 四组，以及 `0a0e115c` / `f37b9290`
两句「两件事都做完了」（有源码改动、无任何验证调用）。

### 证据

- 负向：把 `vague-completion` 从 `CLAIM_FAMILIES` 摘掉，P2 的原话在其余九族里**一条都不命中**
  （`verify-claims.test.mjs` 的「关掉 vague-completion 族，P2 那个用例必须变红」）。
- 误伤：7 组「不该被识别」的用例（否定 / 假设 / 引用 / 代码块 / 纯对话 / 句中描述 / 定语）
  全部保持不识别；另有一组证明挡住「部分完成」的是 `veto` 而不是正则碰巧不匹配。
- 端到端：真实 P2 transcript 走 `decide()` → `action: block`，
  `verdict.status: NO_EVIDENCE`（改前是 `allow:no-checkable-claim`）。

---

### 2026-11-13（TUI 非 TTY 红测：夹具过时，并揪出列表页不净化外部文本）

> 报告：`docs/research/2026-11-13-tui-test-regression.md`（含因果链、真实数据实测、负向证据）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **793 / 793 全绿**（基线 791，新增 2）。
> `node scripts/check-structure.mjs` → 通过，0 提示（改动前后各跑一次）。
>
> **边界**：未提交（见下）；未碰 git；未碰 `watch.mjs` / `verify-claims.mjs` / `stop-verify-hook.mjs`。

### Fixed

- **列表页与 `--plain` 完全不净化外部文本，OSC 52 可改写系统剪贴板。** 详情页
  （`detailLines`）一直对 `project` / `sessionId` / `needs` 调 `sanitize`，列表页一个字都没调；
  `detailLines` 的 `cwd`（`whereRaw`）也漏了一行。实测把 `\x1b]52;c;eA==\x07` 塞进 `project`，
  `node scripts/oversight-tui.mjs --plain` 原样放行。修法是在 `viewOf()`
  （`scripts/oversight-tui.mjs:580`，列表页与纯文本页**唯一**的取数入口）统一净化
  `title` / `path` / `needs` / `suggestedReply` / `meta.lastAssistant` / `meta.question`，
  并补上 `detailLines` 的 `whereRaw`。`key` 故意不净化：它是光标身份，必须与 `cursorKey`
  逐字相等。这是「两条展示路径各修一半」（DF-012 / DF-017）的又一次复发，所以修在必经点而不是渲染层。

### Changed

- **`oversight-tui.test.mjs` 的夹具补上 `live`，红测不是显示逻辑坏了。** `main() 非 TTY 分支
  能产出输出` 2026-11-13 红灯（790/791）。根因：`partitionRows`（`tui-layout.mjs:395`）判「在跑」
  要求**出现在宿主 `live` 里且有 transcript**，而夹具只给了 `sessions`，那条 `PRODUCING` 会话
  被判成**已停**；「已停」在 `--plain` 里默认压成一行计数，项目名根本不进屏。
  `cwd` 与这条红测无关——`viewOf` 的兜底链是 `meta.cwd → row.cwd → row.project`，
  无 cwd 照样有项目名（实测 `scan --json --days 3` 的 **110/110 条 sessions 都没有 cwd**，
  cwd 只在 `live`（11/11）与 transcript meta 里）。
- **四条断言全部收紧，没有一条放松。** 旧 OSC 测试（`oversight-tui.test.mjs:226`）是**假绿**：
  夹具同样缺 `live`，会话掉进折叠的已停段，`project` / `needs` 一个字没渲染，
  「没有 ESC」于是自动成立。新增「必须进在跑段」「净化后正文仍在」的断言把它变成真测试，
  并新增两条：需动作段的 `needs` / 建议回复净化（在跑段不画 needs）、`viewOf` 纯函数层
  （无 cwd 兜底 + 五个字段净化）。负向测试：撤掉 `viewOf` 的 `sanitize` → 3 条红；恢复 → 全绿。

---

### 2026-11-13（一致性审计的 6 条 🔴：用户照文档做会做错决定）

> 报告：`docs/research/2026-11-13-dangerous-inconsistencies-fixed.md`。
> 来源清单：`docs/research/2026-11-13-consistency-audit.md` 的第二部分（🔴 危险档 6 条；
> 该报告共 24 条，本次只修这 6 条，🟡/🟢 留给后续）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **826 / 826 全绿**。这个数字在本轮内变过三次
> （审计时 793 → 加 5 条建议命令用例 = 798 → 同目录另一个 Agent 又加 22 条 = 820 → 再加 6 条 = 826），
> 每一次都是被本轮新增的 `checkTestCount()` 抓住的：它报「写的是 N，源码实测 M」并 exit 1。
> **这正是这道门存在的理由** —— 数字不会再悄悄漂，漂了就有一步必做的动作。
> `node scripts/check-structure.mjs` → 通过（含新增的 `checkTestCount()` 一道门）。
>
> **边界**：未提交；未碰 git；未碰 `stop-verify-hook.mjs`；未跑 `verify-tui-negatives.mjs`
> （审计报告记了它被超时 kill 后会留脏工作树，本次不需要它）。

### Fixed

- **GUIDE 教用户用一条已删除的 `FAILED` 判据——照做会对只是歇一会儿的会话执行全量重跑。**
  `docs/GUIDE.md:81` 写「宿主报失败 **或** 两次调用间隔超过 p95 且之后 60 秒无新记录 **或** 预算耗尽且零增益」，
  而 `scripts/scan-sessions.mjs:217-233` 明写这两条推断 2026-10-31 全语料实测后已删除
  （6308 次大间隔里 5977 次、94.8% 之后仍有 tool_use）。改成「只有一种来路：宿主 `state: "failed"`」，
  并把 §3 的「为什么空闲 3 天是 EXPLORING」整节按当前两道事实闸门重写。
  同类陈述一并收口：`:94` 的 p95 理由、`:135`/`:321` 的「样本不足 → 永远不会判 FAILED」
  （`FAILED` 已与样本无关）、`:123` 的 `reason` 合法值表（混着已不存在的 `hb_gap=…`，漏了
  `host-reported-waiting` / `waiting:<waitingFor>`）。`docs/spec/state-model.md:322-329` 同步。
- **`verify-claims.mjs` 的补救建议硬编码 `npm test`，对 Maven 项目指错命令。** 实际命令一直在
  `evidence.attempts[].cmd` 里没人用。新增 `recoveryCommandFor()` 三档溯源：
  `actualCommandFor()`（会话里**成功跑过**的那条，`shortenCommand()` 从
  `export JAVA_HOME=… && mvn.cmd -f …` 里裁出命令本体）→ `detectProjectCommands(cwd)`
  （`project-commands.mjs`，读 `package.json` / `pom.xml` / `build.gradle` / `Cargo.toml` / `go.mod`）
  → 直说认不出、**不编命令**。`evidenceTimeline()` 因此多返回一个 `cwd` 字段（只给建议用，不参与判定）。
  真实语料实测：`d--Server-MCServers-Server-plugin-Mentor-Express` 的 `3b390f6e` 会话
  现在给 `mvn -q clean verify（依据 pom.xml）`，改前给的是 `npm test`。
- **子 agent 上限 GUIDE 写 30，代码是 100**（`MAX_SUBAGENTS = 100`，`scan-sessions.mjs:490`），
  且同一文件 `:122` 自己写的就是 100。`GUIDE.md:317`、`:410` 与详情页示例一并改。
- **`STALLED` 判据里有一项代码不存在。** GUIDE `:83` 与 `state-model.md:28` 都写「且派生树没有任何
  节点有增益」，而 `judgeState()` 的签名是 `{ sessionState, waitingFor, calls, gapsMs, now }`，
  根本不接收派生树。该效果实际由 `allCalls`（主线程 + 子 agent 调用合并按时间排序，
  `scan-sessions.mjs:442-444`）实现——子 agent 有新动作就抬高 novelty。照实改写，并在
  `state-model.md §5` 补上「靠合并时间线实现，不靠单独判据」。
- **详情页示例整段是旧版 TUI 的输出。** `GUIDE.md` 的 `项目/sessionId/idle` 形态已被
  `状态/身份/最近说` 取代，`派生树 · 层深 1 · 子 agent 100/128（已截断）` 也换成了
  `派生 100/122 · 层深 1 · …`。按本机实跑的真实输出重写，并说明 L5/L6 两层与「只画 3 行」的披露规则。

### Added

- **`check-structure.mjs` 的 `checkTestCount()`** —— 测试数四份文件四个值
  （README 508 / CLAUDE 192 / GUIDE·CI 81 / 设计稿 588，实测 793）是本仓论题的自我否定：
  一个卖「断言必须有证据」的项目，在最核心的数字上四份文件四个值。这次不是把 4 个数字改成 1 个就完事
  （下一次加测试又会漂），而是**数源码**（`^\s*test\(` 的条数）再与 `README.md` / `CLAUDE.md` /
  `GUIDE.md` / `validate.yml` 逐处对账，不一致直接 `fail`。负向验证：把 README 改回 508，
  硬门报「回归测试数写的是 508，源码实测 798」并 exit 1；改回 798 恢复绿灯。
- **`verify-claims.test.mjs` 新增 5 条**：Maven 项目必须给 `mvn` 且**不含** `npm`（含复合命令裁剪、
  路径不许被压成 basename）、Node 项目抄成功那条而不是失败那条、无调用时退回项目配置且要说出来源、
  都认不出时不点名任何命令、以及一条把「写死 `npm test`」这条路堵死的负向守卫。

---

### 2026-11-12（Stop hook 验证闸原型：事前拦截跑通，且推翻了上游文档一条结论）

> 报告：`docs/research/2026-11-12-stop-hook-prototype.md`（含真实拦截证据、边界处理、已知限制）。
> 上游依据：`docs/research/2026-11-11-untapped-capabilities.md` §1。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **791 / 791 全绿**（基线 756，新增 35）。
> `node scripts/check-structure.mjs` → 通过，0 提示（改动前后各跑一次）。
>
> **边界**：未提交（新增文件见下）；未碰 git；未动 `~/.claude/settings.json`；
> 未在仓库内注册任何生效的 hook（默认关闭）。所有实跑都在 `%TEMP%` 下的临时目录完成。

### Added

- **`scripts/stop-verify-hook.mjs`** —— Stop hook 验证闸。宿主在 Claude 每次准备结束回合时同步调用，
  读 `last_assistant_message` → 复用 `verify-claims.mjs` 的 `detectClaims/findEvidence/classifyEvidence`
  逐条定档 → 证据不足（`NO_EVIDENCE` / `STALE_ONLY` / `FAILED_ONLY`）时返回
  `{"decision":"block","reason":"..."}`，reason 作为下一轮指令喂回模型。
  **默认 off（只记账，永远 exit 0）**，需显式设 `OVERWATCH_STOP_VERIFY=block` 才拦。
- **`scripts/project-commands.mjs`** —— 从仓库根标志文件认项目类型并给出**真实**测试命令
  （node/maven/gradle/cargo/go/python/dotnet；认不出就明说认不出）。存在的理由是
  `verify-claims.mjs` 的 `adviceFor()` 把命令写死成 `npm test`，对 Maven 项目是错的建议。
- **`scripts/stop-verify-hook.test.mjs`** —— 35 条测试。重点是负向：默认模式必不拦、
  四条 fail-open 路径、`UNKNOWN` 不升级成 `NO_EVIDENCE`、Maven 项目的 reason 里不许出现 `npm test`。
- **`templates/stop-verify-hook.settings.json`** —— 注册片段 + 三步启用说明（不含生效 hook）。

### 实测（推翻上游文档的一条结论）

- **`exit 2` 不拦截**。上游 `hooks.md:2903` 说它与 `decision:block` 等价；实测 2.1.289 与 2.1.308
  都记成 `Failed with non-blocking status code`，回合照常结束。原型因此只用 `decision:block`。
- **上限是 9 次，不是 8 次**。默认「连续 9 次后强制放行」；`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=N`
  → 拦 N 次后在**第 N+1 次**放行（`cap=3` 实测拦 4 次）。
- **`additionalContext` 不是温和版拦截**，它会让模型每轮重复触发直到撞上限（实测跑到第 9 轮）。
- **`timeout` 过小时是静默 kill**：`hookInfos.durationMs` 有值、`hasOutput:false`、`hookErrors:[]` ——
  「hook 跑了但没生效」，极难从现象反推。模板写 60 秒并把这条写进注释。
- **子 agent 旁证是准确率分水岭**：80 个真实会话里 15 个含可核对断言，其中 14 个有
  `subagents/`。只读主 transcript 会对绝大多数真实会话误报「没证据」，所以
  `decide()` 在主 transcript 判为要拦**之后**才去读子 agent 尾部（代价只在本来就要拦时付），
  查到则放行并记 `evidence-only-in-subagents`（不判 SUPPORTED：子 agent 不在主时间线上）。
- **性能**：真闸门在 128.6 MB 的 transcript 上实测 0.54–1.49 s（3 次），靠 `readBack` 有界回溯。

---

### 2026-11-11（框架 v2 修订：Mastra 能派活，我们只剩「判活」）

> 文档：`docs/design/2026-11-11-agent-framework-v2.md`（689 行）。
> 索引：`docs/design/README.md` 增一行（`checkDesignIndex` 要求登记）。
>
> **测试基线**：`node scripts/check-structure.mjs` → 通过，0 提示（改动前后各跑一次）。
> 未跑 `node --test`：本次零代码改动，仅新增/修订文档。
>
> **边界**：零行代码改动；未碰 git；零 npm 依赖。本文件是设计推演，不描述已实现能力。
> **所有实跑都在 `%TEMP%` 下的临时目录完成**，未在仓库内安装任何包。

### Changed

- **agent 框架 v2 修订稿**（Proposed，零行实现）。修订动因是一条前提被实跑推翻：
  v1 骨架基于「没有框架支持 ACP」，而 Mastra 的 `@mastra/acp` 是一等公民包（调研 2026-11-10），
  本次又在本机跑通了它。三条核心修正：
  - **N1「协议层不对：它们管不了别人的进程」作废**。Mastra 恰好管得了。v1 的「三条结构性理由」缩为两条，且两条同源：
    我们编「判据」，它编「消息」。
  - **「框架」降级为「验收层」**。给出「框架 vs 层」三条判据（有无自己的生命周期 / 有无「谁去跑」的决定权 /
    有无可替换的宿主），并正面回答：既然只剩判活，它不该叫框架。
  - **v0 五件缩到三件**：判据 schema（写）/ 验收闸（写）/ 三值提取器（写 20 行）；
    适配器买 `acpx`、台账缩成一张「唯一写入者」表。
- **「判活」被定义成五个可反驳的要件（J1–J5）**：标准先于执行且是数据 / 判定者上下文不共享 /
  三值判定（含「不知道」）/ 判定有强制后果 / 判定可机读。并逐条论证 evals 与 `onDelegationComplete` 为何不能替代
  （evals 位置不对：评数据集不是评这张工单；`onDelegationComplete` 身份不对：它是父 agent 的钩子，拿不到 AC、不产出判定）。
- **不引入 Mastra 的五条理由，前四条是本机实测**：装依赖 148 包 / 6 分钟 / 149 MB / 10 085 文件、要求 Node ≥ 22.13；
  `usage` 恒为 `undefined`（dist 硬编码 0、`steps: []`）；**默认权限处理器选 `options[0]`=allow-once，实测静默写出文件**；
  官方文档的 Windows 接法 `command:'npx'` 直接 `ENOENT`。切换条件写死三条，任一成立才引，且必须用户批准（会推翻 ADR-0001）。

### Added

- **22 条本机实跑记录（P1–P22）**，其中 **7 条推翻了既有文档结论**：
  - `claude-agent-acp@0.104.1` 在 Windows 上**握手 / 建 session / 跑完回合全部正常**——v1 §3.5「`zod/v4` ESM 崩溃」已不复现，
    `acpx:claude` 因此成为首选适配器（用户明确说优先 Claude Code）。
  - **`allowedTools` / `disallowedTools` 实测无效**（给了 `disallowedTools:['PowerShell',…]`，PowerShell 仍被调用）；
    真正生效的是 `_meta.claudeCode.options.tools`。同一适配器里两个名字相近的字段，一生效一不生效——能力矩阵必须逐字段验。
  - **外部 session 会自动加载项目 `CLAUDE.md`**（它背出了本仓硬约束 1–4 的原文），且**会写进用户的 transcript 目录**：
    本次 20 个探针 session 出现在 `~/.claude/projects/` 下，`scan-sessions.mjs --days 1` 全部可见。
    后果是**跨系统污染**——扫描器会把我们自己的执行会话当成用户的会话。处置：`CLAUDE_CONFIG_DIR` + `settingSources:[]`（均已实测有效）。
  - 深度不是平台墙：给外部 session `tools:['Agent']` 后它**真的派出了第二层**（回 `DEPTH2-OK`）。
    v1 §3.3「深度 1 是物理不可达」的后半句因此作废；正确表述是「native 侧深度 1 是配置事实，外部侧由 harness 决定，我们只能观测」。
- **角色改法（12 份逐个判决）**：6 份必须改工具集或输出格式（planner / acceptor / redteam / research / relay / repair）、
  3 份改边界（critic / review / resolution）、3 份不动（probe / safety / executor）。
  关键修正：`acceptor` **不给 `Bash`**，而是给它 `gate.json`（跑过的结果，不是跑的能力）——给它 `Bash` 等于让它同时是控方与证人。
- **输出格式统一规则（三条）**：机器读的一律 JSON + schema + 校验器（v0 只有四个：ticket / report / gate / verdict）；
  人读的一律 markdown 且**不许有任何脚本解析**；markdown 视图一律由 JSON 渲染。
  这正面解释了「10 种模板、零个解析器」为何能共存：人读的模板不需要解析器。
- **红队攻击任务（强制不可合并）**，8 个必答问题，核心是第 2 问：J1–J5 里一个熟练的 Mastra 用户能不能拼出 ≥4 条。
  **止损点写在前面**：若能拼出 ≥4 条，本方案应退化为「Mastra 使用手册」，不写代码。

---

### 2026-11-11（公司架构设计书：三层 + 两个旁挂，12 个角色砍到 2 个）

> 文档：`docs/design/2026-11-11-company-architecture.md`（841 行）。
> 索引：`docs/design/README.md` 增一行（`checkDesignIndex` 要求登记）。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **722 / 722 全绿**。
> `node scripts/check-structure.mjs` → 通过，0 提示。
>
> **边界**：零行代码改动；未碰 git；零 npm 依赖。本文件是设计推演，不描述已实现能力。

### Added

- **多 agent 公司架构设计书**（Proposed，零行实现）。把用户原话「围绕着用户的公司 / 职责分明又不臃肿 /
  可以外包给其他公司」落成可检查的组织图：
  - **三层 + 两个旁挂**：L0 接待台（唯一能问用户）、L1 工头（切工单写契约）、L2 执行者；
    门禁与记账旁挂——门禁不在汇报线上，记账不是岗位而是脚本。
  - **主 agent 与手下的唯一区别**：写的是「判据」还是「产物」。落成不变量 W——
    没有岗位同时拥有 `product` 与 `contract` 两种写权限。强制力分三级并如实标注
    （native 子 agent 物理 / 外部 harness 协议 / 主线程仅审计）。
  - **递归三道闸**：G1 工具可达性（物理）、G2 预算单调递减（算术，唯一真正封死的）、
    G3 `capability_gap`（语义）。据此指出 `dispatch-contract.md` §7 的「3 层」不可执行
    （12 份角色 tools 全部显式且无一份含 `Agent`，本次 grep 复核）。
  - **问题五环节**：收（脚本逐字）→ 扫（五类缺项抽取表）→ 问（upfront ≤5）→
    答（`acknowledged` 只由脚本判定）→ 传（按 `subject` 切片 + `sha256` pin）。
    三种权力分开：drop / guess 只归接待台且必须记账；噪声提示只归脚本且只警告。
  - **外包失败六档**：只有 `TRANSIENT` 重试。新增 `SILENT`（exit 0 但 nonce 未回显）
    与 `BOUNDARY_BREACH`（`git status` 可检出越界），后者把 `boundary` 从字符串变成可检出项。
  - **「不臃肿」六个可检查机制**（M1 产物闭集 / M2 每岗有被消费的边 / M3 同一 schema 唯一作者 /
    M4 能用脚本判的不设岗位 / M5 预算递减 + 编队声明 / M6 `tools` 必填且合法）。
  - **角色判决**：12 → 在编 2 个（`planner` 降为「笔」、`acceptor` 补 `gate.json` 证据源并限定写路径）、
    `executor` 保留定义不派、`redteam` 转周期性，其余 8 个砍掉（其中 5 个在新边界下永远不该回来）。
    另砍掉三个设想中的岗位（协调者 / 状态记账员 / 门禁执行者），全部改为脚本。

---

### 2026-11-11（检查表去表头：零值不占行，全绿压成一句）

> 报告：`docs/research/2026-11-11-tui-checklist-redesign.md`（含改前改后的真实 `--plain` 输出）。
> 依据：`docs/research/2026-11-11-claude-status-block-reverse.md`（逆向 Claude Code CLI 2.1.308，
> 全部结论附字节偏移）。用户截图反馈「检查表很突兀」。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **722 / 722 全绿**（基线 715，新增 7）。
> `node scripts/check-structure.mjs` → 通过，0 提示。
> 负向验证：`scripts/verify-tui-negatives.mjs`，**23 / 23 处回退都让预期测试变红**（新增 4 项）。
>
> **边界**：未碰 git；未改 `scripts/verify-claims.mjs`、`scripts/asked.mjs`、`scripts/watch.mjs`；
> 未动配色（`BINARY` / `binaryMark` / `binaryColor` 一行未改）；仍零 npm 依赖。

### Changed

- **删掉检查区的「检查了什么 / 结论」元表头。** 逆向结论：Claude Code 的表格组件写好了
  `header` 渲染分支，但全库 **7 处实例、0 处使用表头**；真正带表头的只有 `/doctor` 规范里那张
  markdown 表，且列名全是数据名（`Component | Uses | Verdict`），**没有任何「检查了什么」式的元描述**。
  我们这对表头占着首屏最贵的一行却零信息量，还让空态看起来像「一张没填完的表」。

- **检查项改写成「标签 + 一句断言」，四列压成两段。** 旧形态是标签 / 来源 / 结论 / 备注四列
  （`→ 3 个`、`→ 0 个` 这种右对齐计数）。现在每项是一句自陈述句，照抄它的双版本 `label` 写法：
  `声明对不上 ✗ 1 条完成声明无证据支持 · 7 条存疑 · d 看证据`。
  严重度用**字形 + 颜色**两个通道（`✗` 硬失败 / `·` 需要注意 / `…` 还在算或不知道），
  与 `tui-visual.md` §1「颜色是装饰，不是信息载体」一致。

- **零值的项不占行，但被数进收尾句（不是静默丢弃）。** 逆向的机制是
  `if(i===""||i==="none")continue` 加「无发现写一句」（`/doctor` 规范原文：
  `If a check has no findings, say so in one line and move on`）。
  移植过来：有事的项逐行画，没事的项压成 `✓ 其余 2 项没有发现`；**四项全清白时只留一句
  `✓ 4 项检查都清白 · 监视在跑`**——这一句里「监视在跑」必须逐字出现，
  因为健康时它是最容易被计数吞掉的那一项。

- **`--plain` 与交互屏共用同一套呈现。** 旧实现两条路径各写一份（一条 `checklistLine`、
  一条手拼 `padDisplay('检查了什么', 51)`），于是同一个概念有两套文案。
  现在两条路都走 `checklistLines()`；`--plain` 之外多给一行 `依据：inbox · asked · verify-claims · health`
  ——那是**数据源清单**，不是表头，是「检查了什么」这个短语的正确替代（逆向 §3.3 第 7 条）。

### Added

- **`tui-layout.checklistSentence(row, { wide })`（纯函数）**：一项检查的一句话断言。
  无发现时说短句（`没有会话问了没答`），不说 `0 个`。刻意不含颜色，由渲染层决定怎么染。

- **`tui-layout.isQuietRow(row)`（纯函数）**：`tone === 'ok'` 才算「查了、没发现」。
  `muted`（还在算）与 `bad`（读不到 state.json）都**不算**——搞反了就是把「不知道」说成「清白」。

- **`tui-layout.checklistSummaryLine(count, { rest, extra })`（纯函数）**：收尾句。
  `rest: false` 是全绿判决（`✓ 4 项检查都清白`），`rest: true` 是「压掉的项数」（`✓ 其余 2 项没有发现`）。

- **`tui-layout.checklistLines(rows, { cols, layout, useColor, skipKinds, extra })`（纯函数）**：
  决定哪几项上屏。返回 `{lines, hidden, quiet}`；`quiet` 只取决于「有没有非绿项」，
  **与 `skipKinds` 无关**——否则「监视未跑但被告警行说过了」会得出「4 项都清白」，
  那正是本仓库最不能犯的错。默认跳过 `inbox`：它的数字就是 L0 的第一位，
  下面还有整段需动作原文，再画一行是同一件事的第三遍。

- **7 条单元测试 + 4 项负向验证**（`v20`–`v23`）：表头不许回来、零值不许占行、
  全绿不许变空白、健康时「监视在跑」不许被吞掉。每一条都实测「把改法放回去 → 预期测试变红」。

### Removed

- **`tui-layout.checklistHeaderLine()`。** 它唯一的职责是画那对元表头。留着它等于留着一条
  随时会被再调用一次的路径；`check-structure.mjs` 的 `PROBE_ARGS` / 导出白名单同步删除。

### 保留（逆向报告明确说这是我们的优势，不是缺陷）

1. **常驻性本身**：它监控用户看得见的对话框，我们监控看不见的后台进程——用户没有 `/status` 可敲。
2. **「数据多新」**：它只在诊断场景给 `Last update attempt`；我们的 `8s前扫描` 常驻在判决行右侧。
3. **后台监视存活状态**：本机实测 jobs / probe 停过 31 小时，那是真实发生过的失效。
4. **失败项必带一条出路**：`claude doctor` 是 `- <issue>` + `  Fix: <fix>`；
   我们的 `先修这个` / `d 看证据` 同构，保留。


### 2026-11-11（需动作老化 + 剪贴板只放能直接发出去的话）

> 报告：`docs/research/2026-11-11-tui-stale-and-copy-fix.md`（含实测延迟分布）。
> 用户实拍两个缺陷：33 天前的问句被判成「需动作」；按 `c` 复制到「回复正文 + 一段元注释」。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **715 / 715 全绿**（基线 700，新增 15）。
> `node scripts/check-structure.mjs` → 通过，0 提示。
> 负向验证：`scripts/verify-tui-negatives.mjs`，**19/19 处回退都让预期测试变红**（新增 8 项）。
>
> **边界**：未碰 git；未改 `scripts/verify-claims.mjs`、`scripts/asked.mjs`；未动配色。

### Added

- **`tui-layout.ACTION_MAX_AGE_SEC`：需动作的老化上限，每个事实态一档。**
  `WAITING` 此前**没有任何上限**（`BLOCKED` 有 `watch.mjs: BLOCKED_MAX_AGE`，WAITING 什么都没有），
  于是一个 33 天前问的问题今天仍然进「需动作」，还因为按 `idleSec` 降序排而**永远排第一位**。

  | 状态 | 上限 | 依据 |
  |---|---|---|
  | `WAITING` | **24h** | 本机 247 个 transcript 实测：457 条问句、443 条能配对到真人回复，延迟 p50 0.27h / p90 10.93h / p95 15.23h / **p99 17.59h**，**99.5% 在 24h 内**。与 `asked.mjs: MAX_QUESTION_HOURS` 同一口径。 |
  | `BLOCKED` | **7d** | 直接复用 `watch.mjs: BLOCKED_MAX_AGE`。通知门与展示门对同一件事必须用同一把尺，测试钉住两者相等。 |
  | `FAILED` | **7d** | 镜像 BLOCKED。**本表唯一推定值**（无独立实测），代码注释里已声明。 |

- **`ageSecOf` / `staleOf` / `ageLimitOf`（纯函数，时钟可注入）。** 优先用行上已有的
  `idleSec`，其次 `(nowMs - statusUpdatedAt)`，两者都取不到时 **fail-open**（不凭猜藏起真实等待）。
  **自己不读挂钟** —— 这个仓库刚因硬编码 `Date.now()` 修过 bug。

- **`oversight-tui.draftHintOf`：草稿可复制性说明。** 给界面用、不进剪贴板，
  与 `buildDraft` 对「能不能复制」必须永远一致（测试钉住）——两者分家正是本次缺陷的根。

### Changed

- **`buildDraft` 只返回一段可直接发送的正文。** 旧实现把 `suggestedReply` 与
  `（目标会话受阻，在等：${needs}）` 用 `\n\n` 拼在一起，第二段粘进对话框就变成一句奇怪的话。
  现在：有 `suggestedReply` 且未超龄 → 返回原文；**超龄 → `null`**（33 天前猜的话不该被复制）；
  **只有 `needs` 没有 `suggestedReply` → `null`**（旧行为会拼一段旁白，那正是缺陷本身）。
  `needs` 仍**逐字**显示在 `--plain` 的 L2 段与详情页（`relay-protocol.md §5.1` 未放松）——
  变的是剪贴板，不是屏幕。

- **`partitionRows` 把超龄的需动作事实降级进「已停」，不丢弃。**
  用户要求「所有都要显示」，所以既不能留在需动作（误报）也不能删掉（漏报）。
  降级行带 `stale: true` + `staleAgeSec` / `staleLimitSec`；返回值多一个 `stale` 数组；
  三段合计仍等于总行数（测试钉住）。

- **`stoppedSummary` 数出降级条数**：`已停 (227) 4.5h–36.6d前 · 其中 2 条超龄 · h 展开`。
  按 `h` 展开时超龄行标题后缀 `· 超龄`；详情页新增「已超龄」说明（年龄 / 上限 / 为什么不给建议回复）。

- **`actionCell` 判据收紧**：从「有没有 suggestedReply」改成「按 c 到底会不会得到东西」。
  超龄的行不再画 `c 复制回复`（规划 P6：不提供假按钮）。

- `App.buildListFrame` / `buildDetailFrame` / `copyDraft` 统一把 `this.now()` 传下去：
  一帧只取一次时钟，避免「这一帧说还年轻、下一帧说超龄」。

### Tests

- 新增 15 条。老化锚点用 **33.1 天**（`7710fbdb` 实测值）与 **30 天**，不贴阈值边界，
  时钟全部注入 `2026-11-11T00:00:00Z`。
- 负向 8 项（`v12`–`v19`）逐条真正回退源码再跑测试：删 `WAITING` 上限、
  让 `partitionRows` 无视 `staleOf`、把降级改成丢弃、把 needs 塞回草稿、
  去掉超龄判断、退回「only needs 也拼旁白」、删详情页说明、不再数超龄条数。

### Known

- `idleSec` 是「宿主最后一次写状态文件的时刻」，不是「问句发出的时刻」。
  对本例无偏差（`7710fbdb` 的 `eventAt` 与 `updatedAt` 同为 `2026-10-08T09:45:33.518Z`），
  但若宿主因元数据重写把 `updatedAt` 推到当下（`job-event-time.mjs` 头注释记过 27.8 天的案例），
  老化会偏晚。`scan-sessions.mjs` 的 `eventAt` 更准，但列表行目前传 `idleSec`。**未在本单修。**

### 2026-11-10（TUI 主屏重做：布局数学抽离 + 三段分区 + 空状态自证）

> 报告：`docs/research/2026-11-10-tui-implementation.md`（含真实 `--plain` 输出）。
> 规格来源：`docs/design/2026-11-05-tui-redesign-plan.md`（§2.4 草图 / §2.5 字段矩阵 /
> §2.6 空状态 / §九·二 三条裁决）。
> 负向验证：`scripts/verify-tui-negatives.mjs`，**11/11 处回退都让预期测试变红**。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **700 / 700 全绿**（基线 588，新增 112）。
> `node scripts/check-structure.mjs` → 通过。
>
> **边界**：未碰 git；未改 `scripts/verify-claims.mjs`、`scripts/asked.mjs`、`scripts/watch.mjs`
> （只 import 它们的导出）。

### Added

- **`scripts/tui-layout.mjs`（新文件）：列表页的布局数学，全部是零依赖纯函数。**
  旧实现的宽度、列宽、降级、视口全写在 `oversight-tui.mjs` 的 `buildFrame()` 里，
  「76 列下这一行有多宽」只能靠人眼看，**无法单测**。现在抽出 `fmtSpan` / `truncateWithDisclosure` /
  `layoutRow` / `windowOf` / `resolveLayout` / `binaryOf` / `partitionRows` / `checklistRows` /
  `composeListScreen` 等 20 个导出，配 61 条单元测试。

- **`scripts/tui-meta.mjs`（新文件）：标题与「近」列的有界读取。**
  transcript 的 `custom-title` / `agent-name`（128 KB 尾部只读）+ 末条 assistant 文本 +
  「末条是不是一个没人回的问句」。按 `(路径, mtime)` 缓存，8 秒轮询下未改动的文件零成本。
  读不到就返回 `null`，不拿目录名伪装成标题。

- **`scripts/tui-theme.mjs` 新增二值状态表 `BINARY`**：彩色下四类共用 `•`（颜色承载语义），
  无色下切 `• ! ? × ◦`（形状承载语义）。`blocked` 用蓝色不用红色 —— 「被挡住」不是「坏了」。

- **`scripts/oversight-tui.mjs` 新增导出**：`viewOf`（字段矩阵的唯一入口，拿不到的字段画不上屏）、
  `buildSections` / `actionViewOf` / `askedCountOf` / `waitingCountOf` / `claimsTally` /
  `scanAgeText` / `defaultClaimsScan`。

- 新增键位：`h` 展开/收起已停段、`d` 证据面板、`i` 详情页内部量。

### Changed

- **主屏重排为 L0–L4 五层**：判决行（`N 件在等你` 在最前）→ 检查表 4 行 → 需动作段 →
  在跑段 → 已停段（压成一行）。第 1 行是判词不是计数；最后一行是健康度不是键位提示。
- **列表页只说「在跑 / 已停」**，六态名不再出现在主屏。`PRODUCING` 与 `EXPLORING` 的处置
  都是「不干预」，并排展示等于告诉用户「29 条都要关注」。
- **`reason` 列从主屏删除**；`novelty` / `calls` / `liveness` / `hbThresholdSec` /
  `lastGapSec` / `tokens` 下沉到详情页的 `i` 高级区。详情页的子 agent 从 51 行压成一行计数。
- **选中不再用反显**（SGR 7）：改为 `❯` + 绿色，与严重度的状态字形/颜色分属两条视觉通道。
- **空状态分四态**：首扫中 / 扫完确实没事 / 扫完但监视没跑 / 扫描失败。
  第三态把「先修监视」放进第一屏，**且不替换会话列表**。
- **`--plain` 与交互屏同源**：都走 `buildSections()` + `composeListScreen()`，
  差别只在宽度固定 200、无光标。纯文本路径也会并行读宿主事实与 `verify-claims`。

### Fixed

- **D1 复现并修复：`liveToRow` 只切 `/` 不切 `\`**，Windows 上 `project` 变成完整路径
  （`base.split(/[\/]/)`）。最该被看见的那几类（WAITING/BLOCKED/FAILED 且无 transcript）
  恰好走这条路。改为切两个分隔符，并保留原始 `cwd` 供列表页显示 `…/尾两段`。
- **`fmtSpan(null)` 曾返回 `0s`**（`Number(null) === 0`）——没有 `idleSec` 的行会被画成
  「0 秒前」，这是撒谎。现在显式返回 `n/a`。
- **检查表备注列被截成 `d …`**：`d 看证据` 是该行唯一可执行的提示。备注列 14 → 20 列。
- **`app-router.test.mjs` 夹具过时**：主屏改三段后 `live: []` 让 PRODUCING 落进已停段并被折叠。
  该文件测键位路由，夹具补上 `live` 即可（已在测试里写清理由，不是放宽断言）。

---

### 2026-11-10（时钟注入不彻底 + 跨层去重至今没统一）

> 报告：`docs/research/2026-11-05-fix-clock-and-crosslayer-dedup.md`（诊断在前一份
> `2026-11-05-dedup-test-failure.md`）。负向验证：`scripts/verify-bugfix-negatives.mjs`
> 新增 5 项回退，实测 **18/18 处回退都让预期测试变红**。
>
> **测试基线**：`node --test scripts/*.test.mjs` → **588 / 588 全绿**（修复前 582/1 红）。
> `node scripts/check-structure.mjs` → 通过。
>
> **边界**：未碰 git；未改 `scripts/verify-claims.mjs`、`scripts/asked.mjs`、
> `scripts/oversight-tui.mjs`、`scripts/tui-theme.mjs`。

### Fixed

- **时钟注入不彻底：`loadState` 写死 `Date.now()` 剪去重表，导致一条测试定时翻红。**
  `watch.mjs:371` 的 `pruneNotified(state.notified, Date.now())` 无视调用方可注入的时钟，
  而 `loadState` 是 `runTick` 的必经路径。测试锚点 `2026-11-08T20:10Z` 距真实时钟超过
  `NOTIFIED_TTL_HOURS = 24` 之后，tick 2 一进来就把去重条目剪掉，同一次等待被当成新边沿
  再发一条。**这不是引入时就红，是时钟走过了 TTL 才红**——实测翻红边界精确在「锚点 + 24h」。
  修法：`loadState` 接受 `{ nowMs }`，`pruneNotified(state.notified, nowMs)`，`runTick` 传下去；
  测试读 state 时也传 `nowMs`（它是一处合法调用，只是此前函数不接受这个参数）。
  顺带删掉 `probeMtime` 里一行从未使用、却绕过注入时钟契约的 `const now = Date.now()`。

- **`scan-sessions.mjs` 子进程自取挂钟，与 `runTick` 的注入时钟打架。** 新增 `--now <ISO>`
  参数，`runScan({ nowMs })` 自动透传；`judgeState` / `idleSec` / `--days` 窗口 / `mergeJobRows`
  全部改用这一个「现在」。不传时行为与以前完全一致。

- **跨层去重至今没统一：同一次等待由 sessions 与 scan 两条路径各发一条。**
  两路对同一次等待算出不同的键：sessions 侧退化成 `host:<statusUpdatedAt>`（状态最后一次
  变化时刻），scan 侧退化成 `lastActivity` 的数字位后 10 位（会话最后一次活动时刻）。
  生产 `state.json` 里可确认 **3 对**「同一会话、两个键、两次实际发送」
  （`f932d1d4` 间隔 17.7 分钟、`a80c452d` 13.4 分钟、`356e31e9` 88.9 分钟）。
  修法分三处，缺一不可：
  1. `scan-sessions.mjs` 新增 `hostFieldsOf()`，把 `sessions/*.json` 的
     `waitingFor` / `statusUpdatedAt` 带进行上（以前**只有 `live[]` 有，`sessions[]` 没有**，
     所以 `candidatesFromScan` 的退化分支在现状下是死代码）；
  2. 宿主终态的事件时刻解析抽成 `scripts/job-event-time.mjs`，`probeJobs`（jobs 源）
     与 `scan-sessions` 的 `scanCrossLayerFingerprint`（scan 源）**共用同一个解析器**，
     于是 FAILED / BLOCKED 两路都得出 `job:<事件时刻>`；
  3. `candidatesFromScan` 优先透传扫描行自带的 `job:` / `wait:` 指纹，且 **只认这两个前缀**——
     WAITING 的锚点只能由它一处决定（`wait:<tool_use_id>`，退化 `host:<ts>`），
     否则「两处都有指纹」会把分叉伪装成已统一。
  实测（真实生产 transcript + 真实 `sessions/*.json`）：`f932d1d4` 与 `a80c452d`
  两路键均 **equal=true**；改动前旧算法对同一对数据算出两个不同的键。

### Changed

- **`candidatesFromScan` 的 `evidenceFingerprint` 语义改变**：从「`lastActivity` 的数字位后 10 位」
  改成带语义前缀的三种形态（`job:` / `wait:` / `host:` / `activity:`）。旧形态的问题是
  它**没有任何语义**：看上去像「事件时刻」，实际上是「会话最后一次活动的毫秒数后 5 位」，
  连截断都丢了年份。前缀让观察日志能直接分辨退化来源（`anchorSource` 同步给出）。

- **`jobToRow` 增加 `eventAt` / `eventSource` / `eventWhy` / `evidenceFingerprint` / `anchorSource`。**
  以前 `lastActivity` 用的是 `updatedAt`（文件重写时刻，宿主任意一次元数据写入都会把它推到当下，
  实测差 27.8 天），现在事件时刻单独成字段，不再借用 `lastActivity`。

- **测试标题更正**：`L-fast 与 L-full 报同一事件时只发一条 —— 但挡住第二条的是限额，不是键相等`
  改为 `jobs 与 scan 报同一事件时只发一条 —— 现在靠键相等，不再靠限额`。
  原断言 `why === 'global-10min'` 按预期变红（键统一后第二条在轮内去重阶段就消失），
  新断言钉住更强的事实：`suppressed.length === 0`。

### Added

- **防定时炸弹测试**：锚点放到十年后（`2036-06-01`）跑同一 WAITING 跨 tick 场景，必须仍然只发一条。
  它的职责是「有没有别的挂钟泄漏在 tick 之间偷偷改动去重状态」，**挡不住**「把 `Date.now()` 装回
  `loadState`」（未来锚点用真实时钟剪不掉）——那件事由上一条 `loadState 必须用注入的 nowMs 剪枝`
  负责。两条分工写进了测试注释。

- `scripts/job-event-time.mjs`：`requestIdTime` / `lastTimelineStateTime` / `resolveJobEventTime`
  从 `watch.mjs` 抽出，成为 jobs 源与 scan 源的唯一实现。`watch.mjs` 仍原样转出，公开 API 不变。



> 报告：`docs/research/2026-11-05-tui-bugfixes.md`。六个缺陷全部由多个 Agent 独立实测确认，
> 修法以「负向可验证」为门槛：`scripts/verify-bugfix-negatives.mjs` 把每处修复回退一次，
> 对应测试必须变红。实测 **13/13 处回退都挡住了**。
>
> **边界**：不重做视觉设计，只修 bug。`scripts/verify-claims.mjs` 与 `scripts/asked.mjs` 未触碰。

### Fixed

- **Bug1 `--days` 按文件 mtime 过滤，时间窗口完全失真。** 宿主会往 transcript 尾部追加
  不含 timestamp 的元数据记录（`last-prompt` / `custom-title` / `mode` / `cost-state` /
  `atis-latch` …），每次刷新文件 mtime，但会话一步都没走。实测本机 241 个 transcript 里
  **122 个**的 mtime 与最后一条真实记录相差超过 24h，最大 8.4 倍（mtime 194.7h vs 内部
  1637.9h）。现在窗口判据改为 `scan-sessions.mjs` 新增的 `lastActivityOf()`：从尾部找第一条
  带 `timestamp` 的记录。整份文件无 timestamp 时返回 `null` 并计入 `stats.transcriptsUnknownTime`，
  **不假装知道**。
- **Bug2 `displayWidth` 宽度表错误。** 旧表手抄 20 段 W/F，Unicode 18.0 有 **298 段**；
  没有 grapheme 聚类，`👍🏻` 被量成 4 列。实测 10 个代表性字符（`⚓ ⚪ 🟡 🟢 🟣 ✅ ⚡ ⌚ × ▲`）
  **错 8 个**，修复后 **0 个**。现在宽度表由新增的 `scripts/gen-width-table.mjs` 从
  `scripts/data/EastAsianWidth.txt` + `scripts/data/emoji-data.txt`（Unicode 18.0 原文件）
  生成到 `scripts/width-table.mjs`（EAW-W/F 298 段→合并 126 段，183,866 码点；
  Emoji_Presentation 302 段→80 段，其中 26 个码点是 EAW 未覆盖、由 emoji 表补上的）。
  聚类用 Node 内置 `Intl.Segmenter`，零依赖不变。
  `truncateToWidth` 的 O(n²) 一并修掉：6400 字 **321ms/call → 8ms/call**
  （实现搬到 `tui-theme.truncateDisplay`，按 grapheme 簇累加；`oversight-tui.truncateToWidth`
  只转发，避免出现第二份宽度规则）。
- **Bug3 光标用下标而非 ID，会复制错人的草稿。** 列表每次刷新按 idle 重排，下标的含义会变：
  实测 8 秒轮询下排序从 `[b,a]` 变 `[a,b]` 后，下标 0 指向了另一条会话，按 `c` 复制到的是
  别人的接力草稿。现在 `App` 记录 `selectedId`（`sessionKey`：sessionId > hostSessionId >
  transcriptId > project），渲染与复制都按 ID 反查位置。会话消失时重新锚定到合法行并保证
  「高亮行 == 复制对象」。
- **Bug4 两个 blocked 会话在主屏完全不可见。** `7710fbdb`（等 32 天）**全盘无 transcript**，
  任何 `--days` 都扫不到；`a9fa4c62`（503）的 transcript 存在但 mtime 被窗口挡住，且行里的
  sessionId 是 `af6779f8` 而非宿主 id。现在行的全集来自**三个来源的并集**：
  `sessions`（transcript 重建）+ `live`（宿主实时状态）+ `jobs/*/state.json`（宿主 job）。
  去重按身份集合求并集（处理 a9fa4c62↔af6779f8 这类别名）。新增 `--all` / `--days 0`
  表示不限窗口，且状态行主动说出「另有 N 个在窗口外」。
- **Bug5 `WAITING` 没有颜色。** `badge('WAITING', true)` 返回 **0 个 ESC**——SGR 表缺
  `brightYellow`，`paint()` 静默降级。这是「此刻正在等你」的状态，最该亮的一个。补齐
  8 色 + 8 亮色，并让 `paint()` 遇到未定义色名**记录 + 告警**（`unknownColors()` /
  `setColorWarn()`），不再沉默。
- **Bug6 「无异常」吞掉「没数据」。** `counts || '无异常'` 把「真的 0 个会话」和「扫到 2 个
  但一个都没认出来」印成同一个词。现在两种情况分别由 `emptyLines()` 与状态行说明，
  且「没事」必须自证：检查了多少 transcript / 多少 job / 窗口多大 / 数据多新。

### Added

- `scripts/gen-width-table.mjs` + `scripts/data/{EastAsianWidth,emoji-data}.txt`：
  宽度表的生成器与官方数据源，`--check` 校验表与数据一致（手改 `width-table.mjs` 会变红）。
- `scripts/tui-bugfixes.test.mjs`（38 条）：六个 bug 的正向 + 负向测试。
  宽度期望值从 Unicode 原始数据现算，不用自算基准。
- `scripts/verify-bugfix-negatives.mjs`：13 处回退的自动化负向验证。

### Changed

- `scan-sessions.mjs --json` 新增 `stats`（扫描覆盖度：看过多少 transcript、窗口内外各多少、
  时间未知多少、job 补入多少）与每行的 `source` / `hasTranscript` / `hostSessionId` /
  `transcriptId` / `lastCallAt`。`done` / `stopped` 的 job 不补入列表（无行动价值）。



> 注：本节日期取任务指定的报告落款日（`docs/research/2026-11-05-verify-claims-productization.md`），
> 与下方 2026-11-09 节**不是按日期倒序** —— 放在顶部是因为它是最近一次改动的入口。
> 二者互不影响：11-09 节改的是通知系统（`watch.mjs`），本节只动 `verify-claims.mjs`。

> 四份独立调研指向同一结论：本仓库唯一站得住的差异是 `scripts/verify-claims.mjs`
> （断言 vs 证据核对），其余能力官方 `claude agents` 与开源生态已覆盖。
> 这个脚本能跑，但**不是能用的产品**：`--help` 会直接开始扫描，没有单会话模式，
> 退出码恒为 0，输出只有统计报表没有人能照着做的下一步。
> 报告与真实输出：`docs/research/2026-11-05-verify-claims-productization.md`。
>
> **边界**：只做「让人能用」，不做「让它更准」。判定逻辑一个字没动 ——
> 同一时刻用 `git show HEAD:scripts/verify-claims.mjs` 与新版各跑一次全量，
> 逐条比对 38 条断言的 status，**0 处差异**。

### Added

- **`--help` / `-h`：真实帮助，且不扫描。** 旧版 `--help` 落到 `parseArgs` 里无人认领，
  直接开始 5 秒全量扫描；用户想找参数只能读源码。帮助文本是常量 `HELP_TEXT`，
  含六档语义、全部参数、退出码、JSON 结构。实测 `node --help` 只花进程启动时间，不读 transcript。
- **`--session <id前缀|路径>`：单会话模式。** 这是最缺的一条 —— 定位到一个可疑会话后，
  想再确认只能重扫全部 240 个（5 秒）。前缀 ≥4 字符、必须**唯一命中**，歧义时列候选并退 2，
  绝不替你瞎选。实测 8.46 MB 的会话 546 ms，全量 5.1 秒。
- **退出码语义**：`0` = 无 `NO_EVIDENCE`/`FAILED_ONLY`；`1` = 有；`2` = 用法错误。
  `UNKNOWN` **不算失败** —— 截断导致读不到，不等于它没做，把它当失败就是在制造假阳性。
  `--exit-zero` 可强制 0。这样它能直接进 CI / git hook。
- **`--explain <n>`**：第 n 条断言的完整来龙去脉（原话、判定、理由、命中的每条命令及其钟点、
  最后一次源码编辑位置、计数、建议）。
- **`--verbose`**：连 `SUPPORTED` 一起列。命中调用多于 8 次时只列失败项与最后 5 次，
  避免一屏刷满（一个构建族常有 24 次调用）。
- **`--format md`**：markdown 表格，直接贴 PR 评论。
- **输出重写**：从「统计报表」改成「告警块」——
  `<图标> <项目> · <短id>` / `AI 说：「原话」` / `证据：…` / `判定：…` / `建议：…`。
  证据行说人话（「最后一次源码编辑在 10-19 01:35，之后没再测试运行过」），
  建议是可执行的（「重跑 npm test 确认；若确实在子 agent 里跑过，加 --include-subagents 再查一次」）。
  统计压到最后三行。
- **`timeline`**：`scanSession` 的每条结果多一个 `timeline`（最后一次编辑/成功/失败的时刻与路径）。
  **只供渲染**，判定仍只看记录下标顺序，不看时间戳。同一秒时不许假装分得出先后。
- 新导出 17 个（`parseArgs`、`resolveSession`、`exitCodeFor`、`evidenceSentence`、`adviceFor`、
  `renderSessionBlock`、`renderMarkdown`、`renderDetail`、`renderSummary`、`fmtClock`、
  `verdictIcon`、`evidenceTimeline`、`timeOf`、`attemptTimes`、`attemptTime`、`flattenResults`、
  `HELP_TEXT`/`ALERT_STATUS`），全部登记进 `scripts/check-structure.mjs` 的探针表并实际调用。

### Fixed

- **`UNKNOWN` 的证据行会说谎。** 三个来源（截断 / 命令被转后台 / 子 agent 有可疑证据）
  原先在渲染层可能被一律说成「更早的部分没读到」。后台执行与截断的补救方式完全不同
  （前者要前台重跑拿退出码，后者要读更多），说错来源会让用户照着做然后什么都没变。
  现在证据行与建议都按 `reason` 分流。
- **跨天时间显示踩坑。** 一个会话可横跨数天，只印 `HH:MM:SS` 会让「08:43 成功、
  之后 22:36 失败」看起来像同一天里倒退。`fmtClock` 现在同日只给钟点、跨天带 `MM-DD`。

### 验证

- `node scripts/check-structure.mjs` 通过。
- `node --test scripts/*.test.mjs` **545 条全绿**（基线 508 + 新增 37）。
  `verify-claims.test.mjs` 自身从 79 条增至 116 条（+37）。
- **五项负向实验**（关掉功能，测试必须变红，均已实测）：
  1. 短路掉 `--help` 的 early return → 2 条红；
  2. `exitCodeFor` 改成恒 `0` → 3 条红；
  3. 忽略 `--session` 退化成全量扫描 → 2 条红；
  4. 渲染层把 `UNKNOWN` 改写成 `NO_EVIDENCE` → 1 条红；
  5. 渲染层把三种 `UNKNOWN` 来源压成一句话 → 2 条红。

---

### 2026-11-09（通知系统三个已确诊缺陷：噪声桶、去重键恒等、`lastSeenAt` 不刷新）

> 用户原话：「先修目前的漏洞」。三个缺陷都已由多个 Agent 独立实测确认，数字是真的。
> 验收标准先于实现写成：`docs/spec/2026-11-04-notify-fix-acceptance.md`（526 行）。
> 完整取证与负向实验记录：`docs/research/2026-11-04-fix-notify-dedup.md`。

### Fixed

- **`permission prompt` 是噪声桶，不再产生通知（但照样写观察记录）。**
  实测（n=75 个宿主翻转事件）`waitingFor === 'input needed'` 9/9 = 100% 真、
  `'permission prompt'` 66/66 = 0% 真。根因是 `requires_action` 一律映射成 `waiting`，
  只有 `AskUserQuestion` 才写 `input needed`，其余全塞进 `permission prompt` 兜底桶
  （66 个里 46 个卡在会话自己写的 `Bash(sleep 840~900)` 上）。
  位置：`scripts/watch.mjs` `dispatchCandidates` 开头。判据同时看 `waitingFor` 与 `reason`
  —— `scan-sessions --json` 的 `sessions[]` 没有 `waitingFor` 字段，只看前者会让这道门
  在 scan 路径上失效，而 67/72 条记录来自那条路。`input needed` 链路一个字未动。
  观测记录保留（`why: 'noise-bucket-permission-prompt'`），因为删掉状态就无法验证
  误报真的消失，也答不出宿主多久这样一次。

- **去重键：WAITING 改用 transcript 里未闭合的等待型 `tool_use_id` 作锚点。**
  修复前 `probeWaiting` 与 `probeJobs` 的指纹恒为空串，而 `reasonClass` 把
  `waiting:input needed` / `waiting:permission prompt` 压成同一个 `waiting` ——
  同一会话的多次等待共用一个键。实测 `<session-S>` 一个键吞掉 11-08 的 **4 次真实等待**，
  `watch.log` 连续 **2213 个 tick（585 分钟）`already=1`**（全日志 `already=1` 共 5413 次）。
  位置：新增 `classify-stop.mjs` 的 `openWaitingToolUseIds()` + `watch.mjs` 的 `waitingAnchor()`；
  `probeWaiting` / `candidatesFromScan` / `probeJobs` 三处产键点统一走它。
  **不用 `statusUpdatedAt` 单独当键**：实测它在 waiting 期间只写一次、18 分钟不动
  （`watch.mjs` 的 `docs/research/2026-11-04-dedup-key-analysis.md` §4.2），
  用它 = 一次等待只值一个键 = 保留今天这种永久静默；它只作取不到 transcript 时的退化值，
  且带 `host:` 前缀、候选上标 `anchorSource`，让覆盖率可统计。

- **`lastSeenAt` 正常刷新，TTL 改按 `lastSeenAt` 计时。**
  实测 72/72（现场取证 73/73）条记录 `lastSeenAt === firstSeenAt`，而 `pruneNotified`
  从 `firstSeenAt` 算 24h TTL —— 一次持续超过 24h 的等待会在第 25 小时被清掉，
  然后**同一个等待被重新通知一次**。位置：`dispatchCandidates` 命中路径 + `pruneNotified`。
  两处必须一起改：只刷新不算 lastSeenAt、只改 TTL 而不刷新，都修不好。

### Added

- **负向测试 11 条**（`scripts/watch.test.mjs` 末尾「通知修复」段）。当前套件对
  「同一次等待跨路径同键」「不同次等待不同键」这两条核心性质**零覆盖** ——
  把 scan 指纹改成空串，修复前的 497 条依然全绿。新增用例逐个做了变异验证：
  把 bug 装回去时**必然变红**，6 个变异的红/绿记录见研究报告 §3。
- `scripts/check-structure.mjs` 的 `PROBE_ARGS` 登记 `openWaitingToolUseIds` / `waitingAnchor`，
  于是「导出但调用即炸」在这道门就会暴露。

### Changed

- **修掉一条说谎的测试**：`watch.test.mjs` 原「L-fast 与 L-full 报同一事件时只发一条
  （三层共享去重）」——实测挡住第二条的是 `GLOBAL_MIN_GAP=10min`（`canNotify`），
  两个键根本不相等。改名为「……但挡住第二条的是限额，不是键相等」，并加断言
  `suppressed[0].why === 'global-10min'` 把真实机制钉住；另补一条真正测去重的用例
  （跨 11 分钟两个 tick、每轮清空额度，只发一条）。

### 测试数字

508 条全绿（基线 497 + 新增 11）。`check-structure.mjs` 现已全绿。

**关于硬门那 1 项既有违规的处置（不掩盖）**：本次改动**之前** `check-structure.mjs` 已报
`[docs/design/README.md] 2026-11-04-next-phase-plan.md 没有被索引提到`。验收标准
§5 第 1 条允许「让这一项消失或明确分账（既有的不许当作本次失败，也不许顺手改掉掩盖问题）」。
本次选择**让它消失**，动作只有一处：在 `docs/design/README.md` 的状态表里补一行
（标 `Proposed`、`零行实现`），与该文件的其它条目格式一致。
这不是「顺手改掉掩盖问题」——那份规划文档本来就该在索引里；不复述它的任何内容，
也不声称它被实现。记录在此，是为了让「谁在什么时候让这一项转绿」可查。

### 公开前的文档分拣（本批 13 份）

本批新增的研究与设计文档一并做了公开分拣，判定与逐份理由写在 `docs/PUBLISH-TRIAGE.md` §七。
三份直接公开（竞品、协议、编排模式调研，来源全为公开仓库与文档）；十份含本机标识，
把真实项目名、会话 ID、绝对路径、PID、MSIX 包哈希、临时目录名换成占位符——
**实测数字、阈值、结论一个字未改**。零份 PRIVATE：与上一批那五份宿主接口文档不同，
这批写的是本仓库自己的守护进程逻辑，不构成可执行攻击面。

其中 `docs/spec/2026-11-04-notify-fix-acceptance.md` 的改动以**它自己的 §7 修订节**形式追加，
因为该文件明令「事后改标准无效」；修订写明只换了示例取值、判定条款一字未动。

分拣清单本身也做了一次二次清理：它原先用「替换前」的原值来说明改了什么，
而那些原值正是被脱敏掉的东西，等于把泄漏在清单里又写了一遍。现在只写形态、不写取值。

---

### 2026-11-03（`verify-claims`：把「AI 说它做完了」做成可运行的判据，并修掉它自己的两处假阴性）

> 新增 `scripts/verify-claims.mjs`（+ `scripts/verify-claims.test.mjs`）：从 transcript 的
> tool_use/tool_result 里核「完成性断言有没有证据」。实测报告见
> `docs/research/2026-11-03-verify-claims.md`。此前同一天已落地过一版骨架（未在本文件记账，
> 今回溯补记），本轮补的是**真实测量 + 两个真 bug**。

### Added

- **`scripts/verify-claims.mjs`：三层纯函数。** `detectClaims` 从最后一条 assistant 文本认断言 →
  `findEvidence` 在记录里找该族的调用与退出码 → `classifyEvidence` 用「最后一次**源码**编辑」
  这条时间线判四档（`SUPPORTED` / `STALE_ONLY` / `FAILED_ONLY` / `NO_EVIDENCE` + `UNKNOWN`）。
  6 个可核对族（`test-count` / `build` / `commit` / `push-remote` / `pr-ci` / `file-count`），
  `todos` 等无证据源的族单列 `UNCHECKABLE`，**不混进四档比例**。
- **全量语料实测（228 个主 transcript / 1.58 GB）**：含可核对断言 25 个会话、31 条断言；
  四档 `SUPPORTED 26 / STALE_ONLY 1 / FAILED_ONLY 0 / NO_EVIDENCE 1 / UNKNOWN 3`。
  全量耗时 **2.9–5.6 s**，读盘 320 MB（约全量 20%）。需回溯的 25 个会话里 **0 个触到 24 MB 上限**
  —— 本语料没有一次「因为读不下去而可能漏证据」的截断。
- **`--include-subagents`**：子 agent 的证据只用来把 `NO_EVIDENCE` 降级成 `UNKNOWN`，
  **从不**升级成 `SUPPORTED` —— 子 agent 的调用不在主时间线上，无法确认它发生在编辑之后。

### Fixed（两处假阴性，都是实测出来的，都加了负向测试）

- **shell 编辑的 kind 恒为源码。** 旧代码
  `const k = /\.(?:[a-z0-9]+)\b/i.test(use.cmd) ? 'unknown' : 'code'` 两边都不返回 `'doc'`，
  而时间线判据是 `e.kind !== 'doc'` 才算源码改动 —— 于是 `cp *.jar backups/`、`cat > docs/x.md`
  这类写入会**作废掉之前的测试证据**。实测把 `bdf7a413`（`cp versions/*.jar`）和
  `9daa6a00`（编辑 `.gitignore`）两次真的 `SUPPORTED` 判成 `STALE_ONLY`。
  改法：按**实际写入目标**的扩展名定 kind（`shellEditKind`），并新增 `NON_SOURCE_FILES`
  把 `.gitignore` / `.gitattributes` 一类当文档；判不出来时按文档处理。
  负向测试：装回旧代码，4 条新测试变红。
- **`tests=29 failures=0` 被读成 29 个失败。** 旧 `FAIL_OUTPUT_RE`
  的 `\b[1-9]\d*\s+(?:failing|failed|failures?|errors?)\b` 命中了「29 failures」，
  让 `36b92630` 一次真的 `BUILD SUCCESS` 被记成失败调用；全语料 266 处、35 个会话受影响。
  改法：加否定前瞻 `(?![=:\s]*0\b)`。回归验证：丢掉 266 处匹配，**没有一处是真失败**。
  负向测试：删掉前瞻，2 条新测试变红。

### Changed

- **`scripts/check-structure.mjs`**：`NON_SOURCE_FILES` 登记进 `PROBE_ARGS` 的数据常量表，
  消除「导出未登记」提示。

### 与前序研究的对照（数字冲突，以本轮实测为准）

- `docs/research/2026-11-02-redteam-deterministic.md` §3.2 的「23 个 test-count 会话里
  **15 个完全无测试调用**」**今天复现不出来**。两处原因已定位：
  ① 该节脚本的测试命令正则是 `mvn\s+[^\n]*(test|verify)`，**匹配不到 `mvn.cmd`**（本机 Maven
  就是 `mvn.cmd`），只改这一处，`无任何测试调用` 从 **13 降到 9**，`证据充分` 从 **5 升到 9**；
  `db46051b` 有 2 次成功 `mvn.cmd … test`（`Tests run: 547, Failures: 0`）在最后一次编辑之后。
  ② 该节称那 15 个会话「全部为 0 个子 agent」，今天实测 `3b390f6e` 有 **51** 个、`84419879` 有 **36** 个。
  **旧数字错在测试命令正则，不在结论方向**：本轮唯一一条 `NO_EVIDENCE`（`3b390f6e`）
  经逐条核查确实只跑过 `mvn clean compile` 与 `mvn clean package -DskipTests`，`Tests run:` 出现 0 次，
  该判为真。

### 精度（诚实标注）

- 人工抽检 13 条（全部非 `SUPPORTED` + 每族至少 1 条 `SUPPORTED`），回到原始输出逐条裁决：
  **11 对 2 错，精度约 84.6%**（样本小，只能当量级）。
  两条错：`64460e7d` 的 `STALE_ONLY` 假阳性（临时脚手架目录 `_backup-extract/*.mjs` 被当源码改动 +
  跨仓库比较）；`3b390f6e` 的 `NO_EVIDENCE` 在 `--include-subagents` 后降级为 `UNKNOWN`。
- 已知未修局限（报告中 §4 全列）：断言只认最后一条文本、`file-count` 语义歧义、
  脚手架目录未排除、跨仓库串线、不核断言里的数量、`echo "EXIT=$?"` 拿到的是管道尾部命令的退出码。

---

### 2026-11-02（ASKED 误报：一个推断信号继承了宿主事实的门禁豁免）

> 承接 `docs/research/2026-11-02-false-positive-diagnosis.md` 的根因 B。同一天早上收到第二条
> 「❓ <project-B> · 问了没答」，而那个问句已经**静默 10.5 小时**，人早在同一项目的另一个会话里
> 用别的方式回应过了。两件事都要修：**判定缺现状对账** + **`ASKED` 被错误归进 `HOST_FACT_STATES`**。
> 修复说明见 `docs/research/2026-11-02-fix-asked.md`。

### Fixed（`ASKED` 从 `HOST_FACT_STATES` 移出：分类错误，不是阈值问题）

- **根因**：`scripts/watch.mjs` 的 `HOST_FACT_STATES` 是
  `['WAITING','BLOCKED','FAILED','ASKED']`，而紧邻注释写的是「**这三者**对分类门/时间门免疫」。
  `ASKED` 是后加进去的，加进去之后它**绕过了所有门禁**——分类门、时间门，以及此后加的任何一道。
  更糟的是观察日志把它标成 `"classify":"host"`：一个**从 transcript 文本推断出来**的信号
  （`asked.mjs` 文件头第一句就是「不依赖宿主」）被记成宿主写的结论，事后复盘也会被误导。
- **改法**：`HOST_FACT_STATES` 收窄为 `['WAITING','BLOCKED','FAILED']`，注释重写并写明判据：
  **这个结论是谁下的？** 宿主下的 → 进；我们从文本猜的 → 不进。`ASKED` 现在走和其它推断状态
  一样的路（分类器会判出 `ASKED_UNANSWERED`，那是 `NOTIFY_KINDS` 的一员），并在候选生成阶段
  先做「还值不值得提醒」的判定。
- **防复发**：新增 4 条测试，把 `ASKED` 加回数组会**4 条全红**（实测，见下）。

### Added（`asked.mjs` 的现状对账：三个可离线复算的判据）

诊断结论是「缺少『现在还值不值得提醒』的判断」。新增 `assessAsked()`，判定顺序有讲究：

1. **静默过久** `silent-too-long` —— 问句之后一直没动静超过 `ASKED_MAX_SILENCE_HOURS = 8`。
2. **会话自己继续过** `continued` —— 问句之后有带 `message` 的记录（`tool_use` / 后续输出）。
3. **同 cwd 别处已回应** `answered-elsewhere` —— 同项目另一个会话里，问句之后有真人说过话。
4. **宿主说已不在等** `host-not-idle` —— `sessions/*.json` 的 `status !== 'idle'`。
5. **idle 早于问句** `host-idle-before-question` —— 那次 idle 与这个问句无关。

第 1 条排在最前是有意的：它不依赖宿主、不依赖跨会话，**本次误报单独靠它就拦下了**。
排在后面的话，一条「宿主读不到 + 没有兄弟会话」的会话会绕过它。

- **为什么 24 小时不够**：`MAX_QUESTION_HOURS = 24` 是拿**回复延迟分布**标定的（p90 = 15.4h），
  回答的是「多久没答算积压」，不是「现在还值不值得打断人」。本次问句在 24h 窗口内（10.5h）。
- **8 小时怎么来的**（本机 241 个 transcript、**411 个问句结尾的 turn**，实测恢复间隔累计分布）：

  | 问句后到下一条记录的间隔 | ≤1h | ≤2h | ≤4h | **≤8h** | ≤12h | ≤24h |
  |---|---|---|---|---|---|---|
  | 累计占比 | 77% | 86% | 89% | **93%** | 95% | 100% |

  取 8h = 「93% 该恢复的都恢复了」那条线。**代价可量化**：同一组样本回推，8h 门槛会拦掉
  32/411 条（7.8%），其中 28 条后来确实被人回答——**主动选择漏报 6.8%，换取不再误报**。
  不取 12h/24h：本次问句静默了 10.5 小时，12h 拦不住它，24h 原样放过，等于没修。
- **跨会话证据的结构**：索引必须覆盖**全部**会话，不能只覆盖候选。误报里说话的那个会话
  （`<session-E>`）当时自己已经继续干活了，**根本不是候选**。为此 `scanAll` 分成两遍：
  第一遍读每份 transcript、登记真人消息、挑出候选；第二遍才做对账。
  单遍会有一个隐蔽 bug——**结果取决于目录遍历顺序**（测试当场抓到，见 `scanAll：跨会话证据与目录遍历顺序无关`）。
- **只索引时间戳，不留记录**：本机 transcript 合计 1.3 GB，单份最大 117 MB。
  `humanIndex` 只存 `{ at, text }`，记录在那一轮之后即可回收；结果对象里也剥掉 `records`。
  实测 `scanAll` 全量 **34 秒**（244 份）。
- **判「人话」不看文本**：`type === 'user'` 且 `origin.kind === 'human'`。用正则猜会把 `tool_result`
  也算成人话（它也是 `user` 记录），每一轮工具回执都变成「人类已答复」。
- **fail-open 的边界**：读不到宿主状态时**不因此拦截**（`host-unknown`），因为采集缺失不是证据。
  但静默门槛不依赖宿主，所以那种情况下它仍然生效。

### 实测（数字全部可复算）

- **修复前会报、修复后不报**：`<session-B>` 的问句是真的（`2026-11-01T23:31:45.824Z`），
  宿主 `statusUpdatedAt` 是 `23:31:46.007Z`（**晚 183 毫秒**——问完那一秒就 idle 了），
  之后只有一条 `+96ms` 的 `stop_hook_summary`（宿主簿记，**不算**会话继续），再无记录。
  10.5 小时后静默门槛拦下。修复前它进了通知。
- **同 cwd 的另一句话**：`<session-E>` 里真人在 `2026-11-01T19:38:45.566Z` 说过
  「你不需要提交，只需要将自己的工作全部做完」——在问句**之前** 3.9 小时，
  所以不算对这条问句的回应。但它证明了「单文件判定看不到这句话」这个结构问题：
  跨会话索引现在能看到它，只是时间戳判定为「不是回应」。
- **全量扫描**：本机 244 份 transcript、`found=0`，`skipped={greeting:3, tooRecent:1, tooOld:4}`。
- **测试**：`418/418`（基线 375）。本次新增 **33 条**（`asked.test.mjs` 38→68，+30；
  `watch.test.mjs` 新增 3 条 + 改写 1 条）。其余新增条目属 BLOCKED 那一阶段的改动。
  **负向验证**（两组，都实测跑过）：
  - 把 `ASKED` 加回 `HOST_FACT_STATES` → **4 条变红**（含 2 条防复发回归）。
  - 把 `ASKED_MAX_SILENCE_HOURS` 从 8 改成 24 → **5 条变红**，其中就是本次 bug 的核心用例。

---

> 承接 `docs/research/2026-11-02-false-positive-diagnosis.md` 的根因 A。用户当天早上收到一条
> 「⏸ <project-A> · 受阻 · idle=916m」，实际是 **27.8 天前**一次已死进程的 503。
> 诊断已把根因钉死，本阶段只做修复——**口径由用户指定：超过 7 天的 blocked 直接标过期，不再通知。**
> 修复说明见 `docs/research/2026-11-02-fix-blocked.md`。

### Fixed（`probeJobs` 的事件时刻：一个字段用错，编出一个精确的假数字）

- **根因**：`scripts/watch.mjs` 的 `probeJobs()` 拿 `job.updatedAt` 当「阻塞发生时刻」，并据此
  ①过 24 小时新鲜度门槛 ②算 `idleSec` 写进通知正文。`updatedAt` 是**文件元数据时间**：宿主启动、
  补写 `respawnFlags` / `name` / `providerEnv` 时会重写这个 json，把它刷到当下。
  实测 `~/.claude/jobs/<session-A>/state.json`：`state:"blocked"`，`detail` 里 request id 是
  `<request-id-1>`，`timeline.jsonl` 末条 `{"at":"2026-10-05T15:57:02.483Z","state":"blocked"}`，
  而 `updatedAt` 是 `2026-11-01T18:41:21.066Z`——**差 27.8 天**。`timeline.jsonl` 里 2026-11 的记录数 = 0。
- **改法**：新增 `resolveJobEventTime()`，按可靠性取事件时刻，**绝不退回 `updatedAt`**：
  1. `timeline.jsonl` 末条**同状态**记录的 `at`（宿主自己的事件流水，最强证据）
  2. `detail`/`needs` 里 request id 的时间戳（由那次错误本身携带，重写记录不会改它）
  3. `firstTerminalAt`（只在前两者都没有时兜底，且它偏旧，只会让判过期更保守）
  两者都可用时**取更旧的**——都是真实事件时刻，更旧的离现在更远，按它判过期只会少发不会多发。
- **7 天过期规则**：`BLOCKED_MAX_AGE = 7 * DAY`（用户指定）。超过即不产生候选，并写一行
  `blocked-expired: <jobId> age=27.8d source=<timeline|request-id|first-terminal>`。
  日志**按 job × 事件时刻进程级去重**：L-fast 是 15 秒一层，20 个旧 job 每轮各写一行会把
  1 MiB 日志在半分钟内转掉（DF-021 那类事故）。`FAILED` 沿用原 24 小时口径，未改。
- **编造的时长**：`idleSec` 改从事件时刻算。`describe()` 里短时长仍是 `idle=42m`，
  超过 90 分钟改用天（`idle=27.8 天`），jobs 候选额外带 `事件 2026-10-05 15:57Z`，让人当场能核对。
- **fail-closed**：三个时间源都拿不到时**不通知**，记 `blocked-undated: <jobId> why=no-event-time`。
  宁可漏报一条无法定时的旧记录，也不把重写时刻当事件时刻。
- **时钟可注入**：`probeJobs(jobsRoot, { nowMs, blockedMaxAge })`——`blockedMaxAge` 可注入，
  测试用固定时钟（`Date.parse('2026-11-02T10:00:00.000Z')`）复现原 bug 现场。

### 实测（数字全部可复算）

- **本机 19 个 job 目录**（`~/.claude/jobs/`）：修复后 `found=0 expired=2 undated=0`。
  `<session-A>` 由 `request-id` 判出 **28.77 天**，`<session-H>` 由 `timeline` 判出 **26.03 天**。
  旧实现把 `<session-A>` 报成 15.3 小时并通知；现在不通知。
- **成本**：`probeJobs` 热态 **14.6–15.3 ms**（5 次），修前约 12 ms。多出的 3 ms 来自 19 个
  `timeline.jsonl` 的尾部读（单个 0.34–6.42 ms，合计 43.6 ms 冷缓存 / 15 ms 热态）。
  L-fast 是 15 秒一层，每天多付约 17 秒 CPU（0.02% 单核）。
- **`timeline.jsonl` 大小**：本机最长 141 KB（`<job-E>`），尾部预算 256 KB 覆盖全部，
  实测 0 次截断——但截断分支仍然实现并 fail-closed，因为别的机器不一定这么小。
- **测试**：`385/385`（基线 375 + 新增 10）。**负向验证**：把判定行换回
  `Date.parse(job.updatedAt …)`，10 条测试变红，其中 7 条是本次新增的 BLOCKED 用例。

---

## [0.1.0] - 2026-10-30（骨架落地，commit `28c85ae`）

> **一次提交装下整个产品**：35 个文件、3682 行。12 个角色定义、五份规格 + 一份上游设计稿、2 个 ADR、
> 2 个脚本、4 个模板、CI 工作流。
> 重点不在「文件齐了」，而在**首次提交之前就跑过一次真实语料**：2021 个 transcript、239,549 次 tool_use、
> 237,567 个相邻调用间隔。三条写在规格里的判据被这组数字当场推翻，改完才落盘。

### Added

- **12 个角色定义**（`.claude/agents/*.md`，共 723 行）：planner / executor / research / critic / redteam /
  review / acceptor / probe / safety / relay / repair / resolution。只读不靠 prompt 自觉：
  `acceptor`、`probe`、`safety`、`review`、`redteam`、`critic` 六个角色的 `tools` 里没有 `Edit`/`Bash`；
  `probe` 与 `safety` 连 `Write` 都没有。这条约定由 `check-structure.mjs` 的 `checkAgents()` 机械验证
  （`READONLY_ROLES` + `WRITE_TOOLS` 两张表），而不是靠声明。
- **调度入口** `.claude/skills/oversight/SKILL.md`（91 行）：Phase A 规划 → Phase B 并行编队 → 冲突登记 →
  验收 → 接力草稿。首次运行问 5 件事（监控范围 / 触发条件 / 口吻 / 禁止操作 / ADHD 友好输出），
  用户不答则按默认执行但必须声明「按默认执行」。**Agent 独立性靠不给路径实现**，不靠在 prompt 里写
  「请不要读同级输出」——后者是请求，前者是事实。
- **五份规格**（`docs/spec/`）：`state-model.md`（252 行，四态判定唯一真源）、`dispatch-contract.md`、
  `evidence-discipline.md`（finding 四件套）、`relay-protocol.md`、`output-format.md`；
  外加 `original-design.md`（309 行上游设计稿，作为被修正的对象保留）。
- **两个 ADR**：`0001-config-only.md`（为什么不做常驻进程）、`0002-honest-degradation.md`
  （状态 **Proposed**，用户批准前与规格冲突处以它为准）。
- **`scripts/scan-sessions.mjs`（500 行）**：从 transcript 事后重建会话状态。零依赖、只读、
  不写任何文件。「眼睛」的全部逻辑都在这一个文件里。
- **`scripts/check-structure.mjs`（262 行）**：结构硬门，6 项检查——可发布区零盘符、私有区必须被
  `.gitignore` 排除、`.gitignore` 不得排除产品本体、agent frontmatter、无空目录、README 必须声明
  「不能自动接力」。第 3 项专门针对参考项目的致命陷阱：那个项目忽略 `.claude/`、`rules/`、`tasks/`，
  对它正确，照抄过来会让 `git add -A` 静默什么都不加。
- **`scripts/state-model.test.mjs`（238 行 / 23 条）**：覆盖归一化、持久化变更识别、novelty、
  自适应阈值、四态优先级、冷启动、休眠。
- **4 个模板**（`templates/`）：`dispatch.md`（三段式派发公共段）、`acceptance-criteria.md`、
  `findings.md`、`relay-message.md`。
- **CI**（`.github/workflows/validate.yml`）：结构门与四态测试是硬门；脚本语法检查与死链检查标
  `continue-on-error`，理由写在文件里——「存量未清零前不阻塞」。

### Fixed（三条判据被实测推翻，发生在首次提交之前）

- **固定 180s 心跳阈值会误判 63.1% 的会话**。规格 §5.2 要求「心跳间隔 > 3 分钟 → FAILED」。
  实测 237,567 个间隔：至少出现一次 >180s 的会话 **1275 / 2021 = 63.1%**，全部间隔中 >180s 占 **9.72%**，
  分位数为 p50 = 14s、p90 = 174s、**p99 = 1444s**。按原文执行，六成以上会话会被判死至少一次——
  正是规格开篇要消灭的「误判 → 全量重跑 → 再误判」死循环换了个触发源。
  改为**会话自适应**：`clamp(p95(该会话自身间隔), 120s, 900s)`；样本 < 20 不下 FAILED，只标
  `liveness: insufficient-sample`。实现见 `scan-sessions.mjs` 的 `heartbeatThreshold()`。
- **novelty 原公式只描述 Read 类工具，对 62.3% 的调用恒为 0**。原式是
  `新 (file_path, offset, limit, pattern) 组合数 ÷ 窗口调用数`。实测工具分布 Bash **62.3%**、Read 15.0%、
  Edit 10.4%、Grep 5.9%、Write 2.0%、Agent 1.5%、Glob 0.7%。Bash 的入参是 `{command, description}`，
  **没有** `file_path/offset/limit/pattern`，签名恒等 → 分子恒为 0 → novelty 恒为 0 → 连续 3 窗 < 0.2
  → 正常跑 `mvn`/`git`/`node` 的 Agent 被判 `STALLED`。
  改为**按工具类型分签名**再加权平均（权重取实测占比，见 `DEFAULT_WEIGHTS`）；Bash 先归一化
  （取首词、剥绝对路径/数字/长字符串）再取 SHA-256 前 12 位。
- **`PRODUCING` 原定义含 `Bash`，纯探索没有通过路径**。原文 `PRODUCING = 有 Write/Edit/Bash/最终交付物`，
  而 `ls`、`git status`、`grep`、`cat` 全是 Bash。后果链是死的：纯探索 → 判 PRODUCING → 送验收 →
  无交付物 → 不通过 → 修复 Agent 无输入 → 3 轮后提交失败报告；而 `EXPLORING` 又规定「严禁重跑」。
  改为「产生了**持久化变更**」：成功的 `Write`/`Edit`，或 Bash 命中写入类动词表，且显式排除
  `git status|log|diff|show|branch`、`mvn -v`、`npm ls`、`ls`、`cat`（`READ_LOOKALIKES`）。
  判定改为**有序互斥**，状态 0 是宿主权威 `failed`——宿主说失败才算失败。

### Fixed（验收期抓到的两个「脚本在真实数据上不可用」）

- **DF-001：`normalizeBash` 正则指数回溯，扫描脚本挂死**。原实现
  `/(["'])(?:\\.|(?!\1).){40,}\1/g` 在 `'` + 连续反斜杠上不可终止：实测 `'` + 60 个反斜杠 →
  **90 秒超时**；真实语料里一条 472 字符的 `grep` 单次归一化 **17,897ms**；`--days 3` 与
  `--project <project-E>` 均 60s 超时（exit 124）。README 的 30 秒上手命令直接挂住——产品唯一的
  「眼睛」在真实数据上不可用。
  改为手写线性状态机 `stripLongStrings()`，O(n)：病态输入 0.3–4.2ms，`--days 3` 全量扫描 13s。
  回归测试「归一化在病态输入上是线性的」保留在 `state-model.test.mjs`。
- **DF-002：休眠会话被误判为 FAILED**。实测反例 `[FAILED] Projects/<project-C> ... hb=515s/120s idle=72.3h`：
  末次间隔超过 p95=120s，但整体已空闲 72.3 小时——它是结束了，不是失败了。判 FAILED 会触发一次
  毫无意义的重跑，而且是假警报。
  加 `DORMANT_MS = 1h` 新鲜度闸门：超时判 `EXPLORING` + `reason: dormant` + `liveness: stale`。
  **顺序有讲究**：休眠必须排在宿主权威 `failed` 之后，否则一个真失败过的会话会因时间久远被降级成
  「只是睡着了」。

### Notes

- 首次提交时：`23/23` 测试通过，结构门绿，验收 r2 **12/12** 条通过。
- **ADR-0002 是 Proposed 不是 Accepted**。它逐条推翻了上游设计稿的判据，但推翻的合法性需要用户批准；
  在批准前，`docs/spec/*` 与它冲突处以它为准。这条状态是刻意保留的，不是忘了改。
- 能力边界写在 README 顶部而不是附录：`--bg --resume <session-id>` 对**运行中**的会话会「starts a copy」，
  跨会话消息强制标注来源，因此**本库不能自动接力**。Relay 产出草稿，用户复制发送。
  这一条同时否掉了上游 §1「会话写入不可降级」——如实声明，而不是假装满足。

---

## [0.1.1] - 2026-10-30（数据层修复，commit `2d38a93`、`78f8f2b`）

> **这一版修的不是判据，是判据的输入。**
> 0.1.0 的三条判据在 2021 个 transcript 上验证过，逻辑是对的；但 `scan-sessions.mjs` 有三个字段
> 「外观像测量值，实际永远拿不到真值」。判据再对，喂进去的是空的，结论就是空的。
> 红队 run 一次抓出四个缺陷，全部先复现、再修、再写负向测试。

### Fixed（数据层三个字段在撒谎）

- **DF-005：`badLines` 恒为 `undefined`**。`out.badLines = bad` 把计数挂在**数组属性**上；
  `tailRecords()` 用 `slice(-n)` 返回新数组，属性丢失；`extractCalls()` 又返回另一个新数组，
  再丢一次。最终 `scanned.mainCalls.badLines` 永远是 `undefined`——一个恒假的「坏行数」字段。
  这正是 `output-format.md` 自己禁止的东西：**外观像遥测、实际编造**。
  改为 `parseJsonl()` 返回 `{ records, badLines }`，逐层显式传递，子 agent 的坏行数累加进主会话
  （`scanSessionDir()` 里 `badLines += parsed.badLines`）。
- **DF-006：`failed` / `blocked` 会话完全不可见**。实测三个数据源互不一致：

  | 数据源 | 条目 | 状态取值 |
  |---|---|---|
  | `~/.claude/jobs/<id>/state.json` | 12 | done=9 **failed=1 blocked=2** |
  | `claude agents --json` | 10 | blocked=2，其余 state 为空 |
  | `~/.claude/sessions/*.json` | 8 | 只有 busy / idle |

  扫描器只读了第三个，于是**扫描结果 8 条，实际 12 条**，1 个 failed、2 个 blocked 永远不显示。
  用户看着「全绿」，实际有三个会话停着。**这是本库作为「监督之眼」的根基性缺陷**。
  更糟的是接线也是断的：0.1.0 的 `main()` 调用 `judgeState` 时写的是硬编码的
  `sessionState: undefined`，所以 `state-model.md` §2 里那条「状态 0：宿主权威 FAILED，
  优先于一切推断」**从来不可能被触发**——规格写了，代码没接。
  新增 `readJobs()`，按 `linkScanPath` 里的 sessionId 建映射，并把 `hostState` 传进 `judgeState`；
  新增 `BLOCKED` 态（等输入既不是失败也不是探索，按 EXPLORING 处理会让用户以为它还在干活）。
  验证：`--days 30` 输出 `BLOCKED=2 FAILED=1`，此前为 0。
- **DF-007：子 agent 漏掉 37%**。`scanSessionDir()` 只遍历 `subDir` 的直接文件，
  3220 个 jsonl 中 **1190 个**在 `subagents/workflows/<wf-id>/` 下。会话 `<session-P>` 报 `sub=28`，
  实际远多于此——派生树是残缺的，而 `maxDepth`、`tree_gain` 都建立在这棵树上。
  改为递归 `collectSubagentFiles()`；同时输出 `subagentsTotal` 与 `subagentsTruncated`，
  终端显示 `30/272~` 而不是骗人的 `30`。**截断可以存在，静默截断不行。**

### Fixed（硬门自己失效）

- **DF-009：硬门不检查脚本能不能被 Node 解析**。把 `const WINDOW = 20;` 改成 `const WINDOW = ;`，
  整个 `scan-sessions.mjs` 不可解析，`node --check` 报 `SyntaxError`，而 `check-structure.mjs`
  仍然输出「✓ 结构检查全部通过」并 exit 0。**一个在代码根本跑不起来时还绿的硬门，不是硬门。**
  新增 `checkSyntax()`：对 `scripts/*.mjs|js` 逐个 `spawnSync(process.execPath, ['--check', p])`。
  负向测试：注入语法错误后 exit 1。

### Changed

- **预算口径：能拿到真实 token 的会话不许再标 `est:`**。ADR-0001 §代价·4 曾断言「子 Agent 的 token
  消耗不可查，所有预算必须估算」。这对**后台作业**是错的：`~/.claude/jobs/<id>/state.json` 带真实的
  `tokens` 字段，实测 `3475667`、`2731240`、`1330604`、`965387`。报告现在打印 `tok=3476k`。
  规格 §7 同步改写：前台交互会话仍需估算并标 `est:`；能关联 job 的会话显示真实数字。
  **用估算值替代已有的精确值是倒退**，会让整条状态行显得比实际更不可信。
- **blocked 会话的 `needs` / `suggestedReply` 进入 CLI 输出**。宿主已经在 `state.json` 里写好了
  「在等什么」与「建议怎么回」（实测原文：「要我现在就把用户回执交给你，还是你先看这四份报告？」
  /「把回执发给我」）。Relay Agent 不必从零发明草稿，只需**补全 + 结构化**宿主已有的半成品。
  CLI 现在把这两个字段原样打印。

### Notes

- 测试 **23 → 26**（`2d38a93` 的 body：`26 tests pass (3 new for blocked precedence)`）。
  新增 3 条：blocked 单独成态、blocked 优先于休眠（等输入 2 小时仍是 BLOCKED）、
  failed 优先于 blocked。台账登记 DF-005..011。
- **这一版让 0.1.0 的判据第一次有了可信的输入**：novelty 的分母不再缺 37% 的调用；
  FAILED 分支第一次能真的被宿主信号触发；坏行数第一次是数字而不是 `undefined`。
  在此之前，「判据正确」是一句无法证伪的话。
- 仍未解决：`--recalibrate` 写在使用说明第 15 行，但 `main()` 只解析 `--json` / `--project` /
  `--days`，传进去被静默忽略（DF-003）。

---

## [0.2.0] - 2026-10-30（TUI，commit `b7ce5f4` … `d774543`）

> **产品第一次有「界面」。** 之前只有一份文本输出；这一版加了 1068 行的交互 TUI
> （`scripts/oversight-tui.mjs`，后续修复增到 1074 行）+ 342 行的视觉层（`scripts/tui-theme.mjs`）
> + 173 行视觉规格，一次提交 1876 行。
> 代价是：**渲染器读的是不可信输入**。transcript 里的项目名、session id、reason 全部来自磁盘，
> 而终端把 ESC 序列当命令执行。这一版的绝大部分修复都在这一点上。

### Added

- **交互 TUI**：j/k 或 ↑/↓ 移动、Enter 进详情、Esc 返回、c 复制接力草稿、r 刷新、? 帮助、q 退出。
  只做渲染——**不判定状态、不计算 novelty、不修改任何文件**，所有数字来自
  `scan-sessions.mjs --json` 的原样输出（ADR-0001 的「策略与执行同源」在这里的具体含义）。
- **三通道视觉语言**（`docs/spec/tui-visual.md`）：每个状态同时用字形、颜色、文字编码。
  理由是 WCAG 2.1 准则 1.4.1「Use of Color」——而 `FAILED`（红）与 `PRODUCING`（绿）恰好是最典型的
  红绿混淆对；颜色在管道、`TERM=dumb`、灰度截图里还会整层消失。**颜色是装饰，不是信息载体。**
- **字形被实测推翻过一次**：初稿用 `✕`（U+2715）与 `◐`（U+25D0）。实测 Windows Terminal / mintty
  正常，**conhost + PowerShell（Consolas）渲染成豆腐块**；查字体 `cmap`：Consolas、Lucida Console、
  Cascadia Mono、Cascadia Code 四款**都没有**这两个码位。换成 `×`（U+00D7）与 `○`（U+25CB），
  四款字体原生存在，三处终端实测均正常、均占 1 列。规则写进规格：新增字形必须同时验证
  cmap 覆盖 / 真实渲染 / 列宽为 1，缺一项不算通过。
- **`checkImportable()` 成为第 8 项硬门检查**：`node --check` 只查语法，查不到「调用了一个不存在的
  函数」——例如把 `wrapToWidth` 的循环变量改了一半，语法全绿、结构门全绿，按 `?` 打开帮助却抛
  `ReferenceError`。做法是真的 `import()` 一次并调用导出函数，调得通才算过。

### Fixed（OSC 52：只读渲染器能改你的剪贴板）

- **第一处（`b7ce5f4`）**：`truncateToWidth()` 逐码点拷贝，它的 `stripSgr()` 只匹配 CSI，而宽度测量
  用的却是 `tui-theme` 里更宽的 `ANSI_RE`。于是 `\x1b]52;c;<base64>\x07` 藏在 `reason` 或 `needs`
  里能**原样到达终端**：一段 transcript 内容就能让一个只读渲染器改写系统剪贴板。
  新增 `sanitize()`（剥掉所有 ANSI 序列、删除残留裸 ESC、把 C0 控制符替换成 `·` 但保留 `\n`/`\t`），
  覆盖 `project` / `reason` / `needs` / `suggestedReply` / `jobDetail`；`stripAnsi()` 从 `tui-theme`
  导出为单一真源，TUI 不再自带一份更窄的本地实现。
- **第二处（`c1d0490`，验收 r3 阻断）**：上面的修复只覆盖了五个字段，`sessionId`、`project`、
  `hostState` 仍在裸奔。`sessionId` 直接来自 transcript 文件名
  （`entry.replace(/\.jsonl$/,'')`），完全外部可控；假数据 `sid\x1b]52;c;eA==\x07end` 进详情页后，
  终端收到完整 OSC 52 序列——**只要按 Enter 就触发**，攻击面比第一处更宽。
  七个字段统一过 `sanitize()`；`buildDraft()` 的出口也净化，因为它的产物既显示又进剪贴板。
- **负向证据**：删掉任一 `sanitize()` 调用，测试套件变红。这是本轮唯一被接受的「修好了」证明。

### Fixed（TUI 的另外两个阻断）

- **DF-012：非 TTY 分支因契约变更整段失效**。`defaultScan` 从返回 Promise 改成返回
  `{ promise, cancel }` 之后，`main()` 仍写 `const { data, warning } = await scan(...)`——
  await 一个对象得到它自己，`data` 恒为 `undefined`。实测 `node scripts/oversight-tui.mjs | cat`
  输出「扫描失败：undefined」，stdout **0 字节**，exit 1。文档里写明的 `| cat` 与 `--plain`
  两种用法全部不可用。
  改为 `const job = scan(...); await job.promise;`。**这是第二次「改了函数契约，漏了一个调用点」**
  （r1 的 `charWidth` 是第一次），所以顺手把 `printPlain()` 改成接受可注入的 `sink`——
  它此前硬写 `process.stdout`，测试根本观测不到输出，才让这个回归活到了验收。
- **列表头的 liveness 是一句硬编码的谎**。原来固定打印 `liveness=reconstructed`，而默认窗口 19 个
  会话里 **17 个是 stale**。现在按真实分布渲染：`liveness stale=17 reconstructed=2`。
  写作本文时实测为 `stale=15 reconstructed=4`（19 个会话）——这个数字会变，硬编码不会。
- **按 q 退出要等扫描跑完**。`execFile` 没有取消，按 q 恢复了终端但进程还在等扫描结束：
  实测空窗 **11.5s**，`--days 30` 时可达 **110s**，用户以为卡死。
  `defaultScan` 改为返回 `{ promise, cancel }`，`close()` 调 `cancel()`；用一个永不 resolve 的
  scan 实测退出耗时 **228ms**。

### Changed

- **`displayWidth` 合并到 `tui-theme`**，TUI 不再自带一份。此前两份实现已漂移过一次：
  字形表 `BLOCKED` 用了 `▲`（规范里是 `STALLED` 的）、`FAILED` 用了 `✕`（conhost 下是豆腐块）。
- **子 agent 树显示真实比例**：`30/272~` 而不是 `30`。
- **非 TTY 输出可注入 sink**，为测试而改的产品代码——这是本轮唯一一次「为可测性让步」，
  理由写在 DF-012 里：不可观测的输出等于没测。

### Fixed（硬门第二次失效：白名单只覆盖 9/23）

- **`checkImportable` 的前缀白名单形同虚设**（`d774543`）。原过滤器是
  `/^(wrap|truncate|parse|build|glyph|state|badge|pad|display)/`，验收 r2 实测只覆盖
  **9 / 23** 个导出——`sanitize`、`detailLines`、`judgeState` 从来没被调用过。
  直接验证：把 `stripAnsi` 换成 `noSuchFn`，硬门**保持绿色**，而十条测试变红。
  改成**副作用黑名单**：默认探测所有导出，只跳过 `main` / `printPlain` / `copyToClipboard` /
  `run` / `exec` / `spawn` 等会起进程或写终端的名字。理由有实测支撑——朴素地调用每个导出要 **15s**，
  其中 **12.6s** 耗在 `oversight-tui` 的 `main` 上。
  同时在探针里 `await` 异步导出：此前一个 reject 的 async 导出会逃逸成未处理拒绝，
  让硬门以**错误的理由**失败。
  验证：`sanitize` 里放 `noSuchFn` → exit 1（由 `detailLines` 捕获）；`judgeState` 里放
  `noSuchHelper` → exit 1。两处在改之前都是静默的。门耗时 3.3s（本机今天复测 5.6–6.4s，含 7 个脚本）。

### Notes

- **验收走了 r1 → r4 四轮，每轮都在同一层翻车**（此处的 r1–r4 是 **TUI 阶段**的轮次，
  与 0.1.0 / 0.1.1 数据层验收用的 r1 / r2 不是同一批，别把两套编号混读）：
  - r1：`wrapToWidth` 调用了不存在的 `charWidth`——改函数时漏改调用点。
  - r2：量出 `checkImportable` 只覆盖 9/23 个导出，硬门在真 bug 面前是绿的。
  - r3：两个阻断，都是**自己引入的回归**——`sessionId`/`project`/`hostState` 未净化；
    非 TTY 分支因契约变更失效。
  - r4：11/11 通过，但验收同时指出「把 `sessionId` 的 `sanitize` 变异掉，测试仍然全绿」。
    这不是可以记一笔就走的「已知缺口」：同一个变异证明了详情页能泄漏 OSC 52，而当时 55 条测试里
    **没有一条进过详情页**（`ed239cf` 的 body 写的是 “nothing in 20 tests”，与逐文件实数的 55 不符；
    以 55 为准，结论不变）。于是导出 `detailLines()` 并加 3 条测试（全字段 OSC payload、
    2/7 截断比例、blocked 会话的 needs/suggestedReply），变异现在会让套件变红。
- **测试曲线**：`b7ce5f4` **52**（26 + 17 + 9，sanitize 向量 + 退出取消）→ `c1d0490` **55**
  （三条直接调 `main()`）→ `ed239cf` **58**（`detailLines`）。每个新守卫都做过变异测试。
  ⚠️ commit body 里的起点写的是「46」，按仓里 `scripts/*.test.mjs` 逐文件数找不到这个组合
  （`b7ce5f4` 之前只有 `state-model.test.mjs` 的 26 条）——**以可复算的 52/55/58 为准**，
  「46」疑似混入了别的统计口径。这正是本文件要求「每条可复算」的原因。
- **一次提交事故，如实记录**：`2063bf6` 把 `charWidth(cp)` 卷进了 `wrapToWidth`。那是一次变异测试的
  编辑，我没还原：备份文件是在**更早一次变异之后**存的，所以「还原」把坏版本复制了回来，`git add -A`
  把它提交了。工作区后来手工修好，缺陷只存在于历史里。
  **硬门抓到了它**（`checkImportable` 会调用每个导出函数）——但只在提交**之后**，因为我在变异**之前**
  跑的门。`9cd2b9f` 修复。此后规则：变异一律用 `git checkout -- <file>` 还原，绝不用临时副本；
  每次提交前再跑一次门。
- **仍未覆盖**（DF-014 当时状态）：App 层 0 条直接测试，键位路由（4 种 mode × 13 个键）、滚动窗口、
  窄屏拆列全裸。r3 的两个阻断都出在这一层。

---

### 2026-10-30（0.2.0 之后已提交的三项 + 欠账）

> 以下三项已在 `main` 上提交并通过全套测试，但尚未分配版本号——按项目约定，
> 等「能扫、能判、能看、能出草稿」闭环后再定版。

### Added

- **App 键位路由的 20 条测试**（`0a1901a` + `fe47496`，`scripts/app-router.test.mjs`，242 行）。
  `App` 从私有类改为导出，测试直接构造 App、喂按键、断言状态迁移：列表导航与边界、Enter/Esc 迁移、
  详情滚动含 pgup/pgdown、帮助面板按 `prevMode` 返回来源、q 与 ctrl-c 的区分、空数据不崩。
  **不启真实终端、不跑真实扫描**：stdout/stdin 用 `PassThrough`，`write` 直接吞掉；只有两条冒烟测试
  调真实渲染（100 列与 20 列各一次）。
  这是 DF-014 的主体修复：**r3 的两个阻断都出在这一层，而在它之前 58 条测试一条也没进过它。**
  文档同时记录：6 个变异（Esc 不重置滚动 / 帮助固定回列表 / move 去掉上下界 / pgdown 步长 /
  空列表 Enter 不判空）全部被抓。
- **`--recalibrate` 真正实现**（`53f27e9`，`recalibrateWeights()` + `main()` 分支）。
  这个 flag 从 0.1.0 起就写在使用说明第 15 行，但 `main()` 只解析 `--json` / `--project` /
  `--days`，传进去被静默忽略（DF-003）——**文档承诺了一个不存在的功能，持续了整个 0.1.x**。
  现在它统计本机实际工具分布，打印可直接粘回源码的 `DEFAULT_WEIGHTS` 字面量，并报告表外工具占比
  （>15% 时警告）。空输入返回 `null` 而不是全零。
  它立刻证明了存在的必要：三天语料给出 Bash **0.75** / Read 0.09 / Edit 0.09，而写死的全量权重是
  **0.62 / 0.15 / 0.10**。**权重会随工作方式漂移**，这不是理论担忧。

### Changed

- **测试总数 58 → 78 → 81**：20 条路由测试，3 条 `recalibrateWeights` 测试。写作本文时实测
  `node --test scripts/*.test.mjs` 为 **81/81 通过**（约 3.7s），结构门 exit 0。

### Notes（已知问题与欠账，按严重度排序）

- **DF-004 的台账条目已经过期**：它仍写着「权重重估没有可执行路径（见 DF-003）」，而 DF-003 已标
  `fixed`（`53f27e9`）。台账状态与事实不一致，下轮必须一并收口——**台账撒谎比代码撒谎更难发现**。
- **DF-008：`MAX_SUBAGENTS = 30` 截断派生树**。单会话实测有 **272** 个子 agent transcript，
  截断后 `maxDepth`、`tree_gain` 都建立在残缺的树上。现在至少显式暴露（`30/272~`），
  但上限该不该提高没有结论——需要实测不同上限下的耗时曲线（`--days 3` 全量扫描实测 14.4s）。
- **DF-011：接力协议没有把宿主给的原料列为一等输入**。`relay-protocol.md` §5 至今未提
  `needs` / `suggestedReply`，而 CLI 已经在打印它们。规格与实现各走各的。
- **DF-014 残留**：滚动窗口（`listOffset` 的跟随逻辑）与窄屏拆列的**视觉正确性**仍未覆盖
  （路由测试只验证「20 列不崩」，不验证「20 列好看且不重叠」）。
- **`padDisplay` 的断言有 +1 松弛**：`tui-theme.test.mjs` 写的是
  `displayWidth(padded) <= width + 1`，即最多允许溢出 1 列。这是 b7ce5f4 自己记下的遗留项，
  仍未被收紧——一条允许失败的断言，等于没有断言。
- **文档漂移：README 的目录地图没有 TUI**。`scripts/` 只列了 `scan-sessions.mjs` /
  `check-structure.mjs` / `state-model.test.mjs`，`oversight-tui.mjs`、`tui-theme.mjs`、
  `app-router.test.mjs`、`docs/spec/tui-visual.md` 全部缺席。产品已经有一个 1074 行的主界面，
  而仓库的**门面**假装它不存在（`docs/GUIDE.md` 有完整说明，但它目前是工作区里的未跟踪文件，
  尚未提交，README 也没有链接过去）。
- **数字漂移（两处，都是旧值没跟着改）**：`tasks/accepted-deviations.md` AD-003 写「180s 会误判
  **63.8%**」，而 ADR-0002 / state-model / README 一致为 **63.1%（1275/2021）**；
  `scripts/scan-sessions.mjs:35` 的注释写「本机 **1978** 会话」，文档一致为 **2021 个 transcript**。
  两处都不影响行为，但都会让读者以为存在第二个数据源。
- **AD-004 与 ADR-0001 的修正冲突**：AD-004 仍写「所有预算数字必须带 `est:` 前缀」，
  而 ADR-0001 §代价·4 已修正为「能关联 job 的会话显示真实 `tokens`」。同一件事在两份文档里
  说法相反，且都还在仓里。
- **CI 里有两条已经过时的建议门**：`validate.yml` 的「Script syntax (advisory)」与
  「Dead links (advisory)」标着 `continue-on-error`，理由是「存量未清零」。现在
  `check-structure.mjs` 的 `checkSyntax()` 已经是硬门，前一条只剩重复劳动；后一条从未清过存量。
  要么升级为硬门，要么删掉——**一条永不变红的检查会让人误以为被检查过**。
- **没有任何 tag 和 Release**。`git tag -l` 为空。上表所有版本号都是工作阶段代号，不是可安装的版本。

---

### 2026-10-31（回滚之后：说清楚它到底能做什么）

> 触发点是一次锐评：**4/10**。核心指控是「四态模型在真实运行里没有产生过一条可用信号」。
> 我复算了它的关键论据，两条成立、一条被夸大，然后按成立的部分改了代码和全部对外文档。
> 这一阶段的主题不是加功能，是**删掉不成立的推断，并把宣称收窄到实测范围内**。

### Removed（删掉一条会自己发明失败状态的推断）

- **`hb_gap` → `FAILED` 推断删除**（`d90a39d`）。`judgeState` 原先在「末次间隔超自适应 p95 且停够 60 秒」时判 `FAILED`。
  真实运行发出 5 条通知，**5 条全是它发明的误报**——对应会话分别在 13 秒 / 151 秒 / 411 秒后继续工作，
  其中一条报「失败」时正在跑 `sleep 240`。
  - **数字更正（`cdf4329`）**：删除时引用的「3390/3390 大间隔后都恢复，100% 误报」是**同义反复**——
    相邻两次调用之间有间隔，定义上第二次调用就发生了，测的是自己的前提。
    正确问法是「大间隔后还有没有 tool_use」：**5977/6308 = 94.8%**。结论不变，证据换成了可证伪的。
- **`NOTIFY_STATES` 收窄为 `['FAILED','BLOCKED']`**（`98a6fd3`）。两者都只认 `~/.claude/jobs/*/state.json` 里宿主写的 `state`。
  `STALLED` 移出：全语料 56,809 个滑窗里只命中 **10 次（0.018%）**，129 个会话的末态里 **0 次**。
  > 这里我自己错过一次：先前说「STALLED 不可达」，依据是 129 个会话的 novelty 最小值 0.60。
  > 那只看每个会话**最后三个**窗口。扫遍所有窗口就有 10 次命中。**「不可达」和「可达但罕见」导致不同的决策**，
  > 两个数字现在都写进规格。

### Fixed（两个实例互相打死对方的 tick）

- **`--dry-run` 落盘导致 rename EPERM**（`c9f743f`）。`--dry-run` 只抑制发送，仍走 `saveState`，
  与真身抢同一个 `state.json.tmp-<pid>` → `rename` 报 EPERM → **整个 tick 挂掉**（不是少发一条通知）。
  实测：一个 `--dry-run` 跑了 6 小时，真身三次 `tick-failed`。
  - 修复：dry-run 不再落盘；`saveState` 对 EPERM/EBUSY/EACCES 退避重试 4 次，最终失败时清理 tmp 并抛出
    「很可能有第二个实例」的可读错误，而不是裸 EPERM。
  - 负向证据：去掉 dry-run 守卫 → 51 条中 1 条变红；恢复 → 全绿。新增两条测试覆盖。

### Changed（宣称收窄到实测范围）

- **README 重写核心章节**（`5074bda`）。原文把四态模型当卖点，但 129 个会话的末态是
  `EXPLORING` 122 / `PRODUCING` 4 / `BLOCKED` 2 / `FAILED` 1 / `STALLED` 0——**有行动价值的只有宿主那两条**。
  现在开头一句话是「把 30 个会话压成一张表，并在宿主明确报错时叫醒你」，并附实测分布表说明别看状态机。
- **README 三个数字修正**：「2021 个 transcript / 63.1% 会话有 >180s 间隔 / p99=1444s」
  重算为 3,354 个 transcript、**52.7%**、**p99=331.6s**。旧数字不可复现。
- **`state-model.md` 与代码对齐**：它自称「唯一真源」，却仍把已删的心跳推断列为生效规则、`reason` 枚举仍允许 `hb_gap=`、
  且**完全没提 `BLOCKED`**。三处全改，并新增 §2.0.1（为什么删）、§2.0.2（STALLED 真实命中率）。
- **`GUIDE.md` 耗时重测**：`--days 3` 从「13 秒」改为 **33.4 秒**，`--days 30` 从「48 秒」改为 **87.4 秒**。
  同一文件历史上已被改过两次（110 秒 → 40 秒 → 48 秒），说明这类数字没人重测；现标注取数日期并要求引用前重测。
  `oversight-tui.mjs --help` 的对应数字同步改为 87 秒。
- **`tui-visual.md` / `dispatch-contract.md` / `relay-protocol.md` / `CLAUDE.md` 同步**（`585bab1`）。
  `relay-protocol.md` 的触发条件依赖 `STALLED`，实际不会发生，已标注并指向真正可用的 `needs` 透传。

### Fixed（文档里两个编造的产物）

- **`install-watcher.md` 的假日志行**：曾展示 `suppressed FAILED kind=WAITING_SUBAGENT` 并称「子 Agent 完成通知约占真实停止 68%」。
  **5,373 条日志里该行出现 0 次**，且当时的日志根本没有 `kind=` 字段。已替换为真实日志。
- **`install-watcher.md` 的假 `--stats` 输出**：曾贴 6 行分类分布（16.7% 等），而当时 `observations.jsonl` 不存在。
  现只写实际输出「观察样本：0 条」，并说明 0 是预期结果。

### Changed（观察期标准改为可达）

- **原标准要 85 天才能满足**（`64a83f3`）。原文要求「≥10 条已发通知」。实测宿主事实供给率：
  25.6 天、16 个 job 文件里只有 **3 个** `failed`/`blocked` = **0.117 条/天**，攒 10 条要 **85 天**。
  - 新标准改为**可追溯性**：每一条通知都必须能在 `jobs/*/state.json` 找到对应宿主事实，**一条找不到即回退**，不设百分比阈值。
  - 「跑够了」改为「出现 1 条真实通知且 `needs`/`suggestedReply` 对得上」——这条路径是确定性的，不是统计性的。
  - Q3（300 秒门槛）**作废**：该门槛只作用于 `UNCLASSIFIABLE` 候选，而候选现在只来自宿主事实。

### Added（CHANGELOG 硬规则终于有门了）

- **`checkChangelog()` 加入结构硬门**（`scripts/check-structure.mjs`，`ac362c9` + 自指豁免 `2e4850b`）。本文件开头写着「任何代码/配置/文档的更改，都必须记入本 CHANGELOG」，
  但在此之前**没有任何检查执行它**。实测有 27 个提交改了源码或规格却没留条目——包括我自己这一阶段的全部 5 个。
  - 做法：取「最后一个被本文件引用的 commit」到 HEAD 之间的提交，若改动了 `scripts/`、`.claude/`、`docs/`、`templates/` 等
    却无 hash 记录，直接 fail。
  - 用 hash 而不是日期或行数：本文件本来就要求「每条必须写出处——commit hash」，既然要求写，就该能验证在不在。
  - **负向证据**：把本文件回退到上一版，门报出 27 个未记录提交；恢复后通过。
  - **自指豁免**：`HEAD` 本身永远检查不了——提交无法在自己的内容里写自己的 hash。
    不加这条，任何修改本门的提交都会把自己判违规，只能再提交一次去记上一个，无限后退。
    代价是最新一个提交是盲区，下一次提交时纳入检查。

### Added（台账格式门，以及真正登记了 5 个开放项）

- **补登 5 个开放项**（`tasks/dev-findings.md` DF-015…DF-019）。此前 14 条**全部是 `[fixed]`**，看起来干干净净，
  实际是「没人往里面加」。这一阶段明确发现却未修的问题一个都没进台账。
  新增：DF-015 角色定义零引用 `watch.mjs`（监控与调度没接上）、DF-016 设计文档 970 行无实现、
  DF-017 在线分类 95.4% 失效、DF-018 抑制准确率无测量、DF-019 `needs` 覆盖稀疏。
- **`checkLedger()` 加入结构硬门**（`97533e6`）。只验证格式，不判断「该有多少 open」——那是判断不是事实。
  检查：条目状态必须在枚举内；`accepted-deviations.md` 每条必须写明不修的理由（没写理由的偏差就是一条待办）；
  全 fixed 时给出**提示但不阻塞**（可能是真的修完了，也可能是没人登记，值得每次看见）。
  - **负向证据**：把 DF-015 的状态改成 `[broken]`，门报出「不在枚举内」；恢复后通过。
### Added（第一个在生产里测、阈值先写死的指标）

- **通知可追溯率**（`watch.mjs --trace`，`traceability()` + `readJobStates()`）。
  锐评 agent 的及格线是「有一个指标是在生产里测出来的而不是回放模拟的，且阈值在测之前就写死」——
  此前**一条都不满足**。现在有了第一个：每条通知都必须能在 `~/.claude/jobs/*/state.json` 找到对应的
  `failed` / `blocked` 记录，**阈值 100%，不设百分比宽容**（理由：一条误报的代价是用户开始忽略所有通知，是断崖式的）。
  - **实测结果：0/5，判定 FAIL。** 五条通知全部不可追溯，且全部发生在 `hb_gap` 推断被删除之前。
    这不是巧合而是**结构性必然**：推断出来的「卡住」在宿主账本上根本不存在。
  - 删除 `hb_gap` 是这个指标唯一能通过的路径。当前架构候选只来自 `jobs.state`，按构造必然通过。
  - **诚实的边界**：5 条样本证明了旧架构不合格，**没有**证明新架构合格。新架构的合格是构造上的，不是实测的。
  - 完整分析：`docs/research/2026-10-31-first-production-metric.md`。
  - **变异验证**（两条）：把「必须是 failed/blocked」放宽成「有记录即可」→ 1 条测试红；
    把空样本的 `ratio` 从 `null` 改成 `1`（即「没发通知算通过」）→ 1 条测试红。
  - 空样本返回 `null` 而非 `1.0`：**没机会犯错不等于没犯错**，CLI 对此明确输出「这不是通过」。
### Fixed（CHANGELOG 门第一版会造成无限后退）

- **重写 `checkChangelog()` 的判定规则**。第一版是「找最近一个被引用的 hash 作为边界，检查它之前的提交」+「豁免 HEAD」，
  实际跑起来发现**每次提交之后门都变红**：新提交本身没法写自己的 hash（结构上不可能），所以它永远是新违规项；
  去修它就要再提交一次，于是又产生新的违规项。**无限后退。**
  这是它第一次在真实提交序列上运行就暴露的 —— 单测或手工试跑都看不出来，因为没有「连续提交」这个维度。
- 现在的规则两条：**边界**取「最近一次修改 CHANGELOG 的提交」（只查它之后的），**自文档豁免**：
  改动了 `docs/CHANGELOG.md` 本身的提交视为已记录。剩下的才是真欠账。
- **负向证据**：造一个只改 `scripts/watch.mjs`、不动 CHANGELOG 的提交，门报出「1 个提交改动了源码但没有条目」；
  撤销后通过。
- **诚实的代价**：历史欠账不追溯（那 37 个提交）。这条门只保证**从今往后**不再漂移，不声称过去的账已经平了。
### Added（逆向宿主，找到真正的「等待」信号）

- **`WAITING` 状态**。逆向 `claude.exe` 2.1.270 后发现宿主的状态是三态不是两态：
  `wS = { running: "busy", requires_action: "waiting", idle: "idle" }`。
  `waitingFor` 由 `bVo()` 判定，取值 `input needed` / `dialog open` / `permission prompt` /
  `worker request` / `sandbox request` / `goal proposal`。
  - **我此前的注释写死「busy / idle」，`waiting` 从未被读出来。** 实测后果：一个
    `status:"waiting", waitingFor:"input needed"` 的会话等了 **23 天**，被 `judgeState` 判成
    `EXPLORING / dormant`——**它在等人，系统说它在睡觉**。
  - 修复：`readLiveSessions()` 读 `waitingFor`；`judgeState` 新增 `WAITING` 且**排在 `dormant` 之前**
    （dormant 是「没在做事」，waiting 是「在等你」，后者信息量更大且可行动）；
    `probeWaiting()` 进 L-fast 1 分钟层；`NOTIFY_STATES = ['WAITING','FAILED','BLOCKED']`；
    TUI 字形 `!`；列表页行尾直接显示 `← 正在等你（input needed）`。
  - **这是唯一「动作方向明确」的信号**：`failed` 告诉你该重跑，`waiting` 告诉你该回话。
    其余所有状态都只是描述。而且它是**实时**的——用户一回话就消失，不像 `jobs.state` 会留着陈旧值。
  - **变异验证**（三条）：删掉 `WAITING` 分支 → 3 条测试红；把它移到 `dormant` 之后（复现原始 bug 的排序）→ 1 条红；
    把 `busy` 也当成候选 → 1 条红；去掉活跃窗口闸门 → 1 条红。
  - 完整逆向过程（含字节偏移与源码摘录）：`docs/research/2026-10-31-reverse-engineered-waiting-signal.md`。
- **更高层分类读不到**：宿主还有 `status_category` / `status_detail` / `needs_action` 三级分类，
  但它们只走 `reportMetadata`（远端桥接），**不落本地盘**。验证：全部 transcript 里 `post_turn_summary`
  只出现在 2 条 user 记录的工具返回内容里，没有 `{type:"system", subtype:"post_turn_summary"}` 记录。
### Notes（生产状态目录被清空，历史归零）

- **`%LOCALAPPDATA%Overwatch` 整个目录消失**，含 `state.json`、`watch.log`（5,348 行 / 438 KB）、
  `runner.log`、`start-watch.vbs`、`notify/`。发现时 watcher 进程仍在运行。**原因未查明**，
  没有证据指向具体操作，不写推测。
- **后果**：`--trace` 的 5 条通知样本没了（第一个生产指标退回「无样本」）；`observations.jsonl`
  没了（P0 观察期唯一产出）；13 小时 tick 记录没了。**全程没有告警**——watch 继续跑，
  `mkdirSync(recursive)` 静默重建目录。
- 已手工重建目录、重建启动脚本、重启 watcher（`tick jobs waiting`，waiting 探针已在跑）。
- 登记为 DF-020（目录丢失无告警）与 DF-021（无任何持久化/备份机制）。
- **这次损失改变了一件事的份量**：此前「第一个生产指标」的 5 条样本虽然判定 FAIL，
  但它是唯一一次真实生产测量。现在要靠重新积累。**这也是为什么不能把「等一条真实通知」当验收标准**——
  它又贵又脆。
### Added（状态丢失不再无声无息）

- **见证文件 + 启动完整性检查**（DF-020 修复）。状态目录被清空时，此前唯一的迹象是
  「日志突然变短」——而 `loadState` 把缺失当空状态、`mkdirSync` 静默重建目录，
  **外部看一切正常**。
  - 做法：在状态目录**外面**放兄弟文件 `<stateDir>.witness.json`，记录 `firstSeenAt` /
    `lastSavedAt` / `saves`，每次保存后更新。判定 `witness.saves > 0 && 无 state.json` → 丢失。
  - **放在目录外是关键**：放里面则目录被删时一起没了，就分不出「首次运行」和「数据丢了」。
  - **不退出**：告警后照常重建并继续监控——监控坏了的第一反应不该是「干脆不监控」。
    我最初提的方案是「拒绝启动」，写代码时意识到那是错的，改了。
  - **dry-run 不弹通知**：试跑契约「只算不发」对告警同样成立；日志仍记 `state-lost`。
    （这是写的时候真踩到的：第一版直接 `await notifier(...)`，`dry-run` 测试当场变红。）
  - **端到端演练**：真实目录 `mv` 走后启动，日志输出 `state-lost: 见证文件显示 14 次保存`；
    恢复后重启无误报，`firstSeenAt` 保持不变。
  - **测试抓到自己的 bug**：见证路径最初写成 `dirname(dirname(stateDir))`，对任意目录会塌到
    公共父目录，测试之间互相污染（一个临时目录的见证写进了 `%LOCALAPPDATA%`，让真目录误报丢失）。
    改成兄弟文件后对所有目录形状都成立。
  - **变异验证**（三条）：`lost` 恒 false → 4 条红；去掉每次保存的见证更新 → 1 条红；
    见证放回目录内 → 2 条红。
- 遗留：`--strict`（丢失时硬失败）尚未实现，登记为 DF-022；持久化/备份仍是 DF-021。
### Fixed（通知链路在真实 waiting 事件上跑通，代价是发现三处缺陷）

- **`WAITING` 端到端演练**：写入一个真实的 `status:"waiting"` 会话文件，守护进程在 75 秒内抓到并**真的发出了通知**：
  `notified WAITING ... sent=1`，观察日志记 `state=WAITING kind=UNCLASSIFIABLE notified=true`。
  这是整条链路（probe → 分派 → 通知）第一次在真实进程里走完。演练文件已删除。
  代价是暴露了三处缺陷，全部当场修掉：

  1. **`notifyTitle` 把确定的等待说成猜测。** 旧版先看 `kind`，而分类器对 `sessions/` 候选必然返回
     `UNCLASSIFIABLE`（那里没有对应停止点），于是标题印成「疑似停滞（判不出类型）」。
     现在宿主事实状态优先于分类结果：`✋ demo · 正在等你（input needed）`。
  2. **宿主事实被分类门与时间门误拦。** 一个刚等 5 秒的真实 `WAITING` 候选，被 `classifyCandidate` 判成
     `UNCLASSIFIABLE` 后撞上 5 分钟时间门，按「刚停下，再等等」压掉。新增 `HOST_FACT_STATES`
     （`WAITING` / `FAILED` / `BLOCKED`）—它们是宿主写的，不是推断的，**跳过两道门**。
  3. **可追溯性指标查错了数据源。** `--trace` 只查 `jobs/`，于是 `WAITING` 通知**必然**被判不可追溯。
     端到端第一次就暴露：`notified WAITING` 之后 `--trace` 报 0/2。

- **顺带删掉 L-full 的定时全量扫描。** 候选来源收敛到宿主事实后，`candidatesFromScan` 的产出恒为空集
  ——`WAITING`/`FAILED`/`BLOCKED` 都来自宿主文件，L-fast 每分钟已完整读过。
  实测连续三次 `full=28159ms / 21543ms / 19106ms`，每次 `candidates=0`：**一天烧约 25 分钟 CPU 换零个候选**。
  现在只在 `--full` 时跑（排查工具，不是常驻开销）。同时修掉一个由它引出的缺陷：
  「全量同轮到期就跳过增量」的优化在无全量时会让**首次变化永远不被扫描**。

- **可追溯率的口径修正**：`WAITING` 是**瞬时**状态，会话文件随即被覆盖、会话结束时被删。
  事后去查「它现在还 waiting 吗」，答案几乎必然是否——那不是通知发错，是这个状态**在事后不可验证**。
  现在 `WAITING` 不计入分子分母，单独计数。当前输出：
  `可判定通知 0 条…另有 2 条 WAITING 事后无法验证` → `判定：无样本 —— 这不是通过，是还无法判定`。

- **变异验证**（五条）：关掉宿主事实旁路 → 1 红；全部旁路 → 6 红；恢复 30 分钟全量 → 1 红；
  把标题判据移回分类之后 → 3 红；把 WAITING 重新计入可追溯率 → 1 红。
### Fixed（轮转不再删数据，DF-021）

- **两处「只留一份」的轮转改成归档、永不覆盖。** 观察期的全部价值来自积累，而旧实现每轮转一次就
  永久删掉更早的一份：
  - `observations.jsonl` 超 5 MiB → 覆盖 `observations.jsonl.1`
  - `watch.log` 超 1 MiB → 覆盖 `watch.log.1`
  - 量化：日志均 91 字节/行、约 **511 KB/天**，即**每两天丢一次日志**；
    观察记录均 356 字节/条，5 MiB ≈ 14,727 条。
  现在每次轮转写入 `observations.<ISO>.jsonl` / `watch.<ISO>.log`，从不删除。
  读取端（`--stats` / `--trace`）一并聚合全部归档，否则「攒够样本」永远攒不够。
- **顺带修掉一个被持久化掩盖的指标缺陷**：`traceability` 只读当前 `watch.log`，
  于是**两天前的通知会从分母里消失**——指标会随日志轮转「自己变好」。
  这是修轮转时才想到的，不是测出来的。
- **测试也顺手修了一个假保证**：旧测试名叫「轮转到 .1，旧内容不丢」，但它只断言 `.1` 存在，
  **从没验证过内容完整**。新的断言是「写 40 条必须能全部读回，一条不少」。
- **变异验证**（两条）：把观察日志轮转改回覆盖 → 1 红；把日志轮转改回覆盖 → 1 红。
- **仍未做**：异地副本（DF-021 残留风险）。归档仍在同一块盘同一目录，同一次清理会一起没。
  README 不声称「有备份」，只说「轮转不覆盖」。
### Notes（持久化演练：数据活了，启动器死了）

- 真实演练：把 `%LOCALAPPDATA%Overwatch` **整个删除**，验证两件事。
- **成立的部分**：见证文件在目录外，**在整目录删除中存活**（记录了 360 次保存）；
  从快照恢复 `state.json` 后重启，`checkStateIntegrity` 正确返回 `lost: false`，**无误报**。
  跨归档读取也验证过：写入 30 条跨 2 个归档 + 1 个当前文件，读回 30 条，`--stats` 看到 30 条。
- **演练暴露的新问题（DF-022）**：`start-watch.vbs` **住在它要保护的那个目录里**，
  所以目录一删，启动器跟着没了——**监测系统自己起不来了**。告警逻辑再完善也没用，
  因为没有任何东西在运行。我是靠手工重写启动脚本才恢复的。
  这比「数据丢失」更糟：数据可以重新积累，起不来则连积累的机会都没有。
- 未修，因为启动器放哪里是产品决策（仓库脚本生成到别处 / 用户指定稳定路径 / 系统服务）。
### Fixed（DF-022：启动器搬出数据目录）

- **启动器不再住在它要保护的那个目录里。** 旧安装说明让人把 `start-watch.vbs` 写到
  `%LOCALAPPDATA%\Overwatch\`——那正是数据目录。2026-10-31 演练中整目录一删，
  **启动器和数据一起没了，监控系统起不来**。数据能重新积累，起不来则永远没有积累的机会。
- 现在三处分离：
  - 模板 `scripts/install/start-watch.vbs.template`（版本控制，纯 ASCII）
  - 产物 `scripts/install/start-watch.vbs`（由 `node scripts/install-watcher.mjs install` 渲染，
    含本机路径，已 gitignore）
  - 开机自启 `<Startup>/Overwatch Watch.lnk` → 指向产物
- `install-watcher.mjs` 支持 `status` / `install` / `uninstall`，零依赖。
  用临时 `.ps1` 而不是 `powershell -Command` 建快捷方式——路径里的中文与空格在命令行传参时会被二次解析。
- **端到端演练**：删掉整个数据目录后，从仓库启动器一次成功重启，日志同时给出
  `state-lost: 见证文件显示 434 次保存`。**「站得起来」和「知道自己丢过东西」这两件事现在同时成立。**
- **结构门新增 `checkLauncherPlacement()`**：模板必须存在、必须含两个占位符、必须纯 ASCII，
  产物必须在仓库内。负向测试：往模板追加中文注释 → 门报「模板含非 ASCII 字符」。
- **测试**：`install-watcher.test.mjs` 9 条，含一条用 `cscript` 真解析渲染结果（跳过非 Windows）。
  三个变异被抓：把启动器路径改回数据目录 → 1 红；去掉双引号转义 → 1 红；模板加非 ASCII → 1 红。

### Changed（分类器不再在无效的地方空转，DF-017）＋ 台账状态一致性检查

- **宿主事实候选不再调用分类器。** 不是「分类器不准」，而是它对这类候选**结构上不可能有效**：
  `classifyStop` 需要一个 transcript 停止点，而 `WAITING` 来自 `sessions/*.json`，
  那些会话可能根本没有可读的尾部。实测对真实 WAITING 候选调用，100% 返回
  `kind=UNCLASSIFIABLE` + `classify=error`。
- 代价不是零：每轮都去读 transcript 尾部，产出一行「找不到该会话的 transcript」写进观察日志。
  实测 6 条观察记录里 5 条是这种噪音，唯一有信息量的 1 条也不影响通知
  ——因为宿主事实本来就跳过分类门。
- 分类能力保留：将来若重新引入基于 transcript 的推断状态，它立刻重新有用。
- **`--stats` 现在标出「旧策略时期的行」**：`byClass` 统计 classify 取值，
  检出 `classify=error` 时明确说明这些行不会再产生、但会稀释比例。
  不加这条的话，分布图看起来像当前行为，实际跨了两个不同的策略时期。
- **结构门新增台账状态一致性检查**：标题 `[open]` 与正文 `**状态**：fixed` 必须一致。
  2026-10-31 实测 DF-020 就是这种不一致——而台账是「还有多少债」的唯一来源，
  不一致的台账比没有台账更坏。负向测试：把标题改回 `[open]` → 门报「状态不一致」。
- **变异验证**（三条）：让宿主事实重新调用分类器 → 1 红；把 `stale` 恒置 0 → 1 红；
  不统计 `byClass` → 1 红。

### Added（DF-015：监控与调度接上了，用一份数据两个消费者）

- **`watch.mjs --inbox`**：调度侧读后台的发现。不引入新存储——`state.notified` 本来就是
  持久化的去重表，现在它同时是收件箱。**一份数据，两个消费者**，不会分叉。
- 收件箱条目带上 `needs` / `suggestedReply` / `project` / `idleSec`，
  `formatInbox()` 明确标注「逐字，不要改写」（`relay-protocol.md` §5.1 的要求）。
- **`SKILL.md` 新增 §0「先看后台发现了什么」**，排在扫描之前，并按状态分路：
  有 `suggestedReply` 的直接抄给用户、只有 `needs` 的派 relay、`needs` 为空的派 probe。
- **`oversight-relay` / `oversight-probe` 改为先读收件箱再自己扫。**
  probe 的触发条件从「STALLED」（实测 0.018% 命中）改为「收件箱里 WAITING 但 needs 为空」。
- **结构门新增 `checkInboxWiring()`**：SKILL.md 必须引用 `--inbox`、至少一个 agent 必须知道它、
  脚本必须真的实现它。文档写了但没人调用，和没写是一样的。负向测试：把 SKILL.md 里的
  `--inbox` 替换掉 → 门报「后台发现又接不上了」。
- **写的时候抓到自己一个 bug，而且是这个功能的要点**：第一版直接拿 `state.notified` 当收件箱，
  于是 4 个**早已变回 `busy`** 的会话被报成「正在等你」。
  `state.notified` 是**历史表，不是现状表**——条目会留到 TTL 过期。
  现在 `buildInbox` 必须传入当前宿主状态对账，是「历史 × 现状」的交集；
  读不到 `sessions/` 时标 `unverified` 而不是假装确定。
  这正是 DF-015「两半各说各话」的新版本，只是方向反了。
- **变异验证**（四条）：不排除已 ack → 1 红；不按 idleSec 排序 → 1 红；
  不做 WAITING 对账 → 1 红；不标 `unverified` → 1 红。

### Fixed（安装器清理数据目录里的旧启动器副本）

- 升级到 DF-022 布局之后，`%LOCALAPPDATA%\Overwatch\start-watch.vbs` 还留着一份**旧副本**。
  它能跑，但跑起来就回到了「启动器和数据住在一起」的旧布局，**而且不会有任何提示**。
  修复留了一个后门，等于没修。
- `install-watcher.mjs install` 现在会检测并删除这个副本，删不掉时明确警告而不是静默跳过。
- 实测：运行后数据目录里只剩 `state.json` / `watch.log` / `runner.log` / `notify/` / `launcher.log`。

### Fixed（观察日志六小时没生成——记录被静默丢弃）

- **回归来源是我上一轮的改动。** 为了让宿主事实不调用分类器（DF-017），
  `obs` 恒为 null，而每一处记录都是 `if (obs)` 守卫 → **通知照发，观察日志一条不写**。
  `observations.jsonl` 六小时没生成，我却在看 `--stats` 报 0 条并以为「还没有真实数据」。
  **记录与分类是两件事，不能因为不分类就把记录一起丢掉。**
- 现在宿主事实生成自己的记录：`kind` 就是状态本身，`classify: 'host'` 与 `ok`/`error` 区分开。
- 新增两个字段（都能从候选免费拿到，缺了事后分不清来源）：
  - `source`：`jobs` / `sessions` —— 判断哪条管道更准
  - `waitingFor`：宿主原话 —— `input needed` / `dialog open` / …
- **端到端验证**：写入真实 `status:"waiting"` 会话文件 → 守护进程 80 秒内抓到 →
  `notified WAITING ... sent=1`；第二次因 `budget-global-10min` 被抑制但仍留记录。
- **变异验证**：回到「宿主事实不生成 obs」→ 2 条测试红。

### Notes（为什么之前查不出是终端卡住而不是没数据）

- 排查时发现常驻进程 `lastJobsScanAt` 停在六小时前，而进程存活。
  手工 `--once` 立刻抓到候选并发出通知——**代码是对的，进程卡住了**。
- 这暴露一个更基本的问题：**我没有一个「守护进程还活着且在工作」的指标**。
  「进程存在」和「进程在干活」是两件事，而我一直在用前者。
  已登记 DF-023。

### Added（DF-023：存活指标——区分「进程死了」和「进程卡住了」）

- **`watch.mjs --health`**。判据来自调度周期本身，不是拍的：
  L-fast 每 1 分钟 → 超过 **3 个周期**（3 分钟）没写 `lastJobsScanAt` 就是 stale；
  L-mid 每 5 分钟 → 超过 **3 个周期**（15 分钟）同样。
  取 3 个而不是 1 个：单次 tick 可能因扫描慢而推后，1 个周期会误报。
  超过 3 个周期还没动静，就不是「慢」，是「停了」。
- **输出明确区分两种故障**：「进程死了」与「进程活着但卡住了」。
  DF-023 记的正是后者——2026-10-31 进程 CPU 在涨，但六小时没扫描，
  而我一直在用「进程存在」当作「在监控」。
- **复现验证**：构造 `lastJobsScanAt` 为六小时前 → `--health` 报
  「判定：**没有在工作**」，并逐层列出超限时长。
- **接进 `install-watcher.mjs status`**：装好了但没在跑是最容易忽略的情况，
  安装状态必须和存活状态一起看。
- **接进 `SKILL.md` §0**，排在收件箱之前：判定不健康时先修守护进程，
  否则「收件箱为空」会被误读成「一切正常」。
- **结构门 `checkInboxWiring()` 扩展**：SKILL.md 必须引用 `--health`，脚本必须实现它。
  负向测试：替换掉 `--health` → 门报「无法区分进程死了和进程卡住了」。
- **变异验证**（两条）：`stale` 恒置 false → 2 红；只取 1 个周期（会误报）→ 1 红。

### Fixed（收件箱第二个假阳性：已恢复的会话仍被报为失败）

- 实测：一个会话早在正常工作（`live.status='busy'`），但 `jobs/state.json` 里那条 `failed`
  记录还在，收件箱就把它报成「需要人处理」。
- 根因：`jobs/*/state.json` 记录的是**最后一次作业的结果**，不是会话的当前状态。
  第一版对账只判断「会话是否还存在」，没判断「它是否已经恢复」。
- 现在：会话仍活着且 `busy` → 旧失败记录算过时。**`idle` 不算过时**——
  那可能正是失败之后停在那儿等你看。
- 这是收件箱的第二个假阳性（第一个是 `state.notified` 被当成现状表）。
  两次都是同一个病根：**把「曾经发生过」当成「现在仍然如此」**。
- 变异验证：去掉 busy 判定 → 2 条测试红。

### Added（DF-016：设计文档有了索引，且入口指向它）

- **`docs/design/README.md`**：逐份标注状态，并给出 `hosted-mode.md` 的
  **「哪节已实现 / 哪节没有」对照表**。此前这三份文档在仓库里是孤岛——
  `README.md`、`CLAUDE.md`、`docs/spec/*` **零引用**，读者只有直接点进去才看得到。
- 对照表里每个 ✅ 都**在代码里核对过**，不是凭印象：
  §2 → `classify-stop.mjs`、§4.2 → `reasonClass()`、§4.3 → 三个 INTERVAL 常量、
  §4.4 → 三个限额常量、§4.5 → `delivery === 'failed'` 不重试。
  §1 策略 schema、§3 投递、§5 分阶段实施 → 都**未实现**。
- **说清 §3 为什么永远做不到**：ADR-0001 已证明自动投递不成立。
  凡是以「自动接力」为前提的设计（§1 分级、§3 投递、§5 演进）
  都建立在一个不成立的前提上。保留是因为数据有价值，不是因为还能实施。
- **`README.md` 与 `CLAUDE.md` 都加了指向**，README 那段直接写「它们一行代码都没实现」。
- **结构门新增 `checkDesignIndex()`**，守三件事：索引存在、每份设计文档都被索引提到、
  索引里必须有「未实现」字样。负向测试两条：去掉 README 的指向 → 门报错；
  索引里删掉一份文档名 → 门报「没有被索引提到」。

### Fixed（TUI 看不见正在等你的会话）

- **主界面对 `WAITING` 完全失明。** 实测：一个 `status:"waiting"` 的会话在
  `scan-sessions` 的人读输出里正确显示 `← 正在等你（input needed）`，
  但 TUI 列表里**完全没有它**。
- 根因：TUI 只读 `data.sessions`（transcript 扫描结果），而这个会话**没有 transcript**——
  它只存在于 `sessions/*.json`。而**正在等你这件事，恰恰常常发生在会话还没写多少 transcript 的时候**。
  主入口看不见它，等于这个功能是瞎的。
- 现在由 `mergeLiveSessions()` 合并两个来源，只补 `WAITING` / `BLOCKED` / `FAILED`
  （其余状态没有 transcript 就没有信息，补进来是噪音）。
- **顺带修掉三个连带问题**：
  - `STATE_ORDER` 是本地硬编码的第二份状态表，没跟上 `tui-theme.STATES`，
    于是 `WAITING` 显示成 `UNKNOWN`——**比不显示更糟，看起来像数据坏了**。现在从 `STATES` 派生。
  - `calls` 为 null 时显示 `calls=0`，是在撒谎（可能是 0 次，也可能是没扫）。现在显示 `—`。
  - 路径里的控制字符会破坏终端渲染，现在替换成空格。
- **我自己在同一件事上栽了第三次**：先只改了 `App.sessions()`，
  纯文本路径 `printPlain` 仍直接读 `data.sessions`，于是同一个会话
  在交互界面出现了、在 `| head` 输出里还是看不见。
  抽成 `mergeLiveSessions()` 让两条路径只能调同一个函数，
  并加了一条测试断言「至少两处调用」。
- **变异验证**（两条）：`printPlain` 改回裸读 → 1 红；`App.sessions` 改回裸读 → 1 红。

### Fixed（显示路径普查：四个视图各有一个 WAITING 相关缺陷）

把 `WAITING` 加进来之后，没有任何检查覆盖所有**显示路径**。逐个查完，四处都有问题：

| 路径 | 缺陷 | 后果 |
|---|---|---|
| 列表行 | `STATE_ORDER` 硬编码、不含 WAITING | 显示成 `UNKNOWN`，看起来像数据坏了（上一轮已修） |
| 列表行 | `calls` 为 null 时印 `calls=0` | **撒谎**：可能是 0 次调用，也可能是没扫（无 transcript） |
| 详情页 | `liveness` 未过 `sanitize` | 外部数据可注入 ANSI，只读渲染器能改写剪贴板 |
| 详情页 | `liveness: 'live'` 不在规格枚举里 | 自造了一个规格外的取值 |
| 接力草稿 | 不看 `state`，一律印「正在等待」 | **`FAILED` 会话被说成在等你**，复制出去是错的 |
| 帮助文本 | 仍写「本界面不计算任何状态」 | 与事实相反，会让人以为 TUI 不补充任何东西 |
| `--json` | `live` 条目没有 `state` 字段 | 只读 `sessions` 的调用方**静默漏掉**只在 live 里的 waiting 会话 |

修法：
- `calls` 未知显示 `—`；`liveness` 过 `sanitize` 且 `live` 补进规格枚举。
- 草稿措辞跟着状态走：`WAITING`「正在等待」/ `BLOCKED`「受阻，在等」/ `FAILED`「已失败，停在」。
- 帮助文本改成如实描述（「这三类会从宿主实时状态补进列表」）。
- `live` 条目补 `state`，两个数组**形状一致**，调用方可以只读一个字段。

**验证**：新增 6 条显示路径测试。**四个变异全部被抓**（草稿回退 → 1 红；`calls` 回退 → 1 红；
`liveness` 不净化 → 1 红；帮助文本回退 → 1 红）。
其中 `liveness` 的变异**第一次没抓到**——因为测试用的是干净值，过不过 `sanitize` 都一样；
补了一条带 OSC 52 的测试才关住。

### Fixed（派发链路普查：两个断点）

按照"显示路径普查"同样的方法查了派发链路（`SKILL.md` → planner → agent → 产出），
发现两处断点。它们都不是读代码能看出来的。

**断点一：`oversight-probe` 定义了却从不被派发。**
角色定义存在、触发条件还专门改过，但 `SKILL.md` 零引用——触发条件永远不会生效。
后果：`WAITING` 但 `needs` 为空时直接派 relay，relay 拿不到「在等什么」只能编。
修：路由表补「先 probe 再 relay」；结构门新增 `checkAgentReachability()`，
任何角色定义了却不被派发直接 fail。

**断点二：`task-graph.json` 的 schema 写了，产物从不校验。**
`oversight-planner.md` 里 schema 完整，但没有任何东西检查产出符合它。
**第一个真实 run（`2026-10-30-p0`）就漏了三个必填字段**：`token_budget_pct` / `parallel_with` / `depends_on`。
修：新增 `scripts/validate-run.mjs`（12 条测试），把 schema 变成可执行检查；
SKILL.md 要求「先校验再派发，不通过退回 planner，不要自己补字段」；
结构门保证这条引用不被删。**三个变异全部被抓。**

**校验器抓出的第二个问题——阈值是我编的**：第一版写「≥5 个子任务就算复杂」，
把一个真实的 2 任务 run 判违规。但那个 run 是合理的：一次小改动不需要 5 个 Agent。
CLAUDE.md 说的是「复杂任务」，而「是不是复杂」是规划时的判断，不是数字推断。
把阈值硬塞进校验器只会训练人绕过它。改成调用方显式传 `requireComplex`。

**顺带发现**：`tasks/runs/` 整个被 gitignore（含会话 ID），所以历史派发产物不在仓库里，
无法回溯。审计记录改放在 `docs/research/2026-11-01-dispatch-chain-audit.md`。

### Fixed（换台机器/换个目录跑起来的三个障碍）

方向：先让它在别处能跑。实测把仓库复制到临时目录，发现三处问题。

**1. 没有桌面通知通道时，系统完全静默。**
非 Windows（或 wscript 缺失）时，旧代码把 notifier 换成必抛错的函数，
于是每个候选 → `notify-failed` → `delivery: 'failed'` → **永不重试**。
系统发现了会话在等你，然后什么也不做，只在日志留一行 ERROR。
现在退回**终端输出**（写进 runner.log），走成功路径标记 `delivery: 'submitted'`，
不会被永久吞掉。真正的发送失败仍标 `failed`——兜底不等于掩盖故障。

**2. 同一台机器上两份克隆静默共用同一个 `state.json`。**
`defaultStateDir()` 是固定路径，**完全不看仓库位置**。正常情况这是对的
（换目录、换版本不丢数据），但两份克隆会互相覆盖、抢 `rename`、发重复通知，
而没有任何提示。实测：把仓库复制到临时目录跑，`--health` 报的是原仓库进程的数据。
不改变路径，只让冲突可见：新增 `owner.json` 归属标记，
检测到不同仓库时 ERROR + WARN，并给出 `OVERWATCH_STATE_DIR` 隔离方法。

**3. 安装器在非 Windows 上会拼出不存在的路径。**
`startupDir()` 无条件拼 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`，
在别的平台上 `install` 会静默建出一串垃圾目录、假装装好了。
现在非 Windows 返回 null，并给出**实测可用的替代做法**：
macOS 的 launchd plist、Linux 的 systemd user unit，以及「不配守护进程就跑 `--inbox`」的退路。

**端到端验证**：仓库复制到临时目录 + 独立 `OVERWATCH_STATE_DIR` → 扫描、health、
`owner.json`、日志全部正常，且不碰原仓库的数据。

**变异验证**：冲突检测恒 false → 1 红；通知兜底（两条：兜底走成功路径、真失败仍标 failed）。

### Fixed（首次打开 TUI 会等 26 秒，而文案说 10 秒）

- 实测：本机 33 个会话，首次扫描 **26.0 秒**。旧文案写「正在扫描…（首次扫描约 10 秒）」。
  **一个刚拿到仓库的人会等 26 秒，等到第 12 秒就开始怀疑卡死，然后 Ctrl-C。**
- 现在首次扫描期间显示：
  - **实时已等待秒数**（每秒更新），而不是写死的估计
  - 实测预期（「本机 33 个会话约 26s，语料越多越久」）
  - 「这不是卡死——`q` 可随时退出」
  - 不想等时的退路：`node scripts/scan-sessions.mjs --days 3`
- 摘要一条：`2929a9f` README 新增「在别处运行」一节（平台差异、数据目录共用与隔离）。

### Added（不依赖宿主的信号：`asked.mjs`）

**方法换了。** 前三次尝试（novelty、心跳间隔、停止分类）都是**先造指标，再拿语料验证**，
验证时才发现它测的东西在真实分布里极其稀少。这次反过来：**先看分布，再决定造什么。**

**先看的分布**（170 个 transcript、2,528 条真人消息、2,363 次接话）：

- 真人消息长度 **p50 只有 34 字符**，45% 不到 30 字符
- 短消息（打断/确认）里 **97% 前面没有任何工具调用**——AI 是在**说完话之后**被接住的，不是干活时被打断
- 每次接话前 AI 最后一句**是问句的只占 12.5%**……

**关键结论：87.5% 的「停下来」，AI 并没有在问任何问题——它只是说完了，人走开了。**

这解释了之前所有失败：任何以「停久了 = 有问题」为前提的指标，
都会把这 87.5% 的正常结束误判成异常。`hb_gap` 5/5 误报、novelty 0.018% 命中，都是这个结构性错配。

**所以信号只能是「AI 问了具体问题，没人回答」**——这一类可以完全从 transcript 判断，
不需要宿主。`node scripts/asked.mjs`。

**必须排除的两类**（都是实测出来的）：
- **开场客套**（「今天想做点什么呢喵？」）——永远不会有人回，实测 18 个里 7 个是这种
- **刚问完的**——人可能正在看，默认门槛 1 小时

**实测结果**：本机 5 个真实待决策会话，最早 11 小时前，最晚 21 天前。
逐个核对过，全是「AI 干完活、给了具体选项、等你拍板」。

**接入**：`SKILL.md` §0.6 排在收件箱之后（宿主不报的会话在这里补），结构门守住引用。

**写的时候修了两个自己的错**：
- `endsWithQuestion` 第一版写成「最后 300 字里有问号」，把「这是什么？反正做完了。」误判成问句。
  改成「问号之后没有实质内容」。
- 测试 fixture 自己写错了（文本结尾不是问句），函数是对的——改 fixture 不是改函数。

### Added（`asked.mjs` 历史：哪些问题被回答了、平均多久）

- 单次快照只能回答「现在谁在等我」，回答不了「**这东西到底有没有用**」——
  哪些提醒后真的被处理了、我平均多久回一次。没有后两个数字，就无法判断该不该继续提醒。
- 每次运行自动记入历史（`%LOCALAPPDATA%\Overwatch\asked-history.json`，
  与 watch 的状态目录同源，**不写仓库**）。`--history` 看统计，`--no-save` 只查不记。

**「已回答」的判据来自实测分布**（492 个真实问答对）：
回复延迟 **p50 = 0.83h，p90 = 14.7h，99% 在 24 小时内**。
所以「超过 24 小时没答」不是「还在考虑」，是「被忘了」——历史里单列这个数。

**写的时候两次踩到同一个坑：把「不知道」当成「已经答完」。**

1. 第一版用「这次没扫到」判已回答。`--hours 9999` 一跑，5 条全被判已回答、
   延迟算出 **0 小时**——被门槛过滤掉的和真回答的混在一起了。
   改成 `stillAsking: Map<sessionId, boolean>`，由扫描自己报告每个会话是否仍以问句结尾。
2. 第二版把 `Boolean(r && !r.skipped)` 塞进那个 Map，于是「被门槛过滤」又被记成 `false`，
   同样误判。改成只看「是否仍以问句结尾」，**与门槛无关**。
3. 守卫写成 `stillAsking.get(id) === false` 而不是 `!get(id)`——
   Map 里查不到表示「不知道」（比如 transcript 被删了），不能当成「已不再问」。

**变异验证**：`stillAsking` 判据恒真 → 1 红；`=== false` 放宽成 `!get()` → 1 红；
24h 阈值恒 false → 1 红。另外发现 `seen.has(key)` 那条守卫是**冗余的**
（`stillAsking` 已覆盖），删掉并注释说明为什么不需要它。

### Added（ASKED 接进 watch.mjs 轮询）

`asked.mjs` 不再只能手动跑——它现在是 `watch.mjs` 的一层，会自己提醒。

**成本决定了放哪一层。** 实测全量扫描 **18.9 秒**（171 个 transcript），
**绝不能放进 L-fast**（60 秒一次）。放在 L-mid（5 分钟），且**只在项目 mtime 变了、
或从没扫过时才跑**——`probeMtime` 只要 60ms 而且已经算好了 `changed`，直接复用，
没有变化时这一层成本为 0。

**识别与去重**：`ASKED` 与 `WAITING` 分开，因为前者是**从 transcript 看出来的**
（最后一条 assistant 是问句），宿主不报的场景也能覆盖。
`evidenceFingerprint` 用**问题文本**而非时间——时间每轮都在走，会让去重失效。

**额度必须分开。** 实测一次 asked 扫描产出 5 条，而全局上限是 8 条/24h——
这批一进来就把当天额度吃掉大半，之后真正的 `FAILED` 反而发不出去。
不调高全局上限（那会变吵），而是给 ASKED **独立额度**：6 条/24h + 最小间隔 30 分钟。
两边互不挤占，测试里双向验证过。

**端到端实测**：

```
notified ASKED <project-B> ... candidates=5 sent=1 suppressed=4 observed=5(ASKED:5)
```

5 个候选，发 1 条，4 条被 30 分钟间隔正确地压后。

**跑起来才发现的两个 bug**：
- `sessionId` 成了**完整绝对路径**——`split(/[\/]/)` 匹配不到单个反斜杠，
  通知里直接泄露出本机路径。改用 `sessionIdOf`（`lastIndexOf` 剥离目录）。
- 项目名是完整 slug（`<project-B-slug>`），标题撑爆。
  取最后一段。

**变异验证**：去掉独立额度 → 2 红；指纹换成时间 → 1 红；去掉 ASKED 标题 → 1 红；
`sessionId` 回到 split 写法 → 1 红。

### Fixed（历史把「历史积压」算成「待回答」）

- **症状**：`asked --history` 报「累计 5 条问题，已回答 0 条 · 仍待回答 5 条」。
  但那些问题最早的是 **21 天前**的，所在会话早就不动了——**永远不会有人回答**。
  这个数字永远难看，而它不反映系统好坏，只反映「仓库里有多少历史遗留」。
- **根因**：首轮扫描把历史积压一次性收进来，都当成「新发现」。
- **修法**：首次见到一个**已经很老**的问题时标为 `backlog`，不计入「待回答」统计。
  它们仍出现在 `asked.mjs` 的输出里（确实没答），只是不进历史的分母。

**阈值是 24 小时，不是拍脑袋**：实测 492 个真实问答对，回复延迟 **p90 = 14.7h、99% 在 24 小时内**。
初版写 48，实测发现 44 小时的问题仍被算作「待回答」——那已越过 p99 一倍，显然不是在等。

**跑出来的结果**：4 条全部判为积压，**当前 0 条活跃待答**。这才是真实状态。

**顺带修的两处**：
- 文案里硬编码「48 小时」，改阈值后对不上。现在引用 `st.backlogHours`（来自常量）。
- 积压条目不参与「已回答」判定——它们对应的会话早已结束，「没再扫到」是常态。

**变异验证**：阈值改回 48 → 1 红；积压不跳过回答判定 → 1 红；`pending` 用全部条目而非非积压 → 1 红。

### Fixed（`stripLongStrings` 是 O(n²)，真实语料里最慢单条 11.3ms）

- **症状**：`scan-sessions` 处理 52,309 条真实 Bash 命令要 5.9 秒，最慢一条
  **11.3ms 处理 207 字符**——短命令却极慢。
- **根因**：`stripLongStrings` 用 `out += ch` 逐字符拼接。V8 里每次 `+=` 都可能重新分配，
  是 **O(n²)**。不是正则回溯（那是另一个已修的老问题，见 DF-001）。
- **修法**：改数组 + `join`，并把连续的非引号字符攒起来一次性 push。
- **实测**：同一批 52,309 条命令 **5,894ms → 1,957ms**，平均 0.113ms → **0.037ms**。
- **行为一致性验证**：新旧实现对全部 52,329 条真实命令逐条对比，**差异 0 条**。
- **回归测试**：用「32 倍长度耗时不该超 6 倍」守线性——长字符串被整体替换成 `<str>`，
  不逐字符复制，实测 200 与 6400 字符耗时比值约 0.8。
  变异（退回 `+=`）→ **3 条测试红**。

### Fixed（子 agent 每个读 4MB，导致扫描要 40 秒）

- **实测 A/B**：`--days 3` 扫描，**旧版 41–44 秒，新版 23 秒**（快 45%）。
  之前记的「28 秒」是缓存热时的数字，不可靠；这个对比是同机连续跑出来的。
- **根因**：`parseJsonl` 对每个文件都用 4MB 上限读尾部。主 transcript 需要这个，
  但**子 agent 文件不需要**——它们只贡献最近 `MAX_CALLS_PER_SESSION`（400）条调用。
  实测语料：主 transcript 1.2GB，**子 agent 5.2GB / 3518 个文件**，
  每会话最多展开 100 个 → 最坏情况每会话读 **400MB**。
- **修法**：`parseJsonl(path, maxBytes)` 接受上限参数；子 agent 用 `SUBAGENT_READ_BYTES = 512KB`。
  512KB 实测能覆盖远超 400 条记录。
- **一致性验证**：新旧版对 32 个会话逐一对比，**状态差异 0**。
- **回归测试**用 `parseJsonl` 真实函数（不是复制逻辑）：造一个 >512KB 文件，
  断言 512KB 读到 ≥400 条、少于 4MB 读到的条数、且截断首行不算坏行。
  变异（512KB → 16KB）→ 1 红。

### 顺带修的（`stripLongStrings` O(n²)）

- 真实语料 52,309 条 Bash 命令，最慢一条 **11.3ms 处理 207 字符**——短命令却极慢。
  根因是 `out += ch` 逐字符拼接的 O(n²)，不是正则回溯。
- 改数组 + join 后同一批 **5,894ms → 1,957ms**，平均 0.113ms → 0.037ms。
- **52,329 条真实命令逐条对比，差异 0 条**。

### Fixed（两个你实际遇到的问题）

**1. 「等了 45 秒才弹窗」——L-fast 周期 60 秒。**

实测那条 <project-C> 通知：`idle=45s` 才发出。轮询周期是 60 秒，所以最坏要等一分钟。

两个探针合计只要 **23ms**，15 秒周期每天多花约 100 秒 CPU（**0.15% 单核**）。
改成 **15 秒**——把「等了好一会」换成「几乎立刻」，这个交换明显值得。

**2. 「<session-A> 谎报军情」——通知了一个 10 天前的问句。**

实测那条：session `<session-O>` 的文件 **244 小时（10 天）没动过**。
问句是真的，但会话早就结束了——你根本没机会回答，被打断只有损失。

**根因**：`BACKLOG_HOURS` 只用在 **history 统计**上，没用在本该用的地方——**要不要通知**。
新增 `MAX_QUESTION_HOURS = 24`，超过就不提醒（仍出现在 `--history` 的积压里）。

**24 小时不是说定的**：实测 492 个真实问答对，回复延迟 p90 = 14.7h、**99% 在 24 小时内**。
超过一天还没答的，提醒也来不及了。

修完的结果：**当前 0 条待提醒**，4 条超时的被正确归为「会话多半已结束」。
之前那 5 条通知**全是误报**。

**变异验证**：去掉上限 → 2 条测试红。

### Added（前端与产品形态规格，`docs/design/frontend-and-shape.md`）

按 2026-11-01 的方向定了三件事，写成了规格（**未实现**）：

- **接力方式**：按风险分级，**由用户自定义 auto / confirm**。
  关键设计：风险判据**不由程序猜**——实测在线分类 95.4% 判不出、novelty 0.018% 命中，
  任何「自动判风险」都会退化成拍脑袋。所以规则是**用户显式声明、可读、可审计**的
  `policy.jsonc`，程序只做匹配。`auto` 不是「AI 决定」，是「用户事先授权了这条规则」。
- **产品形态**：终端 TUI（扩展）→ 系统托盘/通知中心 → 本地 Web 面板（只绑 127.0.0.1）。
- **TUI 必须随时显示当前是 auto 还是 confirm**——误以为在 confirm、实际是 auto，
  是最危险的失败模式。

**核验时发现一件重要的事**：ADR-0001 里「不能自动接力」那条**早已被修正过**
（2026-10-30），真实情况是**能投递，但来源标注改不掉**。本机实测：
9 个会话全部注册 `messagingSocketPath`，**命名管道 6/6 连接成功**。

**还有一件必须说清楚的**：我用全语料搜「真实的跨会话投递记录」，**45 条命中全是误报**——
它们出现在子 agent 的系统提示快照里，因为我们发给子 agent 的 prompt 本身就描述了该机制。
**本机从未发生过一次真实投递。** 所以规格里「接收方会不会执行 AI 发来的指令」
这条验证**没有历史数据可用**，只能实测，已写进规格的「必须先验证」清单。

### Added / Changed（跨会话投递验证：`auto` 模式被证伪）

按方向要先验证「自动接力做不做得到」，结论是**默认配置下做不到**。

**能做的（实测）**：8 个会话全部注册 `messagingSocketPath`，命名管道 **8/8 连接成功**，
`peerToken` 全部可读，协议全是 v1。**通道本身是通的。**

**做不到的（真实投递）**：向 idle 会话发一条测试消息 → **没有任何回音，接收方状态无变化**。

逆向 `claude.exe` 2.1.270 找到原因：

```
Your "crossSessionInbound" setting is "hold";
set it to "accept" to deliver held messages.
```

**默认 `hold`：所有入站消息被扣住等人批准，不送达会话。**
更硬的一条：`[that session runs in the same permission class as this one]`
——权限类必须一致，而 `permissionMode` **不在 `sessions/*.json` 里**（实测 8 个全部无此字段），
**发送方无法从外部判断能否送达**。

**所以规格里的 `auto` 删掉**，只保留 `confirm`（一键确认，以用户身份发出，不走跨会话通道）
和 `never`（只通知）。用户可自定义的范围相应收窄。

**将来切换的三个条件**（缺一不做）：`crossSessionInbound` 默认 accept 或可检测 /
权限类可从外部读取 / 投递有送达回执。

新增 `scripts/probe-relay.mjs`（可复现上面全部结论）与
`docs/research/2026-11-01-relay-delivery-probe.md`（完整证据）。

### Notes（已知且不打算近期修）

1. **在线停止分类 95.4% 判 `UNCLASSIFIABLE`** —— 结构性，分类器需要「下一句」而在线时下一句还没发生。
2. **抑制准确率无自动测量** —— 需要一个「回访」机制，属 P1。
3. **`needs` 覆盖稀疏** —— 16 个 job 里只有 2 个带 `needs`、1 个带 `suggestedReply`。
4. **12 个 agent 角色（743 行）中只有 2 个引用 `scan-sessions.mjs`，零个引用 `watch.mjs`** ——
   监控与调度两半仍未接上。锐评指出「970 行设计文档对应 0 行代码」，本阶段没有解决。

### 2026-11-02（UIA 驱动桌面版：能读，不能安全写）

> 承接 `5c37ba3`（接力探针判定 auto 模式在此宿主上不可建）。既然跨会话通道默认 `hold` 且权限类不可判，
> 下一假设是「用 Windows UI Automation 直接驱动桌面版窗口」。本阶段把这条路做成**能跑的脚本**并实测其风险。
> **结论：读可行且零打扰，写不可安全自动化。** 详见 `docs/research/2026-11-02-uia-driver.md`。

### Added

- **`scripts/uia-probe.ps1`**（45.6 KB，PowerShell 5.1 + `UIAutomationClient`）。七个子命令：
  `enum-windows` / `list-sessions` / `get-status` / `read-prompt` / `write-prompt` / `clear-prompt` / `dry-run-send`。
  **不含真实发送**：`dry-run-send` 只报告「会点哪个按钮」，返回体固定 `"sent": false`，全文件无 Send 的 `InvokePattern`。
  - **零硬编码坐标**。会话按名字解析，匹配阶梯为 精确 → 标题前缀 → 中止，中段子串直接拒绝。
  - **找不到就中止**：`exit 2` 不写；歧义 `exit 5` 不写；当前会话与 `-Match` 不符 `exit 2` 不写。
  - **无 `param()` 块**，手写 argv 解析。PS 5.1 的 `-File` 绑定在本机表现为 switch 参数偶发误绑并吞掉脚本自身
    stdout，且参数名支持前缀匹配（新增字段可能被认为满足某个参数名）。守护进程调用的 CLI 不能有这个不确定性。
- **`docs/research/2026-11-02-uia-driver.md`**：全部实测数字、三种 UIA 失效形态、两次现场事故。

### 实测（数字全部可复算）

- **耗时**：冷启动 `enum-windows` 均值 **14.0s**、`list-sessions` **19.0s**、`get-status` **25.8s**（各 5 次）。
  单进程内计时分解：`Add-Type` C# 编译 **7694 ms（占 63%）**，首次 `FromHandle` 另加 **~494 ms**。
  **热进程内 10 轮完整枚举均值 195 ms**（min 171 / max 322）——**相差约 100 倍**。
  结论：任何自动化必须长驻，不能每次起 CLI。
- **焦点**：只读操作 **72/72 次前台采样未变**，窗口保持最小化；`write-prompt` 一次就把前台从
  `hwnd <hwnd-a> (pid <pid-a>)` 切到 `hwnd <hwnd-b> (Claude)` 并取消了最小化。**读不抢焦点，写抢。**
- **并发**：4 进程同时 `list-sessions`，4/4 成功、无污染（纯读）。
- **坐标漂移**：同一个会话行，侧边栏 x 从 **8 → 297**、y 从 **376 → 556**；列表顺序同时变化。
- **多窗口**：**23 个 `claude` 进程**，其中 **3 个窗口标题都是 `Claude`**（2 个隐藏、1 个可见）。
  仅按标题匹配会挑到隐藏窗口；决定性判据是 UIA 子树里同时有 `Group[Sidebar]` 和 `Edit[Prompt]`。
- **重试**：瞬时错误 3 次内成功；永久错误耗尽后 `exit 7`；**逻辑错误（找不到）1 次即抛，不重试**。
- **句柄失效**：缓存 20 个句柄静置 **45 秒 → 0 次失效**。失效由**渲染事件**触发，不由时间触发；
  表现为「元素还在、子树空了」（`sidebar=True, buttons=0, children=0`）而**不是**抛异常。

### Fixed（本阶段自己抓到的四个缺陷）

- **`.Count` 在 StrictMode 下对空结果抛错**：`get-status` 直接 `$rows.Count`，`$rows` 为 0 时
  `The property 'Count' cannot be found`，整个命令 `exit 7`。改为 `$rows = @(...)` 后再取 `.Count`。
- **侧边栏「空」被当成「不存在」**：`Find-SidebarElement` 原本要求 ≥3 个按钮子孙，否则返回 `$null`。
  实测侧边栏会在渲染重建期间短暂为空，于是**健康窗口被整个排除**，报 `no Sidebar group in UIA subtree`。
  负向证据：修前 `list-sessions` 稳定 `exit 6`，修后同一条命令正常返回。
- **`Invoke-WithRetry` 不重试瞬时状态**：原实现把所有带 `ProbeExitCode` 的异常当逻辑错误立即抛出，
  导致「子树还没建好」一次都不重试。新增 `-Retryable` 标记后，实测从 **1 次**变为 **10 次**尝试（`attempts: 11`，7639 ms）。
- **`SetValue` 是异步的，固定延时读回会误判**：用 `Start-Sleep 60ms` 读回得到 `verdict=mismatch, intended 8, actual 1`，
  而紧接着直接查询输入框里**就是那 8 个字符**。若按 mismatch 去回滚，会把**已成功的写入回滚成空**。
  改为轮询读回（预算 2500 ms，报告 `settle_ms`）。

### Notes（阻断项，按严重度）

1. **写入抢焦点**（实测）。用户在别的应用打字时会被弹走。
2. **最小化窗口写入静默失败**（实测）。`SetValue` 不抛异常但不生效（`intended 288 → actual 1`）。
3. **异步**（实测）。固定延时读回会误判并触发错误回滚。
4. **UIA 调用会挂死**（实测）。作业后期多次出现 PowerShell 进程 >120s 无返回，连 `echo` 都卡住。
5. **性能**（实测）。冷启动 12–30s，必须长驻，而长驻放大第 4 条。
6. **UI 状态会变**（实测）。观测到 `470 个按钮、0 个会话行`、而侧边栏与输入框都在的状态。
   此时"尽力而为"会把指令送进不确定的上下文；当前实现选择报错（`exit 7` / `session_view: false`）。

**两次现场事故（如实记录）**：误覆盖用户 47 字符草稿（已按字节精确还原，`exact match: true`）；
误调 `Hide sidebar`（侧边栏实际未受影响，20 行完好）。**全程未调用 Send，全树搜索探测串 0 命中。**


|---|---|---|---|
| `0.1.0` | 2026-10-30 | `28c85ae` | 骨架 + 五份规格 + 两个脚本；三条判据被 2021 个 transcript 推翻 |
| `0.1.1` | 2026-10-30 | `2d38a93`、`78f8f2b` | 数据层三个字段不再撒谎；硬门开始检查「脚本能不能解析」 |
| `0.2.0` | 2026-10-30 | `b7ce5f4` … `d774543` | TUI；OSC 52 与契约回归的四轮修复；硬门第二次失效被抓 |
| `[Unreleased]` | 2026-10-30 | `0a1901a`、`fe47496`、`53f27e9` | App 路由 20 条测试；`--recalibrate` 落地 |
| `[Unreleased]` | 2026-10-31 | `d90a39d` … `585bab1` | 删心跳推断与 STALLED 通知；修双实例争用；README/规格宣称收窄；观察期标准改为可达 |

# 取数方式

本文件中所有数字都可用以下命令复算：

```bash
git log --format='%h %ad %s' --date=short          # commit 与日期
git show <hash> --stat                              # 单次改动的文件与行数
node --test scripts/*.test.mjs                      # 写作本文时 192/192
node scripts/check-structure.mjs                    # 写作本文时 exit 0
node scripts/scan-sessions.mjs --days 3             # 工作区 19 个会话
node scripts/scan-sessions.mjs --recalibrate --days 3   # 当前语料的工具分布
```

比例类数字（63.1%、9.72%、p99=1444s、62.3% 等）来自 2026-10-30 对 2021 个 transcript 的一次实测，
**随会话增长会变**；引用时请连同样本量一起引用，不要只引百分比。
