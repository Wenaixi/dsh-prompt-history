/**
 * GitHub Actions 工作流命令注入门禁。
 *
 * `run:` 脚本里的 `${{ ... }}` 由 Actions 在交给 shell 之前做文本替换：
 * git ref 名允许 `$`、括号、反引号与分号（`git check-ref-format 'refs/tags/v1$(id)'`
 * 实测合法），双引号赋值挡不住 `$(...)` 与反引号。特制 tag 名就能在带 token
 * 的步骤里执行任意命令。事件字段只能经 `env:` 传入，脚本里引用环境变量，
 * 绝不内联进脚本正文。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const workflowsDir = path.join(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
  '.github',
  'workflows',
)

/**
 * 收集工作流里所有 `run:` 脚本正文。
 *
 * 用真实的 YAML 解析器（`yaml` 测试期依赖）读取 `jobs.*.steps[].run`，覆盖
 * 未加引号键、带引号键（`"run"` / `'run'`）、块标量、折叠标量、普通多行标量
 * 与 flow mapping 等合法写法；手写逐行正则必然漏掉带引号键与 flow 写法。
 * `merge: true` 展开 merge key，anchor/alias 由解析器处理。
 */
export function runScripts(source: string): string[] {
  const doc = parse(source, { merge: true }) as {
    jobs?: Record<string, { steps?: Array<{ run?: unknown }> }>
  } | null
  const scripts: string[] = []
  for (const job of Object.values(doc?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.run === 'string') scripts.push(step.run)
    }
  }
  return scripts
}

test('工作流 run 脚本不得内联 ${{ }} 表达式（防特制 tag 名命令注入）', () => {
  const files = fs.readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f))
  assert.ok(files.length > 0, '必须找到工作流文件')

  let total = 0
  for (const file of files) {
    const source = fs.readFileSync(path.join(workflowsDir, file), 'utf-8')
    const scripts = runScripts(source)
    total += scripts.length
    assert.ok(scripts.length > 0, `${file} 必须至少收集到 1 段 run 脚本（YAML 解析必须可用）`)
    for (const [index, script] of scripts.entries()) {
      assert.doesNotMatch(
        script,
        /\$\{\{/,
        `${file} 第 ${index + 1} 段 run 脚本内联了 Actions 表达式：改用 env 传入后引用环境变量`,
      )
    }
  }
  assert.ok(total > 0, '扫描必须真的读到 run 脚本，否则门禁是空转')
})

test('runScripts：块标量、普通多行标量、带引号 run 键与 flow mapping 都能被收集，块内表达式不会漏检', () => {
  const sample = [
    'jobs:',
    '  build:',
    '    steps:',
    '      - run: pnpm test',
    '      - name: dangerous',
    '        run: |',
    '          TAG="${{ github.ref_name }}"',
    '          echo "$TAG"',
    '        env:',
    '          TOKEN: ${{ secrets.TOKEN }}',
    '      - name: folded',
    '        run: >',
    '          echo "${{ github.event_name }}"',
    '      - name: indented',
    '        run: |2',
    '            echo "${{ github.sha }}"',
    '      - name: plain multiline',
    '        run:',
    '          TAG="${{ github.ref_name }}"',
    '          echo "$TAG"',
    '        env:',
    '          OTHER: ${{ secrets.OTHER }}',
    '      - "run": echo "${{ github.ref_name }}"',
    '      - \'run\': |',
    '          TAG="${{ github.ref_name }}"',
    '          echo "$TAG"',
    '      - { run: \'echo "${{ github.ref_name }}"\' }',
  ].join('\n')
  const scripts = runScripts(sample)
  assert.equal(scripts.length, 8, '必须收集到单行、竖线块、折叠块、缩进指示符块、普通多行标量以及三种带引号/flow 写法共八段脚本')
  assert.match(scripts[0] ?? '', /pnpm test/)
  assert.match(scripts[1] ?? '', /\$\{\{ github\.ref_name \}\}/, '块内表达式必须可见')
  // env 行不属于 run 脚本，不应被误报。
  assert.doesNotMatch(scripts[1] ?? '', /secrets\.TOKEN/)
  assert.match(scripts[2] ?? '', /\$\{\{ github\.event_name \}\}/, '折叠标量 run: > 的块必须被收集')
  assert.notEqual((scripts[2] ?? '').trim(), '>', 'run: > 不得被当成一段脚本文本')
  assert.match(scripts[3] ?? '', /\$\{\{ github\.sha \}\}/, '缩进指示符 run: |2 的块必须被收集')
  assert.match(scripts[4] ?? '', /\$\{\{ github\.ref_name \}\}/, 'run: 后跟缩进正文的普通多行标量必须被收集')
  assert.doesNotMatch(scripts[4] ?? '', /secrets\.OTHER/, '普通多行标量后面的 env 行不得被吞进脚本')
  const extra = scripts.slice(5)
  assert.equal(extra.length, 3, '带引号 run 键与 flow mapping 三种写法都必须被收集')
  for (const script of extra) {
    assert.match(script, /\$\{\{ github\.ref_name \}\}/, '带引号/flow 写法的块内表达式必须可见')
  }
  assert.match(extra[1] ?? '', /TAG=/, '单引号块标量的完整正文必须被收集')
})
