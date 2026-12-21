/**
 * 右键粘贴的写入与反馈（深模块）。
 *
 * 从 InputHistory.tsx 的异步剪贴板回调里抽出来：组件是 .tsx，Node 的类型
 * 剥离不支持 JSX，纯 Node 测试无法导入它；而这段判定全是「不报错、只静默」
 * 的分支（空剪贴板、宿主拒绝插入），必须能被真实驱动。
 */
import { flashCopied } from './feedback.ts'
import { T } from './i18n.ts'

/** 一次增量插入所需的宿主契约（LiveInputActions 的子集）。 */
export interface PasteInsertion {
  captureInsertion: () => { readonly start: number; readonly end: number; readonly draftRev: number }
  insertText: (
    text: string,
    span: { readonly start: number; readonly end: number; readonly draftRev: number },
  ) => boolean
}

/**
 * 把剪贴板文本写进编辑器，并给出与真实结果一致的可见反馈。
 *
 * 右键菜单已被 preventDefault 吞掉，任何失败都必须有提示，否则用户右键后
 * 毫无反应。`insertText` 返回 false 表示宿主没有插入（草稿在异步读剪贴板
 * 期间被改动时也会拒绝），不能当成成功；空文本同样不能静默。
 *
 * @returns 是否真的插入了文本。
 */
export function pasteTextInto(text: string, actions: PasteInsertion): boolean {
  if (text === '') {
    flashCopied(null, T('pill.nothingToPaste'))
    return false
  }
  // captureInsertion 带上当前选区与草稿版本：异步读剪贴板期间草稿若被改动，
  // 宿主会拒绝这次插入，而不是写到错误位置。
  const span = actions.captureInsertion()
  if (actions.insertText(text, span)) return true
  // 剪贴板已成功读到文本，失败发生在宿主插入这一步（草稿版本过期等）：
  // 提示必须是「位置失效」，而不是误导用户去排查剪贴板。
  flashCopied(null, T('pill.insertDenied'), true)
  return false
}
