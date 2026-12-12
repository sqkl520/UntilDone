import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 造一个最小仓库：只放 check-structure 要核的东西，再提交若干改动。 */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ow-cl-rec-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'tasks'), { recursive: true });
  // check-structure 会 import 同目录的若干模块，整批拷过去，否则它自己起不来。
  //
  // **排除点开头的瞬态副本**（2026-12-12 CI 实测）：测试文件之间是并发跑的，
  // `compose-agent-prompt.test.mjs` 会在真实 `scripts/` 里创建/删除
  // `.tmp-neg-compose-*.mjs` 变异副本；把它们带进 cpSync 的窗口会在 stat 处
  // 报 ENOENT（CI 现场：`.tmp-neg-compose-l1-<pid>.mjs`）。点开头文件本就
  // 不属于仓库组成部分（DF-123 同一口径），复制夹具一律不带。
  //
  // 回归钉住：在真实 scripts/ 里种一个同形状文件，复制必须把它排除 ——
  // 撤回 filter 本函数当场断言失败（负向证据），不依赖竞态是否发生。
  const planted = join(HERE, `.tmp-neg-plant-${process.pid}.mjs`);
  writeFileSync(planted, 'export const planted = 1;\n');
  try {
    cpSync(HERE, join(root, 'scripts'), {
      recursive: true,
      filter: (src) => !src.endsWith('.test.mjs') && !basename(src).startsWith('.'),
    });
  } finally {
    rmSync(planted, { force: true });
  }
  assert.ok(!existsSync(join(root, 'scripts', `.tmp-neg-plant-${process.pid}.mjs`)),
    '整仓复制把 scripts/ 下点开头的瞬态副本带进了夹具 —— 并发测试的创建/删除会让 cpSync 报 ENOENT');
  writeFileSync(join(root, '.gitignore'), 'tasks/runs/*\n');
  writeFileSync(join(root, 'tasks', 'dev-findings.md'), '# x\n');
  writeFileSync(join(root, 'tasks', 'accepted-deviations.md'), '# x\n');
  writeFileSync(join(root, 'README.md'), '# r\n');
  writeFileSync(join(root, 'docs', 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n');
  // 没有这份配置时，门会把仓库当成「别人的项目」，12 条自管规矩（含 changelog）整体跳过。
  // 测试要看的正是那条规矩，所以必须声明成产品仓库。
  mkdirSync(join(root, '.untildone'), { recursive: true });
  writeFileSync(join(root, '.untildone', 'checks.json'), JSON.stringify({ productRepo: true }));
  mkdirSync(join(root, 'templates'), { recursive: true });
  writeFileSync(join(root, 'templates', '.keep'), '');

  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  return { root, git };
}

function commit(repo, msg, files) {
  for (const [p, body] of Object.entries(files)) writeFileSync(join(repo.root, p), body);
  repo.git('add', '--', ...Object.keys(files));
  repo.git('commit', '-q', '-m', msg);
  return repo.git('rev-parse', '--short', 'HEAD');
}

function runGate(root) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'check-structure.mjs')], {
    cwd: root, encoding: 'utf8', timeout: 120000,
  });
  return `${r.stdout || ''}${r.stderr || ''}`;
}

/** CHANGELOG 硬规则那一项的报红特征 */
const CL_VIOLATION = /改动了源码\/规格但没有 CHANGELOG 条目/;

test('负向：源码提交没记账时必须红', () => {
  const repo = makeRepo();
  try {
    commit(repo, 'chore: 记一条', { 'docs/CHANGELOG.md': '## [Unreleased]\n\n- 起手\n' });
    commit(repo, 'fix: 改了脚本但没记账', { 'scripts/foo.mjs': 'export const a = 1;\n' });
    const out = runGate(repo.root);
    assert.match(out, CL_VIOLATION, `应当报红，实际输出：\n${out}`);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('正向：源码提交的 hash 写进 CHANGELOG 后应当放行', () => {
  const repo = makeRepo();
  try {
    commit(repo, 'chore: 记一条', { 'docs/CHANGELOG.md': '## [Unreleased]\n\n- 起手\n' });
    const h = commit(repo, 'fix: 改了脚本并要记账', { 'scripts/foo.mjs': 'export const a = 1;\n' });
    // 只补 hash、不新开提交 —— 这是「补记」的真实形态
    writeFileSync(join(repo.root, 'docs', 'CHANGELOG.md'),
      `## [Unreleased]\n\n- 起手\n- 改了脚本（${h}）\n`);
    const out = runGate(repo.root);
    assert.doesNotMatch(out, CL_VIOLATION,
      `hash 已记录，不该再报这一项。实际输出：\n${out}`);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('负向：补记之后再出现一个没记账的源码提交，仍要被抓住', () => {
  const repo = makeRepo();
  try {
    commit(repo, 'chore: 记一条', { 'docs/CHANGELOG.md': '## [Unreleased]\n\n- 起手\n' });
    const h1 = commit(repo, 'fix: 第一条', { 'scripts/a.mjs': 'export const a = 1;\n' });
    commit(repo, 'fix: 第二条没记账', { 'scripts/b.mjs': 'export const b = 2;\n' });
    writeFileSync(join(repo.root, 'docs', 'CHANGELOG.md'),
      `## [Unreleased]\n\n- 起手\n- 第一条（${h1}）\n`);
    const out = runGate(repo.root);
    assert.match(out, CL_VIOLATION, `第二条仍应报红。实际输出：\n${out}`);
    assert.doesNotMatch(out, /第一条/, '已记账的提交不该出现在违规列表里');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});
