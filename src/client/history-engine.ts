/**
 * PromptHistoryEngine: 终端提示词历史的核心无头状态机（深模块）。
 *
 * 彻底脱离 React 声明周期与 DOM 环境，纯数据驱动：
 * 1. 历史环存储：容量上限 FIFO 截断、会话滑动窗口 seq 去重、跨会话全环去重 vs 单会话相邻去重；
 * 2. 上下键浏览：Claude Code 风格浏览步进、到底不环绕、输入恢复与用户手动编辑失效脱离；
 * 3. 双击 Esc 状态机：800ms 单调时钟黄金判定窗口、任意非 Esc 按键打断待定态（Primed Reset）；
 * 4. 搜索面板状态机：差量搜索词提取、子序列模糊匹配、两端夹取导航、无损还原基准草稿；
 * 5. 隐私与过滤：前瞻支持 ignoreLeadingSpace（前导空格不存历史）。
 */

import {
  atStep,
  clampIndex,
  downStep,
  fuzzyMatchesOf,
  isDoubleEscape,
  matchesOf,
  upStep,
} from './history-model.ts'

export interface HistoryRecord {
  readonly text: string
  readonly time: number
  readonly seq?: number | undefined
}

export interface PromptHistoryConfig {
  historyEnabled: boolean
  globalHistory: boolean
  maxHistoryItems: number
  doubleEsc: boolean
  fuzzyMatch: boolean
  ignoreLeadingSpace?: boolean
}

export interface StorageDriver {
  load(scope?: string): readonly HistoryRecord[]
  save(records: readonly HistoryRecord[], scope?: string): void
  remove?(scope: string): void
}

export interface EngineClock {
  monotonicNow(): number
  wallClockNow(): number
}

export interface SearchSnapshot {
  readonly query: string
  readonly highlight: number
  /** 命中的历史记录下标（以引擎原 history 数组下标为准，便于回填）。 */
  readonly hits: readonly number[]
  /** 完整的历史记录引用。 */
  readonly entries: readonly HistoryRecord[]
  readonly total: number
}

export type EngineAction =
  | { readonly type: 'none' }
  | { readonly type: 'set-draft'; readonly text: string; readonly caret: 'start' | 'end' }
  | { readonly type: 'show-panel'; readonly snapshot: SearchSnapshot }
  | { readonly type: 'hide-panel' }
  | { readonly type: 'flash-hint'; readonly hintKey: 'esc.again' }

export interface KeyInputContext {
  readonly key: string
  readonly shiftKey?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly currentDraft: string
  readonly isCaretOnFirstLine: boolean
  readonly isCaretOnLastLine: boolean
}

export type EngineMode = 'idle' | 'browsing' | 'searching'

const STORAGE_PREFIX = 'dsh-prompt-history'

function storageKey(scope?: string): string {
  return scope !== undefined && scope !== '' ? `${STORAGE_PREFIX}.session:${scope}` : `${STORAGE_PREFIX}.global`
}

/** 保留的会话历史键上限（不含 global 键与当前会话）。 */
const MAX_STORED_SESSIONS = 50

/**
 * 淘汰超出上限的会话历史键。
 *
 * localStorage 没有可靠的键龄信息，这里用「枚举顺序 + 跳过当前会话」近似 LRU：
 * 浏览器实现通常按插入顺序枚举，所以先出现的更可能是旧会话。精确 LRU 需要给
 * 每个键单独记 lastAccess，会改变数据结构、增加写入量，收益不成比例——先用
 * 一个有界上限把「无限增长」堵住，够用即可。
 */
function evictOldSessions(currentScope?: string): void {
  try {
    const currentKey = storageKey(currentScope)
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key !== null && key.startsWith(`${STORAGE_PREFIX}.session:`) && key !== currentKey) {
        keys.push(key)
      }
    }
    // 当前会话这条之后还会写入，所以只要「其它会话」不超过上限即可。
    const overflow = keys.length - MAX_STORED_SESSIONS
    for (let i = 0; i < overflow; i += 1) {
      const victim = keys[i]
      if (victim !== undefined) localStorage.removeItem(victim)
    }
  } catch {
    // 枚举失败不影响主写入路径
  }
}

const DEFAULT_STORAGE: StorageDriver = {
  load: (scope?: string) => {
    try {
      if (typeof localStorage === 'undefined') return []
      const raw = localStorage.getItem(storageKey(scope))
      if (raw === null) return []
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed
        .map((item: unknown) => {
          if (typeof item === 'string') return { text: item, time: 0 }
          if (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string') {
            const time = typeof (item as { time?: unknown }).time === 'number' ? (item as { time: number }).time : 0
            return { text: (item as { text: string }).text, time }
          }
          return null
        })
        .filter((e): e is HistoryRecord => e !== null)
    } catch {
      return []
    }
  },
  save: (records, scope?: string) => {
    try {
      if (typeof localStorage === 'undefined') return
      // 全局预算：本插件的键按会话各存一份，单会话有 maxHistoryItems 约束，
      // 但会话数没有上限。长期使用 + 频繁切换会话会让 localStorage 一路涨到
      // 配额顶，而配额超限的写入是被 catch 吞掉的——用户看到的是「历史忽然
      // 不记了」，却没有任何提示。这里在写之前先淘汰最旧的会话键。
      evictOldSessions(scope)
      localStorage.setItem(storageKey(scope), JSON.stringify(records))
    } catch (e) {
      // 不再完全静默：配额超限是「写入悄悄失效」类问题，留一条可排查的痕迹。
      if (typeof console !== 'undefined') {
        console.debug('[dsh-prompt-history] 历史写入失败（可能是 localStorage 配额）:', e)
      }
    }
  },
  remove: (scope: string) => {
    try {
      if (typeof localStorage === 'undefined') return
      localStorage.removeItem(storageKey(scope))
    } catch {
      /* ignore */
    }
  },
}

const DEFAULT_CLOCK: EngineClock = {
  monotonicNow: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  wallClockNow: () => Date.now(),
}

export class PromptHistoryEngine {
  private config: PromptHistoryConfig
  private readonly storage: StorageDriver
  private readonly clock: EngineClock

  private history: HistoryRecord[] = []
  private currentSessionId: string | null = null
  private sessionHistories: Map<string, HistoryRecord[]> = new Map()
  private browse: { step: number; saved: string; lastSet: string | null } = {
    step: 0,
    saved: '',
    lastSet: null,
  }
  private picker: { query: string; highlight: number; origin: string; seen: string } | null = null
  private lastEscape: number = 0

  constructor(config: PromptHistoryConfig, storage?: StorageDriver, clock?: EngineClock) {
    this.config = { ...config }
    this.storage = storage ?? DEFAULT_STORAGE
    this.clock = clock ?? DEFAULT_CLOCK

    // 初始化时若开启跨会话记忆，从存储载入历史并裁剪
    if (this.config.historyEnabled && this.config.globalHistory) {
      this.hydrate()
    }
  }

  /**
   * 从存储重新载入当前作用域的历史环（唯一读入口）。
   *
   * 历史环该读哪一份存储，只取决于「此刻的配置真值」，而不再取决于
   * 「刚刚发生了哪一次配置翻转」或「是哪个入口触发的」。早先三个读入口
   * 各写一套读盘逻辑，于是留下两处静默失效：
   *   - updateConfig 里 historyEnabled 关→开没有任何载入分支，历史环空着；
   *   - switchSession 的 global 分支只设 id 不读盘，先翻转再绑定就永远空。
   */
  private hydrate(): void {
    const cap = this.config.maxHistoryItems
    if (this.config.globalHistory) {
      this.history = [...this.storage.load()].slice(-cap)
    } else if (this.currentSessionId !== null) {
      const loaded = [...this.storage.load(this.currentSessionId)].slice(-cap)
      this.sessionHistories.set(this.currentSessionId, loaded)
      this.history = loaded
    } else {
      this.history = []
    }
    this.sortAndClamp()
  }

  /** 获取当前运行模式 */
  public getMode(): EngineMode {
    if (this.picker !== null) return 'searching'
    if (this.browse.step !== 0) return 'browsing'
    return 'idle'
  }

  /** 只读暴露历史列表 */
  public getHistory(): readonly HistoryRecord[] {
    return this.history
  }

  /** 动态更新配置（处理运行时容量缩容、开关变更） */
  public updateConfig(patch: Partial<PromptHistoryConfig>): void {
    const prevGlobal = this.config.globalHistory
    const prevEnabled = this.config.historyEnabled
    this.config = { ...this.config, ...patch }
    const nextCap = this.config.maxHistoryItems
    const nextGlobal = this.config.globalHistory

    // globalHistory 翻转必须做数据迁移，否则下一次 persistCurrent 会静默覆盖
    // 另一侧的存储：关→开时用当前会话列表覆盖全局键、开→关时用全局列表覆盖
    // 会话键。两条路径都只需在设置卡点一下开关就会触发，且不可恢复。
    if (prevGlobal !== nextGlobal && this.currentSessionId !== null) {
      if (nextGlobal) {
        // 关 → 开：把全局存储里已有的记录并入当前列表，按时间/序号去重排序。
        const stored = this.storage.load()
        this.history = [...stored, ...this.history]
        this.sessionHistories.set(this.currentSessionId, this.history)
      } else {
        // 开 → 关：先把全局列表与当前会话列表合并，落进会话键，再清空全局键。
        this.history = [...this.history, ...this.storage.load(this.currentSessionId)]
        this.sessionHistories.set(this.currentSessionId, this.history)
        this.storage.remove?.('')
      }
      this.sortAndClamp()
      this.persistCurrent()
      return
    }

    // historyEnabled 关 → 开：关闭期间绑定过会话时历史环已被清空，而三个读入口
    // 全带 historyEnabled 前置，同一会话也不会再次 switchSession，于是没有任何
    // 路径会把它读回来。统一走 hydrate() 补上。
    if (prevEnabled !== this.config.historyEnabled) {
      if (this.config.historyEnabled) {
        this.hydrate()
        if (this.history.length > 0) this.persistCurrent()
      } else {
        this.history = []
      }
      return
    }

    if (this.history.length > nextCap) {
      this.sortAndClamp()
      this.persistCurrent()
    }
  }

  /**
   * 核心排序与容量裁剪中枢：
   * 1. 仅对同一时间戳下完全重复的事件进行合并（防止并发重复吸收完全同一事件），允许用户在不同时间发出相同提示词；
   * 2. 严格按毫秒时间戳 time 单调升序排序（最早在前，最新在末尾）；同毫秒时按 seq 升序决胜；
   * 3. 严格按 maxHistoryItems 容量截断（保留最新的一端）。
   */
  private sortAndClamp(): void {
    if (this.history.length <= 1) return

    // 1. 优先按权威 seq 强去重；当无 seq 时按同一时刻（同文本+同时间戳）合并
    const deduplicated: HistoryRecord[] = []
    for (const record of this.history) {
      const dupIdx = deduplicated.findIndex((d) => {
        // seq 是「单个会话事件日志」的偏移量（dsh-session/lib/types/session.d.ts:90
        // 明写 always the log length，index.js:563 要求从 0 连续），每会话各自从 0 起。
        // 跨会话（globalHistory）拿它当全局主键时，A 的 seq=1 会把 B 的 seq=1 吞掉。
        if (!this.config.globalHistory && d.seq !== undefined && record.seq !== undefined && d.seq > 0 && record.seq > 0) {
          return d.seq === record.seq
        }
        if (d.text === record.text) {
          if (d.time === record.time) return true
          // 仅当恰好一方为乐观草稿（无 seq）而另一方为正式节点（有 seq）时，5 秒内执行回声对齐
          const oneOptimistic = (d.seq === undefined && record.seq !== undefined) || (d.seq !== undefined && record.seq === undefined)
          if (oneOptimistic && Math.abs(d.time - record.time) <= 5000) {
            return true
          }
        }
        return false
      })

      if (dupIdx === -1) {
        deduplicated.push(record)
      } else {
        const existing = deduplicated[dupIdx]
        if (existing !== undefined) {
          const mergedSeq = existing.seq ?? record.seq
          const mergedTime = record.time > 0 ? record.time : existing.time
          deduplicated[dupIdx] = {
            text: existing.text,
            time: mergedTime,
            ...(mergedSeq !== undefined ? { seq: mergedSeq } : {}),
          }
        }
      }
    }

    // 2. 严格按时间戳 time 升序排序；时间相同按 seq 升序决胜
    deduplicated.sort((a, b) => {
      if (a.time !== b.time) return a.time - b.time
      return (a.seq ?? 0) - (b.seq ?? 0)
    })

    const cap = this.config.maxHistoryItems
    this.history = deduplicated.slice(-cap)
  }

  /** 切换会话上下文：重置所有瞬态状态机，按单会话/全局模式恢复历史环 */
  public switchSession(sessionId: string): void {
    this.browse = { step: 0, saved: '', lastSet: null }
    this.picker = null
    this.lastEscape = 0

    if (!this.config.historyEnabled) {
      this.history = []
      this.currentSessionId = sessionId
      return
    }

    if (this.config.globalHistory) {
      // 全局环与具体会话无关，但必须真的读一次盘。早先这里只设 id 就返回，
      // 于是「先翻转 globalHistory 再绑定会话」会让历史环永远空着。
      this.currentSessionId = sessionId
      this.hydrate()
      return
    }

    // 单会话模式：暂存当前会话历史
    if (this.currentSessionId !== null) {
      this.sessionHistories.set(this.currentSessionId, [...this.history])
    }

    this.currentSessionId = sessionId
    let sessionRecords = this.sessionHistories.get(sessionId)
    if (sessionRecords === undefined) {
      const loaded = [...this.storage.load(sessionId)]
      const cap = this.config.maxHistoryItems
      sessionRecords = [...loaded.slice(-cap)]
      this.sessionHistories.set(sessionId, sessionRecords)
    }
    this.history = sessionRecords
    this.sortAndClamp()
    if (this.history.length > 0) {
      this.persistCurrent()
    }
  }

  /**
   * 平滑向下兼容迁移：
   * 当且仅当当前会话在宿主侧已存在历史消息、且本地没有任何存储时，才从旧版本全局存储无损继承，杜绝污染全新会话。
   */
  public inheritLegacyGlobalIfEligible(hasHostMessages: boolean): boolean {
    if (!this.config.historyEnabled || this.config.globalHistory) return false
    if (!hasHostMessages || this.currentSessionId === null || this.history.length > 0) return false

    const legacyGlobal = this.storage.load()
    if (legacyGlobal.length > 0) {
      const cap = this.config.maxHistoryItems
      this.history = [...legacyGlobal.slice(-cap)]
      this.sortAndClamp()
      this.persistCurrent()
      return true
    }
    return false
  }

  /** 主动录入用户提交的完整长文本（即发即入库、时间戳排序、容量裁剪、本地持久化） */
  public recordPrompt(text: string, time?: number, seq?: number): void {
    if (!this.config.historyEnabled) return
    const trimmed = text.trim()
    if (trimmed === '') return
    if (this.config.ignoreLeadingSpace && text.startsWith(' ')) return

    const recordTime = typeof time === 'number' && time > 0 ? time : this.clock.wallClockNow()
    // 入库一律写规范化后的 trimmed：宿主回声是 trim 过的（nodes.ts 的
    // extractedText.trim()），写原始 draft（含尾随换行）会让同一条提示词
    // 变成「带换行」与「不带换行」两条并存，回声永远对不上。
    const record: HistoryRecord = seq !== undefined
      ? { text: trimmed, time: recordTime, seq }
      : { text: trimmed, time: recordTime }

    // Claude Code 规范：连续相同提示词提交折叠去重（无论间隔多久只留最新一条）
    const last = this.history[this.history.length - 1]
    if (last !== undefined && last.text === trimmed) {
      if (recordTime > last.time || (seq !== undefined && last.seq === undefined)) {
        this.history[this.history.length - 1] = {
          ...last,
          time: recordTime > last.time ? recordTime : last.time,
          ...(seq !== undefined ? { seq } : {}),
        }
        this.persistCurrent()
      }
      return
    }

    this.history.push(record)
    this.sortAndClamp()
    this.persistCurrent()
  }

  /**
   * 周期性增量旧消息补充中枢：
   * 无论旧消息是滚动加载还是异步回声，增量补充未记录条目并按时间戳单调升序严格对齐。
   * @returns 是否产生了实际新增或时序更新
   */
  public supplementMessages(
    messages: ReadonlyArray<{ seq: number; text: string | null; time: number; leadingSpace?: boolean }>,
  ): boolean {
    if (!this.config.historyEnabled || messages.length === 0) return false
    const ignoreSpace = this.config.ignoreLeadingSpace ?? false
    let mutated = false

    for (const msg of messages) {
      if (msg.text === null || msg.text.trim() === '') continue
      // 前导空格要读原始文本的标志位。msg.text 已是 trim 后的正文，
      // 对它做 startsWith(' ') 恒为 false，等于隐私约定完全失效。
      // 同时保留对旧形态（调用方直接给带空格的 text）的识别，避免外部
      // 传老形状对象时隐私守卫突然失灵。
      if (ignoreSpace && (msg.leadingSpace === true || msg.text.startsWith(' '))) continue

      // 1. 优先按权威序号 seq 匹配（单会话中 seq > 0 是绝对唯一真源）。
      //    globalHistory 下 seq 仍是每会话独立的偏移量，不是全局主键，跳过该匹配。
      let existingIndex = !this.config.globalHistory && msg.seq > 0
        ? this.history.findIndex((h) => h.seq === msg.seq)
        : -1

      // 2. 若未按 seq 命中，尝试与相同文本的已有记录对齐（处理本地乐观入库条目或同时间事件）
      if (existingIndex === -1) {
        existingIndex = this.history.findIndex((h) => {
          if (h.text !== msg.text) return false
          // 如果已有条目尚未关联 seq，且两者时间非常接近（5秒内）或一方为 0
          if (h.seq === undefined) {
            if (msg.time === 0 || h.time === 0) return true
            return Math.abs(h.time - msg.time) <= 5000
          }
          // 如果双方都有不同 seq，说明是用户在不同时刻发出的相同文本，不合并
          return false
        })
      }

      if (existingIndex === -1) {
        // 全新条目：确定持久化时间戳（若宿主给出 > 0 则用宿主时间，否则用当前时钟）
        const msgTime = msg.time > 0 ? msg.time : this.clock.wallClockNow()
        this.history.push(msg.seq > 0 ? { text: msg.text, time: msgTime, seq: msg.seq } : { text: msg.text, time: msgTime })
        mutated = true
      } else {
        // 已有条目：执行融合与字段更新
        const existing = this.history[existingIndex]
        if (existing !== undefined) {
          let itemUpdated = false
          let nextSeq = existing.seq
          let nextTime = existing.time

          if (existing.seq === undefined && msg.seq > 0) {
            nextSeq = msg.seq
            itemUpdated = true
          }
          if (msg.time > 0 && existing.time !== msg.time) {
            nextTime = msg.time
            itemUpdated = true
          }

          if (itemUpdated) {
            this.history[existingIndex] = {
              text: existing.text,
              time: nextTime,
              ...(nextSeq !== undefined ? { seq: nextSeq } : {}),
            }
            mutated = true
          }
        }
      }
    }

    if (mutated) {
      this.sortAndClamp()
      this.persistCurrent()
    }
    return mutated
  }

  /** 移除会话：清理内存与持久化存储中的对应会话条目 */
  public cleanupSession(sessionId: string): void {
    this.sessionHistories.delete(sessionId)
    this.storage.remove?.(sessionId)
    if (this.currentSessionId === sessionId) {
      this.history = []
      this.browse = { step: 0, saved: '', lastSet: null }
      this.picker = null
    }
  }

  /** 统一将当前活跃历史落盘到对应的全局或会话 Storage */
  private persistCurrent(): void {
    if (this.config.globalHistory) {
      this.storage.save(this.history)
    } else if (this.currentSessionId !== null) {
      this.sessionHistories.set(this.currentSessionId, [...this.history])
      this.storage.save(this.history, this.currentSessionId)
    }
  }

  /** 吸收宿主消息流（委托给增量补充中枢） */
  public ingestMessages(
    messages: ReadonlyArray<{ seq: number; text: string | null; time: number; leadingSpace?: boolean }>,
  ): void {
    this.supplementMessages(messages)
  }

  /**
   * 响应草稿变更：
   * 1. 浏览态下：感知用户手动编辑（脱离浏览状态机）；
   * 2. 搜索态下：计算输入法差量搜索词并刷新面板快照。
   */
  public onDraftChange(currentDraft: string): EngineAction {
    // 浏览态：如果当前草稿既不是空也不是上次插件写入的文本，说明用户手动修改了，脱离历史链
    if (this.browse.step !== 0 && currentDraft !== this.browse.lastSet) {
      this.browse = { step: 0, saved: '', lastSet: null }
    }

    // 搜索态：差量更新
    if (this.picker !== null) {
      if (this.picker.seen === currentDraft) return { type: 'none' }
      this.picker.seen = currentDraft
      const origin = this.picker.origin
      const query = currentDraft.startsWith(origin) ? currentDraft.slice(origin.length) : currentDraft
      this.picker.query = query
      this.picker.highlight = 0
      const snapshot = this.getSearchSnapshot()
      return snapshot !== null ? { type: 'show-panel', snapshot } : { type: 'none' }
    }

    return { type: 'none' }
  }

  /**
   * 统一键盘调度中枢：判定事件是否消费，并产出明确的声明式动作。
   */
  public onKeyDown(ctx: KeyInputContext): { handled: boolean; action: EngineAction } {
    if (!this.config.historyEnabled) return { handled: false, action: { type: 'none' } }
    if (ctx.isComposing) return { handled: false, action: { type: 'none' } }

    const isCtrlR = (ctx.key === 'r' || ctx.key === 'R') && Boolean(ctx.ctrlKey) && !ctx.metaKey && !ctx.altKey
    const isUp = (ctx.key === 'ArrowUp' && !ctx.shiftKey && !ctx.ctrlKey && !ctx.metaKey && !ctx.altKey) ||
                 ((ctx.key === 'p' || ctx.key === 'P') && Boolean(ctx.ctrlKey) && !ctx.shiftKey && !ctx.metaKey && !ctx.altKey)
    const isDown = (ctx.key === 'ArrowDown' && !ctx.shiftKey && !ctx.ctrlKey && !ctx.metaKey && !ctx.altKey) ||
                   ((ctx.key === 'n' || ctx.key === 'N') && Boolean(ctx.ctrlKey) && !ctx.shiftKey && !ctx.metaKey && !ctx.altKey)

    // ----------------- 模式 A：搜索面板开启中 -----------------
    if (this.picker !== null) {
      if (ctx.key === 'Escape') {
        return { handled: true, action: this.cancelSearch() }
      }
      if (ctx.key === 'Enter' || ctx.key === 'Tab') {
        return { handled: true, action: this.acceptSearch() }
      }
      if (isCtrlR || isUp || isDown || ctx.key === 'Home' || ctx.key === 'End') {
        const snapshot = this.getSearchSnapshot()
        if (snapshot === null || snapshot.total === 0) return { handled: true, action: { type: 'none' } }
        let nextIndex = snapshot.highlight
        if (isUp) nextIndex = clampIndex(snapshot.highlight, -1, snapshot.total)
        else if (isCtrlR || isDown) nextIndex = clampIndex(snapshot.highlight, 1, snapshot.total)
        else if (ctx.key === 'Home') nextIndex = 0
        else if (ctx.key === 'End') nextIndex = snapshot.total - 1

        this.picker.highlight = nextIndex
        const nextSnapshot = this.getSearchSnapshot()
        return {
          handled: true,
          action: nextSnapshot !== null ? { type: 'show-panel', snapshot: nextSnapshot } : { type: 'none' },
        }
      }
      // 其余按键放行给输入框草稿处理（驱动 onDraftChange 差量搜索）
      return { handled: false, action: { type: 'none' } }
    }

    // ----------------- 模式 B：面板关闭状态 -----------------

    // Claude Code 规范：Ctrl+R 唤起交互式反向历史搜索
    if (isCtrlR) {
      if (this.history.length === 0) return { handled: true, action: { type: 'none' } }
      return { handled: true, action: this.openSearch(ctx.currentDraft) }
    }

    // 非 Esc 键立即清零待定 Esc 态（Primed Reset）
    if (ctx.key !== 'Escape') {
      this.lastEscape = 0
    } else {
      // Esc 键分支
      if (!this.config.doubleEsc) {
        this.lastEscape = 0
        return { handled: false, action: { type: 'none' } }
      }

      const now = this.clock.monotonicNow()
      const doubled = isDoubleEscape(this.lastEscape, now)

      if (ctx.currentDraft !== '') {
        // 分支 1：非空草稿双击清空
        if (doubled) {
          this.lastEscape = 0
          if (ctx.currentDraft.trim() !== '') {
            this.appendManualDraft(ctx.currentDraft)
          }
          this.browse = { step: 0, saved: '', lastSet: null }
          return { handled: true, action: { type: 'set-draft', text: '', caret: 'start' } }
        }
        // 第一次 Esc：记时并不拦截，提示再按一次
        this.lastEscape = now
        return { handled: false, action: { type: 'flash-hint', hintKey: 'esc.again' } }
      } else if (this.history.length > 0) {
        // 分支 2：空草稿双击唤起历史列表
        if (doubled) {
          this.lastEscape = 0
          return { handled: true, action: this.openSearch(ctx.currentDraft) }
        }
        this.lastEscape = now
        return { handled: false, action: { type: 'none' } }
      } else {
        this.lastEscape = 0
        return { handled: false, action: { type: 'none' } }
      }
    }

    // 方向键（Up/Down）与 Readline/Emacs 键（Ctrl+P/Ctrl+N）：Claude Code 规范浏览历史
    if (!isUp && !isDown) {
      return { handled: false, action: { type: 'none' } }
    }
    if (this.history.length === 0) {
      return { handled: false, action: { type: 'none' } }
    }

    // Up / Ctrl+P：首行接管，逐条往回
    if (isUp) {
      if (!ctx.isCaretOnFirstLine) return { handled: false, action: { type: 'none' } }
      const next = upStep(this.browse.step, this.history.length)
      if (this.browse.step === 0) {
        this.browse = { step: next, saved: ctx.currentDraft, lastSet: null }
      } else if (next === this.browse.step) {
        // 已经到最旧一条：到底不环绕，保持不变
        return { handled: true, action: { type: 'none' } }
      } else {
        this.browse = { ...this.browse, step: next }
      }
      const entry = this.history[atStep(next, this.history.length)]
      const text = entry !== undefined ? entry.text : ''
      this.browse.lastSet = text
      return { handled: true, action: { type: 'set-draft', text, caret: 'start' } }
    }

    // Down / Ctrl+N：未浏览时不拦截；末行接管，递减恢复草稿
    if (this.browse.step === 0) return { handled: false, action: { type: 'none' } }
    if (!ctx.isCaretOnLastLine) return { handled: false, action: { type: 'none' } }
    const next = downStep(this.browse.step)
    if (next === 0) {
      const saved = this.browse.saved
      this.browse = { step: 0, saved: '', lastSet: saved }
      return { handled: true, action: { type: 'set-draft', text: saved, caret: 'end' } }
    }
    this.browse = { ...this.browse, step: next }
    const entry = this.history[atStep(next, this.history.length)]
    const text = entry !== undefined ? entry.text : ''
    this.browse.lastSet = text
    return { handled: true, action: { type: 'set-draft', text, caret: 'end' } }
  }

  /** 打开搜索面板 */
  public openSearch(origin: string): EngineAction {
    this.picker = { query: '', highlight: 0, origin, seen: origin }
    const snapshot = this.getSearchSnapshot()
    return snapshot !== null ? { type: 'show-panel', snapshot } : { type: 'none' }
  }

  /** 面板提交：选定历史项回填草稿并关闭面板 */
  public acceptSearch(index?: number): EngineAction {
    if (this.picker === null) return { type: 'none' }
    const snapshot = this.getSearchSnapshot()
    if (snapshot === null || snapshot.hits.length === 0) {
      this.picker = null
      return { type: 'hide-panel' }
    }

    const hitIndex = index !== undefined ? index : snapshot.highlight
    const targetEntryIdx = snapshot.hits[hitIndex]
    if (targetEntryIdx === undefined) {
      this.picker = null
      return { type: 'hide-panel' }
    }
    const targetText = this.history[targetEntryIdx]?.text ?? ''
    this.picker = null
    this.browse = { step: 0, saved: '', lastSet: targetText }
    return { type: 'set-draft', text: targetText, caret: 'end' }
  }

  /** 面板取消：无损恢复打开面板时的 origin 草稿并关闭面板 */
  public cancelSearch(): EngineAction {
    if (this.picker === null) return { type: 'none' }
    const origin = this.picker.origin
    this.picker = null
    return { type: 'set-draft', text: origin, caret: 'end' }
  }

  /** 获取当前只读搜索快照 */
  public getSearchSnapshot(): SearchSnapshot | null {
    if (this.picker === null) return null
    const query = this.picker.query
    // 从最新向最旧匹配
    const reversed = [...this.history].reverse()
    const strings = reversed.map((e) => e.text)
    const reversedHits = this.config.fuzzyMatch ? fuzzyMatchesOf(strings, query) : matchesOf(strings, query)
    const total = this.history.length
    // 换算回原始 history 下标
    const originalHits = reversedHits.map((rIdx) => total - 1 - rIdx)
    const highlight = clampIndex(this.picker.highlight, 0, originalHits.length)
    return {
      query,
      highlight,
      hits: originalHits,
      entries: this.history,
      total: originalHits.length,
    }
  }

  /** 手动把双击清空的有效草稿存入历史 */
  private appendManualDraft(text: string): void {
    if (this.config.ignoreLeadingSpace && text.startsWith(' ')) return
    const globalOn = this.config.globalHistory
    const cap = this.config.maxHistoryItems

    if (globalOn
      ? !this.history.some((e) => e.text === text)
      : this.history[this.history.length - 1]?.text !== text) {
      this.history.push({ text, time: this.clock.wallClockNow() })
    }
    if (this.history.length > cap) {
      this.history.splice(0, this.history.length - cap)
    }
    // 统一走 persistCurrent：它按 globalHistory 分流到全局键或会话键，
    // 并同步 sessionHistories。
    //
    // 早先这里只写 `if (globalOn) storage.save(...)`，于是默认配置
    // （globalHistory: false）下，双击 Esc 存下的草稿只活在内存里——
    // 刷新页面或切走会话再切回来就永久消失。用户主动按快捷键保存的内容
    // 静默丢失，且界面有反馈、不报错。
    this.persistCurrent()
  }
}