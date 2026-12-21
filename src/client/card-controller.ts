/**
 * 插件配置卡的状态控制器：把宿主的 ConfigForm 投影成设置卡快照。
 *
 * 保存语义是「写即生效」：每次操作（开关、单选、恢复默认）都立即走
 * ConfigForm.mutate 写宿主，不经过 staged 草稿，也没有保存按钮。
 * 宿主表单自带写入队列与 revision 栅栏：连点操作按序排队、写被拒时
 * recover 重读回滚到宿主真值。插件层把宿主快照投影成 UI 状态，并在写入
 * 在飞期间维护乐观草稿与 pending 标志（控件禁用），用代际计数抑制卸载后
 * 的迟到回执。
 */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  DEFAULT_PREFS, normalizePrefs, planLegacyMigration,
  extractValidConfig, generateHealingOps, userOverrideUnsetOps,
  type PluginPrefs, type PrefOp, type PrefField,
} from './prefs.ts'

/** 旧版浏览器配置载荷的键，只用于一次性迁移读取。 */
const LEGACY_STORAGE_KEY = 'dsh-prompt-history.prefs'

function readLegacyRaw(): string | null {
  try { return localStorage.getItem(LEGACY_STORAGE_KEY) } catch { return null }
}

function removeLegacyRaw(): void {
  try { localStorage.removeItem(LEGACY_STORAGE_KEY) } catch { /* 隐私模式不可写，迁移结果已在宿主。 */ }
}

export type { PrefField } from './prefs.ts'

/** 设置卡组件消费的快照：有在飞写入时展示乐观草稿，否则展示宿主快照。 */
export interface PrefsCardSnapshot {
  /** 宿主是否对本插件提供这份命名空间。 */
  available: boolean
  /** 宿主文档是否接受写入；只读部署时控件禁用。 */
  writable: boolean
  /** 最近一次自动保存是否未被宿主接受（或传输失败）。 */
  failed: boolean
  /** 一次性旧配置迁移是否已尝试（含已判定无需迁移）。 */
  migrated: boolean
  /**
   * 旧版浏览器配置仍在、且一次性迁移尚未终结（成功或被判定无需迁移）。
   *
   * 此窗口内预设必须发全量 set：迁移的 9 字段写入排在用户操作之前，
   * 差量预设没覆盖的字段最终会被迁移值反噬。
   */
  legacyPending: boolean
  /**
   * 当前展示值：有在飞写入时是乐观草稿（立即反映用户刚点的值），
   * 全部写入结算后回到宿主快照；写失败回滚后即为回落值。
   */
  values: PluginPrefs
  /** 是否正在执行自愈与重新生成。 */
  healing: boolean
  /**
   * 是否有宿主写入在飞。宿主 mutate 异步排队、快照要等应答才更新，
   * 在飞期间控件必须禁用，否则连点会按旧值取反或得到混合配置。
   */
  pending: boolean
}

/** 注册方 inject 给设置卡组件的数据面；hooks 成员由渲染器映射成 usePrefsCard。 */
export interface SettingsCardFace {
  hooks: {
    prefsCard: HostObservable<PrefsCardSnapshot>
  }
  edit: <F extends PrefField>(field: F, next: PluginPrefs[F]) => void
  /** 一次原子批量写入（预设档位等多字段变更）。 */
  applyOps: (ops: PrefOp[]) => void
  resetAll: () => void
  healAndRegenerate: () => Promise<boolean>
}

/**
 * 把一批字段操作同步叠加到偏好值上，得到乐观草稿。
 *
 * unset 只能回退到插件默认值：宿主组合层的真实兜底值客户端看不到，
 * 而草稿只用于在飞窗口内的展示与 diff，全部写入结算后仍以宿主快照为准。
 */
function applyOpsToPrefs(prefs: PluginPrefs, ops: readonly PrefOp[]): PluginPrefs {
  const next: PluginPrefs = { ...prefs }
  for (const op of ops) {
    const field = op.path[0]
    if (field === undefined || !(field in next)) continue
    Object.assign(next, { [field]: op.op === 'set' ? op.value : DEFAULT_PREFS[field as PrefField] })
  }
  // historyScope 是新真源，旧版 globalHistory 镜像字段在乐观草稿里始终与它一致。
  next.globalHistory = next.historyScope === 'global'
  return next
}

/** 最小快照源：getSnapshot/subscribe 满足插槽 hooks 契约，set 用于发布新快照。 */
function createObservable<T>(init: T): HostObservable<T> & { set(next: T): void } {
  let state = init
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      state = next
      for (const listener of [...listeners]) {
        try { listener() } catch { /* 单个监听器异常不应阻塞其他监听器。 */ }
      }
    },
  }
}

/** 宿主表单快照的偏好值投影；未就绪时返回默认值。 */
function currentPrefsOf(scope: ConfigForm<Record<string, unknown>>): PluginPrefs {
  const snapshot = scope.getSnapshot()
  return snapshot.status === 'ready' && snapshot.value !== undefined
    ? normalizePrefs(snapshot.value)
    : { ...DEFAULT_PREFS }
}

export class SettingsCardController {
  private readonly scope: ConfigForm<Record<string, unknown>>
  private readonly store = createObservable<PrefsCardSnapshot>({
    available: false, writable: false, failed: false, migrated: false,
    legacyPending: false,
    values: { ...DEFAULT_PREFS },
    healing: false, pending: false,
  })
  private failed = false
  private migrated = false
  private healing = false
  /** 代际计数：dispose 后抑制任何迟到的写入/迁移回执。 */
  private generation = 0
  /** 在飞的宿主写入数：>0 时快照 pending 为真，控件必须整体禁用。 */
  private pendingWrites = 0
  /**
   * 在飞的一次性迁移写入。迁移是 9 字段全量 set，在飞期间后续操作只能
   * 等它结算，绝不能再把同一批旧迁移值并入新批次，否则会把前一次修改改回去。
   */
  private migrationInFlight: Promise<boolean> | null = null
  /** 乐观草稿：随 applyOps 同步更新，全部写入结算后清空回到宿主真值。 */
  private draft: PluginPrefs | null = null
  private readonly unsubscribe: () => void

  constructor(scope: ConfigForm<Record<string, unknown>>) {
    this.scope = scope
    this.store.set(this.projection())
    // 不在挂载期做旧配置迁移：那会在用户还没操作时消耗宿主 revision、
    // 在 Strict Mode/热重载下重复发生，并与用户的首个操作竞争。
    // 迁移改由首次显式操作带入（见 applyOps），操作即自愈。
    this.unsubscribe = scope.subscribe(() => {
      this.publish()
    })
  }

  /** 注册方在插槽注册时调用，拿到组件数据面。 */
  inject(): SettingsCardFace {
    return {
      hooks: { prefsCard: this.store },
      edit: (field, next) => this.edit(field, next),
      applyOps: (ops) => this.applyOps(ops),
      resetAll: () => this.resetAll(),
      healAndRegenerate: () => this.healAndRegenerate(),
    }
  }

  /** 停订阅并抑制迟到的异步回执。 */
  dispose(): void {
    this.generation += 1
    this.unsubscribe()
    // 卸载即终态：迟到的自愈回执会被代际栅栏丢弃，不会有人再清 healing；
    // 不在这里收尾，快照会永远停在「正在自愈」。草稿同理直接丢弃。
    this.healing = false
    this.draft = null
    this.publish()
  }

  /** 修改一个字段：立即写宿主，不经过保存按钮；与展示值相同则 no-op。 */
  edit<F extends PrefField>(field: F, next: PluginPrefs[F]): void {
    // 以草稿为准比较：连点同一个开关时，第二下拿到的仍是旧 checked 推导出的
    // 同一个目标值，这里直接吞掉，不重复发写、也不把第一下翻回去。
    if (this.effectivePrefs()[field] === next) return
    this.applyOps([{ op: 'set', path: [field], value: next }])
  }

  /**
   * 一次原子批量写入：所有操作走同一次 ConfigForm.mutate。
   *
   * 预设档位等多字段变更必须走这里：逐个 edit 会产生多次 RPC、多次落盘与
   * 多次重载广播，任一写入被拒还会留下「部分字段已改」的混合配置。
   *
   * 首次显式操作同时捎带一次性旧配置迁移，但迁移与用户操作分成两次排队写入：
   * 迁移失败不亮「保存失败」横幅（旧配置仍在原处，下次操作会重试），
   * 只有用户本次操作正常失败时才由 write 标记。
   */
  applyOps(ops: PrefOp[]): void {
    if (!this.writableNow() || ops.length === 0) return
    // 草稿同步合并：下一批 diff 与开关目标值基于「已经点过」的值，
    // 而不是要等宿主应答才更新的过期快照。
    this.draft = applyOpsToPrefs(this.effectivePrefs(), ops)
    this.failed = false
    this.publish()
    void this.enqueue(ops)
  }

  /**
   * 排队执行一次用户操作：先让在飞/待做的迁移结算，再写用户操作。
   *
   * 迁移在飞时后来者只等待，不重复携带旧迁移值（迁移是 9 字段全量 set，
   * 重复并入会把前一次修改改回去）；迁移失败也不丢弃本次用户操作，
   * 它照常单独写入，被拒时由 write 统一标记。
   */
  private async enqueue(ops: PrefOp[]): Promise<void> {
    const generation = this.generation
    try {
      const migration = this.settleMigration()
      if (migration !== undefined) await migration
      if (generation !== this.generation) return
      await this.write(ops)
    } finally {
      // dispose 之后不再发布：迟到的结算不得把宿主新快照泄露到卡片。
      if (generation === this.generation) {
        if (this.pendingWrites === 0) this.draft = null
        this.publish()
      }
    }
  }

  /**
   * 结算一次性旧配置迁移：迁移在飞则等待，否则在需要时发起迁移写入。
   *
   * 所有显式写入口（用户操作与自愈）共用这一出口，避免自愈绕过迁移、
   * 把旧偏好丢掉或留下旧键。返回 undefined 表示无需等待（无迁移或已终结），
   * 调用方不得再 await，以保持「无迁移时写入同步发出」的既有行为。
   */
  private settleMigration(): Promise<void> | undefined {
    if (this.migrationInFlight !== null) return this.migrationInFlight.then(() => undefined)
    const migration = this.migrationOps()
    if (migration === undefined) return undefined
    const flight = this.writeMigration(migration)
    this.migrationInFlight = flight
    return flight.then(() => undefined).finally(() => {
      if (this.migrationInFlight === flight) this.migrationInFlight = null
    })
  }

  /**
   * 一次性迁移写入：只有宿主接受才终结迁移并删除旧载荷。
   *
   * 迁移失败故意不置 failed：它不是用户本次的操作，旧载荷还在原处，
   * 下一次显式操作会重试。
   */
  private async writeMigration(ops: PrefOp[]): Promise<boolean> {
    const generation = this.generation
    let accepted: boolean
    try {
      accepted = await this.mutateTracked(ops)
    } catch {
      if (generation !== this.generation) return false
      this.publish()
      return false
    }
    if (generation !== this.generation) return false
    if (accepted) {
      this.migrated = true
      removeLegacyRaw()
    }
    this.publish()
    return accepted
  }

  /**
   * 全部恢复默认：对 user 层里真实存在的字段逐个发 unset。
   *
   * 只写差异字段的 set 是不够的：宿主把「字段存在于 user 层」判定为显式覆盖，
   * 值恰好等于默认值时差异为空，一条操作都不发，覆盖永远撤不掉。按存在性
   * unset 才能让字段真正回落到组合默认值。
   */
  resetAll(): void {
    if (!this.writableNow()) return
    this.failed = false
    this.publish()
    const user = this.scope.getSnapshot().user
    // 恢复默认同样是一次显式操作：写入被宿主接受后必须终结一次性迁移。
    // 否则 user 层被清空而旧 localStorage 载荷仍在，下一次任意操作会把整批
    // 旧配置重新迁移写回，用户刚恢复的默认值又被覆盖。
    void this.write(userOverrideUnsetOps(user)).then((ok) => {
      if (!ok) return
      this.migrated = true
      removeLegacyRaw()
      this.publish()
    })
  }

  /**
   * 强力自愈并重构配置：
   * 1. 抢救提取当前所有有效字段；
   * 2. 用安全默认值补齐所有缺失字段；
   * 3. 生成全量 9 字段的 set 操作；
   * 4. 提交宿主写入并重置错误状态。
   */
  async healAndRegenerate(): Promise<boolean> {
    if (!this.writableNow() || this.healing) return false
    const generation = this.generation
    this.healing = true
    this.failed = false
    this.publish()

    // 自愈同样是一次显式写入口：必须先结算一次性迁移，再基于迁移后的
    // 宿主快照重新生成 9 条 heal ops，否则旧偏好会被默认值覆盖、旧键残留。
    const migration = this.settleMigration()
    if (migration !== undefined) await migration
    if (generation !== this.generation) return false

    const snapshot = this.scope.getSnapshot()
    const extracted = extractValidConfig(snapshot.value)
    const ops = generateHealingOps(extracted.prefs)

    let accepted = false
    try {
      accepted = await this.mutateTracked(ops)
    } catch {
      if (generation !== this.generation) return false
      this.failed = true
      this.healing = false
      this.publish()
      return false
    }

    if (generation !== this.generation) return false
    if (accepted) {
      this.migrated = true
      removeLegacyRaw()
    }
    this.failed = !accepted
    this.healing = false
    this.publish()
    return accepted
  }

  private writableNow(): boolean {
    const snapshot = this.scope.getSnapshot()
    return snapshot.status === 'ready' && snapshot.writable
  }

  /**
   * 带在飞计数的宿主写入：发出即 pending=true（控件立即禁用），结算后归零。
   *
   * 宿主 mutate 是异步排队、快照要等应答才更新；在飞期间若允许继续点击，
   * 开关会按旧 checked 取反，预设会按旧值做 diff，得到丢失意图或混合配置。
   */
  private async mutateTracked(ops: PrefOp[]): Promise<boolean> {
    const generation = this.generation
    this.pendingWrites += 1
    this.publish()
    try {
      return await this.scope.mutate(ops)
    } finally {
      this.pendingWrites -= 1
      if (generation === this.generation) this.publish()
    }
  }

  /**
   * 一次宿主写入：失败只标记 failed，宿主镜像会自动 recover 回读回落。
   *
   * @returns 宿主是否接受这批操作；空操作视为成功。catch 与 dispose 之后的
   *   迟到回执一律返回 false，调用方据此决定是否推进一次性迁移状态。
   */
  private async write(ops: PrefOp[]): Promise<boolean> {
    if (ops.length === 0) return true
    const generation = this.generation
    let accepted: boolean
    try {
      accepted = await this.mutateTracked(ops)
    } catch {
      if (generation !== this.generation) return false
      this.failed = true
      this.publish()
      return false
    }
    if (generation !== this.generation) return false
    this.failed = !accepted
    this.publish()
    return accepted
  }

  /**
   * 首次显式操作时的一次性旧配置迁移操作。
   *
   * 只读，不发写入：宿主 user 层非空或旧载荷无法解析时直接判定无需迁移，
   * 并把 migrated 置真；否则返回 9 条 set，由 applyOps 在用户操作之前
   * 单独提交。失败时 migrated 保持 false，下次操作自动重试。
   */
  private migrationOps(): PrefOp[] | undefined {
    if (this.migrated) return undefined
    const snapshot = this.scope.getSnapshot()
    if (snapshot.status !== 'ready') return undefined
    const ops = planLegacyMigration(snapshot.user, readLegacyRaw())
    if (ops === undefined) {
      // 旧载荷已被权威 user 层取代（或永远无法解析）：迁移不会再有意义。
      // 必须在这里删掉旧键，否则 user 层以后变空（切 profile、重装）时，
      // 远古偏好会被整批迁回。
      removeLegacyRaw()
      this.migrated = true
      return undefined
    }
    return ops
  }

  /** 当前展示值：有在飞写入时是乐观草稿，否则是宿主快照。 */
  private effectivePrefs(): PluginPrefs {
    return this.draft ?? currentPrefsOf(this.scope)
  }

  private projection(): PrefsCardSnapshot {
    const snapshot = this.scope.getSnapshot()
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      failed: this.failed,
      migrated: this.migrated,
      legacyPending: !this.migrated && readLegacyRaw() !== null,
      values: this.effectivePrefs(),
      healing: this.healing,
      pending: this.pendingWrites > 0,
    }
  }

  private publish(): void {
    this.store.set(this.projection())
  }
}
