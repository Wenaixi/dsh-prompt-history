/**
 * 双语字典一致性门禁：en 的键集合由 zh 约束，漏一条就静默回落到 key。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { zh, en, fillTemplate } from '../src/client/locales.ts'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

test('zh 与 en 的键集合完全一致', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})

/**
 * 剥掉源码里的行注释与块注释。
 *
 * 字符串字面量里的 `//`（如 URL）与引号内的 `/*` 不是注释，所以按字符逐个
 * 走一个小状态机，而不是正则一把梭。模板字面量整体视为字符串保留。
 */
function stripComments(source: string): string {
  type Mode = 'code' | 'line' | 'block' | 'single' | 'double' | 'template'
  let mode: Mode = 'code'
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (mode === 'code') {
      if (ch === '/' && next === '/') { mode = 'line'; i += 2; continue }
      if (ch === '/' && next === '*') { mode = 'block'; i += 2; continue }
      if (ch === "'") mode = 'single'
      else if (ch === '"') mode = 'double'
      else if (ch === '`') mode = 'template'
      out += ch
      i += 1
      continue
    }
    if (mode === 'line') {
      if (ch === '\n') { mode = 'code'; out += ch }
      i += 1
      continue
    }
    if (mode === 'block') {
      if (ch === '*' && next === '/') { mode = 'code'; i += 2; continue }
      i += 1
      continue
    }
    // 字符串/模板字面量：原样保留，处理转义与结束引号。
    out += ch
    if (ch === '\\') { out += source[i + 1] ?? ''; i += 2; continue }
    if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"') || (mode === 'template' && ch === '`')) {
      mode = 'code'
    }
    i += 1
  }
  return out
}

/**
 * 键在代码里是否有消费者。
 *
 * 先剥注释再找引号字面量：只写在注释里的键不算消费者（这正是旧门禁的漏洞）。
 * 不限定必须是 `T('key')` 的直接调用，因为有一批键是数据表里的字面量
 * （如 `label: 'copyMode.off'`），随后由 `t(option.label)`、`translate(unitKey)`
 * 动态翻译；把它们排除掉会让合法键全部误报。
 */
function hasConsumer(source: string, key: string): boolean {
  const code = stripComments(source)
  return [`'${key}'`, `"${key}"`, `\`${key}\``].some((literal) => code.includes(literal))
}

test('键门禁的匹配器：注释里的键不算消费者，代码里的字面量算', () => {
  assert.equal(hasConsumer("// T('fake.key')\n", 'fake.key'), false, '行注释里的键必须判红')
  assert.equal(hasConsumer("/* t(\"fake.key\") */\n", 'fake.key'), false, '块注释里的键必须判红')
  assert.equal(hasConsumer("const url = 'https://example.com' // T('fake.key')\n", 'fake.key'), false,
    '字符串里的 // 不是注释，但注释里的键同样不算')
  assert.equal(hasConsumer("T('fake.key')\n", 'fake.key'), true, '直接调用是消费者')
  assert.equal(hasConsumer("const label = 'fake.key'\n", 'fake.key'), true, '数据表里的字面量是消费者')
})

test('每个字典键在 src 里都有调用点（没有消费者的旧键必须删除）', () => {
  // 没有调用点的键不会被界面显示，只会误导翻译者与维护者，还会让
  // en 的键集合约束白白变宽。字典是唯一允许出现键定义的地方。
  const localesFile = path.join(rootDir, 'src', 'client', 'locales.ts')
  const sources: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.tsx?$/.test(entry.name) && path.resolve(full) !== path.resolve(localesFile)) {
        sources.push(fs.readFileSync(full, 'utf8'))
      }
    }
  }
  walk(path.join(rootDir, 'src'))
  for (const key of Object.keys(zh)) {
    assert.ok(
      sources.some((source) => hasConsumer(source, key)),
      `字典键 ${key} 在 src 里没有任何调用点：删掉它，或在用到它的地方补上引用`,
    )
  }
})

test('粘贴被拒的反馈在两种语言里都有文案', () => {
  // 两种拒绝语义必须分开：pasteDenied = 剪贴板读不到；
  // insertDenied = 读到了但宿主拒绝插入（草稿在异步读取期间被改动）。
  for (const key of ['pill.pasteDenied', 'pill.insertDenied']) {
    assert.ok(key in zh, `中文缺 ${key}`)
    assert.ok(key in en, `英文缺 ${key}`)
  }
})

test('预设自定义提示的分隔符随语言本地化：中文全角冒号，英文半角冒号', () => {
  // 分隔符不能硬编码在组件里：英文界面曾因此出现中文全角冒号。
  assert.match(zh['settings.preset.customHint'], /：/, '中文模板必须用全角冒号')
  assert.equal(zh['settings.preset.customHint'].includes(': '), false, '中文模板不得混入英文冒号')
  assert.match(en['settings.preset.customHint'], /: /, '英文模板必须用半角冒号加空格')
  assert.equal(en['settings.preset.customHint'].includes('：'), false, '英文模板不得出现全角冒号')

  assert.equal(
    fillTemplate(zh['settings.preset.customHint'], { label: zh['settings.preset.custom'], hint: '说明' }),
    '自定义：说明',
  )
  assert.equal(
    fillTemplate(en['settings.preset.customHint'], { label: en['settings.preset.custom'], hint: 'details' }),
    'Custom: details',
  )
  // 漏传的占位符原样保留，便于发现调用错误。
  assert.equal(fillTemplate('{label}: {hint}', { label: 'L' }), 'L: {hint}')
})

test('引用失败与粘贴失败的提示各自独立：文案不得互相复用', () => {
  // 粘贴失败 = 位置失效；引用失败 = 引用插入被拒。复用会让用户排查错方向。
  for (const [name, dict] of [['zh', zh], ['en', en]] as const) {
    assert.ok('pill.quoteDenied' in dict, `${name} 缺 pill.quoteDenied`)
    assert.notEqual(dict['pill.quoteDenied'], dict['pill.insertDenied'],
      `${name} 的引用失败与粘贴失败必须是两条不同文案`)
  }
})

test('双击 Esc 的说明写明历史列表只在有历史时打开', () => {
  // history-engine.ts 的空草稿分支是 `else if (this.history.length > 0)`：
  // 没有历史时连按 Esc 什么都不会发生，说明里不写前置条件会被当成快捷键坏了。
  assert.match(zh['settings.row.doubleEsc.hint'], /已有历史/, '中文说明必须写明有历史才打开')
  assert.match(en['settings.row.doubleEsc.hint'], /only when there is history/,
    '英文说明必须写明有历史才打开')
})

test('historyEnabled 的说明写明它是总开关，涵盖 Ctrl+P/N 与 Ctrl+R', () => {
  // history-engine.ts 的 onKeyDown 与 recordPrompt 都在最前面判 historyEnabled：
  // 说明只提 ↑/↓ 会让用户以为关掉它只影响方向键。
  for (const [name, dict] of [['zh', zh], ['en', en]] as const) {
    const hint = dict['settings.row.history.hint']
    assert.match(hint, /Ctrl\+R/, `${name} 的 historyEnabled 说明必须提到 Ctrl+R`)
    assert.match(hint, /Ctrl\+P\/N/, `${name} 的 historyEnabled 说明必须提到 Ctrl+P/N`)
  }
})

test('英文元信息与设置标题遵循句首大写（sentence case）', () => {
  const meta = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'locale', 'en.json'), 'utf-8'),
  ) as { meta: { title: string } }
  assert.equal(meta.meta.title, 'Terminal-style prompt history',
    '插件元信息标题用句首大写，不是 Title Case')
  assert.equal(en['settings.row.ignoreSpace'], 'Ignore leading space',
    '设置标题与相邻行风格一致：只大写句首')
})

/** 提取文案里的插值占位符（如 {n}），排序后便于直接比较。 */
const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{[A-Za-z0-9_]+\}/g)].map((m) => m[0]).sort()

test('每个词条都是非空字符串，且 zh/en 的占位符集合一致', () => {
  // 只比键集合会漏掉三类静默失效：空串（界面显示空白）、中文词典里残留
  // 英文值、两语言占位符不一致（格式化时 {n} 原样漏给用户）。
  for (const key of Object.keys(zh)) {
    const z: string = zh[key as keyof typeof zh]
    const e: string = en[key as keyof typeof en]
    assert.equal(typeof z, 'string', `zh.${key} 必须是字符串`)
    assert.equal(typeof e, 'string', `en.${key} 必须是字符串`)
    assert.notEqual(z.trim(), '', `zh.${key} 不得为空`)
    assert.notEqual(e.trim(), '', `en.${key} 不得为空`)
    assert.deepEqual(placeholders(z), placeholders(e), `${key} 的占位符在两语言间必须一致`)
  }
})

test('zh 与 en 的文案不得相同（白名单除外）', () => {
  // 实测当前没有任何同值词条。将来若出现合法的同值文案（品牌名、通用缩写等），
  // 把它加进白名单并写明理由，而不是放宽整条断言。
  const sameValueAllowed = new Set<string>([])
  const identical = Object.keys(zh).filter(
    (key) => zh[key as keyof typeof zh] === en[key as keyof typeof en],
  )
  assert.deepEqual(
    identical.filter((key) => !sameValueAllowed.has(key)),
    [],
    '中文词典里混入了英文值（或反之）',
  )
})
