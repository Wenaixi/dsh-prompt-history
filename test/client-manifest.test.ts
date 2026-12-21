import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clientSrcHash, hostSrcHash } from '../scripts/client-src-hash.ts'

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

test('lib/client.js 的 __ModuleLoader__ 注册 id 严格等于包名，lib/index.js 可加载并暴露 apply', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as { name: string }
  const artifactPath = path.join(rootDir, 'lib', 'client.js')
  assert.ok(fs.existsSync(artifactPath), '缺少 lib/client.js 产物，请先 pnpm build')

  // 2.0.1 的真实事故：包改名了但模块 ID 没改，client-modules 报
  // "loaded without registering <id>"，客户端从未加载、界面静默消失。
  // 只解析 require 目标的门禁对 id 漂移完全失明，所以这里直接断言 banner。
  const artifact = fs.readFileSync(artifactPath, 'utf-8')
  const registered = /__ModuleLoader__\.load\(\{\s*id:\s*(["'])([^"']+)\1/.exec(artifact)
  assert.ok(registered !== null, 'banner 必须是 __ModuleLoader__.load({ id, factory }) 形态')
  assert.equal(registered[2], pkg.name, '注册 id 必须严格等于 package.json 的 name')

  // host 半侧同样要真的能加载：产物语法坏了或导出丢了，这里先红。
  const host = await import(pathToFileURL(path.join(rootDir, 'lib', 'index.js')).href) as {
    apply?: unknown
    default?: { apply?: unknown }
  }
  const apply = typeof host.apply === 'function' ? host.apply : host.default?.apply
  assert.equal(typeof apply, 'function', 'host 半侧必须可加载并提供 apply（函数插件或对象插件形态）')
})

test('lib/client.js 内嵌的构建输入指纹与当前源码、配置和清单一致（不依赖 mtime）', () => {
  // mtime 门禁只看 src/client，且时间戳可以被 cp -p 伪造。banner 里的
  // src-hash 覆盖 src/client、tsdown.config.ts、tsconfig.json 与
  // package.json 相关字段，改任何一项而不重建都会在这里变红。
  const artifactPath = path.join(rootDir, 'lib', 'client.js')
  assert.ok(fs.existsSync(artifactPath), '缺少 lib/client.js 产物，请先 pnpm build')
  const head = fs.readFileSync(artifactPath, 'utf-8').slice(0, 512)
  const stamped = /src-hash:\s*([0-9a-f]{64})/.exec(head)
  assert.ok(stamped !== null, 'banner 必须带 src-hash 指纹')
  assert.equal(
    stamped[1],
    clientSrcHash(rootDir),
    'lib/client.js 与当前构建输入不一致（src/client、tsdown.config.ts、tsconfig.json 或 package.json 相关字段被改过）；先跑 pnpm build',
  )
})

test('lib/client.js 比 src/client 的最新源文件新（产物必须来自当前源码）', () => {
  // 为什么需要：lib/ 被 .gitignore 忽略、test 脚本也不含 build。若上一次构建早于最新源码，
  // 本文件上一条断言就在旧 bundle 上通过，门禁对新增的未声明依赖完全失明。
  const artifactPath = path.join(rootDir, 'lib', 'client.js')
  assert.ok(fs.existsSync(artifactPath), '缺少 lib/client.js 产物，请先 pnpm build')

  const srcDir = path.join(rootDir, 'src', 'client')
  let newest = { file: '', mtimeMs: -Infinity }
  for (const file of fs.readdirSync(srcDir)) {
    if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
    const { mtimeMs } = fs.statSync(path.join(srcDir, file))
    if (mtimeMs > newest.mtimeMs) newest = { file, mtimeMs }
  }

  const artifactMtime = fs.statSync(artifactPath).mtimeMs
  assert.ok(
    artifactMtime > newest.mtimeMs,
    `lib/client.js 早于 src/client/${newest.file}，产物已过期；先跑 pnpm build 再测试`,
  )
})

test('lib/index.js 比 src 下全部 TypeScript 源文件新（Host 半侧产物必须来自当前源码）', () => {
  // 为什么需要：上一条 mtime 门禁只覆盖 src/client 与 lib/client.js。
  // src/index.ts 是 Host 半侧入口，本文件对 lib/index.js 只检查「能加载且有 apply」，
  // 改了 Host 源码而不重建时旧产物照样通过，门禁对 Host 侧漂移完全失明。
  const artifactPath = path.join(rootDir, 'lib', 'index.js')
  assert.ok(fs.existsSync(artifactPath), '缺少 lib/index.js 产物，请先 pnpm build')

  const srcDir = path.join(rootDir, 'src')
  let newest = { file: '', mtimeMs: -Infinity }
  const stack = [srcDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { stack.push(full); continue }
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue
      const { mtimeMs } = fs.statSync(full)
      if (mtimeMs > newest.mtimeMs) newest = { file: path.relative(srcDir, full).replaceAll('\\', '/'), mtimeMs }
    }
  }

  const artifactMtime = fs.statSync(artifactPath).mtimeMs
  assert.ok(
    artifactMtime > newest.mtimeMs,
    `lib/index.js 早于 src/${newest.file}，Host 半侧产物已过期；先跑 pnpm build 再测试`,
  )
})

test('lib/index.js 内嵌的构建输入指纹与当前 Host 源码、配置和清单一致（不依赖 mtime）', () => {
  const artifactPath = path.join(rootDir, 'lib', 'index.js')
  assert.ok(fs.existsSync(artifactPath), '缺少 lib/index.js 产物，请先 pnpm build')
  const head = fs.readFileSync(artifactPath, 'utf-8').slice(0, 512)
  const stamped = /src-hash:\s*([0-9a-f]{64})/.exec(head)
  assert.ok(stamped !== null, 'Host banner 必须带 src-hash 指纹')
  assert.equal(
    stamped[1],
    hostSrcHash(rootDir),
    'Host 构建输入不一致（src/index.ts、tsconfig.json、tsdown.config.ts 或 package.json 相关字段被改过）；先跑 pnpm build',
  )
})

test('产物不带悬空 sourceMappingURL：发布白名单不含任何 .map', () => {
  const clientPath = path.join(rootDir, 'lib', 'client.js')
  assert.ok(fs.existsSync(clientPath), '缺少 lib/client.js 产物，请先 pnpm build')
  const client = fs.readFileSync(clientPath, 'utf-8')
  assert.equal(client.includes('sourceMappingURL'), false,
    'files 白名单不含 lib/client.js.map，client bundle 不得带 sourceMappingURL')

  const dangling: string[] = []
  const stack = [path.join(rootDir, 'lib', 'types')]
  while (stack.length > 0) {
    const dir = stack.pop()!
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith('.d.ts.map')) dangling.push(full)
    }
  }
  assert.deepEqual(dangling, [],
    'files 白名单不含 .d.ts.map，声明产物不得再生成它们（否则发布包里的引用悬空）')
})

test('发布白名单不打包 lib/types 下的 .js 中间产物，只保留 .d.ts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as { files: string[] }
  assert.ok(pkg.files.includes('lib/types/**/*.d.ts'), '类型声明必须发布')
  assert.equal(pkg.files.includes('lib/types/**/*.js'), false,
    'exports 没有任何入口指向 lib/types 下的 .js，打包它们只增加解包体积')
})

test('构建不再产出 lib/types 下的 .js 中间产物（emitDeclarationOnly）', () => {
  // 上一条只证明白名单「不打包」，证明不了构建「不再产出」：磁盘上仍留着一堆 .js，
  // 白名单与真实产物就会继续分叉。tsconfig.build.json 必须是 emitDeclarationOnly: true。
  const typesDir = path.join(rootDir, 'lib', 'types')
  const leftovers: string[] = []
  const stack = [typesDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith('.js')) leftovers.push(path.relative(rootDir, full).replaceAll('\\', '/'))
    }
  }
  assert.deepEqual(leftovers, [],
    `lib/types 下不应再有 .js 中间产物（tsconfig.build.json 应为 emitDeclarationOnly: true）；先跑 pnpm build：${leftovers.join(', ')}`)
})
