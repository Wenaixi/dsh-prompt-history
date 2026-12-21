#!/usr/bin/env node
// 从 pnpm-lock.yaml 的实际解析版本生成 pnpm-workspace.yaml 的 minimumReleaseAgeExclude。
//
// 为什么需要它：这张表是供应链年龄门的白名单，手抄既会漏项，也必然滞后于锁文件。
// 清单只该反映「现在真正装了什么」，依赖换版后就重新生成，而不是在旧清单上打补丁。
//
// 用法：
//   node scripts/generate-release-age-excludes.mjs          # 改写 pnpm-workspace.yaml
//   node scripts/generate-release-age-excludes.mjs --check  # 只校验，不一致时退出码 1
//   可选 --workspace <文件> --lockfile <文件> 覆盖默认路径（测试用）。
//
// 校验语义：
//   1. 清单里每个 name@version 都必须能在 pnpm-lock.yaml 找到（旧代条目会在这里报红）；
//   2. 清单必须与锁文件的全部 @deepseek-ai/* 解析版本逐一对应（既不许多，也不许少）。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 锁文件里所有 @deepseek-ai/* 包键的 name -> Set<version>。 */
export function parseLockVersions(lockText) {
  const map = new Map();
  // 包键形如 `  '@deepseek-ai/dsh-agent@0.3.0-rc.4':` 或带 peer 后缀
  // `  '@deepseek-ai/dsh-agent@0.3.0-rc.4(208c...)':`；只认行首两空格缩进的键，
  // 避免把 importers 段里没有版本号的 `'@deepseek-ai/cordis':` 误收进来。
  const re = /^ {2}'?(@deepseek-ai\/[^@'\s]+)@([0-9][^'(\s:]*)/gm;
  for (const match of lockText.matchAll(re)) {
    const [, name, version] = match;
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(version);
  }
  return map;
}

/** 从 pnpm-workspace.yaml 抽出 minimumReleaseAgeExclude 段的原始行。 */
function extractBlockLines(workspaceText) {
  const lines = workspaceText.split('\n');
  const start = lines.findIndex((line) => /^minimumReleaseAgeExclude:\s*$/.test(line));
  if (start === -1) return { lines, start: -1, end: -1 };
  let end = start + 1;
  while (end < lines.length && /^ {2}(- |#)/.test(lines[end])) end += 1;
  return { lines, start, end };
}

/** 清单行 -> name -> Set<version>（`name@a || b` 与拆成两行等价）。 */
export function parseExcludes(workspaceText) {
  const { lines, start, end } = extractBlockLines(workspaceText);
  const map = new Map();
  if (start === -1) return map;
  for (const line of lines.slice(start + 1, end)) {
    if (!/^ {2}- /.test(line)) continue;
    const value = line.slice(4).trim().replace(/^'|'$/g, '');
    if (value === '') continue;
    const sep = value.indexOf('@', 1); // 跳过 scoped 包名开头的 @
    const name = sep === -1 ? value : value.slice(0, sep);
    const versions = sep === -1 ? ['*'] : value.slice(sep + 1).split('||').map((v) => v.trim());
    if (!map.has(name)) map.set(name, new Set());
    for (const version of versions) map.get(name).add(version);
  }
  return map;
}

/** 按 name 排序渲染清单行。 */
export function renderEntries(lockVersions) {
  const names = [...lockVersions.keys()].sort((a, b) => a.localeCompare(b));
  const entries = [];
  for (const name of names) {
    const versions = [...lockVersions.get(name)].sort((a, b) =>
      a.localeCompare(b, 'en', { numeric: true }),
    );
    entries.push(`${name}@${versions.join(' || ')}`);
  }
  return entries;
}

/** 用生成的清单替换 pnpm-workspace.yaml 里的托管段，其余内容原样保留。 */
export function rewriteWorkspace(workspaceText, entries) {
  const { lines, start, end } = extractBlockLines(workspaceText);
  const block = [
    'minimumReleaseAgeExclude:',
    '  # 由 pnpm-lock.yaml 的实际解析版本生成，不要手改；重新生成/校验：',
    '  #   node scripts/generate-release-age-excludes.mjs [--check]',
    ...entries.map((entry) => `  - '${entry}'`),
  ];
  if (start === -1) {
    return `${workspaceText.replace(/\s*$/, '')}\n${block.join('\n')}\n`;
  }
  const next = [...lines.slice(0, start), ...block, ...lines.slice(end)];
  return next.join('\n');
}

/** 校验：返回问题列表，空数组表示清单与锁文件完全一致。 */
export function checkExcludes(workspaceText, lockText) {
  const problems = [];
  const lockVersions = parseLockVersions(lockText);
  const excluded = parseExcludes(workspaceText);

  // 正向：清单里每个 name@version 都必须能在锁文件找到（旧代条目在这里报红）。
  for (const [name, versions] of excluded) {
    for (const version of versions) {
      const known = lockVersions.get(name);
      if (known === undefined) {
        problems.push(`${name}@${version}: pnpm-lock.yaml 里没有这个包`);
      } else if (version !== '*' && !known.has(version)) {
        problems.push(
          `${name}@${version}: pnpm-lock.yaml 里没有这个版本（现有 ${[...known].join(', ')}）`,
        );
      }
    }
  }

  // 反向：锁文件里的每个解析版本都必须在清单里。
  //
  // 必须逐版本比较，不能拿 renderEntries 的复合行去 has：同一个包解析出多个
  // 版本时，清单渲染成 `name@a || b` 一行，而逐版本集合里只有 `name@a` 与
  // `name@b`，复合行永远不在集合里。那样生成器自己的输出都过不了 --check，
  // 且报错方向还相反（说「漏了」一行其实已经完整写着的清单）。
  for (const [name, versions] of lockVersions) {
    const listed = excluded.get(name);
    for (const version of versions) {
      if (listed === undefined || (!listed.has(version) && !listed.has('*'))) {
        problems.push(`${name}@${version}: 锁文件里有，但豁免清单漏了`);
      }
    }
  }
  return problems;
}

function parseArgs(argv) {
  const opts = { check: false, workspace: resolve(root, 'pnpm-workspace.yaml'), lockfile: resolve(root, 'pnpm-lock.yaml') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--workspace') opts.workspace = resolve(argv[(i += 1)]);
    else if (arg === '--lockfile') opts.lockfile = resolve(argv[(i += 1)]);
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const workspaceText = readFileSync(opts.workspace, 'utf-8');
  const lockText = readFileSync(opts.lockfile, 'utf-8');
  const entries = renderEntries(parseLockVersions(lockText));

  if (opts.check) {
    const problems = checkExcludes(workspaceText, lockText);
    if (problems.length > 0) {
      console.error('[release-age] 豁免清单与 pnpm-lock.yaml 不一致：');
      for (const problem of problems) console.error(`  - ${problem}`);
      console.error('[release-age] 跑 node scripts/generate-release-age-excludes.mjs 重新生成');
      process.exit(1);
    }
    console.log(`[release-age] 一致：${entries.length} 个 @deepseek-ai 包全部与锁文件对应`);
    return;
  }

  writeFileSync(opts.workspace, rewriteWorkspace(workspaceText, entries));
  console.log(`[release-age] 已写入 ${entries.length} 个 @deepseek-ai 包到 ${opts.workspace}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
