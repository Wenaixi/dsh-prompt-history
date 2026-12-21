import test from 'node:test'
import assert from 'node:assert/strict'
import { draftForSubmission, nextLastNonEmptyDraft } from '../src/client/draft-submission.ts'

test('A 会话有草稿，切到 B 后提交：不得返回 A 的提示词', () => {
  // 组件跨会话常驻，ref 里可能还留着上一会话的最近非空草稿；
  // 纯附件提交（空文本 + 附件）也会进入 sending，此时必须判空。
  const stale = { sessionId: 'session-A', text: 'A 会话里没发出去的提示词' }
  assert.equal(draftForSubmission(stale, 'session-B'), '')
})

test('同会话提交：返回最近一次非空草稿原文（保留换行）', () => {
  const mine = { sessionId: 'session-B', text: '第一行\n第二行  ' }
  assert.equal(draftForSubmission(mine, 'session-B'), '第一行\n第二行  ')
})

test('没有可提交草稿时返回空', () => {
  assert.equal(draftForSubmission({ sessionId: 'session-B', text: '' }, 'session-B'), '')
})

test('会话切换后同值草稿重新归属当前会话：直接提交仍能记录', () => {
  // 记录 effect 依赖 [draft, sessionId]，会话变化时同值草稿也会重新记录；
  // 归属总是当前会话，提交发生时显示的草稿就属于该会话。
  const recorded = nextLastNonEmptyDraft('相同的草稿', 'session-B')
  assert.equal(draftForSubmission(recorded, 'session-B'), '相同的草稿')
})

test('草稿删空后提交：不得带入已删除的旧文本', () => {
  // 空文本 + 附件的提交同样进入 sending，残留的旧文本会被写进历史。
  const cleared = nextLastNonEmptyDraft('', 'session-A')
  assert.equal(draftForSubmission(cleared, 'session-A'), '')
})
