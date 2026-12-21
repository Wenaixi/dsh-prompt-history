import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PREFS, MAX_HISTORY_MAX, MAX_HISTORY_MIN, normalizePrefs, parseLegacyPrefs,
  planLegacyMigration, prefsOps, draftDiffOps, prefsEqual, historyLimitChoices,
  analyzeConfigHealth, extractValidConfig, generateHealingOps, safeParseAndExtract,
  userOverrideUnsetOps, normalizeMaxHistoryItems, presetMatches, presetDiffOps,
  bindHostForm, getPrefs, subscribePrefs, subscribePrefsNow,
  type PluginPrefs,
} from '../src/client/prefs.ts'

/**
 * 模块级 currentPrefs 是单例：任何用例发布过非默认值后都必须复位。
 *
 * 否则后续读默认值的用例会踩到前一条用例留下的脏值，测试结果取决于
 * 用例顺序（新增用例时尤其容易踩）。绑定一份默认快照即完成复位。
 */
afterEach(() => {
  bindHostForm({
    getSnapshot: () => ({ status: 'ready', value: { ...DEFAULT_PREFS } }),
    subscribe: () => () => {},
  } as never)()
})

test('uses defaults for an empty legacy value', () => {
  assert.deepEqual(parseLegacyPrefs(undefined), DEFAULT_PREFS)
})

test('默认上下键历史按同一工作区共享，globalHistory 镜像保持关闭', () => {
  assert.equal(DEFAULT_PREFS.historyScope, 'workspace')
  assert.equal(DEFAULT_PREFS.globalHistory, false)
  assert.equal(normalizePrefs({}).historyScope, 'workspace')
  assert.equal(normalizePrefs({}).globalHistory, false)
  assert.equal(normalizePrefs({ globalHistory: 'yes' }).globalHistory, false)
  assert.equal(normalizePrefs({ globalHistory: 'yes' }).historyScope, 'workspace')
  assert.equal(parseLegacyPrefs('{broken').globalHistory, false)
  assert.equal(parseLegacyPrefs(JSON.stringify({ rightClickPaste: false })).globalHistory, false)
})

test('historyScope 三态与旧 globalHistory 兼容迁移', () => {
  assert.equal(normalizePrefs({ historyScope: 'session' }).historyScope, 'session')
  assert.equal(normalizePrefs({ historyScope: 'workspace' }).historyScope, 'workspace')
  assert.equal(normalizePrefs({ historyScope: 'global' }).globalHistory, true)
  assert.equal(normalizePrefs({ historyScope: 'bogus' }).historyScope, 'workspace')
  // 旧版显式开过全局：即便新字段缺失或仍是组合默认 workspace，也迁移为 global。
  assert.equal(normalizePrefs({ globalHistory: true }).historyScope, 'global')
  assert.equal(normalizePrefs({ historyScope: 'workspace', globalHistory: true }).historyScope, 'global')
  // 用户在设置卡切到 session 后旧镜像即使残留 true，也以显式新值为准。
  assert.equal(normalizePrefs({ historyScope: 'session', globalHistory: true }).historyScope, 'session')
  assert.equal(normalizePrefs({ historyScope: 'session', globalHistory: true }).globalHistory, false)
})

test('migrates valid fields independently and maps copyOnSelect', () => {
  assert.deepEqual(parseLegacyPrefs(JSON.stringify({
    copyOnSelect: true,
    rightClickPaste: false,
    globalHistory: true,
  })), {
    copyMode: 'auto',
    rightClickPaste: false,
    historyEnabled: true,
    doubleEsc: true,
    maxHistoryItems: 100,
    relativeTime: true,
    fuzzyMatch: true,
    historyScope: 'global',
    globalHistory: true,
    ignoreLeadingSpace: false,
  } satisfies PluginPrefs)
})

test('prefers an explicit valid copy mode over the legacy flag', () => {
  assert.equal(parseLegacyPrefs(JSON.stringify({ copyMode: 'toolbar', copyOnSelect: true })).copyMode, 'toolbar')
})

test('normalizes the boolean prefs field by field', () => {
  assert.equal(normalizePrefs({ doubleEsc: false }).doubleEsc, false)
  assert.equal(normalizePrefs({ relativeTime: false }).relativeTime, false)
  assert.equal(normalizePrefs({ fuzzyMatch: false }).fuzzyMatch, false)
  assert.equal(normalizePrefs({ doubleEsc: 'yes' }).doubleEsc, true)
  assert.equal(normalizePrefs({ historyEnabled: 1 }).historyEnabled, true)
})

test('maxHistoryItems 只接受合法整数，非法值回退默认而不是夹取', () => {
  assert.equal(MAX_HISTORY_MIN, 10)
  assert.equal(MAX_HISTORY_MAX, 1000)
  assert.equal(normalizePrefs({ maxHistoryItems: 200 }).maxHistoryItems, 200)
  // 越界不再夹到边界：宿主会拒绝边界以外的写入，显示夹取后的值只是自欺。
  assert.equal(normalizePrefs({ maxHistoryItems: 5 }).maxHistoryItems, DEFAULT_PREFS.maxHistoryItems)
  assert.equal(normalizePrefs({ maxHistoryItems: 999999 }).maxHistoryItems, DEFAULT_PREFS.maxHistoryItems)
  // 字符串数字与小数同样会被宿主拒绝，不能悄悄「修好」。
  assert.equal(normalizePrefs({ maxHistoryItems: '500' }).maxHistoryItems, DEFAULT_PREFS.maxHistoryItems)
  assert.equal(normalizePrefs({ maxHistoryItems: '5' }).maxHistoryItems, DEFAULT_PREFS.maxHistoryItems)
  assert.equal(normalizePrefs({ maxHistoryItems: 'abc' }).maxHistoryItems, DEFAULT_PREFS.maxHistoryItems)
  assert.equal(normalizePrefs({ maxHistoryItems: 12.9 }).maxHistoryItems, DEFAULT_PREFS.maxHistoryItems)
  assert.equal(parseLegacyPrefs(JSON.stringify({ maxHistoryItems: 500 })).maxHistoryItems, 500)
})

test('maxHistoryItems 三处结论一致：normalize / extract / analyze 同一口径', () => {
  // 表驱动锁定：任一处漂移（比如 extract 又偷偷夹取、analyze 又放行小数）即变红。
  const cases: Array<{ input: unknown; valid: boolean }> = [
    { input: '500', valid: false },
    { input: 12.9, valid: false },
    { input: 9, valid: false },
    { input: 1001, valid: false },
    { input: 500, valid: true },
  ]
  for (const { input, valid } of cases) {
    const check = normalizeMaxHistoryItems(input)
    assert.equal(check.valid, valid, `normalizeMaxHistoryItems(${String(input)})`)
    assert.equal(normalizePrefs({ maxHistoryItems: input }).maxHistoryItems, check.value)
    assert.equal(extractValidConfig({ maxHistoryItems: input }).prefs.maxHistoryItems, check.value)
    const health = analyzeConfigHealth({ ...DEFAULT_PREFS, maxHistoryItems: input })
    assert.equal(health.invalidKeys.includes('maxHistoryItems'), !valid, `analyzeConfigHealth(${String(input)})`)
  }
})

test('keeps the off copy mode instead of normalizing it away', () => {
  assert.equal(parseLegacyPrefs(JSON.stringify({ copyMode: 'off' })).copyMode, 'off')
  assert.equal(normalizePrefs({ copyMode: 'off' }).copyMode, 'off')
})

test('falls back safely for malformed JSON and invalid values', () => {
  assert.deepEqual(parseLegacyPrefs('{'), DEFAULT_PREFS)
  assert.deepEqual(parseLegacyPrefs(JSON.stringify({ copyMode: 'nonsense', rightClickPaste: 1 })), DEFAULT_PREFS)
})

test('normalizes a host value field by field without inheriting copyOnSelect', () => {
  assert.deepEqual(normalizePrefs({ copyOnSelect: true }), {
    copyMode: 'toolbar',
    rightClickPaste: true,
    historyEnabled: true,
    doubleEsc: true,
    maxHistoryItems: 100,
    relativeTime: true,
    fuzzyMatch: true,
    historyScope: 'workspace',
    globalHistory: false,
    ignoreLeadingSpace: false,
  } satisfies PluginPrefs)
})

test('normalizes non-object host values to the defaults', () => {
  assert.deepEqual(normalizePrefs(undefined), DEFAULT_PREFS)
  assert.deepEqual(normalizePrefs(null), DEFAULT_PREFS)
  assert.deepEqual(normalizePrefs('toolbar'), DEFAULT_PREFS)
})

test('writes every field as one set operation in a fixed order', () => {
  assert.deepEqual(prefsOps({
    copyMode: 'off', rightClickPaste: false, historyEnabled: false, doubleEsc: false,
    maxHistoryItems: 50, relativeTime: false, fuzzyMatch: false, historyScope: 'global', globalHistory: true,
    ignoreLeadingSpace: false,
  }), [
    { op: 'set', path: ['copyMode'], value: 'off' },
    { op: 'set', path: ['rightClickPaste'], value: false },
    { op: 'set', path: ['historyEnabled'], value: false },
    { op: 'set', path: ['doubleEsc'], value: false },
    { op: 'set', path: ['maxHistoryItems'], value: 50 },
    { op: 'set', path: ['relativeTime'], value: false },
    { op: 'set', path: ['fuzzyMatch'], value: false },
    { op: 'set', path: ['historyScope'], value: 'global' },
    { op: 'set', path: ['globalHistory'], value: true },
    { op: 'set', path: ['ignoreLeadingSpace'], value: false },
  ])
})

test('plans one-time migration only while the host has no user layer', () => {
  const raw = JSON.stringify({ copyOnSelect: true })
  assert.deepEqual(planLegacyMigration(undefined, raw), [
    { op: 'set', path: ['copyMode'], value: 'auto' },
    { op: 'set', path: ['rightClickPaste'], value: true },
    { op: 'set', path: ['historyEnabled'], value: true },
    { op: 'set', path: ['doubleEsc'], value: true },
    { op: 'set', path: ['maxHistoryItems'], value: 100 },
    { op: 'set', path: ['relativeTime'], value: true },
    { op: 'set', path: ['fuzzyMatch'], value: true },
    { op: 'set', path: ['historyScope'], value: 'workspace' },
    { op: 'set', path: ['globalHistory'], value: false },
    { op: 'set', path: ['ignoreLeadingSpace'], value: false },
  ])
  // 已有用户层说明用户或迁移已写过，旧的 localStorage 不得再覆盖。
  assert.equal(planLegacyMigration({ globalHistory: false }, raw), undefined)
  assert.equal(planLegacyMigration(undefined, null), undefined)
})

test('treats an empty user layer as never written', () => {
  // 宿主对没有用户覆盖的命名空间返回空对象，不是 undefined；空对象同样是「未写过」。
  const raw = JSON.stringify({ globalHistory: true })
  assert.deepEqual(planLegacyMigration({}, raw), [
    { op: 'set', path: ['copyMode'], value: 'toolbar' },
    { op: 'set', path: ['rightClickPaste'], value: true },
    { op: 'set', path: ['historyEnabled'], value: true },
    { op: 'set', path: ['doubleEsc'], value: true },
    { op: 'set', path: ['maxHistoryItems'], value: 100 },
    { op: 'set', path: ['relativeTime'], value: true },
    { op: 'set', path: ['fuzzyMatch'], value: true },
    { op: 'set', path: ['historyScope'], value: 'global' },
    { op: 'set', path: ['globalHistory'], value: true },
    { op: 'set', path: ['ignoreLeadingSpace'], value: false },
  ])
})

test('does not migrate when any field is user-overridden', () => {
  const raw = JSON.stringify({ globalHistory: true })
  assert.equal(planLegacyMigration({ copyMode: 'toolbar' }, raw), undefined)
})

test('refuses to migrate unparsable or non-object legacy payloads', () => {
  assert.equal(planLegacyMigration(undefined, '{'), undefined)
  assert.equal(planLegacyMigration(undefined, JSON.stringify('toolbar')), undefined)
  assert.equal(planLegacyMigration(undefined, JSON.stringify([])), undefined)
})

test('writes only the changed fields between draft and current', () => {
  const current: PluginPrefs = {
    copyMode: 'toolbar', rightClickPaste: true, historyEnabled: true, doubleEsc: true,
    maxHistoryItems: 100, relativeTime: true, fuzzyMatch: true, historyScope: 'workspace', globalHistory: false,
    ignoreLeadingSpace: false,
  }
  const draft: PluginPrefs = { ...current, copyMode: 'auto', historyEnabled: false }
  assert.deepEqual(draftDiffOps(draft, current), [
    { op: 'set', path: ['copyMode'], value: 'auto' },
    { op: 'set', path: ['historyEnabled'], value: false },
  ])
})

test('draftDiffOps returns nothing when the draft equals the current value', () => {
  const current: PluginPrefs = {
    copyMode: 'off', rightClickPaste: false, historyEnabled: false, doubleEsc: false,
    maxHistoryItems: 50, relativeTime: false, fuzzyMatch: false, historyScope: 'global', globalHistory: true,
    ignoreLeadingSpace: false,
  }
  assert.deepEqual(draftDiffOps(current, current), [])
})

test('prefsEqual compares every field', () => {
  const a: PluginPrefs = {
    copyMode: 'toolbar', rightClickPaste: true, historyEnabled: true, doubleEsc: true,
    maxHistoryItems: 100, relativeTime: true, fuzzyMatch: true, historyScope: 'workspace', globalHistory: false,
    ignoreLeadingSpace: false,
  }
  assert.equal(prefsEqual(a, { ...a }), true)
  assert.equal(prefsEqual(a, { ...a, globalHistory: true }), false)
  assert.equal(prefsEqual(a, { ...a, historyScope: 'session' }), false)
})

test('预设匹配与差量只覆盖体验字段：不覆盖或抹掉 historyScope', () => {
  const preset: PluginPrefs = { ...DEFAULT_PREFS, copyMode: 'off' }
  const user: PluginPrefs = { ...preset, historyScope: 'global', globalHistory: true }
  assert.equal(presetMatches(user, preset), true, '命中预设不因历史范围不同而失效')
  assert.deepEqual(presetDiffOps(preset, user), [], '体验字段相同时预设不发任何覆盖范围的写入')
  const changed: PluginPrefs = { ...preset, historyScope: 'session', globalHistory: false, relativeTime: false }
  assert.deepEqual(presetDiffOps(preset, changed), [{ op: 'set', path: ['relativeTime'], value: true }])
})

test('analyzeConfigHealth reports healthy for a complete valid config', () => {
  const health = analyzeConfigHealth({
    copyMode: 'toolbar',
    rightClickPaste: true,
    historyEnabled: true,
    doubleEsc: true,
    maxHistoryItems: 100,
    relativeTime: true,
    fuzzyMatch: true,
    historyScope: 'workspace',
    globalHistory: false,
    ignoreLeadingSpace: false,
  })
  assert.equal(health.status, 'healthy')
  assert.equal(health.isComplete, true)
  assert.equal(health.missingKeys.length, 0)
  assert.equal(health.unknownKeys.length, 0)
  assert.equal(health.invalidKeys.length, 0)
})

test('analyzeConfigHealth detects missing keys and marks degraded', () => {
  const health = analyzeConfigHealth({
    copyMode: 'toolbar',
    rightClickPaste: true,
    // 缺少其余 7 个字段
  })
  assert.equal(health.status, 'degraded')
  assert.equal(health.isComplete, false)
  assert.equal(health.missingKeys.includes('ignoreLeadingSpace'), true)
  assert.equal(health.missingKeys.includes('maxHistoryItems'), true)
})

test('analyzeConfigHealth detects dirty obsolete keys from userLayer and marks corrupted', () => {
  const raw = {
    ...DEFAULT_PREFS,
    tocVisible: true,
    historyGesture: 'swipe',
  }
  const health = analyzeConfigHealth(raw, { tocVisible: true })
  assert.equal(health.status, 'corrupted')
  assert.equal(health.unknownKeys.includes('tocVisible'), true)
  assert.equal(health.unknownKeys.includes('historyGesture'), true)
})

test('extractValidConfig salvages valid fields while healing corrupted or missing fields', () => {
  const corrupted = {
    copyMode: 'auto',
    rightClickPaste: false,
    historyEnabled: 'yes-please', // 类型错误，应被修复为默认值 true
    maxHistoryItems: '500', // 字符串数字会被宿主拒绝：按统一口径回退默认值
    // 缺少 doubleEsc, relativeTime, fuzzyMatch, globalHistory, ignoreLeadingSpace
    obsoleteGhostKey: 12345, // 脏键，应被自动过滤不进入 prefs
  }

  const result = extractValidConfig(corrupted)
  assert.equal(result.prefs.copyMode, 'auto')
  assert.equal(result.prefs.rightClickPaste, false)
  assert.equal(result.prefs.historyEnabled, true) // 默认值回退
  assert.equal(result.prefs.maxHistoryItems, DEFAULT_PREFS.maxHistoryItems) // 不再静默夹取
  assert.equal(result.prefs.doubleEsc, true) // 默认值补齐
  assert.equal(result.prefs.ignoreLeadingSpace, false) // 默认值补齐
  assert.equal('obsoleteGhostKey' in result.prefs, false) // 脏键被安全清洗
  assert.equal(result.salvagedCount >= 2, true)
  assert.equal(result.repairs.length > 0, true)
})

test('extractValidConfig migrates legacy copyOnSelect when copyMode is missing', () => {
  const result = extractValidConfig({ copyOnSelect: true })
  assert.equal(result.prefs.copyMode, 'auto')
})

test('generateHealingOps 只产出 10 条 set，不产出 unset', () => {
  const cleanPrefs: PluginPrefs = { ...DEFAULT_PREFS, copyMode: 'auto' }
  const ops = generateHealingOps(cleanPrefs)

  // 宿主投影过的 user 层只含 schema 字段；对非 schema 键发 unset 会被
  // 宿主以 not volatile 拒绝，整批自愈反而失败。
  assert.equal(ops.length, 10)
  assert.equal(ops.every(op => op.op === 'set'), true)
  const copyModeOp = ops.find(op => op.path[0] === 'copyMode')
  assert.equal(copyModeOp?.op === 'set' ? copyModeOp.value : undefined, 'auto')
})

test('userOverrideUnsetOps 只 unset user 层真实存在的标准字段', () => {
  // 值等于默认值也算显式覆盖：按「存在性」而不是「差异」生成。
  assert.deepEqual(userOverrideUnsetOps({ maxHistoryItems: 100, copyMode: 'toolbar', tocVisible: true }), [
    { op: 'unset', path: ['copyMode'] },
    { op: 'unset', path: ['maxHistoryItems'] },
  ])
  assert.deepEqual(userOverrideUnsetOps({}), [])
  assert.deepEqual(userOverrideUnsetOps(undefined), [])
})

test('safeParseAndExtract handles invalid JSON gracefully', () => {
  const res = safeParseAndExtract('{ bad json :::')
  assert.equal(res.success, false)
  assert.deepEqual(res.result.prefs, DEFAULT_PREFS)
  assert.equal(res.health.status, 'corrupted')
})

test('safeParseAndExtract extracts and diagnoses valid JSON', () => {
  const json = JSON.stringify({ copyMode: 'off', rightClickPaste: false })
  const res = safeParseAndExtract(json)
  assert.equal(res.success, true)
  assert.equal(res.result.prefs.copyMode, 'off')
  assert.equal(res.result.prefs.rightClickPaste, false)
  assert.equal(res.health.status, 'degraded') // 缺少其它字段
})

test('subscribePrefsNow 订阅后立即用当前值回调一次，取消后不再回调', () => {
  // 先发布一个非默认值，模拟「首次发布落在引擎构造与 effect 订阅之间」。
  const unsubscribeHost = bindHostForm({
    getSnapshot: () => ({ status: 'ready', value: { ...DEFAULT_PREFS, maxHistoryItems: 500 } }),
    subscribe: () => () => {},
  } as never)

  const seen: number[] = []
  const off = subscribePrefsNow(() => { seen.push(getPrefs().maxHistoryItems) })
  assert.deepEqual(seen, [500], '订阅完成后必须立刻同步一次最新值，而不是等下一次发布')

  // 后到的发布仍由订阅接住。
  const publish = bindHostForm({
    getSnapshot: () => ({ status: 'ready', value: { ...DEFAULT_PREFS, maxHistoryItems: 200 } }),
    subscribe: () => () => {},
  } as never)
  assert.deepEqual(seen, [500, 200])

  off()
  publish()
  assert.deepEqual(seen, [500, 200], '取消订阅后不得再回调')
  unsubscribeHost()
})

test('bindHostForm 在快照非 ready 时不发布默认值、不改变当前偏好', () => {
  let snapshot: {
    status: 'loading' | 'ready' | 'unavailable'
    value: Record<string, unknown> | undefined
  } = {
    status: 'ready',
    value: { ...DEFAULT_PREFS, globalHistory: true, maxHistoryItems: 500 },
  }
  const listeners = new Set<() => void>()
  const form = {
    getSnapshot: () => snapshot,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }

  const unsubscribe = bindHostForm(form as never)
  assert.equal(getPrefs().globalHistory, true, 'ready 快照必须发布')
  assert.equal(getPrefs().maxHistoryItems, 500)

  let published = 0
  const off = subscribePrefs(() => { published += 1 })

  for (const status of ['loading', 'unavailable'] as const) {
    snapshot = { status, value: undefined }
    for (const fn of [...listeners]) fn()
    assert.equal(published, 0, `${status} 快照不得触发发布`)
    assert.equal(getPrefs().globalHistory, true, '必须保留上一次已知值')
    assert.equal(getPrefs().maxHistoryItems, 500)
  }

  off()
  unsubscribe()
})

test('模块级偏好不跨用例泄漏：上一条用例发布的非默认值已被复位', () => {
  // 上一条用例把 currentPrefs 发布成 {globalHistory:true,maxHistoryItems:500}。
  // 没有 afterEach 复位时这里读到脏值，本断言就是可失败检验。
  assert.deepEqual(getPrefs(), DEFAULT_PREFS)
})

test('historyLimitChoices：非档位的当前值补成自定义项并按数值排序', () => {
  const presets = [50, 100, 200, 500, 1000]
  // schema 允许 10-1000 任意值：手工写的 30 / 123 必须在档位里出现，
  // 否则设置卡的单选组按严格相等判定会一个都不选中。
  assert.deepEqual(historyLimitChoices(30, presets), [30, 50, 100, 200, 500, 1000])
  assert.deepEqual(historyLimitChoices(123, presets), [50, 100, 123, 200, 500, 1000])
  // 命中预设时不重复插入。
  assert.deepEqual(historyLimitChoices(100, presets), presets)
  // 不得修改调用方的数组。
  assert.deepEqual(presets, [50, 100, 200, 500, 1000])
})
