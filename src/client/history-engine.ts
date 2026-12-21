/**
 * PromptHistoryEngine: 终端提示词历史的核心无头状态机（深模块）。
 *
 * 彻底脱离 React 声明周期与 DOM 环境，纯数据驱动：
 * 1. 历史环存储：容量上限 FIFO 截断、会话滑动窗口 seq 去重、跨会话全环去重 vs 单会话相邻去重；
 * 2. 上下键浏览：Claude Code 风格浏览步进、到底不环绕、输入恢复与用户手动编辑失效脱离；
 * 3. 双击 Esc 状态机：800ms 单调时钟黄金判定窗口、任意非 Esc 按键打断待定态（Primed Reset）；
 * 4. 搜索面板状态机：差量搜索词提取、子序列模糊匹配、两端夹取导航、无损还原基准草稿；
 * 5. 隐私与过滤：ignoreLeadingSpace 前导空格不存历史，含已被宿主 trim 的回声路径。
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
  /** 全局历史的来源会话标识：seq 只在单个会话内唯一，跨会话去重必须看它。 */
  readonly sourceSessionId?: string | undefined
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
  /**
   * 写入历史；返回 false 表示写入失败（如 localStorage 配额超限），
   * 调用方必须据此保留旧数据。返回 undefined 的旧实现按成功处理。
   *
   * protectScope：即使写入的是全局键，也要保护不被淘汰的当前会话键。
   */
  save(records: readonly HistoryRecord[], scope?: string, protectScope?: string): boolean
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

/**
 * 搜索浮层一次最多渲染的命中行数。
 *
 * 上限属于「可导航视图」而非渲染细节：高亮只能在可见行里移动，否则
 * End/方向键会把高亮推到没渲染的下标上，Enter 采纳的条目与屏幕上
 * aria-selected 的条目不是同一条（所见非所得）。浮层从这里导入同一常量，
 * 两边不再各写一个 200。
 */
export const SEARCH_VIEW_LIMIT = 200

function storageKey(scope?: string): string {
  return scope !== undefined && scope !== '' ? `${STORAGE_PREFIX}.session:${scope}` : `${STORAGE_PREFIX}.global`
}

/** 保留的会话历史键上限（不含 global 键与当前会话）。 */
const MAX_STORED_SESSIONS = 50

/**
 * 被忽略提示词的回声匹配窗口：消息时间与提交时刻相差不超过它才视为同一条回声。
 * 这是匹配条件，不是指纹寿命（pending 不按 TTL 过期）。
 */
const IGNORED_ECHO_WINDOW_MS = 10_000

/**
 * 隐私回声护栏的独立存储键：不占 dsh-prompt-history.session: 前缀，
 * 不会被会话淘汰清理，也不混进历史数组污染显示与搜索。
 */
const ECHO_GUARD_KEY = 'dsh-prompt-history.echo-guard'

/** 待匹配的忽略指纹：只含会话标识、非加密等值指纹（不抗字典攻击）与提交时刻，绝不存原文。 */
interface EchoGuardPending {
  sessionId: string
  digest: string
  submittedAt: number
}

/** 持久回声护栏：pending 按消息时间窗口匹配、不按墙钟 TTL 丢弃；suppressed 是已确认忽略的 `会话:seq` 身份。 */
interface EchoGuardState {
  pending: EchoGuardPending[]
  suppressed: string[]
}

/**
 * 淘汰超出上限的会话历史键。
 *
 * localStorage 没有可靠的键龄信息，这里用「枚举顺序 + 跳过受保护键」近似 LRU：
 * 浏览器实现通常按插入顺序枚举，所以先出现的更可能是旧会话。精确 LRU 需要给
 * 每个键单独记 lastAccess，会改变数据结构、增加写入量，收益不成比例——先用
 * 一个有界上限把「无限增长」堵住，够用即可。
 *
 * @param currentScope - 本次正在写入的作用域（其键绝不能被淘汰）。
 * @param protectScope - 额外保护的会话作用域：写全局键时当前会话键仍必须保住，
 *   否则切回单会话模式时它的历史已被淘汰。
 */
export function evictOldSessions(currentScope?: string, protectScope?: string): void {
  try {
    const protectedKeys = new Set<string>([storageKey(currentScope)])
    if (protectScope !== undefined && protectScope !== '') protectedKeys.add(storageKey(protectScope))
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key !== null && key.startsWith(`${STORAGE_PREFIX}.session:`) && !protectedKeys.has(key)) {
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

/**
 * 默认存储驱动：直接读写 localStorage。
 *
 * 导出给测试用：MockStorage 只复刻接口形状，旧格式归一化、坏 JSON 容错、
 * 配额失败返回 false 与会话键淘汰这些真实语义只有它自己才有。
 */
export const DEFAULT_STORAGE: StorageDriver = {
  load: (scope?: string) => {
    try {
      if (typeof localStorage === 'undefined') return []
      const raw = localStorage.getItem(storageKey(scope))
      if (raw === null) return []
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed
        .map((item: unknown): HistoryRecord | null => {
          if (typeof item === 'string') return { text: item, time: 0 }
          if (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string') {
            const time = typeof (item as { time?: unknown }).time === 'number' ? (item as { time: number }).time : 0
            // seq 是权威序号，必须随记录往返：丢了它，刷新后强去重与回声
            // 精确对齐就退化为「文本 + 5 秒近似」。坏值（NaN、字符串等）丢弃。
            const rawSeq = (item as { seq?: unknown }).seq
            const seq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : undefined
            const rawSource = (item as { sourceSessionId?: unknown }).sourceSessionId
            const sourceSessionId = typeof rawSource === 'string' && rawSource !== '' ? rawSource : undefined
            return {
              text: (item as { text: string }).text,
              time,
              ...(seq !== undefined ? { seq } : {}),
              ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
            }
          }
          return null
        })
        .filter((e): e is HistoryRecord => e !== null)
    } catch {
      return []
    }
  },
  save: (records, scope?: string, protectScope?: string) => {
    try {
      if (typeof localStorage === 'undefined') return true
      // 先写后淘汰：写入失败（典型是配额超限）时，其它会话已存的历史必须
      // 原样保留。反过来先淘汰再写，失败一次就会「新历史没存下、旧会话的
      // 历史却已被删掉」，违反 StorageDriver「失败保留旧数据」的契约，
      // 用户刷新后那些会话的历史会真的消失。
      localStorage.setItem(storageKey(scope), JSON.stringify(records))
      // 全局预算：本插件的键按会话各存一份，单会话有 maxHistoryItems 约束，
      // 但会话数没有上限。长期使用 + 频繁切换会话会让 localStorage 一路涨到
      // 配额顶。写入成功后再淘汰最旧的会话键；protectScope 保住当前会话。
      evictOldSessions(scope, protectScope)
      return true
    } catch (e) {
      // 不再完全静默：配额超限是「写入悄悄失效」类问题，留一条可排查的痕迹。
      if (typeof console !== 'undefined') {
        console.debug('[dsh-prompt-history] 历史写入失败（可能是 localStorage 配额）:', e)
        return false
      }
      return false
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

/**
 * 把引号块两侧的宿主分隔空行归一到草稿投影形态，只用于回声对齐比较。
 *
 * 宿主发送前用 serializeDraftPrompt 在引号块两侧插入 QUOTE_SEPARATOR（两个换行）
 * 再 trim（ui-conversation/src/client/input/prompt.ts）；而草稿投影里引号节点的
 * getTextContent 只返回 formatQuoteText，不带分隔符（QuoteNode.tsx）。同一条提示词
 * 的「草稿原文」与「宿主回声」因此差一对空行，逐字比较必然对不上。
 *
 * 两次替换各自只去掉一个分隔空行：用户自己在引号旁敲的换行必须保留。
 */
function quoteEchoComparable(text: string): string {
  return text
    .replace(/(^|\n)(> ?[^\n]*)\n\n/g, '$1$2')
    .replace(/\n\n(?=>)/g, '\n')
}

/** 回声对齐用的文本等价：逐字相等，或归一引号分隔空行后相等。 */
function sameEchoText(a: string, b: string): boolean {
  return a === b || quoteEchoComparable(a) === quoteEchoComparable(b)
}

/** 全局模式下两条记录是否来自同一已知来源会话；来源未知一律不视为同源。 */
function sameSource(a: HistoryRecord, b: HistoryRecord): boolean {
  return a.sourceSessionId !== undefined && a.sourceSessionId === b.sourceSessionId
}

/** 读取持久回声护栏；无 localStorage、坏 JSON 或未知版本时安全降级为空状态。 */
function readEchoGuard(): EchoGuardState {
  try {
    if (typeof localStorage === 'undefined') return { pending: [], suppressed: [] }
    const raw = localStorage.getItem(ECHO_GUARD_KEY)
    if (raw === null) return { pending: [], suppressed: [] }
    const parsed = JSON.parse(raw) as { v?: unknown; pending?: unknown; suppressed?: unknown } | null
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1) return { pending: [], suppressed: [] }
    const pending: EchoGuardPending[] = []
    if (Array.isArray(parsed.pending)) {
      for (const item of parsed.pending) {
        if (item === null || typeof item !== 'object') continue
        const entry = item as { sessionId?: unknown; digest?: unknown; submittedAt?: unknown }
        if (typeof entry.sessionId !== 'string' || typeof entry.digest !== 'string') continue
        if (typeof entry.submittedAt !== 'number' || !Number.isFinite(entry.submittedAt)) continue
        pending.push({ sessionId: entry.sessionId, digest: entry.digest, submittedAt: entry.submittedAt })
      }
    }
    const suppressed: string[] = []
    if (Array.isArray(parsed.suppressed)) {
      for (const item of parsed.suppressed) {
        if (typeof item === 'string' && item !== '') suppressed.push(item)
      }
    }
    return { pending, suppressed }
  } catch {
    return { pending: [], suppressed: [] }
  }
}

/** 写入持久回声护栏：只写无明文摘要与事件身份；配额/隐私模式失败时保留内存抑制。 */
function writeEchoGuard(state: EchoGuardState): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(ECHO_GUARD_KEY, JSON.stringify({ v: 1, pending: state.pending, suppressed: state.suppressed }))
  } catch {
    // ponytail: 写入失败（配额/隐私模式）仅失去刷新后的抑制，内存护栏仍生效。
  }
}

/** 合并盘上与内存护栏：多标签页共享同一键，只做并集，不回退已新增条目。 */
function mergeEchoGuard(disk: EchoGuardState, memory: EchoGuardState): EchoGuardState {
  const pending: EchoGuardPending[] = []
  const seenPending = new Set<string>()
  for (const entry of [...disk.pending, ...memory.pending]) {
    const key = `${entry.sessionId}\u0000${entry.digest}\u0000${entry.submittedAt}`
    if (seenPending.has(key)) continue
    seenPending.add(key)
    pending.push(entry)
  }
  const suppressed: string[] = []
  const seenSuppressed = new Set<string>()
  for (const key of [...disk.suppressed, ...memory.suppressed]) {
    if (seenSuppressed.has(key)) continue
    seenSuppressed.add(key)
    suppressed.push(key)
  }
  return { pending, suppressed }
}

/**
 * 被忽略提示词的短期等值摘要：只用于回声匹配，不保存原文。
 *
 * ponytail: 同步双路 FNV-1a 加长度，够短期等值匹配；抗字典攻击或跨设备隐私
 * 需升级宿主保留原始前导空白元数据或加密存储。
 */
function echoDigest(text: string): string {
  const s = quoteEchoComparable(text.trim())
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16)}:${h2.toString(16)}:${s.length}`
}

export class PromptHistoryEngine {
  private config: PromptHistoryConfig
  private readonly storage: StorageDriver
  private readonly clock: EngineClock

  private history: HistoryRecord[] = []
  private currentSessionId: string | null = null
  /** cleanupSession 解绑当前会话后的迟到输入闸门；重新 switchSession 绑定即复位。 */
  private detached = false
  private sessionHistories: Map<string, HistoryRecord[]> = new Map()
  private browse: { step: number; saved: string; lastSet: string | null } = {
    step: 0,
    saved: '',
    lastSet: null,
  }
  private picker: {
    query: string
    highlight: number
    origin: string
    seen: string
    /**
     * 最近一次发布给浮层的命中身份，按渲染顺序排列（与浮层最多渲染的
     * SEARCH_VIEW_LIMIT 行一一对应）。
     *
     * 浮层行来自上一次渲染，而 supplementMessages / 1.5 秒巡检只更新历史、
     * 不重绘浮层。采纳若现算新快照，Enter 会选中屏幕高亮之外的条目，点击
     * 也会按旧下标映射到别的条目。记住「对外发布过什么」，采纳时按身份回查。
     */
    published: readonly HistoryRecord[]
  } | null = null
  private lastEscape: number = 0

  /**
   * 隐私回声护栏（PH-A-F01）：待匹配指纹与已确认忽略事件身份，按会话隔离。
   *
   * 提交时插件拿到的是原始草稿（可能带前导空格），可以当场拦截；但宿主的
   * 消息回声在发送前已被 trimStart（ui-conversation 的 prompt.ts），
   * leadingSpace 恒为 false，同一条提示词会经消息 effect 与 1.5 秒巡检
   * 重新流回来。护栏独立持久化且只含非加密等值指纹（不抗字典攻击）与事件身份，覆盖刷新、
   * 重挂载、多标签页与已挂载第二实例；无 localStorage 时退化为纯内存。
   */
  private echoGuard: EchoGuardState = { pending: [], suppressed: [] }

  constructor(config: PromptHistoryConfig, storage?: StorageDriver, clock?: EngineClock) {
    this.config = { ...config }
    this.storage = storage ?? DEFAULT_STORAGE
    this.clock = clock ?? DEFAULT_CLOCK

    // 初始化时若开启跨会话记忆，从存储载入历史并裁剪
    if (this.config.historyEnabled && this.config.globalHistory) {
      this.hydrate()
    }
    if (this.config.ignoreLeadingSpace) this.loadEchoGuard()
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
      this.rememberSession(this.currentSessionId, loaded)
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
    const prevIgnore = this.config.ignoreLeadingSpace ?? false
    this.config = { ...this.config, ...patch }
    const nextCap = this.config.maxHistoryItems
    const nextGlobal = this.config.globalHistory
    const nextIgnore = this.config.ignoreLeadingSpace ?? false

    if (prevIgnore !== nextIgnore) {
      // 任一方向翻转都不复用旧 pending：关闭时清未消费指纹，重开时不复活；
      // 已确认的 suppressed 身份保留，重开后同一敏感事件重放仍不得入库。
      this.loadEchoGuard()
      this.echoGuard = { pending: [], suppressed: this.echoGuard.suppressed }
      this.writeEchoGuardNow()
    }

    // globalHistory 翻转必须做数据迁移，否则下一次 persistCurrent 会静默覆盖
    // 另一侧的存储：关→开时用当前会话列表覆盖全局键、开→关时用全局列表覆盖
    // 会话键。两条路径都只需在设置卡点一下开关就会触发，且不可恢复。
    //
    // 迁移只是把已有历史在存储位置之间搬运，不记录任何新历史，所以与总开关
    // 无关：historyEnabled 关闭期间也必须照做。否则全局历史会滞留在被放弃的
    // 键里，重新开启后 hydrate() 读的是另一侧键，历史在界面与会话里永久消失。
    // 关闭期间历史环已被清空，迁移的数据源改为存储本身（见下方开→关分支）。
    //
    // 迁移发生在同一次配置补丁里时，不能提前 return：设置卡预设一次性写 9 个
    // 字段，globalHistory 与 historyEnabled 会同时翻转，返回会跳过下面的
    // 浏览/搜索/Esc 复位与总开关载入分支（实测出现历史不载入、picker 卡在
    // searching 无法关闭两种故障）。用 migrated 记录本次是否已迁移，供下面决定
    // 还要不要再 hydrate。
    let migrated = false
    if (prevGlobal !== nextGlobal && this.currentSessionId !== null) {
      if (nextGlobal) {
        // 关 → 开：把全局存储里已有的记录并入当前列表，按时间/序号去重排序。
        const stored = this.storage.load()
        // 当前活跃会话的单会话旧记录没有来源标识：迁移到全局时必须归属当前会话，
        // 否则同会话回声与相邻同文会被当作未知来源另立条目，导致内存与盘面重复。
        // stored 里的旧全局未知来源记录保持未知，仍只合并字段完全相同的副本。
        const sessionId = this.currentSessionId
        // 总开关关闭期间历史环已被清空，当前会话键本身才是唯一的数据源：只读
        // 内存会把这段历史留在被放弃的会话键里，重新开启后全局模式看不到它。
        // 与下方开→关分支在关闭期间直接读全局键的理由完全对称。
        const ring = prevEnabled
          ? this.history
          : [...this.storage.load(sessionId), ...this.history]
        const current = sessionId === null
          ? ring
          : ring.map((record) => record.sourceSessionId === undefined
              ? { ...record, sourceSessionId: sessionId }
              : record)
        this.history = [...stored, ...current]
        this.rememberSession(this.currentSessionId, this.history)
        this.sortAndClamp()
        if (this.persistCurrent() === false) {
          // 全局键没写进去：内存与会话键原样保留（不回滚、不删任何键），
          // 下次重试或刷新后仍可从会话键恢复。只留一条可排查的告警。
          if (typeof console !== 'undefined') {
            console.warn('[dsh-prompt-history] 开启跨会话记忆时写入全局历史失败，当前历史已保留在内存与会话键中')
          }
        }
      } else {
        // 开 → 关：先把全局列表与当前会话列表合并，落进会话键，成功后才清空全局键。
        //
        // 反过来「先删全局键、再写会话键」时，一次配额失败就会让整段历史永久
        // 消失：save 失败不抛错，旧实现根本无从得知。
        //
        // 总开关关闭期间 this.history 已被清空，全局键本身才是唯一的数据源：
        // 必须直接读它。否则会把「空列表」写进会话键、再删掉全局键，全局历史
        // 被永久丢光。
        //
        // 全局键是多实例共享的：只信内存环会把别的实例已写入、或本实例
        // 尚未 hydrate 的记录删掉（同文件 persistCurrent 已先读盘再合并）。
        // 所以这里始终以磁盘为数据源，与内存环按同一事件合并后再迁移。
        //
        // 全局环里的 seq 必须在合并前剥掉：seq 是「单个会话」日志的偏移量，
        // 不同会话各自从 0 起算。带进同一个列表后，sortAndClamp 的非 global
        // 规则会按 seq 判重，A 的 seq=1 会把 B 的 seq=1 永久吞掉。会话键那份
        // 的 seq 是同会话内的真值，保留。
        const globalRing = this.mergeGlobalRecords(this.storage.load(), this.history)
          .map(({ text, time }) => ({ text, time }))
        this.history = [...globalRing, ...this.storage.load(this.currentSessionId)]
        this.rememberSession(this.currentSessionId, this.history)
        this.sortAndClamp()
        if (this.persistCurrent() === false) {
          // 会话键没写进去：全局键必须原样保留，下次开启跨会话记忆还能读回来。
          if (typeof console !== 'undefined') {
            console.warn('[dsh-prompt-history] 关闭跨会话记忆时写入会话历史失败，已保留全局历史以免丢失')
          }
        } else {
          this.storage.remove?.('')
        }
      }
      // 总开关关闭时迁移只是存储搬运：搬完把内存环恢复为空，保持
      // 「关闭期间历史环为空」的既有不变量；重新开启后由 hydrate() 读回。
      if (!this.config.historyEnabled) this.history = []
      migrated = true
    }

    // historyEnabled 关 → 开：关闭期间绑定过会话时历史环已被清空，而三个读入口
    // 全带 historyEnabled 前置，同一会话也不会再次 switchSession，于是没有任何
    // 路径会把它读回来。统一走 hydrate() 补上。
    if (prevEnabled !== this.config.historyEnabled) {
      // 总开关翻转后旧的浏览位置、搜索面板与双击 Esc 计时全部失效：
      // 不复位的话，重新打开后的第一次 ↑ 会从旧 step 继续，↓ 回到 0 时
      // 还会用关闭前的旧草稿覆盖输入框当前内容。关闭时还必须收起 picker，
      // 否则浮层停在 searching，而 onKeyDown 已因总开关直接放行，Esc 也关不掉它。
      this.browse = { step: 0, saved: '', lastSet: null }
      this.picker = null
      this.lastEscape = 0
      if (this.config.historyEnabled) {
        // 同一次补丁里已做过迁移：迁移分支已经读写同一份存储并落盘，再 hydrate
        // 只会把刚迁走的另一侧键重新读回来或覆盖迁移结果。
        if (!migrated) {
          this.hydrate()
          if (this.history.length > 0) this.persistCurrent()
        }
      } else {
        this.history = []
      }
      return
    }

    if (this.history.length > nextCap) {
      this.sortAndClamp()
      this.persistCurrent()
      // 浏览步进是按旧容量记的：不夹取的话下一步 atStep 会越界返回 -1，
      // ↓ 分支把空串写回输入框，正在浏览的草稿被清空。
      this.browse.step = Math.min(this.browse.step, this.history.length)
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
      // seq 是「单个会话事件日志」的偏移量（dsh-session/lib/types/session.d.ts:90
      // 明写 always the log length，index.js:563 要求从 0 连续），每会话各自从 0 起。
      // 跨会话（globalHistory）拿它当全局主键时，A 的 seq=1 会把 B 的 seq=1 吞掉。
      let dupIdx = !this.config.globalHistory && record.seq !== undefined && record.seq > 0
        ? deduplicated.findIndex((d) => d.seq !== undefined && d.seq > 0 && d.seq === record.seq)
        : -1

      // 同文本对齐：同时间戳视为同一事件；回声与乐观条目之间还要求方向与最近。
      if (dupIdx === -1) {
        let bestDelta = Number.POSITIVE_INFINITY
        deduplicated.forEach((d, index) => {
          if (d.text !== record.text) return
          if (this.config.globalHistory) {
            // 全局：只允许同来源合并；来源未知的旧记录仅合并字段完全相同的副本。
            const bothUnknown = d.sourceSessionId === undefined && record.sourceSessionId === undefined
            const identicalLegacy = bothUnknown && d.time === record.time && d.seq === record.seq
            if (!sameSource(d, record) && !identicalLegacy) return
          }
          let delta: number
          if (d.time === record.time) {
            delta = 0
          } else if ((d.seq === undefined) !== (record.seq === undefined)) {
            // 恰好一方是带 seq 的正式回声、另一方是不带 seq 的乐观草稿：
            // 只允许回声对齐到「时间不晚于它」的乐观条目。没有方向约束时，
            // 一条旧回声会吞掉后来同文本的真实提交并改掉它的 seq，两次
            // 提交静默只剩一条。
            const echoTime = d.seq !== undefined ? d.time : record.time
            const optimisticTime = d.seq !== undefined ? record.time : d.time
            if (echoTime < optimisticTime) return
            delta = Math.abs(d.time - record.time)
            if (delta > 5000) return
          } else {
            return
          }
          // 多个候选时取时间差最小的一条：最接近的才是同一对乐观/回声。
          if (delta < bestDelta) {
            bestDelta = delta
            dupIdx = index
          }
        })
      }

      if (dupIdx === -1) {
        deduplicated.push(record)
      } else {
        const existing = deduplicated[dupIdx]
        if (existing !== undefined) {
          const mergedSeq = existing.seq ?? record.seq
          const mergedTime = record.time > 0 ? record.time : existing.time
          const mergedSource = existing.sourceSessionId ?? record.sourceSessionId
          deduplicated[dupIdx] = {
            text: existing.text,
            time: mergedTime,
            ...(mergedSeq !== undefined ? { seq: mergedSeq } : {}),
            ...(mergedSource !== undefined ? { sourceSessionId: mergedSource } : {}),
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
    this.detached = false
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
      this.rememberSession(this.currentSessionId, [...this.history])
    }

    this.currentSessionId = sessionId
    let sessionRecords = this.sessionHistories.get(sessionId)
    if (sessionRecords === undefined) {
      const loaded = [...this.storage.load(sessionId)]
      const cap = this.config.maxHistoryItems
      sessionRecords = [...loaded.slice(-cap)]
      this.rememberSession(sessionId, sessionRecords)
    }
    this.history = sessionRecords
    this.sortAndClamp()
    if (this.history.length > 0) {
      this.persistCurrent()
    }
  }

  /** 主动录入用户提交的完整长文本（即发即入库、时间戳排序、容量裁剪、本地持久化） */
  public recordPrompt(text: string, time?: number, seq?: number): void {
    if (!this.config.historyEnabled) return
    if (this.detached) return
    const trimmed = text.trim()
    if (trimmed === '') return
    if (this.config.ignoreLeadingSpace && text.startsWith(' ')) {
      // 只在提交时能看到原始前导空格（回声已被宿主 trim），趁现在留下
      // 文本指纹。时刻一律用本地墙钟：检查侧也用 wallClockNow 比较，
      // 而 recordPrompt 的 time 参数可能来自宿主时钟，两边不能混用。
      this.rememberIgnored(trimmed, this.clock.wallClockNow())
      return
    }

    const recordTime = typeof time === 'number' && time > 0 ? time : this.clock.wallClockNow()
    // 入库一律写规范化后的 trimmed：宿主回声是 trim 过的（nodes.ts 的
    // extractedText.trim()），写原始 draft（含尾随换行）会让同一条提示词
    // 变成「带换行」与「不带换行」两条并存，回声永远对不上。
    // 全局记录附来源会话标识：seq 是单会话事件日志偏移，跨会话同文/同 seq
    // 不能互相当作同一事件。
    const sourceSessionId = this.config.globalHistory ? (this.currentSessionId ?? undefined) : undefined
    const record: HistoryRecord = {
      text: trimmed,
      time: recordTime,
      ...(seq !== undefined ? { seq } : {}),
      ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
    }

    // Claude Code 规范：连续相同提示词提交折叠去重（无论间隔多久只留最新一条）。
    // 全局模式下只折叠同一来源会话的相邻同文，跨会话同文各自保留。
    const last = this.history[this.history.length - 1]
    if (last !== undefined && last.text === trimmed
      && (!this.config.globalHistory || sameSource(last, record))) {
      if (recordTime > last.time || (seq !== undefined && last.seq === undefined)) {
        this.history[this.history.length - 1] = {
          ...last,
          time: recordTime > last.time ? recordTime : last.time,
          ...(seq !== undefined ? { seq } : {}),
        }
        // 全局折叠替换了盘上的旧时间版本：写盘时剔除它，避免刷新后旧版本复活。
        this.persistCurrent(this.config.globalHistory ? last : undefined)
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
    if (this.detached) return false
    const ignoreSpace = this.config.ignoreLeadingSpace ?? false
    const msgSource = this.config.globalHistory ? (this.currentSessionId ?? undefined) : undefined
    let mutated = false

    // 每次巡检/回声到达都先与持久护栏合并：既覆盖刷新/多标签页，也让迟到的
    // 旧消息回放仍能命中提交时留下的指纹（是否命中由消息时间的 ±10 秒窗口决定）。
    if (ignoreSpace) this.loadEchoGuard()

    for (const msg of messages) {
      if (msg.text === null || msg.text.trim() === '') continue
      // 前导空格要读原始文本的标志位。msg.text 已是 trim 后的正文，
      // 对它做 startsWith(' ') 恒为 false，等于隐私约定完全失效。
      // 同时保留对旧形态（调用方直接给带空格的 text）的识别，避免外部
      // 传老形状对象时隐私守卫突然失灵。
      if (ignoreSpace && (msg.leadingSpace === true || msg.text.startsWith(' '))) continue
      // 回声路径：提交时按原始草稿拦下了，但宿主发送前已 trimStart，
      // 这里的 leadingSpace 恒为 false。窗口内命中同一文本指纹时跳过，
      // 并登记事件身份，防止巡检反复回放把它重新入库。
      if (ignoreSpace && (this.isSuppressedSeq(msg.seq) || this.consumeIgnoredEcho(msg.text, msg.seq, msg.time))) continue

      // 0. 幂等短路：同 seq 同文本就是同一个事件，环里已有则直接跳过。
      //    没有它时，globalHistory 模式跳过 seq 匹配、双 seq 文本又拒绝合并，
      //    同一条消息会在每次 1.5 秒巡检里被反复 push，触发整环重写 localStorage。
      if (msg.seq > 0 && this.history.some((h) => h.seq === msg.seq && h.text === msg.text
        && (!this.config.globalHistory || (msgSource !== undefined
          ? h.sourceSessionId === msgSource
          : h.sourceSessionId === undefined && (msg.time <= 0 || h.time === msg.time))))) continue

      // 1. 优先按权威序号 seq 匹配（单会话中 seq > 0 是绝对唯一真源）。
      //    globalHistory 下 seq 只在同一来源会话内唯一，必须同来源才算同一事件。
      let existingIndex = msg.seq > 0
        ? this.history.findIndex((h) => h.seq === msg.seq
            && (!this.config.globalHistory || (msgSource !== undefined && h.sourceSessionId === msgSource)))
        : -1

      // 2. 若未按 seq 命中，尝试与相同文本的已有记录对齐（处理本地乐观入库条目或同时间事件）。
      //    多候选取时间差最小者：带 seq 的回声只能对齐到时间不晚于它的乐观条目，
      //    否则两次不同时刻的真实提交会被并成一条并改掉 seq。
      if (existingIndex === -1) {
        let bestDelta = Number.POSITIVE_INFINITY
        let staleEcho = false
        for (let index = 0; index < this.history.length; index += 1) {
          const h = this.history[index]
          // 文本对齐用回声等价：宿主会在引号块两侧插入 Markdown 分隔空行，
          // 草稿投影没有它，逐字比较会让同一条提示词留下两条。
          if (h === undefined || !sameEchoText(h.text, msg.text)) continue
          // 全局模式下只有同来源会话才允许按文本/时间对齐；不同来源或来源未知绝不合并。
          if (this.config.globalHistory && (msgSource === undefined || h.sourceSessionId !== msgSource)) continue
          // 单会话双方都是正式回声：更早或同刻但序号不同的同文回声必是已被折叠/
          // 已消费旧事件的回放（PH-A-03），命中即视为已消费，不受 5 秒窗口限制，
          // 不更新任何条目的 seq/time。全局模式不启用，避免跨会话同文被吞。
          if (!this.config.globalHistory && h.seq !== undefined && msg.seq > 0
            && h.seq !== msg.seq && msg.time > 0 && h.time > 0 && msg.time <= h.time) {
            staleEcho = true
            continue
          }
          let delta: number
          if (msg.time === 0 || h.time === 0) {
            // 无时间戳的旧记录无法比较先后：按同一事件处理（保持旧语义）。
            delta = 0
          } else if (h.seq !== undefined && msg.seq > 0) {
            // 双方都是正式回声：同序号，或时间相邻（5秒内）视为同一条目。
            // 宿主的正式回声可能带着新序号迟到（如连续重复提交折叠后），
            // 不能因为序号不同就另立一条，否则旧回声会命中折叠条目的旧 seq
            // 并把时间戳改回去。
            if (h.seq !== msg.seq && Math.abs(h.time - msg.time) > 5000) continue
            delta = h.seq === msg.seq ? 0 : Math.abs(h.time - msg.time)
          } else if (h.seq === undefined && msg.seq <= 0) {
            // 双方都是乐观条目：5 秒内同文本视为同一事件。
            delta = Math.abs(h.time - msg.time)
            if (delta > 5000) continue
          } else {
            // 一方是带 seq 的回声、另一方是乐观条目：只允许回声对齐到
            // 时间不晚于它的乐观条目。
            const echoTime = h.seq !== undefined ? h.time : msg.time
            const optimisticTime = h.seq !== undefined ? msg.time : h.time
            if (echoTime < optimisticTime) continue
            delta = Math.abs(h.time - msg.time)
            if (delta > 5000) continue
          }
          if (delta < bestDelta) {
            bestDelta = delta
            existingIndex = index
          }
        }
        // 存在更晚的同文正式回声：这条更早的回声已被折叠/消费，整条忽略。
        if (staleEcho) continue
      }

      if (existingIndex === -1) {
        // 全新条目：确定持久化时间戳（若宿主给出 > 0 则用宿主时间，否则用当前时钟）
        const msgTime = msg.time > 0 ? msg.time : this.clock.wallClockNow()
        this.history.push({
          text: msg.text,
          time: msgTime,
          ...(msg.seq > 0 ? { seq: msg.seq } : {}),
          ...(msgSource !== undefined ? { sourceSessionId: msgSource } : {}),
        })
        mutated = true
      } else {
        // 已有条目：执行融合与字段更新
        const existing = this.history[existingIndex]
        if (existing !== undefined) {
          let itemUpdated = false
          let nextSeq = existing.seq
          let nextTime = existing.time

          // 时间只前进：巡检会反复回放旧事件，绝不把较新的折叠时间戳改回旧值。
          if (msg.time > 0 && msg.time > existing.time) {
            nextTime = msg.time
            itemUpdated = true
          }
          // 序号只在更权威时采纳：本地条目还没有 seq，或回声本身更新（时间更大）。
          // 旧回声（更旧）既不覆盖时间，也不覆盖已采纳的较新 seq。
          if (msg.seq > 0 && msg.seq !== existing.seq
            && (existing.seq === undefined || msg.time > existing.time)) {
            nextSeq = msg.seq
            itemUpdated = true
          }

          if (itemUpdated) {
            this.history[existingIndex] = {
              text: existing.text,
              time: nextTime,
              ...(nextSeq !== undefined ? { seq: nextSeq } : {}),
              ...(existing.sourceSessionId !== undefined ? { sourceSessionId: existing.sourceSessionId } : {}),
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

  /**
   * 加载并合并持久护栏；无 localStorage 或坏 JSON 时安全降级到内存。
   *
   * pending 不按墙钟 TTL 丢弃：匹配本身已由「消息时间与提交时刻相差 ±10 秒」
   * 约束，而刷新后重读旧消息时携带的仍是原始消息时间，迟到的回放仍需命中。
   * 按 TTL 过期会让「提交后关页、10 秒后重开」把用户明确要求忽略的敏感文本
   * 重新入库。清理只发生在 cleanupSession（按会话）与开关翻转（清 pending、
   * 留 suppressed）。
   */
  private loadEchoGuard(): void {
    const merged = mergeEchoGuard(readEchoGuard(), this.echoGuard)
    this.echoGuard = { pending: merged.pending, suppressed: merged.suppressed }
  }

  /** 直接落盘当前护栏（不含原文）；异常在 writeEchoGuard 内吞掉并保留内存抑制。 */
  private writeEchoGuardNow(): void {
    writeEchoGuard(this.echoGuard)
  }

  /** 记下被隐私开关拦截的提示词指纹（非加密等值指纹，不抗字典攻击，附本地时刻），不设固定容量。 */
  private rememberIgnored(text: string, time: number): void {
    this.loadEchoGuard()
    const sessionId = this.currentSessionId ?? ''
    const digest = echoDigest(text)
    const exists = this.echoGuard.pending.some((entry) =>
      entry.sessionId === sessionId && entry.digest === digest && entry.submittedAt === time)
    if (!exists) this.echoGuard.pending.push({ sessionId, digest, submittedAt: time })
    this.writeEchoGuardNow()
  }

  /** seq 只在单个会话内唯一，跨会话必须带上前缀。 */
  private seqKey(seq: number): string {
    return `${this.currentSessionId ?? ''}:${seq}`
  }

  private isSuppressedSeq(seq: number): boolean {
    return seq > 0 && this.echoGuard.suppressed.includes(this.seqKey(seq))
  }

  /**
   * 判断一条回声是否命中「被忽略提示词」的摘要；命中即抑制。
   *
   * 必须同一来源会话且摘要一致；宿主消息时间与提交时刻临近（±10 秒），
   * msg.time <= 0 时才退回本地墙钟窗口。命中且有正 seq 时消费指纹、登记事件
   * 身份并同步落盘，后续巡检、刷新或重放同 seq 都不会再入库；无正 seq 时保留
   * 指纹，让同一回放的再次到达仍被抑制。指纹不按 TTL 过期，同文新 seq 由
   * 时间窗与 suppressed 身份区分。
   */
  private consumeIgnoredEcho(text: string, seq: number, msgTime: number): boolean {
    const sessionId = this.currentSessionId ?? ''
    const digest = echoDigest(text)
    const now = this.clock.wallClockNow()
    const index = this.echoGuard.pending.findIndex((entry) => {
      if (entry.sessionId !== sessionId || entry.digest !== digest) return false
      if (msgTime > 0) return Math.abs(msgTime - entry.submittedAt) <= IGNORED_ECHO_WINDOW_MS
      return now - entry.submittedAt <= IGNORED_ECHO_WINDOW_MS
    })
    if (index === -1) return false
    if (seq > 0) {
      // 有权威序号才能登记稳定身份并消费指纹。
      this.echoGuard.pending.splice(index, 1)
      const key = this.seqKey(seq)
      if (!this.echoGuard.suppressed.includes(key)) this.echoGuard.suppressed.push(key)
      this.writeEchoGuardNow()
    }
    // seq <= 0 时保留 pending：没有可登记的稳定身份，消费掉会让同一条回声的
    // 下一次回放（巡检）直接入库。留着它，后续回放仍落在 ±10 秒时间窗内被抑制。
    return true
  }

  /**
   * 移除会话：清理内存与持久化存储中的对应会话条目。
   *
   * 内部防御 API：当前产品路径不调用它。宿主快照的 removed 是「可翻回 false 的
   * 瞬时状态」，不是永久删除信号，InputHistory 明确不得据此清理（会永久丢历史）；
   * 等宿主提供真正的永久删除信号后再接线。重新 switchSession 绑定即恢复。
   */
  public cleanupSession(sessionId: string): void {
    this.sessionHistories.delete(sessionId)
    this.storage.remove?.(sessionId)
    // 隐私护栏按会话分区清理：该会话的待匹配指纹与已确认忽略身份一并删除。
    // ponytail: 每会话 suppressed 身份不设固定上限，仅按会话清理；海量忽略再压缩为位图/区间。
    this.loadEchoGuard()
    const pending = this.echoGuard.pending.filter((entry) => entry.sessionId !== sessionId)
    const suppressed = this.echoGuard.suppressed.filter((key) => key.slice(0, key.lastIndexOf(':')) !== sessionId)
    if (pending.length !== this.echoGuard.pending.length || suppressed.length !== this.echoGuard.suppressed.length) {
      this.echoGuard = { pending, suppressed }
      this.writeEchoGuardNow()
    }
    if (this.currentSessionId === sessionId) {
      this.detached = true
      this.history = []
      // 解绑当前会话：删除后宿主仍可能补发迟到回声，1.5 秒巡检也会再喂一次
      // 消息。persistCurrent 只写 currentSessionId 指向的键，解绑后这些迟到
      // 输入就不会把刚删掉的会话历史重新写回去。
      this.currentSessionId = null
      this.browse = { step: 0, saved: '', lastSet: null }
      this.picker = null
    }
  }

  /**
   * 记录会话历史，并保证内存表有界。
   *
   * sessionHistories 早先只增不减：长驻页面访问过的会话越多内存越大，且与
   * localStorage 的 50 会话上限不对齐。超出上限时按 Map 插入序淘汰最旧、
   * 非当前会话的键；被淘汰的数据仍在存储里，切回时按需重读。
   */
  private rememberSession(sessionId: string, records: HistoryRecord[]): void {
    this.sessionHistories.set(sessionId, records)
    while (this.sessionHistories.size > MAX_STORED_SESSIONS) {
      const oldest = this.sessionHistories.keys().next().value
      if (oldest === undefined) return
      if (oldest === this.currentSessionId) {
        // 当前会话不能淘汰：挪到插入序末尾，再淘汰下一个最旧。
        const current = this.sessionHistories.get(oldest)
        this.sessionHistories.delete(oldest)
        if (current !== undefined) this.sessionHistories.set(oldest, current)
        continue
      }
      this.sessionHistories.delete(oldest)
    }
  }

  /**
   * 统一将当前活跃历史落盘到对应的全局或会话 Storage；返回写入是否成功。
   * excludeFromDisk 只用于全局折叠替换：把被替换的盘上旧版本从合并基础里剔除。
   */
  private persistCurrent(excludeFromDisk?: HistoryRecord): boolean {
    if (this.config.globalHistory) {
      // 全局键是多实例共享的单份存储，而每个 InputHistory 实例各有一个引擎：
      // 直接整环覆盖会把别的实例自 hydrate 之后新增的记录抹掉（主会话与侧栏
      // 子会话并存时刷新后永久缺失）。写入前先读盘，把盘上记录与内存环按同一
      // 事件合并；不改 this.history，浏览与搜索下标保持原样。
      const disk = this.storage.load()
      const base = excludeFromDisk === undefined
        ? disk
        : disk.filter((record) => !(record.text === excludeFromDisk.text
            && record.time === excludeFromDisk.time
            && record.seq === excludeFromDisk.seq
            && record.sourceSessionId === excludeFromDisk.sourceSessionId))
      const merged = this.mergeGlobalRecords(base, this.history)
      // 写的是全局键，但当前会话键仍要保命：它存的 per-session seq 真值
      // 在切回单会话模式时还要用，不能被本轮淘汰顺手删掉。
      return this.storage.save(merged, undefined, this.currentSessionId ?? undefined) !== false
    }
    if (this.currentSessionId !== null) {
      this.rememberSession(this.currentSessionId, [...this.history])
      return this.storage.save(this.history, this.currentSessionId) !== false
    }
    // 解绑后的未落盘状态必须如实报告失败；初始未绑定（detached=false）保持旧语义。
    return !this.detached
  }

  /**
   * 合并全局键上的盘上记录与内存环，供多实例共享存储时写入。
   *
   * 同一事件只保留一条：双方都有真值 seq 且文本相同时按 seq 判定（seq 仍是
   * 每会话偏移量，所以文本不同绝不合并，避免 S1 跨会话串台回归）；否则按
   * 「同文本 + 同时间」，以及乐观条目与带 seq 回声的 5 秒对齐，与
   * sortAndClamp 的全局语义一致。合并结果按时间升序裁剪到容量上限。
   */
  private mergeGlobalRecords(
    disk: readonly HistoryRecord[],
    memory: readonly HistoryRecord[],
  ): HistoryRecord[] {
    const sameEvent = (a: HistoryRecord, b: HistoryRecord): boolean => {
      if (a.text !== b.text) return false
      if (a.sourceSessionId === undefined || b.sourceSessionId === undefined) {
        // 来源未知的旧记录只合并字段完全相同的副本，绝不按裸 seq 或时间邻近合并。
        return a.sourceSessionId === b.sourceSessionId && a.time === b.time && a.seq === b.seq
      }
      if (a.sourceSessionId !== b.sourceSessionId) return false
      if (a.seq !== undefined && b.seq !== undefined && a.seq > 0 && b.seq > 0) {
        return a.seq === b.seq
      }
      if (a.time === b.time) return true
      const oneOptimistic = (a.seq === undefined) !== (b.seq === undefined)
      return oneOptimistic && Math.abs(a.time - b.time) <= 5000
    }

    const merged: HistoryRecord[] = []
    for (const record of [...disk, ...memory]) {
      const index = merged.findIndex((existing) => sameEvent(existing, record))
      if (index === -1) {
        merged.push(record)
        continue
      }
      const existing = merged[index]
      if (existing === undefined) continue
      const seq = existing.seq ?? record.seq
      const sourceSessionId = existing.sourceSessionId ?? record.sourceSessionId
      merged[index] = {
        text: existing.text,
        time: Math.max(existing.time, record.time),
        ...(seq !== undefined ? { seq } : {}),
        ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
      }
    }

    merged.sort((a, b) => {
      if (a.time !== b.time) return a.time - b.time
      return (a.seq ?? 0) - (b.seq ?? 0)
    })
    return merged.slice(-this.config.maxHistoryItems)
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
      const snapshot = this.publishSearchSnapshot()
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

        // 高亮只能在浮层真正渲染出来的行里移动，否则 Enter 采纳的会是
        // 屏幕上看不见的那一条。End 在命中超过上限时同样落在最后一行可见项。
        this.picker.highlight = Math.min(nextIndex, Math.min(snapshot.total, SEARCH_VIEW_LIMIT) - 1)
        const nextSnapshot = this.publishSearchSnapshot()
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
    const entryIndex = atStep(next, this.history.length)
    if (entryIndex === -1) {
      // 历史在浏览期间被缩容，剩余位置已不存在：直接复位并恢复浏览前草稿，
      // 绝不能把空串写回输入框。
      const saved = this.browse.saved
      this.browse = { step: 0, saved: '', lastSet: saved }
      return { handled: true, action: { type: 'set-draft', text: saved, caret: 'end' } }
    }
    this.browse = { ...this.browse, step: next }
    const text = this.history[entryIndex]?.text ?? ''
    this.browse.lastSet = text
    return { handled: true, action: { type: 'set-draft', text, caret: 'end' } }
  }

  /** 打开搜索面板 */
  public openSearch(origin: string): EngineAction {
    // 搜索往返必须清除双击 Esc 的待定态：否则取消搜索后一次普通 Esc
    // 会被判成第二次，直接清空草稿。
    this.lastEscape = 0
    this.picker = { query: '', highlight: 0, origin, seen: origin, published: [] }
    const snapshot = this.publishSearchSnapshot()
    return snapshot !== null ? { type: 'show-panel', snapshot } : { type: 'none' }
  }

  /**
   * 取当前搜索快照，并把本次要发布给浮层的命中身份记进 picker。
   *
   * 浮层最多渲染 SEARCH_VIEW_LIMIT 行，这里按同一上限切片，保证
   * published[i] 就是屏幕上第 i 行。所有 show-panel 的产出点都必须走
   * 这里，采纳时才能按「屏幕上显示过的身份」回查。
   */
  private publishSearchSnapshot(): SearchSnapshot | null {
    const snapshot = this.getSearchSnapshot()
    if (snapshot !== null && this.picker !== null) {
      this.picker.published = snapshot.hits
        .slice(0, SEARCH_VIEW_LIMIT)
        .map((index) => snapshot.entries[index])
        .filter((entry): entry is HistoryRecord => entry !== undefined)
    }
    return snapshot
  }

  /** 面板提交：按浮层最近一次发布的命中身份解析目标并回填草稿。 */
  public acceptSearch(index?: number): EngineAction {
    this.lastEscape = 0
    if (this.picker === null) return { type: 'none' }
    const picker = this.picker
    this.picker = null
    const hitIndex = index !== undefined ? index : picker.highlight
    const published = picker.published[hitIndex]
    // 身份已不存在（历史在面板打开期间被缩容/切换）：只关面板，绝不写草稿。
    if (published === undefined) return { type: 'hide-panel' }
    // 按身份回查当前历史：条目在环里会被重建/替换，对象引用不可靠。
    //
    // 先按权威 seq 回查：回声融合 supplementMessages 会把同一条目重建并回填
    // seq/time，三元组精确匹配会因此落空，Enter 静默无效、草稿仍是查询词。
    const sameSource = (entry: HistoryRecord): boolean =>
      published.sourceSessionId === undefined || entry.sourceSessionId === published.sourceSessionId
    let target = published.seq !== undefined && published.seq > 0
      ? this.history.find((entry) => entry.seq === published.seq && sameSource(entry))
      : undefined
    // seq 被改写（或原条目本就没有 seq）时退化为按文本回查，同文本多条取最新一条；
    // 有来源标识时限定同来源，避免全局模式下采纳到别的会话的同文条目。
    if (target === undefined) {
      const candidates = this.history.filter((entry) => entry.text === published.text && sameSource(entry))
      target = candidates[candidates.length - 1]
    }
    // 条目已被彻底删除：与 cancelSearch 一致恢复打开面板时的 origin 草稿，
    // 不让 Enter 变成「什么也没发生」。
    if (target === undefined) return { type: 'set-draft', text: picker.origin, caret: 'end' }
    this.browse = { step: 0, saved: '', lastSet: target.text }
    return { type: 'set-draft', text: target.text, caret: 'end' }
  }

  /** 面板取消：无损恢复打开面板时的 origin 草稿并关闭面板 */
  public cancelSearch(): EngineAction {
    this.lastEscape = 0
    if (this.picker === null) return { type: 'none' }
    const origin = this.picker.origin
    this.picker = null
    return { type: 'set-draft', text: origin, caret: 'end' }
  }

  /** 获取当前只读搜索快照 */
  public getSearchSnapshot(): SearchSnapshot | null {
    if (this.picker === null) return null
    const query = this.picker.query
    // matchesOf / fuzzyMatchesOf 从数组末尾向前扫描，返回的下标本身就是
    // history 下标且已是最新优先（见 history-model.ts 的约定与测试）。
    // 不要再先 reverse 再换算回来：双重反转会把列表变回最旧优先，
    // 默认高亮与 Enter 采纳就会落到最旧一条，与设计文档和 README 相反。
    const strings = this.history.map((e) => e.text)
    const hits = this.config.fuzzyMatch ? fuzzyMatchesOf(strings, query) : matchesOf(strings, query)
    // 高亮夹在「实际可见行」内：浮层最多渲染 SEARCH_VIEW_LIMIT 行，
    // 未夹取的下标会指向没渲染的行，aria-selected 与 Enter 采纳随之分叉。
    const highlight = clampIndex(this.picker.highlight, 0, Math.min(hits.length, SEARCH_VIEW_LIMIT))
    return {
      query,
      highlight,
      hits,
      entries: this.history,
      total: hits.length,
    }
  }

  /** 手动把双击清空的有效草稿存入历史 */
  private appendManualDraft(text: string): void {
    if (this.detached) return
    if (this.config.ignoreLeadingSpace && text.startsWith(' ')) return
    // 入库一律用 trim 后的文本，与 recordPrompt 保持同一规范化：
    // 双击 Esc 存下 'fix the bug\n' 后再提交 'fix the bug'，未规范化会留下
    // 两条几乎相同的记录，搜索与上翻都重复。
    const trimmed = text.trim()
    if (trimmed === '') return
    const globalOn = this.config.globalHistory
    const cap = this.config.maxHistoryItems

    if (globalOn
      ? !this.history.some((e) => e.text === trimmed)
      : this.history[this.history.length - 1]?.text !== trimmed) {
      const sourceSessionId = globalOn ? (this.currentSessionId ?? undefined) : undefined
      this.history.push({
        text: trimmed,
        time: this.clock.wallClockNow(),
        ...(sourceSessionId !== undefined ? { sourceSessionId } : {}),
      })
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
