/**
 * 设置卡控制器的写入行为：恢复默认与自愈分别提交什么操作。
 *
 * 用最小假 ConfigForm 驱动，不需要 DOM/React：控制器只依赖
 * getSnapshot/subscribe/mutate 三个成员。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { SettingsCardController } from '../src/client/card-controller.ts'
import { DEFAULT_PREFS, draftDiffOps, fullSetOps, presetDiffOps, type PrefOp, type PluginPrefs } from '../src/client/prefs.ts'

/** 记录 mutate 收到的每一批操作；默认全部接受，数组按批次依次给出结果。 */
function fakeForm(user: unknown, value: PluginPrefs = { ...DEFAULT_PREFS }, accepted: boolean | boolean[] = true): {
  form: unknown
  writes: PrefOp[][]
  snapshot: { value: PluginPrefs; user: unknown }
  emit: () => void
} {
  const writes: PrefOp[][] = []
  const listeners = new Set<() => void>()
  const snapshot = {
    status: 'ready' as const,
    value: { ...value },
    base: {},
    user,
    revision: 1,
    writable: true,
  }
  return {
    writes,
    snapshot,
    // 宿主快照变化时调用：控制器必须已经通过 subscribe 挂上重投影。
    emit: () => {
      for (const listener of [...listeners]) listener()
    },
    form: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate: async (ops: PrefOp[]) => {
        writes.push(ops)
        if (Array.isArray(accepted)) return accepted.shift() ?? true
        return accepted
      },
    },
  }
}

test('resetAll：user 层 10 字段全等于默认值时仍提交 10 条 unset', () => {
  // 宿主把「字段存在于 user 层」当作显式覆盖，值等于默认值也不例外。
  // 只写差异字段的旧实现这里会提交 0 条，覆盖永远撤不掉。
  const { form, writes } = fakeForm({ ...DEFAULT_PREFS })
  const controller = new SettingsCardController(form as never)
  controller.resetAll()

  assert.equal(writes.length, 1)
  assert.equal(writes[0]?.length, 10)
  assert.equal(writes[0]?.every((op) => op.op === 'unset'), true)
  assert.deepEqual(writes[0]?.map((op) => op.path[0]), [
    'copyMode', 'rightClickPaste', 'historyEnabled', 'doubleEsc',
    'maxHistoryItems', 'relativeTime', 'fuzzyMatch', 'historyScope', 'globalHistory',
    'ignoreLeadingSpace',
  ])
  controller.dispose()
})

test('resetAll：只 unset user 层实际存在的字段', () => {
  const { form, writes } = fakeForm({ maxHistoryItems: 100, copyMode: 'toolbar' })
  const controller = new SettingsCardController(form as never)
  controller.resetAll()

  assert.deepEqual(writes[0], [
    { op: 'unset', path: ['copyMode'] },
    { op: 'unset', path: ['maxHistoryItems'] },
  ])
  controller.dispose()
})

test('resetAll：user 层为空时不提交任何写入', () => {
  const { form, writes } = fakeForm({})
  const controller = new SettingsCardController(form as never)
  controller.resetAll()

  assert.equal(writes.length, 0)
  controller.dispose()
})

test('healAndRegenerate：只提交 10 条 set，绝不提交 unset', async () => {
  // 宿主 user 层已被投影，只含 schema 字段；对其它键发 unset 会被拒绝。
  const { form, writes } = fakeForm({ tocVisible: true }, { ...DEFAULT_PREFS, maxHistoryItems: 500 })
  const controller = new SettingsCardController(form as never)
  const ok = await controller.healAndRegenerate()

  assert.equal(ok, true)
  assert.equal(writes.length, 1)
  assert.equal(writes[0]?.length, 10)
  assert.equal(writes[0]?.every((op) => op.op === 'set'), true)
  const maxOp = writes[0]?.find((op) => op.path[0] === 'maxHistoryItems')
  assert.equal(maxOp?.op === 'set' ? maxOp.value : undefined, 500, '有效值必须被保留')
  controller.dispose()
})

/**
 * mutate 由用例手动放行的假表单：resolve/reject 之后再观察迟到回执。
 * snapshot 暴露出来，用例可以中途改值或把 writable 翻成 false。
 */
function gatedForm(user: unknown, value: PluginPrefs = { ...DEFAULT_PREFS }): {
  form: unknown
  writes: PrefOp[][]
  pending: Array<{ resolve: (accepted: boolean) => void; reject: (error: unknown) => void }>
  snapshot: { value: PluginPrefs; writable: boolean }
  emit: () => void
} {
  const writes: PrefOp[][] = []
  const listeners = new Set<() => void>()
  const pending: Array<{ resolve: (accepted: boolean) => void; reject: (error: unknown) => void }> = []
  const snapshot = {
    status: 'ready' as const,
    value: { ...value },
    base: {},
    user,
    revision: 1,
    writable: true,
  }
  return {
    writes,
    pending,
    snapshot,
    emit: () => {
      for (const listener of [...listeners]) listener()
    },
    form: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate: (ops: PrefOp[]) => {
        writes.push(ops)
        return new Promise<boolean>((resolve, reject) => { pending.push({ resolve, reject }) })
      },
    },
  }
}

/**
 * 顺序应用写入的假表单：mutate 排队，前一批真正落盘（更新 value/user 并通知
 * 订阅）之后才结算下一批。用来复现「迁移尚未回执时第二次点击又携带旧迁移值」。
 */
function sequentialForm(user: Record<string, unknown>, value: PluginPrefs = { ...DEFAULT_PREFS }): {
  form: unknown
  writes: PrefOp[][]
  snapshot: { value: PluginPrefs; user: Record<string, unknown> }
} {
  const writes: PrefOp[][] = []
  const listeners = new Set<() => void>()
  const snapshot = {
    status: 'ready' as const,
    value: { ...value },
    base: {},
    user: { ...user },
    revision: 1,
    writable: true,
  }
  const queue: Array<{ ops: PrefOp[]; resolve: (accepted: boolean) => void }> = []
  let draining = false
  const drain = (): void => {
    if (draining) return
    draining = true
    queueMicrotask(() => {
      const head = queue.shift()
      if (head !== undefined) {
        for (const op of head.ops) {
          const field = op.path[0]!
          if (op.op === 'set') {
            Object.assign(snapshot.value, { [field]: op.value })
            snapshot.user[field] = op.value
          } else {
            delete snapshot.user[field]
            Object.assign(snapshot.value, { [field]: DEFAULT_PREFS[field as keyof PluginPrefs] })
          }
        }
        snapshot.revision += 1
        for (const listener of [...listeners]) listener()
        head.resolve(true)
      }
      draining = false
      if (queue.length > 0) drain()
    })
  }
  return {
    writes,
    snapshot,
    form: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate: (ops: PrefOp[]) => {
        writes.push(ops)
        return new Promise<boolean>((resolve) => {
          queue.push({ ops, resolve })
          drain()
        })
      },
    },
  }
}

/** 让已 resolve/reject 的 Promise 回调跑完。 */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** 临时装入旧版 localStorage 载荷，跑完恢复原全局描述符。 */
function withLegacyStorage<T>(raw: string, run: (backing: Map<string, string>) => Promise<T>): Promise<T> {
  const backing = new Map<string, string>([['dsh-prompt-history.prefs', raw]])
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => backing.get(key) ?? null,
      removeItem: (key: string) => { backing.delete(key) },
      setItem: (key: string, value: string) => { backing.set(key, value) },
    },
    configurable: true,
  })
  return run(backing).finally(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })
}

test('applyOps：预设差异字段一次批量写入，只触发一次 mutate', () => {
  const { form, writes } = fakeForm({})
  const controller = new SettingsCardController(form as never)
  const current: PluginPrefs = { ...DEFAULT_PREFS }
  const preset: PluginPrefs = { ...DEFAULT_PREFS, copyMode: 'off', doubleEsc: false, maxHistoryItems: 500 }

  controller.applyOps(draftDiffOps(preset, current))

  assert.equal(writes.length, 1, '一次预设只能产生一次宿主写入，不能逐字段 edit')
  assert.deepEqual(writes[0], [
    { op: 'set', path: ['copyMode'], value: 'off' },
    { op: 'set', path: ['doubleEsc'], value: false },
    { op: 'set', path: ['maxHistoryItems'], value: 500 },
  ], '批量操作必须覆盖全部变更字段且不重申未变字段')
  controller.dispose()
})

test('构造控制器不写宿主；首次编辑先迁移旧配置、再单独写本次操作', async () => {
  await withLegacyStorage(JSON.stringify({ copyMode: 'auto', maxHistoryItems: 200 }), async (backing) => {
    const { form, writes } = fakeForm({})
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()
    assert.equal(writes.length, 0, '构造期不得自发写宿主（Strict Mode/热重载会重复发生）')

    face.edit('doubleEsc', false)
    await flush()

    assert.equal(writes.length, 2, '迁移与本次编辑必须是两次排队写入')
    const migration = writes[0]!
    assert.equal(migration.length, 10, '第一批只写迁移的 10 个字段')
    assert.deepEqual(migration.find((op) => op.path[0] === 'copyMode'), { op: 'set', path: ['copyMode'], value: 'auto' }, '旧配置字段被迁移')
    assert.deepEqual(writes[1], [{ op: 'set', path: ['doubleEsc'], value: false }], '第二批只写用户本次操作')
    assert.equal(backing.has('dsh-prompt-history.prefs'), false, '迁移成功后旧载荷删除')
    assert.equal(face.hooks.prefsCard.getSnapshot().migrated, true)

    face.edit('relativeTime', false)
    await flush()
    assert.equal(writes.length, 3)
    assert.equal(writes[2]!.length, 1, '迁移只做一次，后续编辑只写本次字段')
    controller.dispose()
  })
})

test('迁移在飞时的第二次操作：只等待迁移，不重复并入旧迁移值，第一次修改不被改回', async () => {
  await withLegacyStorage(JSON.stringify({ copyMode: 'auto', maxHistoryItems: 200 }), async () => {
    const { form, snapshot } = sequentialForm({})
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()

    face.edit('doubleEsc', false)
    face.edit('relativeTime', false)  // 第一次操作的迁移尚未回执
    await flush()

    assert.equal(snapshot.value.doubleEsc, false, '第一次修改不得被第二次操作携带的旧迁移值改回')
    assert.equal(snapshot.value.relativeTime, false)
    assert.equal(snapshot.value.copyMode, 'auto', '旧配置仍然迁移')
    assert.equal(snapshot.value.maxHistoryItems, 200)
    controller.dispose()
  })
})

test('迁移与本次操作都被拒：用户操作失败亮横幅，迁移保持可重试', async () => {
  await withLegacyStorage(JSON.stringify({ copyMode: 'auto' }), async () => {
    const { form, writes } = fakeForm({}, { ...DEFAULT_PREFS }, false)
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()

    face.edit('doubleEsc', false)
    await flush()
    const snapshot = face.hooks.prefsCard.getSnapshot()
    assert.equal(snapshot.failed, true, '用户本次操作被拒必须亮横幅，不能因同批有迁移而静默')
    assert.equal(snapshot.migrated, false, '失败后必须保持可重试')
    assert.equal(writes.length, 2, '迁移与用户操作是两次独立写入')
    assert.equal(writes[0]!.length, 10, '第一批只写迁移')
    assert.deepEqual(writes[1], [{ op: 'set', path: ['doubleEsc'], value: false }], '第二批只写用户操作')

    face.edit('relativeTime', false)
    await flush()
    assert.equal(writes.length, 4, '下一次显式操作必须重试迁移')
    controller.dispose()
  })
})

test('迁移单独失败：不亮横幅，用户操作照常写入，下次操作重试迁移', async () => {
  await withLegacyStorage(JSON.stringify({ copyMode: 'auto' }), async () => {
    const { form, writes } = fakeForm({}, { ...DEFAULT_PREFS }, [false, true])
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()

    face.edit('doubleEsc', false)
    await flush()
    const snapshot = face.hooks.prefsCard.getSnapshot()
    assert.equal(snapshot.failed, false, '迁移失败不得伪装成用户保存失败')
    assert.equal(snapshot.migrated, false, '失败后必须保持可重试')
    assert.equal(writes.length, 2, '迁移失败也不得丢弃用户本次操作')
    assert.deepEqual(writes[1], [{ op: 'set', path: ['doubleEsc'], value: false }])
    controller.dispose()
  })
})

test('resetAll：成功后终结一次性迁移，旧配置不得在下一次编辑时整批写回', async () => {
  await withLegacyStorage(JSON.stringify({ copyMode: 'auto', maxHistoryItems: 200 }), async (backing) => {
    const { form, writes, snapshot } = fakeForm({ copyMode: 'toolbar', doubleEsc: true })
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()

    face.resetAll()
    await flush()
    assert.equal(writes.length, 1, '恢复默认必须发一次 unset 写入')
    // 宿主应用 unset 后 user 层清空、旧载荷仍在：这正是旧实现把迁移
    // 误判成「需要执行」的状态。
    snapshot.user = {}
    assert.equal(backing.has('dsh-prompt-history.prefs'), false,
      '恢复默认成功后旧载荷必须删除')
    assert.equal(face.hooks.prefsCard.getSnapshot().migrated, true,
      '恢复默认成功后迁移标记必须置真')

    face.edit('relativeTime', false)
    await flush()
    assert.deepEqual(writes[1], [{ op: 'set', path: ['relativeTime'], value: false }],
      '后续编辑只能写本次字段，不得把旧配置整批迁移写回')
    controller.dispose()
  })
})

test('edit：dispose 后迟到的写回执不得改写 failed 与快照值', async () => {
  const { form, pending, snapshot } = gatedForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()
  const before = face.hooks.prefsCard.getSnapshot()

  face.edit('copyMode', 'auto')
  assert.equal(pending.length, 1, 'edit 必须立即发起一次写入')
  controller.dispose()

  // 迟到回执前宿主快照已换了新值：没有代际栅栏时 projection 会把它泄露出去。
  snapshot.value = { ...DEFAULT_PREFS, maxHistoryItems: 777 }
  pending[0]!.resolve(false)
  await flush()

  const after = face.hooks.prefsCard.getSnapshot()
  assert.equal(after.failed, false, 'dispose 后迟到的失败回执不得把 failed 置真')
  assert.deepEqual(after.values, before.values, '迟到回执不得改写快照值')
})

test('healAndRegenerate：dispose 后迟到回执返回 false，healing 不得复活', async () => {
  const { form, pending } = gatedForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()

  const healing = face.healAndRegenerate()
  assert.equal(pending.length, 1, '自愈必须立即发起一次写入')
  assert.equal(face.hooks.prefsCard.getSnapshot().healing, true)

  controller.dispose()
  assert.equal(face.hooks.prefsCard.getSnapshot().healing, false, 'dispose 必须结束 healing 状态')

  pending[0]!.resolve(true)
  assert.equal(await healing, false, 'dispose 后不得把迟到的成功当成本次自愈成功')
  assert.equal(face.hooks.prefsCard.getSnapshot().healing, false)
})

test('mutate 拒绝：write 与 healAndRegenerate 都标记 failed 并结束 healing', async () => {
  const { form, pending } = gatedForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()

  face.edit('doubleEsc', false)
  pending[0]!.reject(new Error('write failed'))
  await flush()
  assert.equal(face.hooks.prefsCard.getSnapshot().failed, true, '写失败必须标记 failed')

  const healing = face.healAndRegenerate()
  pending[1]!.reject(new Error('heal failed'))
  assert.equal(await healing, false)
  const snapshot = face.hooks.prefsCard.getSnapshot()
  assert.equal(snapshot.failed, true)
  assert.equal(snapshot.healing, false)
  controller.dispose()
})

test('writable=false：edit 与 resetAll 不产生任何写入', () => {
  const { form, writes, snapshot } = gatedForm({ copyMode: 'toolbar' })
  snapshot.writable = false
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()

  face.edit('copyMode', 'auto')
  face.resetAll()

  assert.equal(writes.length, 0, '只读部署下控件必须整体禁用，不得发出写入')
  controller.dispose()
})

test('宿主快照变化经 subscribe 重投影；dispose 后不再发布', () => {
  // 控制器构造时订阅宿主表单（card-controller.ts 构造函数）。假表单若把
  // subscribe 写成空实现，这条订阅即使被整段删掉，所有用例仍然全绿。
  const { form, snapshot, emit } = fakeForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()
  assert.equal(
    face.hooks.prefsCard.getSnapshot().values.maxHistoryItems,
    DEFAULT_PREFS.maxHistoryItems,
    '构造后先投影宿主当前值',
  )

  snapshot.value = { ...DEFAULT_PREFS, maxHistoryItems: 777 }
  emit()
  assert.equal(
    face.hooks.prefsCard.getSnapshot().values.maxHistoryItems,
    777,
    '宿主快照变化必须经订阅重投影到卡片',
  )

  controller.dispose()
  snapshot.value = { ...DEFAULT_PREFS, maxHistoryItems: 888 }
  emit()
  assert.equal(
    face.hooks.prefsCard.getSnapshot().values.maxHistoryItems,
    777,
    'dispose 之后不得再发布宿主的新快照',
  )
})

test('pending：写入发出即置真并展示乐观草稿，结算后归零', async () => {
  const { form, pending } = gatedForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()
  assert.equal(face.hooks.prefsCard.getSnapshot().pending, false)

  face.edit('doubleEsc', false)
  const inFlight = face.hooks.prefsCard.getSnapshot()
  assert.equal(inFlight.pending, true, 'mutate 一发出就必须 pending（展示乐观草稿）')
  assert.equal(inFlight.values.doubleEsc, false, '在飞期间展示乐观草稿')

  pending[0]!.resolve(true)
  await flush()
  assert.equal(face.hooks.prefsCard.getSnapshot().pending, false, '结算后必须归零')
  controller.dispose()
})

test('连点同一开关：第二下与草稿相同，为 no-op，只写一次', () => {
  const { form, writes } = fakeForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()

  face.edit('doubleEsc', false)
  face.edit('doubleEsc', false)

  assert.equal(writes.length, 1, '第二次点击不得重复发写')
  controller.dispose()
})

test('连续套用预设：第二次以乐观草稿做 diff，最终配置等于 minimal 而不是混合', async () => {
  const { form, snapshot } = sequentialForm({})
  const controller = new SettingsCardController(form as never)
  const face = controller.inject()

  const enhanced: PluginPrefs = { ...DEFAULT_PREFS, ignoreLeadingSpace: true }
  const minimal: PluginPrefs = {
    ...DEFAULT_PREFS, copyMode: 'off', rightClickPaste: false,
    doubleEsc: false, relativeTime: false, fuzzyMatch: false,
  }

  face.applyOps(presetDiffOps(enhanced, face.hooks.prefsCard.getSnapshot().values))
  // 两次点击之间组件重渲染，拿到的是草稿而不是宿主旧快照。
  face.applyOps(presetDiffOps(minimal, face.hooks.prefsCard.getSnapshot().values))
  await flush()

  assert.deepEqual(snapshot.value, minimal, '第二次预设必须逐字段覆盖第一次，不能残留上一档的字段')
  controller.dispose()
})

test('legacy 载荷 + 极简预设：迁移未终结时预设全量落地，最终存储等于极简档 10 字段', async () => {
  // 旧载荷与极简档在 historyEnabled/globalHistory 上相反，而极简档的差量
  // 恰好不含这两个字段：只发差量时，先执行的 9 字段迁移会把它们写成旧值。
  const legacy = JSON.stringify({ historyEnabled: false, globalHistory: true, copyMode: 'auto' })
  await withLegacyStorage(legacy, async () => {
    const { form, snapshot } = sequentialForm({})
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()
    const minimal: PluginPrefs = {
      ...DEFAULT_PREFS, copyMode: 'off', rightClickPaste: false,
      doubleEsc: false, relativeTime: false, fuzzyMatch: false,
    }

    const current = face.hooks.prefsCard.getSnapshot()
    assert.equal(current.legacyPending, true, '旧载荷存在且迁移未终结时必须标记 legacyPending')

    // 与 SettingsCard 的 applyPreset 同形：legacyPending 时全量，否则差量。
    face.applyOps(current.legacyPending ? fullSetOps(minimal) : draftDiffOps(minimal, current.values))
    await flush()

    assert.deepEqual(snapshot.value, minimal,
      '最终存储必须逐字段等于极简档，而不是被迁移值反噬的混合配置')
    assert.equal(snapshot.value.historyEnabled, true)
    assert.equal(snapshot.value.historyScope, 'workspace')
    assert.equal(snapshot.value.globalHistory, false)
    controller.dispose()
  })
})

test('SettingsCard 的预设按钮在旧配置迁移未终结时使用全量写入', () => {
  // 组件是 TSX，纯 Node 测试无法导入；钉住唯一出口里的分支表达式，
  // 还原成无条件 presetDiffOps 时这条变红（与 legacyPending 行为用例互补）。
  const source = fs.readFileSync(new URL('../src/client/SettingsCard.tsx', import.meta.url), 'utf-8')
  assert.match(source, /legacyPending\s*\?\s*fullSetOps\(def\.prefs\)\s*:\s*presetDiffOps\(def\.prefs,\s*current\)/,
    '迁移未终结时预设必须全量落地，否则差量字段会被迁移值反噬')
})

test('预设不改上下键历史范围：体验字段差量与匹配都把 historyScope 排除在外', () => {
  // 组件是 TSX，纯 Node 测试无法导入；用源码守卫钉住预设定义不写历史范围。
  const source = fs.readFileSync(new URL('../src/client/SettingsCard.tsx', import.meta.url), 'utf-8')
  const prefs = fs.readFileSync(new URL('../src/client/prefs.ts', import.meta.url), 'utf-8')
  assert.equal(/globalHistory\s*:\s*true/.test(source), false,
    '任何预设都不得写入 legacy globalHistory: true')
  assert.equal(/historyScope\s*:/.test(source.replace(/value\.historyScope/g, '').replace(/'historyScope'/g, '').replace(/"historyScope"/g, '')), false,
    '预设定义与写入不得出现 historyScope 字面量')
  assert.match(prefs, /PRESET_FIELDS[^\n]*= \[\s*'copyMode',[\s\S]*?'ignoreLeadingSpace'\]/,
    'PRESET_FIELDS 必须是体验字段白名单，不包含 historyScope/globalHistory')
})

test('无需迁移时旧载荷立即删除：user 层清空后不得把远古偏好迁回', async () => {
  await withLegacyStorage(JSON.stringify({ globalHistory: true, copyMode: 'auto' }), async (backing) => {
    const first = fakeForm({ copyMode: 'toolbar' })
    const c1 = new SettingsCardController(first.form as never)
    c1.inject().edit('relativeTime', false)
    await flush()
    assert.equal(backing.has('dsh-prompt-history.prefs'), false,
      'user 层已非空：旧载荷被权威配置取代，必须删除')
    c1.dispose()

    // 页面重载后 user 层已空（切 profile、重装）：旧载荷若仍在，远古偏好会整批迁回。
    const second = fakeForm({})
    const c2 = new SettingsCardController(second.form as never)
    c2.inject().edit('relativeTime', false)
    await flush()
    assert.equal(second.writes.length, 1, '迁移已被终结，不得再产生迁移写入')
    assert.deepEqual(second.writes[0], [{ op: 'set', path: ['relativeTime'], value: false }])
    c2.dispose()
  })
})

test('SettingsCard：写入在飞不原生禁用配置控件，只锁定一次性提交按钮', () => {
  // 组件没有无头渲染器（纯 Node 测试跑不了 React DOM 与 CSS 模块），
  // 这里只钉数据面到禁用条件的接线：配置控件不得因 pending 失焦，
  // 自愈与恢复默认仍与写入在飞互斥。
  const source = fs.readFileSync(new URL('../src/client/SettingsCard.tsx', import.meta.url), 'utf-8')
  assert.match(source, /const controlsDisabled = locked \|\| snapshot\.healing(?:\r?\n)/,
    '配置控件禁用条件只能包含 locked 与 healing，不得把 pending 加回去')
  assert.match(source, /const actionDisabled = controlsDisabled \|\| snapshot\.pending/)
  assert.equal((source.match(/disabled=\{controlsDisabled\}/g) ?? []).length >= 9, true)
  assert.match(source, /onClick=\{handleHeal\}\s+disabled=\{actionDisabled\}/)
  assert.match(source, /onClick=\{props\.resetAll\} disabled=\{actionDisabled\}/)
  assert.doesNotMatch(source, /disabled=\{busy\}/)
})

/**
 * 会反射快照的假表单：mutate 被接受时同步把 ops 应用到 value/user 并通知订阅，
 * 贴近真实 ConfigForm 落盘语义，供「迁移被拒 → 自愈」链路使用。
 */
function reflectingForm(
  user: Record<string, unknown>,
  value: PluginPrefs = { ...DEFAULT_PREFS },
  accepted: boolean[] = [true],
): {
  form: unknown
  writes: PrefOp[][]
  snapshot: { value: PluginPrefs; user: Record<string, unknown>; revision: number }
} {
  const writes: PrefOp[][] = []
  const listeners = new Set<() => void>()
  const snapshot = {
    status: 'ready' as const,
    value: { ...value },
    base: {},
    user: { ...user },
    revision: 1,
    writable: true,
  }
  return {
    writes,
    snapshot,
    form: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate: async (ops: PrefOp[]) => {
        writes.push(ops)
        const ok = accepted.shift() ?? true
        if (ok) {
          for (const op of ops) {
            const field = op.path[0]!
            if (op.op === 'set') {
              Object.assign(snapshot.value, { [field]: op.value })
              snapshot.user[field] = op.value
            } else {
              delete snapshot.user[field]
              Object.assign(snapshot.value, { [field]: DEFAULT_PREFS[field as keyof PluginPrefs] })
            }
          }
          snapshot.revision += 1
          for (const listener of [...listeners]) listener()
        }
        return ok
      },
    },
  }
}

test('迁移与首个操作均被拒后点击自愈：先迁移旧偏好、再自愈，成功后终结迁移并清理旧键', async () => {
  await withLegacyStorage(JSON.stringify({ copyMode: 'auto', maxHistoryItems: 200 }), async (backing) => {
    const { form, writes, snapshot } = reflectingForm({}, { ...DEFAULT_PREFS }, [false, false, true, true])
    const controller = new SettingsCardController(form as never)
    const face = controller.inject()

    face.edit('doubleEsc', false)
    await flush()
    let snap = face.hooks.prefsCard.getSnapshot()
    assert.equal(snap.failed, true)
    assert.equal(snap.migrated, false)
    assert.equal(snap.healing, false)
    assert.equal(snap.pending, false)
    assert.equal(backing.has('dsh-prompt-history.prefs'), true)
    assert.equal(writes.length, 2)

    assert.equal(await face.healAndRegenerate(), true)
    assert.equal(writes.length, 4, '自愈前先结算迁移，再单独提交 heal ops')
    snap = face.hooks.prefsCard.getSnapshot()
    assert.equal(snap.failed, false)
    assert.equal(snap.healing, false)
    assert.equal(snap.pending, false)
    assert.equal(snap.migrated, true)
    assert.equal(backing.has('dsh-prompt-history.prefs'), false)
    assert.equal(snap.values.copyMode, 'auto')
    assert.equal(snap.values.maxHistoryItems, 200)
    assert.equal(snapshot.value.copyMode, 'auto')
    assert.equal(snapshot.value.maxHistoryItems, 200)

    face.edit('relativeTime', false)
    await flush()
    assert.equal(writes.length, 5)
    assert.deepEqual(writes[4], [{ op: 'set', path: ['relativeTime'], value: false }])
    assert.equal(face.hooks.prefsCard.getSnapshot().migrated, true)
    assert.equal(backing.has('dsh-prompt-history.prefs'), false)
    controller.dispose()
  })
})
