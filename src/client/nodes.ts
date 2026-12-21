/**
 * DSH 现代会话消息节点解析器（深模块）。
 *
 * 遵循官方 records.d.ts、chatNode 及各插件契约，支持全形态用户输入提取：
 * 1. 传统用户与转向消息（UserMessageNode, SteeringMessageNode）；
 * 2. 斜杠命令（CommandNode: /name args 完整重构）；
 * 3. 交互问答回复（QuestionReplyNode, UserQuestionReplyNode）；
 * 4. 目标与原生命令输入（CommandInputNode）；
 * 5. 自动穿透宿主 UI 包装层（chatNode: node.data）与多样化 content 结构。
 */

export interface PromptMessage {
  readonly kind: 'user' | 'steering' | 'command' | string
  /** 稳定排序序号，用于增量去重与顺序排列。 */
  readonly seq: number
  /** 用户消息纯文本正文，空内容或不支持类型时为 null。 */
  readonly text: string | null
  /** 会话源事件的 Unix 毫秒时间戳；不可用时为 0。 */
  readonly time: number
  /**
   * 原始文本（trim 之前）是否以空格开头。
   *
   * 「前导空格不进历史」是用户可见的隐私约定，判定必须基于原始文本：
   * text 字段是 trim 后的正文，从它永远读不出这个信号。
   */
  readonly leadingSpace: boolean
}

/** 提取节点序号 seq（支持穿透 node.data 与 anchorSeq）。 */
export function nodeSeq(node: unknown): number {
  if (node === null || typeof node !== 'object') return 0
  const n = node as Record<string, unknown>
  const data = n.data !== null && typeof n.data === 'object' ? (n.data as Record<string, unknown>) : null
  const s = data?.seq ?? n.anchorSeq ?? n.seq
  return typeof s === 'number' && Number.isFinite(s) ? s : 0
}

/** 提取节点时间戳 time 毫秒（支持穿透 node.data 与容错负值）。 */
export function nodeTime(node: unknown): number {
  if (node === null || typeof node !== 'object') return 0
  const n = node as Record<string, unknown>
  const data = n.data !== null && typeof n.data === 'object' ? (n.data as Record<string, unknown>) : null
  const t = data?.time ?? n.time
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : 0
}

/** 从多种形态的 content（字符串、块数组）中提取合并纯文本。 */
function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (typeof block === 'string') {
      text += block
    } else if (block !== null && typeof block === 'object') {
      const b = block as Record<string, unknown>
      if (typeof b.text === 'string') {
        text += b.text
      }
    }
  }
  return text
}

/**
 * 问答回复的人类可读文本：逐条拼「问题: 选中项, 自定义答案」。
 *
 * `QuestionReplyData.text` 是模型侧 JSON 载荷（仅在结构化数据不可读时用于展示），
 * 真实 user/message 的内容也是答案 JSON，不是用户输入的自然语言。把它写进历史
 * 会让 ↑ 回填整段 JSON 并覆盖草稿，所以这里只读 questions/answers；结构缺失时
 * 返回 null（宁可不记，也不记 JSON）。
 */
function questionReplyText(
  target: Record<string, unknown>,
  raw: Record<string, unknown>,
): string | null {
  const questions = Array.isArray(target.questions) ? target.questions
    : Array.isArray(raw.questions) ? raw.questions : null
  const answers = Array.isArray(target.answers) ? target.answers
    : Array.isArray(raw.answers) ? raw.answers : null
  if (questions === null || answers === null) return null

  // 答案按问题 id 对齐；selected 是选项标签，custom 是自由输入，两者按展示顺序合并。
  const valuesById = new Map<string, string[]>()
  for (const item of answers) {
    if (item === null || typeof item !== 'object') continue
    const answer = item as Record<string, unknown>
    if (typeof answer.id !== 'string') continue
    const selected = Array.isArray(answer.selected)
      ? answer.selected.filter((value): value is string => typeof value === 'string')
      : []
    const custom = typeof answer.custom === 'string' && answer.custom !== '' ? [answer.custom] : []
    valuesById.set(answer.id, [...selected, ...custom].filter((value) => value !== ''))
  }

  const lines: string[] = []
  for (const item of questions) {
    if (item === null || typeof item !== 'object') continue
    const question = item as Record<string, unknown>
    if (typeof question.question !== 'string') continue
    const values = typeof question.id === 'string' ? valuesById.get(question.id) ?? [] : []
    lines.push(`${question.question}: ${values.join(', ')}`)
  }
  return lines.length > 0 ? lines.join('\n') : null
}

/**
 * 把命令对象重构为 `/${name} ${args}` 原型；无有效 name 时返回 null。
 *
 * `fallback` 只服务于包装节点的老形态：命令字段可能落在外层 raw 上。
 */
function commandText(cmd: Record<string, unknown>, fallback?: Record<string, unknown>): string | null {
  const name = typeof cmd.name === 'string' ? cmd.name : typeof fallback?.name === 'string' ? fallback.name : null
  const args = typeof cmd.args === 'string' ? cmd.args : typeof fallback?.args === 'string' ? fallback.args : null
  if (name === null || name.trim() === '') return null
  const trimmedName = name.trim()
  if (args !== null && args.trim() !== '') {
    return args.startsWith(' ') ? `/${trimmedName}${args}` : `/${trimmedName} ${args}`
  }
  return `/${trimmedName}`
}

/** 将现代会话节点标准化为 PromptMessage；非用户文本消息返回 null。 */
export function promptMessage(node: unknown): PromptMessage | null {
  if (node === null || typeof node !== 'object') return null

  const raw = node as Record<string, unknown>
  const data = raw.data !== null && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : null
  const target = data ?? raw

  const kind = String(target.kind ?? raw.kind ?? '')
  const seq = nodeSeq(raw)
  // manual-compaction 的时间戳不在节点自身，而在 data.command.time 里，
  // 所以这里允许在解析命令后回退补上（见下方分支）。
  let time = nodeTime(raw)

  let extractedText: string | null = null

  if (kind === 'user' || kind === 'steering') {
    // 用户或转向消息：提取 content 字段
    const content = target.content ?? raw.content
    extractedText = extractContentText(content)
  } else if (kind === 'command') {
    // 斜杠命令：提取 name 与 args 并拼接为完整命令
    extractedText = commandText(target, raw)
  } else if (kind === 'manual-compaction') {
    // 手动压缩：宿主的 buildViewNode 把命令对象嵌在 data.command 里，
    // legacy 路径又会把 data.command 单独交出来；两条路径必须解析出同一条命令，
    // 否则 /compact 在 order 路径永远进不了历史。
    const command = target.command
    if (command !== null && typeof command === 'object') {
      const cmd = command as Record<string, unknown>
      if (cmd.kind === 'command' || typeof cmd.name === 'string') {
        extractedText = commandText(cmd)
        // ManualCompactionChatData 只有 { command, compaction }：节点上没有 time。
        // 不读 command.time，/compact 会被记成「现在」并按最新排序，容量满时
        // 挤掉真正最旧的条目。
        if (time === 0 && typeof cmd.time === 'number' && Number.isFinite(cmd.time) && cmd.time > 0) {
          time = cmd.time
        }
      }
    }
  } else if (kind === 'question-reply' || kind === 'user-question-reply') {
    // 问答回复：text 是模型侧 JSON，不是用户输入；只拼结构化的可读答案。
    extractedText = questionReplyText(target, raw)
  } else if (kind === 'command-input') {
    // 直接命令输入：text 就是用户键入的命令原文，照旧读取。
    const directText = typeof target.text === 'string' ? target.text : typeof raw.text === 'string' ? raw.text : null
    if (directText !== null) {
      extractedText = directText
    }
  }

  if (extractedText === null) return null
  // 前导空格必须在 trim 之前判定：trim 之后就再也读不出这个信号了。
  const leadingSpace = extractedText.startsWith(' ')
  const trimmed = extractedText.trim()
  if (trimmed === '') return null

  return {
    kind,
    seq,
    text: trimmed,
    time,
    leadingSpace,
  }
}
