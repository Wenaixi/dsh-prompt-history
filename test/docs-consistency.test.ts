/**
 * 文档一致性门禁：README、CLAUDE.md、CHANGELOG 与历史计划文档都曾与实现漂移。
 *
 * 这里只钉两类东西：
 *   1. 事实性陈述（跨标签同步、相对时间示例）必须与源码一致；
 *   2. 结构（README 特性编号、CHANGELOG 段内标题）必须无重复。
 * 不钉措辞细节，改文案时不必跟着改测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  PromptHistoryEngine,
  type HistoryRecord,
  type StorageDriver,
} from '../src/client/history-engine.ts'
import { en } from '../src/client/locales.ts'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const read = (rel: string) => fs.readFileSync(path.join(rootDir, rel), 'utf-8')

/**
 * 取 CHANGELOG 的当前变更段：`[Unreleased]` 有正文时返回它，
 * 正式发版（条目迁入最新版本段、顶部只留空 `[Unreleased]`）后返回最新版本段。
 *
 * 当前段门禁不能硬编码段名：发版后 `[Unreleased]` 为空，只查它要么误报、
 * 要么逼发版者重复粘贴已发布条目。
 */
function currentChangelogSection(text: string): string {
  const sections = text.split(/^## /m).slice(1)
  const first = sections[0]
  if (first !== undefined && first.startsWith('[Unreleased]') && first.split('\n').slice(1).join('\n').trim() !== '') {
    return first
  }
  return sections.find((section) => /^\[\d+\.\d+\.\d+\]/.test(section)) ?? ''
}

test('D1 README 如实描述会话日志唯一真源与整环覆盖写；多实例全局视图聚合双方日志', () => {
  const enText = read('README.md')
  const zhText = read('README.zh.md')
  assert.equal(enText.includes('across sessions and tabs'), false,
    'README.md 不得宣称跨标签页实时同步（history-engine.ts 的读-改-写不是原子锁）')
  assert.equal(zhText.includes('跨窗口与跨会话无缝共享'), false,
    'README.zh.md 不得宣称跨窗口无缝共享（history-engine.ts 的读-改-写不是原子锁）')

  // 新模型：会话日志是唯一真源，工作区/全局视图从会话日志聚合派生；
  // 会话键仍是整环覆盖写，不能谎称跨标签页同步。
  assert.match(enText, /per-session key is a whole-ring overwrite/i,
    'README.md 必须写明会话键是整环覆盖写')
  assert.match(zhText, /会话键[^。]*整环覆盖/,
    'README.zh.md 必须写明会话键是整环覆盖写')
  assert.match(enText, /workspace[^.]*aggregat[^.]*session logs?/i,
    'README.md 必须写明工作区视图聚合成员会话日志')
  assert.match(zhText, /工作区[^。]*聚合[^。]*会话日志/,
    'README.zh.md 必须写明工作区视图聚合成员会话日志')

  // 语义断言：两个实例各写自己的会话日志，全局视图由 listSessions 聚合双方记录。
  const records = new Map<string, HistoryRecord[]>()
  const keyOf = (scope?: string): string => scope !== undefined && scope !== '' ? `session:${scope}` : 'global'
  const storage: StorageDriver = {
    load: (scope) => [...(records.get(keyOf(scope)) ?? [])],
    save: (next, scope) => {
      records.set(keyOf(scope), [...next])
      return true
    },
    listSessions: () => [...records.entries()]
      .filter(([key]) => key.startsWith('session:'))
      .map(([key, list]) => ({ sessionId: key.slice('session:'.length), records: [...list] })),
  }
  const config = {
    historyEnabled: true,
    globalHistory: true,
    maxHistoryItems: 10,
    doubleEsc: true,
    fuzzyMatch: true,
  }
  const first = new PromptHistoryEngine(config, storage)
  const second = new PromptHistoryEngine(config, storage)
  first.switchSession('sess-first')
  second.switchSession('sess-second')
  first.recordPrompt('from first', 1000)
  second.recordPrompt('from second', 2000)
  assert.deepEqual(
    second.getHistory().map((record) => record.text),
    ['from first', 'from second'],
    '全局视图聚合全部会话日志：后写实例不得让先写实例的记录消失',
  )
  assert.deepEqual(storage.load('sess-first').map((record) => record.text), ['from first'])
  assert.deepEqual(storage.load('sess-second').map((record) => record.text), ['from second'])
})

test('D2 README 与 CLAUDE.md 的相对时间示例使用本地化文案而非 5m/3h/2d', () => {
  const legacyExamples = ['5m / 3h / 2d', '5m, 3h, 2d', '5m、3h、2d']
  // CLAUDE.md 是本地记忆库，被 .gitignore 忽略、从不入库：CI 干净检出里
  // 不存在该文件，无条件 read 必然 ENOENT 把门禁判红。本地存在时仍然检查。
  const files = ['README.md', 'README.zh.md', 'CLAUDE.md']
    .filter((file) => fs.existsSync(path.join(rootDir, file)))
  for (const file of files) {
    const text = read(file)
    for (const legacy of legacyExamples) {
      assert.equal(text.includes(legacy), false,
        `${file} 仍含旧相对时间示例「${legacy}」；实际显示是「5分钟前 / 5 min ago」`)
    }
  }
})

test('D3 双语 README 的核心特性编号从 1 连续递增且无重复', () => {
  for (const file of ['README.md', 'README.zh.md']) {
    const numbers = [...read(file).matchAll(/^### (\d+)\./gm)].map((m) => Number(m[1]))
    assert.ok(numbers.length > 0, `${file} 必须包含编号特性小节`)
    assert.deepEqual(numbers, Array.from({ length: numbers.length }, (_, i) => i + 1),
      `${file} 的特性编号必须为 1..N 连续序列，实际为 ${numbers.join(',')}`)
  }
})

test('D4 CHANGELOG 顶部有 [Unreleased] 段，且每个版本段内 ### 标题唯一', () => {
  const text = read('CHANGELOG.md')
  assert.match(text, /^## \[Unreleased\]$/m, 'CHANGELOG 顶部必须保留 [Unreleased] 段')

  const sections = text.split(/^## /m).slice(1)
  for (const section of sections) {
    const title = section.split('\n', 1)[0]
    const headings = [...section.matchAll(/^### (.+)$/gm)].map((m) => m[1]?.trim() ?? '')
    const duplicates = headings.filter((h, i) => headings.indexOf(h) !== i)
    assert.deepEqual(duplicates, [], `[${title}] 段内 ### 标题重复：${duplicates.join(', ')}`)
  }
})

test('D5 历史计划文档标明是快照，过时字段与结论均已就地标注', () => {
  const text = read('docs/history-picker-plan.md')
  const head = text.split('\n').slice(0, 6).join('\n')
  assert.match(head, /历史方案快照/, '文首必须声明这是历史方案快照')

  const legacyPattern = /historyGesture|prefs-model\.ts|六个字段|不实现「有文本时双击 Esc 清空/
  for (const line of text.split('\n')) {
    if (!legacyPattern.test(line)) continue
    assert.match(line, /过时/, `引用了已删除字段/文件的行必须标注「过时」：${line}`)
  }
})

test('D6 双语 README 的 gzip 体积声明与当前构建实测一致（±5%）', (t) => {
  // 体积声明是用户可见的承诺，构建变化后极易过时。直接量真实产物，而不是再抄一个数字。
  const artifact = path.join(rootDir, 'lib', 'client.js')
  if (!fs.existsSync(artifact)) {
    t.skip('缺少 lib/client.js 产物，先 pnpm build')
    return
  }
  const actual = gzipSync(fs.readFileSync(artifact), { level: 9 }).length
  const claims: Array<[string, RegExp]> = [
    ['README.md', /approximately (\d+) KB gzipped/],
    ['README.zh.md', /约 (\d+) KB（gzip）/],
  ]
  for (const [file, pattern] of claims) {
    const match = read(file).match(pattern)
    assert.ok(match, `${file} 必须声明 gzip 体积`)
    const claimed = Number(match[1]) * 1024
    assert.ok(
      Math.abs(claimed - actual) / actual < 0.05,
      `${file} 声明 ${match[1]} KB，实测 ${actual} B，偏差超过 5%；请重新测量并同步两份 README 与 docs/compatibility.md`,
    )
  }

  // 权威区间记在被 git 跟踪的 docs/compatibility.md：CLAUDE.md 被 .gitignore
  // 忽略、CI 里根本不存在，只把区间写在那里等于这条检查在 CI 永远被跳过。
  const compat = read('docs/compatibility.md')
  const authoritative = compat.match(/权威区间：约 (\d+)-(\d+) KB/)
  assert.ok(authoritative, 'docs/compatibility.md 必须记录 gzip 体积的权威区间')
  const [lo, hi] = [Number(authoritative[1]) * 1024, Number(authoritative[2]) * 1024]
  assert.ok(actual >= lo && actual <= hi,
    `docs/compatibility.md 声明 ${authoritative[1]}-${authoritative[2]} KB，实测 ${actual} B，超出区间；请重新测量`)

  // CLAUDE.md 是本地记忆库，只作镜像：存在时必须与权威区间一致。
  const claudePath = path.join(rootDir, 'CLAUDE.md')
  if (fs.existsSync(claudePath)) {
    const text = fs.readFileSync(claudePath, 'utf-8')
    const match = text.match(/CJS Bundle gzip 约 (\d+)-(\d+) KB/)
    assert.ok(match, 'CLAUDE.md 必须用区间记录 gzip 体积（精确字节数会随构建漂移）')
    assert.deepEqual([Number(match[1]), Number(match[2])], [Number(authoritative[1]), Number(authoritative[2])],
      'CLAUDE.md 只是镜像，区间必须与 docs/compatibility.md 的权威区间一致')
  }
})

test('D7 双语 README 说明历史默认按会话键明文持久化，开启跨会话记忆才改用全局键', () => {
  // history-engine.ts 的 persistCurrent 在 globalHistory=false 时也按会话键落盘，
  // 不能说成「只有开启跨会话记忆才写 localStorage」。
  for (const file of ['README.md', 'README.zh.md']) {
    const text = read(file)
    assert.ok(text.includes('dsh-prompt-history.session:'), `${file} 必须说明默认的会话键持久化`)
    assert.ok(text.includes('dsh-prompt-history.global'), `${file} 必须说明跨会话记忆使用全局键`)
    assert.ok(/plaintext|明文/.test(text), `${file} 必须说明 localStorage 里存的是明文`)
  }
  // 措辞守卫：配置表里的 globalHistory 行不得写成「开启后…持久化」，
  // 那会把默认就按会话键落盘暗示成只有开启才落盘。中文括号例外：
  // 正确措辞会在括号里补充「默认仍按会话键持久化」。
  const zh = read('README.zh.md')
  assert.equal(/开启后[^（\n]*持久化/.test(zh), false,
    'README.zh.md 不得用「开启后…持久化」暗示默认不落盘；应说明开启后只改用共享全局键')
})

test('D8 双语 README 不宣称右键粘贴在回退路径也保留图片附件', () => {
  // 回退路径是 navigator.clipboard.readText()，只拿得到文本；图片与 chip
  // 只有原生 execCommand('paste') 成功时才保留（InputHistory.tsx 的 pasteInto）。
  const en = read('README.md')
  const zh = read('README.zh.md')
  assert.equal(en.includes('preserving image attachments'), false,
    'README.md 不得宣称右键粘贴与 Ctrl+V 一样保留图片附件')
  assert.equal(zh.includes('图片附件与引用 chip 行为完全统一'), false,
    'README.zh.md 不得宣称右键粘贴的图片附件与 chip 行为完全统一')
})

test('D9 双语 README 的目录树覆盖 src/client 的全部文件', () => {
  const files = fs.readdirSync(path.join(rootDir, 'src', 'client')).filter((f) => /\.tsx?$/.test(f))
  for (const file of ['README.md', 'README.zh.md']) {
    const text = read(file)
    for (const f of files) {
      // 目录树每行缩进四空格，用缩进前缀避免把正文里的文件名当成树条目。
      assert.ok(text.includes(`    ${f}`), `${file} 的目录树缺少 src/client/${f}`)
    }
  }
})

test('D10 门禁文档与 CI 一致：都包含覆盖 test/ 的类型检查', () => {
  // CI 在 typecheck 之后还跑 pnpm typecheck:test（tsconfig.test.json 覆盖 src 与 test）；
  // 文档只列四道门禁会让贡献者本地全绿后仍被 CI 拦下。
  assert.ok(read('.github/workflows/ci.yml').includes('pnpm typecheck:test'), 'CI 必须执行 typecheck:test')
  for (const file of ['README.md', 'README.zh.md', 'CONTRIBUTING.md']) {
    assert.ok(read(file).includes('typecheck:test'), `${file} 的门禁清单必须包含 typecheck:test`)
  }
})

test('D11 双语 README 不宣称建议菜单打开时只让位方向键', () => {
  // InputHistory.tsx 在菜单打开时直接 return，Ctrl+R、Esc、Home/End 一样不会被处理。
  const en = read('README.md')
  const zh = read('README.zh.md')
  assert.equal(en.includes('yields arrow key controls'), false,
    'README.md 不得只说让位方向键；宿主菜单打开时插件让出全部按键处理')
  assert.equal(zh.includes('交还方向键控制权'), false,
    'README.zh.md 不得只说交还方向键；宿主菜单打开时插件让出全部按键处理')
})

test('D12 compatibility 文档描述 sessionOf 还原为恢复原始描述符而非写回读到的函数', () => {
  // input-triggers.ts 刻意恢复补丁前的自有属性描述符：有则 defineProperty 原样还原，
  // 无则 delete，避免热重载层层累积并强引用已卸载的 Context。
  const text = read('docs/compatibility.md')
  assert.equal(text.includes('`service.sessionOf = resolve`'), false,
    'compatibility.md 不得再写「service.sessionOf = resolve（还原宿主方法）」')
  assert.ok(text.includes('自有属性描述符'), 'compatibility.md 必须说明恢复的是原始自有属性描述符')
})

test('D13 双语 README 不再承诺宿主快照零丢条目；回退条件限定为 order 未投影或为空', () => {
  // InputHistory.tsx 只在 order 映射结果为空时才读 legacy.nodes；order 非空时
  // 它直接返回 order 的映射结果，并不会合并 legacy.nodes。README 原先承诺
  // 「事件窗口裁剪时自动回退、零丢条目、零截断」，与实现不符。
  const en = read('README.md')
  const zh = read('README.zh.md')
  assert.equal(en.includes('zero truncation'), false,
    'README.md 不得再承诺零截断：order 非空时并不合并 legacy.nodes')
  assert.equal(en.includes('zero dropped prompts'), false,
    'README.md 不得再承诺零丢条目')
  assert.equal(zh.includes('0 有损截断'), false,
    'README.zh.md 不得再承诺零截断：order 非空时并不合并 legacy.nodes')
  assert.equal(zh.includes('0 丢条目'), false,
    'README.zh.md 不得再承诺零丢条目')
  for (const [file, text] of [['README.md', en], ['README.zh.md', zh]] as const) {
    assert.ok(text.includes('legacy.nodes'), `${file} 必须写明回退源是 legacy.nodes`)
    assert.ok(text.includes('order'), `${file} 必须写明回退条件是 order 未投影或为空`)
  }
})

test('D14 英文 README 配置表的设置名与 locales.ts 的 en 文案逐行同源', () => {
  // 同一张设置在 README 与设置卡上用两个名字，用户按 README 找不到开关。
  // 逐行对照字典，而不是只钉其中一行。
  const titleKeyOf: Record<string, keyof typeof en> = {
    copyMode: 'settings.row.copy',
    historyEnabled: 'settings.row.history',
    doubleEsc: 'settings.row.doubleEsc',
    maxHistoryItems: 'settings.row.maxHistory',
    relativeTime: 'settings.row.relativeTime',
    fuzzyMatch: 'settings.row.fuzzy',
    historyScope: 'settings.row.scope',
    rightClickPaste: 'settings.row.paste',
    ignoreLeadingSpace: 'settings.row.ignoreSpace',
  }
  const rows = read('README.md').split('\n')
    .filter((line) => /^\|\s*[^|]+\|\s*`[A-Za-z]+`\s*\|/.test(line))
  const seen = new Set<string>()
  for (const row of rows) {
    const cells = row.split('|').map((cell) => cell.trim())
    const name = cells[1]
    const key = cells[2]?.replaceAll('`', '')
    if (name === undefined || key === undefined) continue
    const titleKey = titleKeyOf[key]
    if (titleKey === undefined) continue
    assert.equal(name, en[titleKey],
      `README.md 的 ${key} 行必须使用设置卡名称「${en[titleKey]}」`)
    seen.add(key)
  }
  assert.deepEqual([...seen].sort(), Object.keys(titleKeyOf).sort(),
    '配置表必须覆盖全部 9 个设置项')
  assert.equal(read('README.md').includes('Cross-session history'), false,
    'README.md 不得把设置项称为 Cross-session history（界面叫 Cross-session memory）')
})

test('D15 三份门禁文档都把 build 排在单元测试之前', () => {
  // client-manifest 断言 lib/client.js、lib/index.js 比 src 新；先测后建会让它在
  // 干净检出上必然失败，release.yml 也明确 build 必须在测试之前。
  for (const file of ['README.md', 'README.zh.md', 'CONTRIBUTING.md']) {
    const text = read(file)
    const build = text.indexOf('pnpm build')
    const tests = text.indexOf('--test test/*.test.ts')
    assert.ok(build >= 0, `${file} 的门禁清单必须包含 pnpm build`)
    assert.ok(tests >= 0, `${file} 的门禁清单必须包含单元测试命令`)
    assert.ok(build < tests, `${file} 必须先 build 再跑单元测试（产物新鲜度断言要求）`)
  }
})

test('D16 三份门禁文档都覆盖 CI 的徽章门禁与主题令牌门禁', () => {
  // ci.yml 在单测与打包清单之后还跑徽章检查与主题令牌对照；文档漏项会让
  // 贡献者本地全绿却被 CI 拦下。
  const ci = read('.github/workflows/ci.yml')
  assert.ok(ci.includes('update-badges.mjs --check'), 'CI 必须执行徽章门禁')
  assert.ok(ci.includes('verify:tokens'), 'CI 必须执行主题令牌门禁')
  for (const file of ['README.md', 'README.zh.md', 'CONTRIBUTING.md']) {
    const text = read(file)
    assert.ok(text.includes('update-badges.mjs --check'), `${file} 的门禁清单缺徽章检查`)
    assert.ok(text.includes('verify:tokens'), `${file} 的门禁清单缺主题令牌检查`)
  }
})

test('D17 historyEnabled 在两份 README 里被如实说明为历史总开关', () => {
  // history-engine.ts 的 onKeyDown 与 recordPrompt 都在最前面判 historyEnabled：
  // 关闭后 Ctrl+R、双击 Esc、Ctrl+P/N 全部失效，也不再记录新提示词。
  for (const file of ['README.md', 'README.zh.md']) {
    const row = read(file).split('\n').find((line) =>
      line.startsWith('|') && line.includes('`historyEnabled`'))
    assert.ok(row !== undefined, `${file} 的配置表必须有 historyEnabled 行`)
    for (const token of ['Ctrl+P/N', 'Ctrl+R', 'Esc']) {
      assert.ok(row!.includes(token), `${file} 的 historyEnabled 行必须写明它也管 ${token}`)
    }
  }
})

test('D18 中文相对时间示例与界面实际输出一致（5分钟前，无空格）', () => {
  // locales.ts 的模板「分钟前」没有前导空格，history-model.ts 直接拼接数字，
  // 实际输出是 5分钟前；英文模板自带空格，保持 5 min ago。
  const files = ['README.md', 'README.zh.md', 'src/client/locales.ts']
  for (const file of files) {
    assert.equal(read(file).includes('5 分钟前'), false,
      `${file} 仍写「5 分钟前」；中文实际输出没有空格，是「5分钟前」`)
  }
  const unreleased = read('CHANGELOG.md').split(/^## /m)[1] ?? ''
  assert.equal(unreleased.includes('5 分钟前'), false,
    'CHANGELOG 当前段仍写「5 分钟前」；历史版本段不动，当前段要与界面一致')
  // CLAUDE.md 是本地记忆库，CI 里不存在；本地存在时同样检查。
  const claudePath = path.join(rootDir, 'CLAUDE.md')
  if (fs.existsSync(claudePath)) {
    const claude = fs.readFileSync(claudePath, 'utf-8')
    assert.equal(claude.includes('5 分钟前'), false, 'CLAUDE.md 的相对时间说明仍带空格')
  }
})

test('D20 CLAUDE.md 的客户端拓扑与门禁序列跟当前代码同步（本地文件存在时）', (t) => {
  // CLAUDE.md 是本地记忆库（.gitignore 忽略、从不入库）：CI 里不存在，显式跳过。
  const claudePath = path.join(rootDir, 'CLAUDE.md')
  if (!fs.existsSync(claudePath)) {
    t.skip('CLAUDE.md 是本地记忆库，不在仓库内')
    return
  }
  const text = fs.readFileSync(claudePath, 'utf-8')
  const files = fs.readdirSync(path.join(rootDir, 'src', 'client')).filter((f) => /\.tsx?$/.test(f))
  for (const file of files) {
    assert.ok(text.includes(`\`${file}\``), `CLAUDE.md 的客户端拓扑表缺 src/client/${file}`)
  }
  for (const gate of ['typecheck:test', 'verify:tokens', 'update-badges.mjs --check']) {
    assert.ok(text.includes(gate), `CLAUDE.md 的门禁序列缺 ${gate}`)
  }
})

test('D21 CHANGELOG 链接表覆盖每个版本段，且 compare 基点就是下一个更旧的版本', () => {
  // v2.8.7 的链接曾写成 compare/v2.7.1...v2.8.7：v2.8.0-v2.8.6 七个 tag 都存在，
  // 点开却是跨七个版本的 diff，且中间版本的标题不可点。判据不看 tag 是否存在
  // （CI 浅检出没有历史 tag），只看链接表自身：每个版本的基点必须是它下面
  // 紧挨着的那一段版本。
  const text = read('CHANGELOG.md')
  const sections = [...text.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]!)
  assert.ok(sections.length > 0, 'CHANGELOG 必须有版本段')

  const links = new Map<string, string | null>()
  for (const m of text.matchAll(/^\[(\d+\.\d+\.\d+)\]: (\S+)$/gm)) {
    const compare = m[2]!.match(/compare\/v(\d+\.\d+\.\d+)\.\.\.v(\d+\.\d+\.\d+)$/)
    links.set(m[1]!, compare ? compare[1]! : null)
  }

  for (const [index, version] of sections.entries()) {
    assert.ok(links.has(version), `CHANGELOG 链接表缺 [${version}]`)
    const base = links.get(version)
    const older = sections[index + 1]
    if (base === null) {
      // 最早的版本允许指向 releases/tag；其余版本必须用 compare。
      assert.equal(older, undefined, `[${version}] 必须用 compare 链接指向 v${older}`)
      continue
    }
    assert.ok(older !== undefined, `[${version}] 用 compare 却没有更旧的版本段`)
    assert.equal(base, older, `[${version}] 的 compare 基点必须是 v${older}，实际是 v${base}`)
  }
})

test('D22 双语 README 澄清 npm 包名带 scope，无 scope 的同名包是上游旧版', () => {
  // npm 上无 scope 的 dsh-prompt-history 仍是上游 1.13.4（repository 指向
  // Xiaofei-fei/dsh-prompt-history），本仓实际发布的是 @wenaixi/dsh-prompt-history。
  // README 标题与旧包同名，安装者照标题输入就会装错包，所以必须就地澄清。
  for (const file of ['README.md', 'README.zh.md']) {
    const text = read(file)
    const warnLine = text.split('\n').find((line) => line.includes('1.13.4'))
    assert.ok(warnLine !== undefined, `${file} 必须提示无 scope 的 dsh-prompt-history 是上游旧版 1.13.4`)
    assert.ok(warnLine!.includes('@wenaixi/dsh-prompt-history'),
      `${file} 的澄清必须给出正确的带 scope 包名`)
    assert.match(warnLine!, /不要安装|must not be installed|do not install/i,
      `${file} 的澄清必须明确说不要安装旧包`)
    // 安装示例不得出现无 scope 的包名（`add dsh-prompt-history`）。
    assert.doesNotMatch(text, /add\s+dsh-prompt-history/,
      `${file} 的安装示例不得使用无 scope 的 dsh-prompt-history`)
  }
})

test('D23 CHANGELOG 最近一次 engines.node 说明与 package.json 同源', () => {
  // engines.node 是安装门禁：区间收窄后，只读 CHANGELOG 的用户必须能查到变化，
  // 否则在 Node 22 或 25 上被拦下却找不到任何说明。
  const pkg = JSON.parse(read('package.json')) as { engines: { node: string } }
  const note = read('CHANGELOG.md').split(/^## /m).slice(1)
    .find((section) => /^\[\d+\.\d+\.\d+\]/.test(section) && section.includes('engines.node')) ?? ''
  assert.ok(note.includes(pkg.engines.node),
    `最近一次 engines.node 记录必须写出与 package.json 完全一致的区间字符串「${pkg.engines.node}」`)
})

test('D24 英文 README 引用的 Esc 提示与字典 en 文案一致', () => {
  // 引文必须能在 locales.ts 里找到；旧引文「Press Esc again to clear input」
  // 已不存在，读者按它搜索不到界面上真正显示的提示。
  const readme = read('README.md')
  assert.ok(readme.includes(`"${en['esc.again']}"`),
    `README.md 必须引用字典原文「${en['esc.again']}」`)
  assert.equal(readme.includes('Press Esc again to clear input'), false,
    'README.md 不得引用不存在的旧提示文案')
})

test('D25 双击 Esc 的 README 说明写明「有历史才打开列表」的前置条件', () => {
  // history-engine.ts 的空草稿分支是 `else if (this.history.length > 0)`：
  // 没有历史时连按 Esc 什么都不会发生。
  const enLine = read('README.md').split('\n').find((line) => line.includes('Double-Escape trigger'))
  assert.ok(enLine?.includes('only when there is history'),
    'README.md 必须写明有历史才打开列表')
  const zhLine = read('README.zh.md').split('\n').find((line) => line.includes('双击 Esc 唤起'))
  assert.ok(zhLine?.includes('需已有历史'),
    'README.zh.md 必须写明有历史才打开列表')
})

test('D27 README、CHANGELOG 当前段与源码都不把回声护栏指纹说成不可逆摘要', () => {
  // echoDigest 是同步双路 FNV-1a 加长度，不抗字典攻击：短提示词可被离线枚举还原。
  // 隐私承诺不能高于实现。只查 [Unreleased] 段，不碰已发布历史。
  const unreleased = currentChangelogSection(read('CHANGELOG.md'))
  const srcFiles = fs.readdirSync(path.join(rootDir, 'src'), { recursive: true })
    .map(String)
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => path.join('src', file))
  const carriers: Array<[string, string]> = [
    ['README.md', read('README.md')],
    ['README.zh.md', read('README.zh.md')],
    ['CHANGELOG.md [Unreleased]', unreleased],
    ...srcFiles.map((file): [string, string] => [file, read(file)]),
  ]
  for (const [file, text] of carriers) {
    assert.equal(text.includes('irreversible digest'), false,
      `${file} 仍把 FNV-1a 指纹说成不可逆摘要`)
    assert.equal(text.includes('不可逆摘要'), false,
      `${file} 仍把 FNV-1a 指纹说成不可逆摘要`)
  }
})

test('D28 CHANGELOG 记录 package.json 的 ./cordis.patch.yml 公共子路径导出', () => {
  // exports 是用户可见 API：新增子路径却不进 CHANGELOG，只读发布说明的用户就会错过。
  // 不绑定 [Unreleased] 段：发版时条目会迁到版本段，绑定段名会让门禁在发版后必红。
  const pkg = JSON.parse(read('package.json')) as { exports: Record<string, unknown> }
  assert.ok('./cordis.patch.yml' in pkg.exports, 'package.json 必须导出 ./cordis.patch.yml')
  assert.ok(read('CHANGELOG.md').includes('`./cordis.patch.yml`'),
    'CHANGELOG 必须记录 ./cordis.patch.yml 子路径导出')
})

test('D26 pack.json 是门禁临时产物：.gitignore 忽略它，三份门禁文档注明用后删除', () => {
  const ignored = read('.gitignore').split(/\r?\n/).map((line) => line.trim())
  assert.ok(ignored.includes('pack.json'), '.gitignore 必须忽略 pack.json')
  for (const file of ['README.md', 'README.zh.md', 'CONTRIBUTING.md']) {
    const lines = read(file).split('\n')
    const at = lines.findIndex((line) => line.includes('verify-pack-manifest.mjs pack.json'))
    assert.ok(at >= 0, `${file} 必须包含清单门禁命令`)
    assert.match(lines[at]!, /删除|delete/i,
      `${file} 的清单门禁命令后必须注明用后删除 pack.json`)
  }
})
