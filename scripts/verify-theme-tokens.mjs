#!/usr/bin/env node
/**
 * 主题令牌门禁：src/client 引用的每个 --dsw-* 都必须在宿主 ui-theme 的 CSS 里真实定义。
 *
 * 为什么需要：设计令牌改名或删除不会报错，只会让样式静默退化。本轮审查发现
 * `--dsw-alias-state-error-subtle`、`--dsw-alias-state-success-subtle` 与
 * `--dsw-specific-menu-hover` 在 0.3.0-rc.4 的主题里已不存在。
 *
 * 定义扫描整个 ui-theme 的 styles 目录而不是单个 design-platform.css：
 * 圆角令牌（--dsw-radius-md/lg）定义在 base.css。
 *
 * 用法：
 *   node scripts/verify-theme-tokens.mjs [ui-theme 的 styles 目录]
 * 目录也可用 DSH_UI_THEME_DIR 指定；默认取相邻的 deepseek-harness 检出。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 从任意文本里提取被引用的 --dsw-* 令牌名。 */
export function collectDswTokens(text) {
  return new Set(text.match(/--dsw-[a-zA-Z0-9-]+/g) ?? [])
}

/** 从 CSS 文本里提取被定义的令牌名（只认 `name:` 定义，不认 var() 引用）。 */
export function definedDswTokens(cssText) {
  return new Set([...cssText.matchAll(/(--dsw-[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]))
}

/** 返回 used 里在 available 中缺失的令牌（排序保证输出稳定）。 */
export function missingDswTokens(used, available) {
  return [...used].filter((token) => !available.has(token)).sort()
}

/** 递归收集目录下满足谓词的文件。 */
function walk(dir, predicate, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, predicate, out)
    else if (predicate(full)) out.push(full)
  }
  return out
}

/** 递归收集 src/client 下全部 TS/TSX 源码里引用的 --dsw-* 令牌（与测试同一口径）。 */
export function collectClientDswTokens(clientDir) {
  const used = new Set()
  for (const file of walk(clientDir, (f) => f.endsWith('.ts') || f.endsWith('.tsx'))) {
    for (const token of collectDswTokens(readFileSync(file, 'utf8'))) used.add(token)
  }
  return used
}

function main() {
  const themeDir = process.argv[2] ?? process.env.DSH_UI_THEME_DIR
    ?? resolve(root, '..', 'deepseek-harness', 'packages', 'client', 'ui-theme', 'src', 'styles')

  if (!existsSync(themeDir)) {
    console.error(`找不到宿主主题目录：${themeDir}`)
    console.error('请传入 ui-theme 的 styles 目录，或设置 DSH_UI_THEME_DIR。')
    process.exit(2)
  }

  const used = collectClientDswTokens(join(root, 'src', 'client'))

  const available = new Set()
  for (const file of walk(themeDir, (f) => f.endsWith('.css'))) {
    for (const token of definedDswTokens(readFileSync(file, 'utf8'))) available.add(token)
  }

  const missing = missingDswTokens(used, available)
  if (missing.length > 0) {
    console.error(`以下 ${missing.length} 个主题令牌在宿主 ui-theme 中不存在：`)
    for (const token of missing) console.error(`  ${token}`)
    process.exit(1)
  }
  console.log(`主题令牌门禁通过：${used.size} 个引用全部在 ${themeDir} 中定义。`)
}

// 只有被当脚本直接跑时才做在线对照；被 test/theme-tokens.test.ts import 时只暴露纯函数。
// 否则 CI（没有宿主 ui-theme 检出）会在 import 阶段被 process.exit(2) 直接杀掉整轮测试。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
