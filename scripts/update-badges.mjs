#!/usr/bin/env node
// 从 package.json 的 engines.dsh 提取「支持的版本区间」并盖到 README 徽章上。
//
// 为什么需要它：徽章一旦手写就必然漂移。本轮就出现过同一仓库两个 README
// 一个写 `0.2.x`、一个还钉着 `v0.2.1--rc.2` 的情况——而那时 engines.dsh
// 早就是 `>=0.2.2-rc.1 <0.3.0-0` 了。徽章是给人看的承诺，必须和声明同源。
//
// 用法：
//   node scripts/update-badges.mjs           # 改写 README
//   node scripts/update-badges.mjs --check   # 只检查，不一致时退出码 1
//
// 提取规则：把 `>=A <B` 的上限 B 归约成主次版本 `X.Y.x`。
// 例如 `<0.3.0-0` -> `0.2.x`（表示「0.2 系列」）。
// 没有上限时如实显示 `>=A`，而不是假装有上限。
// 2026-12-15 起新区间 `>=0.3.0-0 <=0.3.99`：放行 0.3 整条线（含预发布与正式版）但拒绝 0.3 以下。
// 徽章显示 `0.3.x`（见 badgeText 中既有规则 2 的文案分支）。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url)) + '/..';

/**
 * 从 engines.dsh 推导徽章文本。
 *
 * 四种形态，按优先级：
 *   0. 排他上限带预发布标记 `<X.Y.Z-0`：这是「小于该版本的任何预发布」，等价于只支持上一系列，
 *      归约成 `X.(Y-1).x`（`<0.3.0-0` -> `0.2.x`）。注意 `<0.3.0-0` 与 `<0.3.0` 语义不同：
 *      前者拒绝 0.3.0-alpha.1，后者放行它，因此不能合并成同一条规则。
 *   1. 闭区间上限 `<=X`：X 就是「支持的最高版本」，原样显示。
 *      这是最贴合声明的形态：声明拒绝更高的版本，徽章就该写明停在 X。
 *      例外：`<=0.3.99` 是 0.3 线开区间的人工上界哨兵（拒绝 0.3.100 与 0.4.0），
 *      按 0.3.x 显示，对外承诺的是整条 0.3 线，而非某个具体补丁号。
 *   2. 开区间上限 `<X.Y.Z`（不带预发布标记）：归约成该系列 `X.Y.x`。
 *      `<0.3.0` 放行的是整条 0.3.0 预发布线（alpha、rc 都通过），所以对外显示 `0.3.x`。
 *      徽章必须与声明同源：声明拒绝的版本，徽章不得对外承诺。跨仓视觉统一是次要目标，
 *      不能让徽章替声明夸大支持范围。
 *   3. 无上限：如实写明从哪个版本起，`>=0.2.2-rc.1` -> `0.2.2-rc.1+`。
 */
export function badgeText(enginesDsh) {
  if (typeof enginesDsh !== 'string' || enginesDsh.trim() === '') return null;
  // 1. `<=0.2.3-alpha.4` 这类闭区间：直接就是最能说明问题的那个版本号。
  //    例外：`<=0.3.99` 是「整条 0.3 线」的人工上界哨兵，归约成 `0.3.x`。
  const inclusive = enginesDsh.match(/<=\s*(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?/);
  if (inclusive) {
    const [, major, minor, patch] = inclusive;
    if (patch === '99') return `${major}.${minor}.x`;
    return enginesDsh.match(/<=\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)[1];
  }
  // 2. 排他上限。带 `-0` 的后缀表示「该版本的任何预发布都不算」，只支持上一系列。
  const upper = enginesDsh.match(/<(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/);
  if (upper) {
    const [, major, minor, _patch, suffix] = upper;
    if (suffix === '-0') {
      // `<0.3.0-0` 表示「小于 0.3 的任何预发布」，即 0.2 系列
      const shownMinor = Number(minor) > 0 ? Number(minor) - 1 : 0;
      return `${major}.${shownMinor}.x`;
    }
    // 不带预发布标记：放行该版本的预发布线，归约成该系列
    return `${major}.${minor}.x`;
  }
  // 3. 没有上限：如实写明从哪个版本起
  const lower = enginesDsh.match(/>=?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/);
  return lower ? `${lower[1]}+` : null;
}

/** shields.io 的 badge 路径段要求把 `-` 写成 `--`，`_` 写成 `__`；`<`/`>` 必须百分号编码。 */
function escapeBadge(text) {
  return text
    .replace(/-/g, '--')
    .replace(/_/g, '__')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

const BADGE_RE = /\[!\[DSH\]\(https:\/\/img\.shields\.io\/badge\/DSH-[^)]*\)\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\)/g;
// 有的 README（searchfuse）整排徽章写成 HTML，同一条目两种形态都要能管到。
const BADGE_HTML_RE = /<a href="https:\/\/github\.com\/deepseek-ai\/deepseek-harness"><img src="https:\/\/img\.shields\.io\/badge\/DSH-[^"]*"[^>]*><\/a>/g;

export function rewriteReadme(text, label) {
  const escaped = escapeBadge(label);
  const badge = `[![DSH](https://img.shields.io/badge/DSH-${escaped}-7c3aed)](https://github.com/deepseek-ai/deepseek-harness)`;
  const badgeHtml = `<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-${escaped}-7c3aed?style=flat-square" alt="DSH"></a>`;
  return text.replace(BADGE_RE, badge).replace(BADGE_HTML_RE, badgeHtml);
}

function main() {
  const check = process.argv.includes('--check');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const label = badgeText(pkg.engines?.dsh);
  if (label === null) {
    console.error('[badges] package.json 没有可解析的 engines.dsh，跳过');
    process.exit(check ? 1 : 0);
  }
  console.log(`[badges] engines.dsh = ${pkg.engines.dsh} -> 徽章显示 "${label}"`);

  const readmes = ['README.md', 'README.zh.md', 'README.zh-CN.md', 'README.en.md']
    .filter((f) => existsSync(join(root, f)));

  let drift = 0;
  for (const file of readmes) {
    const path = join(root, file);
    const before = readFileSync(path, 'utf8');
    const after = rewriteReadme(before, label);
    if (before === after) {
      console.log(`[badges] ${file} 已是最新`);
      continue;
    }
    drift += 1;
    if (check) {
      console.error(`[badges] ${file} 徽章与 engines.dsh 不一致（应为 "${label}"）`);
    } else {
      writeFileSync(path, after);
      console.log(`[badges] ${file} 已更新`);
    }
  }

  if (check && drift > 0) {
    console.error(`[badges] ${drift} 个 README 需要更新，跑 node scripts/update-badges.mjs`);
    process.exit(1);
  }
  console.log(check ? '[badges] 全部一致' : '[badges] 完成');
}

// 只有被当脚本直接跑时才执行；被 import 时只暴露纯函数供测试使用。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
