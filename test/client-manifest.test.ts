import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 客户端产物与包声明的契约测试。
 *
 * 起因：lib/client.js 曾 require("@deepseek-ai/dsh-client-ui-primitives")，
 * 而 package.json 的 dsh.client.inject 没有声明它。若宿主只为 inject 声明过的
 * 包建立浏览器 require 映射，factory 会在加载期抛错、整个面板静默消失。
 * 同一缺陷在 ponytail 与 superpower 上也出现过，所以用一条断言把这类漂移堵死。
 */

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** react 及其子路径由宿主全局提供，不在 inject 体系内，属正常。 */
function isHostGlobals(name: string): boolean {
  return name === 'react' || name.startsWith('react/')
}

test('lib/client.js 的 require 目标全部已在 dsh.client.inject / peer / deps 中声明', () => {
  const pkgPath = path.join(rootDir, 'package.json')
  const artifactPath = path.join(rootDir, 'lib', 'client.js')
  assert.ok(fs.existsSync(artifactPath), '缺少 lib/client.js 产物，请先 npm run build')

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  const declared = new Set<string>([
    ...((pkg.dsh?.client?.inject as string[] | undefined) ?? []),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.dependencies ?? {}),
  ])

  const artifact = fs.readFileSync(artifactPath, 'utf-8')
  const required = [...artifact.matchAll(/require\((['"])([^'"]+)\1\)/g)]
    .map((m) => m[2] as string)
    .filter((name) => !isHostGlobals(name))

  const missing = [...new Set(required)].filter((name) => !declared.has(name))
  assert.deepEqual(
    missing,
    [],
    `以下包被 lib/client.js require 但未声明（补进 dsh.client.inject 或 peerDependencies）：${missing.join(', ')}`,
  )
})
