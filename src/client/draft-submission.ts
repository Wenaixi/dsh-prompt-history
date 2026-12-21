/**
 * 提交草稿的会话归属判定（纯函数，无 DOM / React 依赖）。
 *
 * 输入框组件在会话切换间常驻，而「最近一次非空草稿」是共享的 ref。
 * 宿主允许「空文本 + 附件」提交并立即进入 sending（dsh-client-ui-conversation
 * 的 machine.ts onEnter/send），此时若把上一会话残留的草稿当作本次提交文本，
 * 就会把 A 会话的提示词写进 B 会话历史。归属必须与文本一起记录，提交前核对。
 */

/** 最近一次非空草稿及其所属会话。 */
export interface LastNonEmptyDraft {
  /** 记录该草稿时所在的会话。 */
  readonly sessionId: string
  /** 原始草稿文本（未 trim，保留换行）。 */
  readonly text: string
}

/**
 * 相位进入提交态时要沉淀进历史的文本。
 *
 * 只有记录归属与当前会话一致时才返回文本；不一致返回空串，
 * 由调用方的空串守卫跳过 recordPrompt。
 */
export function draftForSubmission(ref: LastNonEmptyDraft, sessionId: string): string {
  return ref.sessionId === sessionId ? ref.text : ''
}

/**
 * 计算下一次「最近非空草稿」记录。
 *
 * 草稿非空时总是归属当前会话：提交发生时输入框里显示的草稿就属于该会话，
 * 会话切换后同值草稿也必须重新归属，否则新会话里的提交会被旧归属挡掉。
 * 草稿被删空时必须清空记录：宿主允许「空文本 + 附件」提交，残留旧文本
 * 会把用户已经删掉的内容写进历史。
 */
export function nextLastNonEmptyDraft(draft: string, sessionId: string): LastNonEmptyDraft {
  return { sessionId, text: draft.trim() !== '' ? draft : '' }
}
