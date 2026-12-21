/**
 * 发布类型包的后处理：把 .d.ts 里的相对导入说明符从 .ts 改写为 .js。
 *
 * 为什么需要：源码 import 用 './prefs.ts'（tsconfig 开了 allowImportingTsExtensions），
 * tsc 会把说明符原样写进 .d.ts。发布包只带 lib/types 下的 .d.ts，外加
 * lib/index.js 与 lib/client.js 两个入口，没有 .ts 或 .js 中间产物
 * （tsconfig.build.json 是 emitDeclarationOnly，files 只收 lib/types/**\/*.d.ts）——
 * 外部消费者 import type 时会解析失败（Cannot find module './prefs.ts'）。
 * 只在产物上改写，源码保持 .ts 以便 node --experimental-strip-types 直跑测试。
 */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../lib/types', import.meta.url))

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) { await walk(full); continue }
    if (!entry.name.endsWith('.d.ts')) continue
    const before = await readFile(full, 'utf8')
    const after = before.replace(/from '(\.\/[^']+)\.ts'/g, "from '$1.js'")
    if (after !== before) await writeFile(full, after, 'utf8')
  }
}

await walk(ROOT)
