import test from 'node:test'
import assert from 'node:assert/strict'
import { promptMessage, nodeSeq, nodeTime } from '../src/client/nodes.ts'

test('nodes: parses standard DSH 0.2.0-rc.2 UserMessageNode', () => {
  const node = {
    kind: 'user',
    seq: 42,
    time: 1729000000000,
    content: [
      { type: 'text', text: '请帮我写一个测试' },
    ],
    source: null,
  }
  const result = promptMessage(node)
  assert.deepEqual(result, {
    kind: 'user',
    seq: 42,
    text: '请帮我写一个测试',
    time: 1729000000000,
    leadingSpace: false,
  })
})

test('nodes: parses standard DSH 0.2.0-rc.2 SteeringMessageNode', () => {
  const node = {
    kind: 'steering',
    seq: 50,
    time: 1729000005000,
    content: [
      { type: 'text', text: '  立刻停止当前任务  ' },
    ],
    source: null,
  }
  const result = promptMessage(node)
  assert.deepEqual(result, {
    kind: 'steering',
    seq: 50,
    text: '立刻停止当前任务',
    time: 1729000005000,
    // 原始文本 '  立刻停止当前任务  ' 两侧都有空格，前导空格标志必须为 true：
    // 这正是「前导空格不进历史」要识别的形态。
    leadingSpace: true,
  })
})

test('nodes: concats multiple text blocks within content', () => {
  const node = {
    kind: 'user',
    seq: 60,
    time: 1729000010000,
    content: [
      { type: 'text', text: '第一行内容\n' },
      { type: 'other', ignored: true },
      { type: 'text', text: '第二行内容' },
    ],
  }
  const result = promptMessage(node)
  assert.deepEqual(result, {
    kind: 'user',
    seq: 60,
    text: '第一行内容\n第二行内容',
    time: 1729000010000,
    leadingSpace: false,
  })
})

test('nodes: ignores assistant, turn-error, compaction, and other non-prompt nodes', () => {
  assert.equal(promptMessage({ kind: 'assistant', seq: 1, content: [{ type: 'text', text: 'hi' }] }), null)
  assert.equal(promptMessage({ kind: 'turn-error', seq: 2 }), null)
  assert.equal(promptMessage({ kind: 'compaction', seq: 3 }), null)
  assert.equal(promptMessage(null), null)
  assert.equal(promptMessage(undefined), null)
})

test('nodes: ignores empty or whitespace-only prompts', () => {
  assert.equal(promptMessage({ kind: 'user', seq: 1, content: [{ type: 'text', text: '   \n  \t  ' }] }), null)
  assert.equal(promptMessage({ kind: 'user', seq: 2, content: [] }), null)
  assert.equal(promptMessage({ kind: 'user', seq: 3, content: null }), null)
})

test('nodes: nodeSeq and nodeTime extraction and edge cases', () => {
  assert.equal(nodeSeq({ seq: 100 }), 100)
  assert.equal(nodeSeq({ seq: -1 }), -1)
  assert.equal(nodeSeq({ seq: NaN }), 0)
  assert.equal(nodeSeq({}), 0)

  assert.equal(nodeTime({ time: 1700000000000 }), 1700000000000)
  assert.equal(nodeTime({ time: 0 }), 0)
  assert.equal(nodeTime({ time: -10 }), 0)
  assert.equal(nodeTime({}), 0)
})

test('nodes: parses chatNode wrapped UserMessageNode with node.data', () => {
  const wrapped = {
    key: 'msg-1',
    kind: 'user',
    anchorSeq: 101,
    data: {
      kind: 'user',
      seq: 101,
      time: 1729000020000,
      content: [{ type: 'text', text: '包装节点中的问题' }],
    },
  }
  const result = promptMessage(wrapped)
  assert.deepEqual(result, {
    kind: 'user',
    seq: 101,
    text: '包装节点中的问题',
    time: 1729000020000,
    leadingSpace: false,
  })
})

test('nodes: parses slash command node with name and args', () => {
  const cmdNode = {
    kind: 'command',
    anchorSeq: 102,
    data: {
      kind: 'command',
      seq: 102,
      time: 1729000030000,
      commandId: 'cmd-1',
      name: 'plan',
      args: '实现全域无损历史加载',
    },
  }
  const result = promptMessage(cmdNode)
  assert.deepEqual(result, {
    kind: 'command',
    seq: 102,
    text: '/plan 实现全域无损历史加载',
    time: 1729000030000,
    leadingSpace: false,
  })
})

test('nodes: parses slash command node with name only', () => {
  const cmdNode = {
    kind: 'command',
    seq: 103,
    time: 1729000040000,
    name: 'help',
    args: null,
  }
  const result = promptMessage(cmdNode)
  assert.deepEqual(result, {
    kind: 'command',
    seq: 103,
    text: '/help',
    time: 1729000040000,
    leadingSpace: false,
  })
})

test('nodes: question-reply 拼接可读问答，不读取模型侧 JSON text', () => {
  // 真实形状（QuestionReplyData）：text 是模型侧 JSON，questions/answers 才是展示数据。
  const questionReply = {
    kind: 'question-reply',
    anchorSeq: 104,
    data: {
      seq: 104,
      time: 1729000050000,
      callId: 'call-1',
      outcome: 'answered',
      questions: [
        { id: 'q1', question: '要执行哪个方案？', header: '方案' },
        { id: 'q2', question: '要补测试吗？' },
      ],
      answers: [
        { id: 'q1', selected: ['方案 A'], custom: '并补充测试' },
        { id: 'q2', selected: [], custom: '要' },
      ],
      text: '{"kind":"answer_to_pending_question","questions":[...],"answers":[...]}',
    },
  }
  assert.deepEqual(promptMessage(questionReply), {
    kind: 'question-reply',
    seq: 104,
    text: '要执行哪个方案？: 方案 A, 并补充测试\n要补测试吗？: 要',
    time: 1729000050000,
    leadingSpace: false,
  })
})

test('nodes: question-reply 缺 questions/answers 时返回 null，绝不回退到 JSON text', () => {
  // text 是模型侧 JSON：载荷不可读时宿主才拿它展示，历史绝不能回填它。
  assert.equal(promptMessage({
    kind: 'question-reply',
    data: { seq: 1, time: 1000, text: '{"kind":"answer_to_pending_question"}' },
  }), null, '只有 text 时必须丢弃')
  assert.equal(promptMessage({
    kind: 'user-question-reply',
    data: { seq: 2, questions: [{ id: 'q1', question: '问？' }] },
  }), null, '缺 answers 同样是不可读载荷')
  assert.equal(promptMessage({
    kind: 'user-question-reply',
    data: { seq: 3, answers: [{ id: 'q1', selected: ['答'] }] },
  }), null, '缺 questions 同样是不可读载荷')
})

test('nodes: command-input 仍读取用户键入的 text', () => {
  const cmdInput = {
    kind: 'command-input',
    seq: 105,
    time: 1729000060000,
    text: 'goal create 探索高级思路',
  }
  assert.deepEqual(promptMessage(cmdInput), {
    kind: 'command-input',
    seq: 105,
    text: 'goal create 探索高级思路',
    time: 1729000060000,
    leadingSpace: false,
  })
})

test('nodes: parses content as raw string or block with direct text', () => {
  const rawStringNode = {
    kind: 'user',
    seq: 106,
    time: 1729000070000,
    content: '纯文本提示词',
  }
  const directTextBlockNode = {
    kind: 'user',
    seq: 107,
    time: 1729000080000,
    content: [{ text: '无 type 字段但有 text 的块' }],
  }
  assert.deepEqual(promptMessage(rawStringNode), {
    kind: 'user',
    seq: 106,
    text: '纯文本提示词',
    time: 1729000070000,
    leadingSpace: false,
  })
  assert.deepEqual(promptMessage(directTextBlockNode), {
    kind: 'user',
    seq: 107,
    text: '无 type 字段但有 text 的块',
    time: 1729000080000,
    leadingSpace: false,
  })
})

test('nodes: manual-compaction 节点从 data.command 还原 /compact 命令', () => {
  // 宿主 command.ts 的 buildViewNode 对 /compact 返回 kind 'manual-compaction'，
  // 命令对象在 data.command 里；不解析它，/compact 在 order 路径永远进不了历史。
  const node = {
    kind: 'manual-compaction',
    anchorSeq: 108,
    data: {
      seq: 108,
      time: 1729000090000,
      command: { kind: 'command', seq: 108, name: 'compact', args: 'now' },
      compaction: null,
    },
  }
  assert.deepEqual(promptMessage(node), {
    kind: 'manual-compaction',
    seq: 108,
    text: '/compact now',
    time: 1729000090000,
    leadingSpace: false,
  })
})

test('nodes: manual-compaction 缺命令对象或缺 name 时返回 null', () => {
  assert.equal(promptMessage({
    kind: 'manual-compaction',
    data: { seq: 1, time: 1000, command: null, compaction: { seq: 2 } },
  }), null, '只有压缩摘要、没有命令时不能伪造命令文本')
  assert.equal(promptMessage({
    kind: 'manual-compaction',
    data: { seq: 2, time: 2000, command: { kind: 'command', args: 'now' }, compaction: null },
  }), null, '命令对象没有 name 时不可读')
})

test('nodes: manual-compaction 节点自身无 time 时回退到 data.command.time', () => {
  // rc.4 的 ManualCompactionChatData 只有 { command, compaction }：
  // 时间在 command.time 里，节点自身没有 time 字段。
  const node = {
    kind: 'manual-compaction',
    data: {
      command: { kind: 'command', name: 'compact', time: 1700000000000 },
      compaction: null,
    },
  }
  const result = promptMessage(node)
  assert.ok(result, '命令可读时应解析出消息')
  assert.equal(result.text, '/compact')
  assert.equal(result.time, 1700000000000, '时间戳藏在 command.time 里，必须读出来')
})
