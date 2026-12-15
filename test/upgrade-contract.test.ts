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

test('U1 engines.dsh 精确放行到 0.3.0-rc.2，并在 0.3.0 正式版之前停住', () => {
  const semver = loadSemver()
  const range = pkg.engines.dsh
  assert.equal(range, '>=0.2.2-rc.1 <=0.3.0-rc.2', '引擎区间必须与本文档基线同值')

  // 当前宿主实际版本必须通过，否则装上去就被跳过。
  for (const v of ['0.2.2-rc.1', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1']) {
    assert.equal(semver.satisfies(v, range, HOST_OPTS), true, `${v} 必须判为兼容`)
  }
  // 最高支持版本：当前宿主就是它，必须通过。
  assert.equal(semver.satisfies('0.3.0-rc.2', range, HOST_OPTS), true, '0.3.0-rc.2 必须判为兼容')

  // 「精确的最高支持版本」：rc.2 之后的一切都必须在这里停住。
  // 0.3.0 正式版是本条门禁的关键判别点——宽松上界（如 <0.4.0）会放行它和整条 0.3 后续线，
  // 而本插件只在 rc.2 上验证过；假想的 rc.3 同样不能自动通过。
  for (const v of ['0.3.0-rc.3', '0.3.0', '0.3.1-alpha.1', '0.4.0-alpha.1']) {
    assert.equal(semver.satisfies(v, range, HOST_OPTS), false, `${v} 必须判为不兼容`)
  }

  // 反例守卫：以下写法都曾用过或几乎用过，必须保持「对当前判定点给出错误答案」。
  // 它们证明 U1 的合同不是空话——每种错写法都要在真实版本点上露出破绽。
  for (const wrong of ['>=0.2.2-rc.1 <0.3.0-0', '>=0.2.2-rc.1 <=0.2.3-alpha.4']) {
    assert.equal(semver.satisfies('0.3.0-alpha.1', wrong, HOST_OPTS), false,
      `${wrong} 本应拒绝 0.3.0-alpha.1，这条守卫用于确认反例仍然有效`)
  }
  // 旧的宽松上界 `<0.3.0`：在 includePrerelease 下放行 0.3.0 的整条预发布线，
  // 连假想的 rc.3 也一并接受；精确上界必须在 rc.2 之后停住。
  assert.equal(semver.satisfies('0.3.0-rc.3', '>=0.2.2-rc.1 <0.3.0', HOST_OPTS), true,
    '<0.3.0 会错误接受 0.3.0-rc.3，U1 的精确上界必须把它拒掉')
  // 下一轮很可能出现的宽松改法 `<0.4.0`：会把 0.3.0 正式版与 0.3.1 预发布线一起放行。
  assert.equal(semver.satisfies('0.3.1-alpha.1', '>=0.2.2-rc.1 <0.4.0', HOST_OPTS), true,
    '<0.4.0 会错误接受 0.3.1-alpha.1，U1 的精确上界必须把它拒掉')
  // 裸版本号（无比较符）会被当成等值区间，连 alpha.1 都拒掉。
  assert.equal(semver.satisfies('0.3.0-alpha.1', '>=0.2.2-rc.1 0.3.0-rc.2', HOST_OPTS), false,
    '无比较符的裸版本号不能用作上界，它会连 alpha 线一起拒掉')
})

test('U2 devDependencies 的 dsh 家族与 cordis/schemastery 同一代', () => {
  const dev = pkg.devDependencies
  // 所有 @deepseek-ai/dsh-* 必须同版本，混代会让类型与运行时契约错位。
  const dshPkgs = Object.entries(dev).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  assert.ok(dshPkgs.length > 0, '必须声明 dsh 家族 devDependencies')
  for (const [name, version] of dshPkgs) {
    assert.equal(version, '0.3.0-rc.2', `${name} 必须与宿主 0.3.0-rc.2 同代`)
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

test('U5 README 徽章如实显示精确上界 0.3.0-rc.2 而不是 0.2.x', async () => {
  // 徽章由 scripts/update-badges.mjs 从 engines.dsh 推导，是给用户看的承诺。
  // 上界有三种写法，语义各不相同，归约规则必须能区分，不能压成同一个标签：
  //   `<0.3.0-0`  → 只支持上一系列，`0.2.x`
  //   `<0.3.0`    → 放行整条预发布线（含 rc.3），`0.3.x`
  //   `<=0.3.0-rc.2` → 精确停在 rc.2，如实显示 `0.3.0-rc.2`
  const script = path.join(rootDir, 'scripts', 'update-badges.mjs')
  const { badgeText } = (await import(`file://${script}`)) as {
    badgeText: (range: string | undefined) => string | null
  }
  assert.equal(badgeText(pkg.engines.dsh), '0.3.0-rc.2',
    '精确上界必须原样显示：我们拒绝 0.3.0 正式版，就不能对外承诺整条 0.3 线')
  // 对照：宽松写法若被改回来，徽章会退回 0.3.x——标签与真实判定不一致，U1 会同时变红。
  assert.equal(badgeText('>=0.2.2-rc.1 <0.3.0'), '0.3.x',
    '宽松上界放行 rc.2，对外显示整条 0.3 线')
  assert.equal(badgeText('>=0.2.2-rc.1 <0.3.0-0'), '0.2.x',
    '带 -0 的后缀只支持上一系列，必须归约成 0.2.x')
  assert.equal(badgeText('>=0.2.2-rc.1 <=0.2.3-alpha.4'), '0.2.3-alpha.4',
    '闭区间上限必须原样显示')
  assert.equal(badgeText('>=0.2.2-rc.1'), '0.2.2-rc.1+', '无上限时如实写明下界')

  // 两个 README 的徽章必须已经按上式更新过，否则脚本与文档已经漂移。
  // shields.io 把 `-` 转义成 `--`，所以路径段是 `DSH-0.3.0--rc.2`。
  for (const file of ['README.md', 'README.zh.md']) {
    const readme = fs.readFileSync(path.join(rootDir, file), 'utf-8')
    assert.ok(readme.includes('badge/DSH-0.3.0--rc.2'), `${file} 的徽章必须显示精确上界 0.3.0-rc.2`)
  }
})
