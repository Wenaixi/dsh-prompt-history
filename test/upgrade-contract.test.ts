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
 *
 * 2026-12-15 区间变更：engines.dsh 由 `>=0.2.2-rc.1 <=0.3.0-rc.3` 改为
 * `>=0.3.0-0 <=0.3.99`。弃 <0.3.0 支持；`-0` 下界放行 0.3.0 整条预发布线
 * （实测：裸 `>=0.3.0` 在 includePrerelease 下拒掉 0.3.0-rc.2，`>=0.3.0-0` 则放行）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')) as {
  engines: { dsh: string; node?: string }
  dsh: { client: { inject: string[] } }
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

/** 宿主闸门的同一组判定选项。 */
const HOST_OPTS = { includePrerelease: true }

test('U1 engines.dsh 放行整条 0.3 线（>=0.3.0-0 <=0.3.99），拒绝更低与更高版本', () => {
  const range = pkg.engines.dsh
  assert.equal(range, '>=0.3.0-0 <=0.3.99', '引擎区间必须与本文档基线同值')

  // 必过：0.3.0 整条预发布线 + 正式版 + 上界哨兵。
  for (const v of ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4', '0.3.0', '0.3.99']) {
    assert.equal(semver.satisfies(v, range, HOST_OPTS), true, `${v} 必须判为兼容`)
  }

  // 必拒：低于 0.3.0 的一切，以及高于 0.3.99 的版本。
  for (const v of ['0.2.3-alpha.4', '0.2.2-rc.5', '0.3.100', '0.4.0']) {
    assert.equal(semver.satisfies(v, range, HOST_OPTS), false, `${v} 必须判为不兼容`)
  }

  // 反例守卫：以下写法都曾用过或几乎用过，必须保持「对当前判定点给出错误答案」。
  // 它们证明 U1 的合同不是空话——每种错写法都要在真实版本点上露出破绽。
  for (const wrong of ['>=0.2.2-rc.1 <0.3.0-0', '>=0.2.2-rc.1 <=0.2.3-alpha.4']) {
    assert.equal(semver.satisfies('0.3.0-alpha.1', wrong, HOST_OPTS), false,
      `${wrong} 本应拒绝 0.3.0-alpha.1，这条守卫用于确认反例仍然有效`)
  }
  // 旧区间 `>=0.2.2-rc.1 <=0.3.0-rc.3`：会错误拒绝正式版 0.3.0 与上界哨兵 0.3.99。
  // 这正是把区间换到 `>=0.3.0-0 <=0.3.99` 的理由；改回去上面必过名单立刻变红。
  assert.equal(semver.satisfies('0.3.0', '>=0.2.2-rc.1 <=0.3.0-rc.3', HOST_OPTS), false,
    '<=0.3.0-rc.3 会错误拒绝 0.3.0 正式版，U1 的新区间必须放行它')
  // 裸下界 `>=0.3.0`（无 `-0`）：在 includePrerelease 下会拒掉当前发布的 rc.2。
  assert.equal(semver.satisfies('0.3.0-rc.2', '>=0.3.0 <=0.3.99', HOST_OPTS), false,
    '裸 >=0.3.0 会误拒 0.3.0-rc.2，下界必须带 -0')
})

test('U2 devDependencies 的 dsh 家族与 cordis/schemastery 同一代', () => {
  const dev = pkg.devDependencies
  // 所有 @deepseek-ai/dsh-* 必须同版本，混代会让类型与运行时契约错位。
  const dshPkgs = Object.entries(dev).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  assert.ok(dshPkgs.length > 0, '必须声明 dsh 家族 devDependencies')
  for (const [name, version] of dshPkgs) {
    assert.equal(version, '0.3.0-rc.4', `${name} 必须与宿主 0.3.0-rc.4 同代`)
  }
  assert.equal(dev['@deepseek-ai/cordis'], '4.2.1', 'cordis 必须是正式版 4.2.1')
  assert.equal(dev['@deepseek-ai/schemastery'], '~3.20.1', 'schemastery 必须是 3.20.1 线')
})

test('U3 cordis peer 与 devDependency 同代，React 声明对齐宿主模块表', () => {
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '^4.2.0',
    'cordis 4.1 删掉了字符串 ctx.root，peer 必须锁在 4.2 线')
  // schemastery 是宿主提供的运行期依赖（与 dsh-ctxlift/dsh-ponytail/dsh-superpower 同族声明一致）。
  // 只写在 devDependencies 里，tsdown 会把它当普通依赖把整份实现内联进 lib/index.js，
  // 运行期就出现插件与宿主两份 schemastery 实例；声明成 peer 后构建期自动外部化。
  assert.equal(pkg.peerDependencies['@deepseek-ai/schemastery'], '^3.20.0',
    'schemastery 必须声明为 peer，构建期才能外部化、运行期复用宿主实例')
  // 其余 dsh-* peer 下限抬到 0.3 线（`-0` 放行预发布线），上界由 engines 独占门禁。
  const dshPeers = Object.entries(pkg.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  for (const [name, range] of dshPeers) {
    assert.equal(range, '>=0.3.0-0', `${name} 的宿主代下界必须保持 >=0.3.0-0`)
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
      const clause = m[1]!
      const spec = m[2]!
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

test('U6 CLAUDE.md 的宿主基线记录与 package.json devDependencies 同源', (t) => {
  // 文档里的基线一旦过期，就会误导后续升级判断（本轮发现它仍停在 rc.2）。
  // CLAUDE.md 是本地项目记忆库：.gitignore 第 14 行忽略它，git ls-files 也证明它从未入库。
  // CI 干净检出里没有这个文件，必须显式跳过；直接 readFileSync 会 ENOENT，把单测步骤确定性判红。
  const docPath = path.join(rootDir, 'CLAUDE.md')
  if (!fs.existsSync(docPath)) {
    t.skip('CLAUDE.md 是本地记忆库，不在仓库内')
    return
  }
  const doc = fs.readFileSync(docPath, 'utf-8')
  assert.match(doc, /0\.3\.0-rc\.4/, '基线必须写当前宿主 0.3.0-rc.4')
  assert.match(doc, /cordis 4\.2\.1/, '基线必须写 cordis 4.2.1')
  assert.match(doc, /schemastery 3\.20\.1/, '基线必须写 schemastery 3.20.1')
  assert.doesNotMatch(doc, /cordis 4\.2\.0|schemastery 3\.20\.0/,
    '不得残留旧基线（4.2.0 / 3.20.0）')
})

test('U7 engines.node 与 Node 徽章同源，@types/node 与 CI 跟随声明下限', () => {
  // Node 下限对齐宿主 rc.4（deepseek-harness/package.json 的 engines.node）：
  // 声明放得太低时，本仓自己依赖的 --experimental-strip-types 等工具链在旧运行时上根本跑不起来。
  const nodeRange = pkg.engines.node
  assert.equal(nodeRange, '^24.22.3 || >=26.13.1', 'Node 下限必须对齐宿主 rc.4 的 engines.node')

  // 类型包必须覆盖声明下限的主版本，否则新运行时 API 在类型检查里不可见。
  assert.match(pkg.devDependencies['@types/node'] ?? '', /^\^24(\.|$)/,
    '@types/node 必须跟随 Node 24 线')

  // 徽章是用户可见承诺：URL 解码后必须与 engines.node 完全一致，不能停在旧值。
  for (const file of ['README.md', 'README.zh.md']) {
    const readme = fs.readFileSync(path.join(rootDir, file), 'utf-8')
    const match = readme.match(/badge\/node-([^)]*?)-5FA04E/)
    assert.ok(match, `${file} 必须有 Node 徽章`)
    assert.equal(decodeURIComponent(match[1]!), nodeRange,
      `${file} 的 Node 徽章必须与 engines.node 同源`)
  }

  // CI 与发布流水线必须落在声明区间内：setup-node 的版本比声明下限旧时，
  // 本地全绿、CI 却可能因为运行时不支持某个工具链而变红。
  // 只校验主版本 24 不够：24.0.0、24.1.0 都带 24 前缀，却低于下限 24.22.3。
  // 这里对每个 pin 跑与宿主同款的 semver 判定，工作流必须写具体版本而不是浮动的 24。
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
    const workflow = fs.readFileSync(path.join(rootDir, file), 'utf-8')
    const pins = [...workflow.matchAll(/node-version:\s*['"]?([^'"\s]+)['"]?/g)].map((m) => m[1]!)
    assert.ok(pins.length > 0, `${file} 必须有 setup-node 的 node-version`)
    for (const pin of pins) {
      assert.equal(semver.satisfies(pin, nodeRange, HOST_OPTS), true,
        `${file} 的 node-version: ${pin} 不满足 engines.node「${nodeRange}」`)
    }
  }
  // 反例守卫：字面 24 不是合法的 semver 版本，判定为不满足；
  // 24.0.0 虽合法但低于下限。两者都必须红，证明上一条断言不是空转。
  assert.equal(semver.satisfies('24', nodeRange, HOST_OPTS), false,
    '字面 24 必须被判为不满足，工作流要固定到区间下限 24.22.3')
  assert.equal(semver.satisfies('24.0.0', nodeRange, HOST_OPTS), false,
    '24.0.0 低于下限 24.22.3，必须被判为不满足')
})

test('U5 README 徽章如实显示新区间归约值 0.3.x 而不是哨兵号 0.3.99', async () => {
  // 徽章由 scripts/update-badges.mjs 从 engines.dsh 推导，是给用户看的承诺。
  // 新区间 `>=0.3.0-0 <=0.3.99` 放行整条 0.3 线（含正式版），上界 `<=0.3.99` 是
  // 人工哨兵（拒绝 0.3.100 与 0.4.0），徽章应显示 `0.3.x` 而非哨兵号本身。
  // 其余归约对照继续保留，用于证明徽章规则没有被压成同一个标签。
  const script = path.join(rootDir, 'scripts', 'update-badges.mjs')
  const { badgeText } = (await import(`file://${script}`)) as {
    badgeText: (range: string | undefined) => string | null
  }
  assert.equal(badgeText(pkg.engines.dsh), '0.3.x',
    '新区间放行整条 0.3 线，徽章必须显示 0.3.x 而不是哨兵 0.3.99')
  // 对照：旧精确上界仍原样显示，证明归约规则区分了「精确钉版」与「整线放行」。
  assert.equal(badgeText('>=0.2.2-rc.1 <=0.3.0-rc.3'), '0.3.0-rc.3',
    '旧精确上界原样显示 0.3.0-rc.3')
  assert.equal(badgeText('>=0.2.2-rc.1 <0.3.0'), '0.3.x',
    '宽松上界放行 0.3 线，对外显示整条 0.3 线')
  assert.equal(badgeText('>=0.2.2-rc.1 <0.3.0-0'), '0.2.x',
    '带 -0 的后缀在上界位置只支持上一系列，必须归约成 0.2.x')
  assert.equal(badgeText('>=0.2.2-rc.1 <=0.2.3-alpha.4'), '0.2.3-alpha.4',
    '闭区间上限必须原样显示')
  assert.equal(badgeText('>=0.2.2-rc.1'), '0.2.2-rc.1+', '无上限时如实写明下界')

  // 两个 README 的徽章必须已经按上式更新过，否则脚本与文档已经漂移。
  // shields.io 把 `-` 转义成 `--`，所以路径段是 `DSH-0.3.x`。
  for (const file of ['README.md', 'README.zh.md']) {
    const readme = fs.readFileSync(path.join(rootDir, file), 'utf-8')
    assert.ok(readme.includes('badge/DSH-0.3.x'), `${file} 的徽章必须显示 0.3.x`)
  }
})
