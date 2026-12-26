import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { apply, Config } from '../src/index.ts'
import { DEFAULT_PREFS } from '../src/client/prefs.ts'

/**
 * 宿主侧真实 Context 测试。
 *
 * 为什么必须用真实 cordis Context 而不是手搓 mock：
 *   - `ctx.inject(['settings'])` 的语义是「服务就位后才激活回调」，
 *     mock 掉的 inject 无法证明「服务缺失时插件不激活」这条关键性质；
 *   - `settings.configure(presentation, owner)` 的第二个参数是 fiber，
 *     只有真实 Context 才有可校验的 fiber 对象；
 *   - `ctx.effect` 会立即执行并登记清理函数，mock 成空函数会让这条路径
 *     在测试里完全不跑（此前已踩过这个坑）。
 */

/** 记录 configure 调用，并可选地在 dispose 时置位。 */
class FakeSettings extends Service {
  calls: Array<{ presentation: Record<string, unknown>; owner: unknown }> = []
  disposed = false
  /** 宿主 describe() 的入口 fiber；真实实现用 entry.fiber.ctx.fiber 查 presentations。 */
  entryFiber: Fiber | null = null
  private readonly presentations = new Map<Fiber, { auto?: boolean }>()
  constructor(ctx: Context) {
    super(ctx, 'settings')
  }
  configure(presentation: Record<string, unknown>, owner: Fiber = this.ctx.fiber): () => void {
    const fiber = owner.ctx.fiber
    this.calls.push({ presentation, owner })
    this.presentations.set(fiber, { ...presentation })
    return () => {
      this.presentations.delete(fiber)
      this.disposed = true
    }
  }
  /** 复刻宿主 describe() 的投影：按条目根 fiber 取 autoGenerate，缺省 true。 */
  describe(): { autoGenerate: boolean } {
    const entry = this.entryFiber?.ctx.fiber
    const auto = entry === undefined ? undefined : this.presentations.get(entry)?.auto
    return { autoGenerate: auto ?? true }
  }
}

/**
 * 条件等待：cordis 的激活与销毁都是异步的，固定睡眠在高负载下既可能不够
 * （假失败），也可能掩盖真正的时序缺陷。轮询到条件成立或带上下文超时。
 */
async function waitUntil(
  predicate: () => boolean,
  what: string,
  { timeoutMs = 2000, intervalMs = 5 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时（${timeoutMs}ms）：${what}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** 只让出一轮事件循环：用于「某事不应发生」这类无法正向等待的否定断言。 */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

test('真实 Context：settings 就位后 apply 会以 auto:false 声明自带配置页', async () => {
  const root = new Context()
  const settings = new FakeSettings(root)

  const fiber = root.plugin({
    name: 'ph-under-test',
    inject: ['settings'],
    apply: (ctx: Context) => apply(ctx, {} as never),
  })
  await waitUntil(() => settings.calls.length === 1, 'settings.configure 被调用一次')

  assert.equal(settings.calls.length, 1, 'settings.configure 应恰好被调用一次')
  assert.deepEqual(settings.calls[0]!.presentation, { auto: false })
  // 宿主 describe() 用 entry.fiber.ctx.fiber 查 presentations；owner 必须是
  // 条目根 fiber（外层 ctx.fiber），传 ctx.inject 的子 fiber 永远命中不到。
  // root.plugin() 返回的是带 then 的包装，条目真正持有的是 fiber.ctx.fiber。
  const entryFiber = fiber.ctx.fiber
  assert.equal(settings.calls[0]!.owner, entryFiber,
    'owner 必须是条目根 fiber（外层 ctx.fiber），不是注入子 fiber')
  settings.entryFiber = entryFiber
  assert.equal(settings.describe().autoGenerate, false,
    '宿主按条目根 fiber 查询，auto:false 必须真正投影出来')

  await fiber?.dispose?.()
})

test('真实 Context：settings 缺失时 apply 不激活，fiber 停在 PENDING', async () => {
  const root = new Context()
  // 故意不注册 settings 服务
  const fiber = root.plugin({
    name: 'ph-without-settings',
    inject: ['settings'],
    apply: (ctx: Context) => apply(ctx, {} as never),
  })
  await tick()

  // 这三条都是可失败的：若 inject 语义被改坏、apply 提前执行，任一断言都会红。
  // FiberState.PENDING === 0，ACTIVE === 2（见 cordis lib/types/fiber.d.ts）。
  assert.equal(fiber?.state, 0, '缺依赖时 fiber 必须停在 PENDING')
  assert.equal(typeof fiber?.getEffects === 'function' ? fiber.getEffects().length : -1, 0,
    '未激活的 fiber 不应登记任何 effect')

  await fiber?.dispose?.()
})

test('真实 Context：卸载后 effect 的清理函数被执行', async () => {
  const root = new Context()
  const settings = new FakeSettings(root)

  const fiber = root.plugin({
    name: 'ph-dispose-check',
    inject: ['settings'],
    apply: (ctx: Context) => apply(ctx, {} as never),
  })
  await waitUntil(() => settings.calls.length === 1, 'settings.configure 被调用一次')
  assert.equal(settings.disposed, false, '卸载前不应清理')

  await fiber?.dispose?.()
  await waitUntil(() => settings.disposed === true, '卸载后 configure 返回的 disposer 被执行')
})

test('真实 Context：settings 重载不叠加 effect，旧 configure 随注入作用域回收', async () => {
  const root = new Context()
  let current: FakeSettings | undefined
  const provideSettings = () => root.plugin({
    name: 'fake-settings-provider',
    apply: (ctx: Context) => { current = new FakeSettings(ctx) },
  })

  let provider = provideSettings()
  await waitUntil(() => current !== undefined, '第一个 settings 实例就位')
  const first = current!

  // 与真实宿主一致：外层插件本身不 inject settings（settings 是可选服务），
  // 只有 apply 内部的 ctx.inject 子作用域依赖它。给外层也加 inject 会让整个
  // 插件在 settings 消失时被卸载，反而掩盖「effect 挂错作用域」的缺陷。
  const fiber = root.plugin({
    name: 'ph-settings-reload',
    apply: (ctx: Context) => apply(ctx, {} as never),
  })

  /** 外层插件 fiber 上除「注入子插件」自身之外的 effect 标签。 */
  const strayLabels = (): string[] => (fiber?.getEffects() ?? [])
    .map((meta) => meta.label)
    .filter((label) => label !== 'ctx.plugin()')

  await waitUntil(() => first.calls.length === 1, '首个 settings 实例收到 configure')
  assert.deepEqual(strayLabels(), [], '注入作用域里的 effect 不得挂在外层插件 fiber 上')

  await provider.dispose?.()
  // 未修时它是 false：configure 的 disposer 挂在外层 fiber，服务撤下不触发。
  await waitUntil(() => first.disposed === true, 'settings 撤下时 configure 的 disposer 被执行')

  provider = provideSettings()
  await waitUntil(() => current !== undefined && current !== first, '重新提供得到新实例')
  const second = current!
  await waitUntil(
    () => second.calls.length === 1 && strayLabels().length === 0,
    '新实例只有一条活跃 configure 且外层 fiber 无残留 effect',
  )

  await provider.dispose?.()
  await waitUntil(() => second.disposed === true, '第二次撤下同样要回收')

  await fiber?.dispose?.()
})

test('Config schema 的九个字段全部 volatile 且默认值与 patch 一致', () => {
  const expected: Record<string, unknown> = {
    rightClickPaste: true,
    historyEnabled: true,
    doubleEsc: true,
    maxHistoryItems: 100,
    relativeTime: true,
    fuzzyMatch: true,
    historyScope: 'workspace',
    globalHistory: false,
    ignoreLeadingSpace: false,
  }
  const keys = Object.keys(expected)
  assert.deepEqual(Object.keys(Config.dict ?? {}).sort(), keys.slice().sort())

  // 三方真源逐字段比对：宿主 schema、客户端 DEFAULT_PREFS、组合包 patch。
  // 只比键名与 volatile 不够：默认值漂移会被宿主深比较判成「配置被更高层
  // 覆盖」而拒绝写入（settings/rejected），或让界面与运行时行为分叉，
  // 旧断言对这类漂移完全不可见。
  const patchText = readFileSync(fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)), 'utf8')
  const scalarOf = (raw: string): unknown => {
    if (raw === 'true') return true
    if (raw === 'false') return false
    if (/^\d+$/.test(raw)) return Number(raw)
    return raw.replace(/^['"]|['"]$/g, '')
  }

  for (const key of keys) {
    const field = Config.dict![key]!
    // 每个字段都必须 volatile：Settings 只把 volatile 字段投影成表单。
    assert.ok(field.meta?.volatile === true, `${key} 必须是 volatile`)
    assert.equal(field.meta?.default, expected[key], `${key} 的 schema 默认值漂移`)
    assert.equal(
      DEFAULT_PREFS[key as keyof typeof DEFAULT_PREFS], expected[key],
      `${key} 的客户端默认值漂移`,
    )

    // 零依赖的行级解析：patch 是扁平的 YAML 映射，一行一个键值。
    const line = new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, 'm').exec(patchText)
    assert.ok(line !== null, `cordis.patch.yml 必须声明 ${key}`)
    assert.equal(
      scalarOf(line[1]!), expected[key],
      `cordis.patch.yml 的 ${key} 与 schema/客户端默认值不一致`,
    )
  }
})

test('Config schema 真正走 resolve：默认值逐字段解包、patch 同值成功、非法值抛 ValidationError', () => {
  // 含 volatile 的 schema 必须有一条真正走 resolve 的用例（config.md 7.8.3）：
  // 只查 Config.dict 的元信息不会触发 volatile 路径校验，也不会暴露默认值
  // 在解析期的错误。volatile 字段解析后是引用包装，必须逐字段 .get() 解包。
  const expected: Record<string, unknown> = {
    rightClickPaste: true,
    historyEnabled: true,
    doubleEsc: true,
    maxHistoryItems: 100,
    relativeTime: true,
    fuzzyMatch: true,
    historyScope: 'workspace',
    globalHistory: false,
    ignoreLeadingSpace: false,
  }
  const unwrap = (result: Record<string, unknown>, key: string): unknown => {
    const field = result[key]
    return field !== null && typeof field === 'object' && 'get' in field
      ? (field as { get: () => unknown }).get()
      : field
  }

  const resolved = Config({}) as unknown as Record<string, unknown>
  for (const key of Object.keys(expected)) {
    assert.equal(unwrap(resolved, key), expected[key], `${key} 的 resolve 默认值`)
  }

  // patch 里写的就是这 9 个值：同值必须被接受，否则默认 profile 下插件装不上。
  const fromPatch = Config({ ...expected } as never) as unknown as Record<string, unknown>
  for (const key of Object.keys(expected)) {
    assert.equal(unwrap(fromPatch, key), expected[key], `${key} 的 patch 同值解析`)
  }

  // 旧 profile 里残留的已删除字段必须被宽容接受，不能阻断插件加载。
  const legacy = Config({ ...expected, copyMode: 'auto' } as never) as unknown as Record<string, unknown>
  for (const key of Object.keys(expected)) {
    assert.equal(unwrap(legacy, key), expected[key], `${key} 的旧配置兼容默认值`)
  }

  // 非法值是抛 ValidationError，不是返回错误数组。
  for (const input of [{ maxHistoryItems: 5 }, { maxHistoryItems: 12.9 }, { historyScope: 'nope' }]) {
    assert.throws(
      () => Config(input as never),
      z.ValidationError,
      `${JSON.stringify(input)} 必须被拒绝`,
    )
  }
})
