/**
 * 供应链豁免清单门禁：pnpm-workspace.yaml 的 minimumReleaseAgeExclude
 * 必须与 pnpm-lock.yaml 实际解析到的 @deepseek-ai/* 版本逐一对应。
 *
 * 为什么需要它：清单停在旧代时不会报错，只会在某天开启 minimumReleaseAge
 * 后让安装被年龄门拦住；手抄清单也必然漏项。校验脚本见
 * scripts/generate-release-age-excludes.mjs，这里既跑真实文件，
 * 也构造两种坏清单证明校验确实会失败（可失败检验）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const script = path.join(rootDir, 'scripts', 'generate-release-age-excludes.mjs')
const workspaceFile = path.join(rootDir, 'pnpm-workspace.yaml')
const lockFile = path.join(rootDir, 'pnpm-lock.yaml')

function check(workspace: string): { status: number | null; stderr: string; stdout: string } {
  const result = spawnSync(
    process.execPath,
    [script, '--check', '--workspace', workspace, '--lockfile', lockFile],
    { cwd: rootDir, encoding: 'utf8' },
  )
  return { status: result.status, stderr: result.stderr, stdout: result.stdout }
}

test('R1 真实清单与锁文件解析版本完全一致', () => {
  const result = check(workspaceFile)
  assert.equal(result.status, 0, result.stderr || result.stdout)
})

test('R2 校验会失败：旧代条目与漏项都必须判红', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-age-'))
  try {
    const original = fs.readFileSync(workspaceFile, 'utf8')

    // 坏清单一：追加一条锁文件里不存在的旧代条目。
    const stale = path.join(tmp, 'stale.yaml')
    fs.writeFileSync(stale, `${original.trimEnd()}\n  - '@deepseek-ai/dsh-agent@0.0.0-stale'\n`)
    const staleResult = check(stale)
    assert.notEqual(staleResult.status, 0, '旧代条目必须让校验失败')
    assert.match(staleResult.stderr, /dsh-agent@0\.0\.0-stale/, '报错必须点名那条旧代条目')

    // 坏清单二：删掉一条真实条目，校验必须指出漏项。
    const lines = original.split('\n')
    const dropIndex = lines.findIndex((line) => /^ {2}- '@deepseek-ai\//.test(line))
    assert.notEqual(dropIndex, -1, '清单里必须至少有一条 @deepseek-ai 条目')
    const dropped = lines[dropIndex]!.slice(4).trim().replace(/^'|'$/g, '')
    const missing = path.join(tmp, 'missing.yaml')
    fs.writeFileSync(missing, [...lines.slice(0, dropIndex), ...lines.slice(dropIndex + 1)].join('\n'))
    const missingResult = check(missing)
    assert.notEqual(missingResult.status, 0, '漏项必须让校验失败')
    assert.match(missingResult.stderr, new RegExp(`${dropped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: 锁文件里有，但豁免清单漏了`),
      '报错必须点名漏掉的条目')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R4 同包多版本：生成器的 `a || b` 复合行必须自洽，漏掉任一版本必须报红', () => {
  // 同一个包在锁文件里解析出两个版本时，清单渲染成一行 `name@a || b`。
  // 旧校验拿逐版本的 name@version 去 has 复合行，生成器自己的输出都过不了 --check。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-age-multi-'))
  try {
    const lock = path.join(tmp, 'pnpm-lock.yaml')
    fs.writeFileSync(lock, [
      "lockfileVersion: '9.0'",
      'snapshots:',
      "  '@deepseek-ai/dsh-agent@0.3.0-rc.3':",
      '    resolution: {}',
      "  '@deepseek-ai/dsh-agent@0.3.0-rc.4':",
      '    resolution: {}',
    ].join('\n'))
    const workspace = path.join(tmp, 'pnpm-workspace.yaml')
    fs.writeFileSync(workspace, [
      'minimumReleaseAgeExclude:',
      "  - '@deepseek-ai/dsh-agent@0.3.0-rc.3 || 0.3.0-rc.4'",
      '',
    ].join('\n'))
    const run = () => spawnSync(
      process.execPath,
      [script, '--check', '--workspace', workspace, '--lockfile', lock],
      { cwd: rootDir, encoding: 'utf8' },
    )

    const ok = run()
    assert.equal(ok.status, 0, ok.stderr || ok.stdout)

    fs.writeFileSync(workspace, [
      'minimumReleaseAgeExclude:',
      "  - '@deepseek-ai/dsh-agent@0.3.0-rc.3'",
      '',
    ].join('\n'))
    const bad = run()
    assert.notEqual(bad.status, 0, '漏掉同包的其中一个版本必须让校验失败')
    assert.match(bad.stderr,
      /@deepseek-ai\/dsh-agent@0\.3\.0-rc\.4: 锁文件里有，但豁免清单漏了/,
      '报错必须点名漏掉的版本')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('R3 pnpm-workspace.yaml 显式声明单包 workspace，保住豁免清单又不触发 packages 空报错', () => {
  // 单包仓库没有 packages 声明时，setup-node 的 pnpm cache 探测会报
  // `packages field missing or empty`；但直接删文件会丢掉 minimumReleaseAgeExclude。
  // 显式声明 packages: ['.'] 是两者兼得的最小解。
  const doc = parse(fs.readFileSync(workspaceFile, 'utf8')) as {
    packages?: unknown
    minimumReleaseAgeExclude?: unknown
  }
  assert.ok(Array.isArray(doc.packages), 'pnpm-workspace.yaml 必须有 packages 数组')
  assert.ok((doc.packages as unknown[]).includes('.'), 'packages 必须包含本目录 "."')
  assert.ok(Array.isArray(doc.minimumReleaseAgeExclude),
    '为 packages 加声明时不得丢掉 minimumReleaseAgeExclude 清单')
})
