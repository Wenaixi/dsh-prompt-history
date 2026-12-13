/**
 * 宿主版本基线与 client 模块表的升级门禁。
 *
 * 为什么需要这条测试：这两类漂移都不会报错，只会让插件「静默消失」。
 *   1. engines.dsh 上界写错（如 `<0.3.0-0`）：宿主升到 0.3.0-alpha.1 后整包被判不兼容，
 *      加载器直接跳过全部功能，界面一片空白但日志里没有崩溃。
 *   2. client inject 少声明一个包：宿主只为本插件声明过的包建立浏览器 require 映射，
 *      client factory 加载期拿不到模块，配置面板与输入历史静默缺失。
 *
 * 判定算法与宿主一致：dsh-app-boot 用 semver.satisfies(v, range, { includePrerelease: true })。
 * 用默认参数（不带 includePrerelease）会得出大量假阴性，所以这里显式传同一组选项。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
/** 能从任意包路径解析 semver 的 require；它是 pnpm 传递依赖，不一定在顶层。 */
const req = createRequire(path.join(rootDir, 'package.json'))
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as {
  engines: { dsh: string }
  dsh: { client: { inject: string[] } }
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

/** 宿主闸门的同一组判定选项。 */
const HOST_OPTS = { includePrerelease: true }

/** 从 pnpm 的 .pnpm 目录里找到已经安装的 semver。 */
function loadSemver(): { satisfies: (v: string, r: string, o?: object) => boolean } {
  const storeDir = path.join(rootDir, 'node_modules', '.pnpm')
  const hit = fs.readdirSync(storeDir).find((name) => /^semver@\d/.test(name))
  assert.ok(hit !== undefined, '未能找到已安装的 semver，先跑 pnpm install')
  return req(path.join(storeDir, hit, 'node_modules', 'semver')) as never
}

test('U1 engines.dsh 放行 0.3.0 预发布线，并在 0.3.0 正式版前停住', () => {
  const semver = loadSemver()
  const range = pkg.engines.dsh
  assert.equal(range, '>=0.2.2-rc.1 <0.3.0', '引擎区间必须与本文档基线同值')

  // 当前宿主实际版本必须通过，否则装上去就被跳过。
  for (const v of ['0.3.0-alpha.1', '0.2.3-alpha.4', '0.2.2-rc.1']) {
    assert.equal(semver.satisfies(v, range, HOST_OPTS), true, `${v} 必须判为兼容`)
  }
  // 0.3.0 的后续预发布也要放行，否则宿主每发一个 alpha 都要改一次插件。
  assert.equal(semver.satisfies('0.3.0-rc.1', range, HOST_OPTS), true, '0.3.0-rc.1 必须判为兼容')

  // 「精确的最高支持版本」：0.3.0 正式版及之后都不支持，必须在这里停住。
  for (const v of ['0.3.0', '0.3.1', '1.0.0']) {
    assert.equal(semver.satisfies(v, range, HOST_OPTS), false, `${v} 必须判为不兼容`)
  }

  // 反例守卫：曾用过的两种写法都会把 0.3.0-alpha.1 判为不兼容，必须保持不成立。
  for (const wrong of ['>=0.2.2-rc.1 <0.3.0-0', '>=0.2.2-rc.1 <=0.2.3-alpha.4']) {
    assert.equal(semver.satisfies('0.3.0-alpha.1', wrong, HOST_OPTS), false,
      `${wrong} 本应拒绝 0.3.0-alpha.1，这条守卫用于确认反例仍然有效`)
  }
})

test('U2 devDependencies 的 dsh 家族与 cordis/schemastery 同一代', () => {
  const dev = pkg.devDependencies
  // 所有 @deepseek-ai/dsh-* 必须同版本，混代会让类型与运行时契约错位。
  const dshPkgs = Object.entries(dev).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  assert.ok(dshPkgs.length > 0, '必须声明 dsh 家族 devDependencies')
  for (const [name, version] of dshPkgs) {
    assert.equal(version, '0.3.0-rc.1', `${name} 必须与宿主 0.3.0-rc.1 同代`)
  }
  assert.equal(dev['@deepseek-ai/cordis'], '4.2.0', 'cordis 必须是正式版 4.2.0')
  assert.equal(dev['@deepseek-ai/schemastery'], '~3.20.0', 'schemastery 必须是 3.20.0 线')
})

test('U3 cordis peer 与 devDependency 同代，React 声明对齐宿主模块表', () => {
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '^4.2.0',
    'cordis 4.1 删掉了字符串 ctx.root，peer 必须锁在 4.2 线')
  // 其余 dsh-* peer 保留宿主代下界，不要跟着 devDependency 一起改（peer 是「宿主提供」的语义）。
  const dshPeers = Object.entries(pkg.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  for (const [name, range] of dshPeers) {
    assert.equal(range, '>=0.2.2-rc.1', `${name} 的宿主代下界必须保持 >=0.2.2-rc.1`)
  }
  // 浏览器模块表的 React 由宿主的 @deepseek-ai/dsh-client-ui-react 行供给，rc.1 定在 ^19.3.1。
  // 插件自带的 React 副本不会进页面，它只服务类型检查与单测；写成 18 线会让类型与运行时错代。
  const reactPkgs = ['react', 'react-dom']
  for (const name of reactPkgs) {
    assert.equal(pkg.peerDependencies[name], '^19.3.1', `${name} peer 必须跟随宿主模块表的 React 19 线`)
    assert.equal(pkg.devDependencies[name], '^19.3.1', `${name} devDependency 必须跟随宿主模块表的 React 19 线`)
  }
  for (const name of ['@types/react', '@types/react-dom']) {
    assert.equal(pkg.devDependencies[name], '~19.3', `${name} 必须按 React 19 类型编译`)
  }
})

test('U4 client inject 覆盖全部构建期外部依赖', () => {
  // 宿主只为本插件 inject 声明过的包建立浏览器 require 映射；漏一个就是模块表收窄。
  const declared = new Set(pkg.dsh.client.inject)
  const srcDir = path.join(rootDir, 'src', 'client')
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
  const specifiers = new Set<string>()
  for (const file of files) {
    const text = fs.readFileSync(path.join(srcDir, file), 'utf-8')
    // 只认值导入：`import type` / `import type {}` 在编译期被完全擦除，不会变成 require()，
    // 因此不在宿主的浏览器模块表里，也就不需要 inject 声明（cordis 与 slots 的用法正是这种）。
    for (const m of text.matchAll(/import\s+(?!type\b)([\s\S]*?)\s+from\s+'([^']+)'/g)) {
      const clause = m[1]
      const spec = m[2]
      if (!spec.startsWith('@deepseek-ai/')) continue
      if (clause.trim() === '') continue // `import {} from` 是纯类型合并
      specifiers.add(spec)
    }
  }
  assert.ok(specifiers.size > 0, 'client 源码必须引用宿主提供的包')

  // 服务名（ctx.slots / ctx.locale / ctx.configForms / ctx.inputTriggers）不是包名，走类型合并，
  // 这里只校验真正会变成 require() 的包说明符。
  const missing = [...specifiers]
    .filter((spec) => !spec.includes('/client') && !spec.endsWith('/client')) // 子路径入口由包本身承载
    .filter((spec) => !declared.has(spec))
  assert.deepEqual(missing, [], `以下包被 client 源码引用但未在 dsh.client.inject 声明：${missing.join(', ')}`)
})

test('U5 README 徽章对当前区间显示「放行 0.3 预发布线」而不是 0.2.x', async () => {
  // 徽章由 scripts/update-badges.mjs 从 engines.dsh 推导，是给用户看的承诺。
  // `<0.3.0-0` 与 `<0.3.0` 只差两个字符，语义却相反：前者拒绝 0.3.0-alpha.1。
  // 因此归约规则必须能区分，不能把两者都压成 `0.2.x`。
  const script = path.join(rootDir, 'scripts', 'update-badges.mjs')
  const { badgeText } = (await import(`file://${script}`)) as {
    badgeText: (range: string | undefined) => string | null
  }
  assert.equal(badgeText(pkg.engines.dsh), '0.3.x',
    '当前区间放行 0.3.0 的预发布线，徽章归约成 0.3.x，与其余四个仓库同一口径')
  assert.equal(badgeText('>=0.2.2-rc.1 <0.3.0-0'), '0.2.x',
    '带 -0 的后缀只支持上一系列，必须归约成 0.2.x')
  assert.equal(badgeText('>=0.2.2-rc.1 <=0.2.3-alpha.4'), '0.2.3-alpha.4',
    '闭区间上限必须原样显示')
  assert.equal(badgeText('>=0.2.2-rc.1'), '0.2.2-rc.1+', '无上限时如实写明下界')

  // 两个 README 的徽章必须已经按上式更新过，否则脚本与文档已经漂移。
  for (const file of ['README.md', 'README.zh.md']) {
    const readme = fs.readFileSync(path.join(rootDir, file), 'utf-8')
    assert.ok(readme.includes('badge/DSH-0.3.x'), `${file} 的徽章必须显示 0.3.x`)
  }
})
