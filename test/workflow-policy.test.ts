import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const workflowsDir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '.github', 'workflows')

interface Step {
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}
interface Job {
  permissions?: Record<string, string>
  steps?: Step[]
}
interface Workflow {
  permissions?: Record<string, string>
  jobs?: Record<string, Job>
}

function load(file: string): Workflow {
  return parse(fs.readFileSync(path.join(workflowsDir, file), 'utf-8'), { merge: true }) as Workflow
}

function allSteps(doc: Workflow): Step[] {
  return Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? [])
}

test('工作流权限最小化：CI 只读、Release 构建 job 只读且仅独立发布 job 持有 contents: write，checkout 不持久化凭据', () => {
  const ci = load('ci.yml')
  const release = load('release.yml')

  assert.equal(ci.permissions?.contents, 'read', 'ci.yml 必须显式声明顶层 contents: read')
  for (const step of allSteps(ci)) {
    if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
      assert.equal(step.with?.['persist-credentials'], false, 'CI checkout 必须关闭凭据持久化')
    }
  }

  assert.equal(release.permissions?.contents, 'read', 'release.yml 顶层权限必须只读')
  const jobs = Object.entries(release.jobs ?? {})
  const buildJobs = jobs.filter(([, job]) => (job.steps ?? []).some((step) =>
    typeof step.run === 'string' && /pnpm (install|build)|test\/\*\.test\.ts|--frozen-lockfile/.test(step.run)))
  assert.ok(buildJobs.length > 0, '必须识别到构建/测试 job')
  for (const [, job] of buildJobs) {
    assert.equal(job.permissions?.contents, 'read', '构建/测试 job 必须显式只读')
  }

  const writeJobs = jobs.filter(([, job]) => job.permissions?.contents === 'write')
  assert.equal(writeJobs.length, 1, '恰好一个独立发布 job 持有 contents: write')
  const publishJob = writeJobs[0]
  assert.ok(publishJob !== undefined)
  for (const step of publishJob[1].steps ?? []) {
    if (typeof step.run !== 'string') continue
    assert.doesNotMatch(step.run, /pnpm install|pnpm build|test\/\*\.test\.ts|--frozen-lockfile/,
      '发布 job 不得重新 install/build/test')
  }
  for (const step of allSteps(release)) {
    if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
      assert.equal(step.with?.['persist-credentials'], false, '所有 checkout 必须关闭凭据持久化')
    }
  }

  // token 注入面：NPM_TOKEN 只在发布 job 的 npm 发布/幂等步骤；GH_TOKEN 只在 gh release 步骤。
  for (const [name, job] of jobs) {
    for (const step of job.steps ?? []) {
      const envKeys = Object.keys(step.env ?? {})
      const run = step.run ?? ''
      if (envKeys.includes('NPM_TOKEN')) {
        assert.equal(name, publishJob[0], 'NPM_TOKEN 只能注入发布 job')
        assert.match(run, /npm publish|_authToken|npm view/, 'NPM_TOKEN 只能出现在发布/幂等步骤')
      }
      if (envKeys.includes('GH_TOKEN')) {
        assert.equal(name, publishJob[0], 'GH_TOKEN 只能注入发布 job')
        assert.match(run, /gh release/, 'GH_TOKEN 只能出现在 gh release 步骤')
      }
      if (name !== publishJob[0]) {
        assert.equal(JSON.stringify(step).includes('NPM_TOKEN'), false, '构建 job 不得出现 NPM_TOKEN')
        assert.equal(JSON.stringify(step).includes('GH_TOKEN'), false, '构建 job 不得出现 GH_TOKEN')
      }
    }
  }
  const publishSteps = publishJob[1].steps ?? []
  const npmStep = publishSteps.find((step) => Object.keys(step.env ?? {}).includes('NPM_TOKEN'))
  const ghStep = publishSteps.find((step) => Object.keys(step.env ?? {}).includes('GH_TOKEN'))
  assert.ok(npmStep !== undefined && ghStep !== undefined)
  assert.match(npmStep!.run ?? '', /npm publish/, '发布步骤必须发布下载的 tgz')
  assert.doesNotMatch(ghStep!.run ?? '', /NPM_TOKEN/, 'GH_TOKEN 步骤不得同时持有 NPM_TOKEN')
})

test('工作流全部 action 钉在完整提交 SHA 上，禁止可移动的 @vN tag', () => {
  // 发布 job 持有 NPM_TOKEN 与 contents: write，而它下载的 artifact 正是待发布的 tgz：
  // action 用可移动 tag（@v4）时，上游 tag 被劫持即可替换发布内容或直接接管 npm 包。
  // 钉到 40 位提交 SHA 后，tag 移动不再影响已审查的流程。行尾允许 `# vN` 注释。
  const files = fs.readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f))
  assert.ok(files.length > 0, '必须找到工作流文件')

  let total = 0
  for (const file of files) {
    const steps = allSteps(load(file))
    const usesSteps = steps.filter((step) => typeof step.uses === 'string')
    assert.ok(usesSteps.length > 0, `${file} 必须至少收集到 1 个 uses（YAML 解析必须可用）`)
    for (const step of usesSteps) {
      total += 1
      assert.match(
        step.uses!,
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/,
        `${file}: uses「${step.uses}」必须钉到 40 位提交 SHA，禁止 @vN / @main 等可移动引用`,
      )
    }
  }
  assert.ok(total > 0, '扫描必须真的读到 uses，否则门禁是空转')
})

test('Release 发布 job 调用 gh release 时显式指定仓库：该 job 不检出仓库，没有 .git 可推断', () => {
  const release = load('release.yml')
  const steps = release.jobs?.publish?.steps ?? []
  const commands = steps
    .flatMap((step) => (step.run ?? '').split('\n'))
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && /\bgh release (view|create)\b/.test(line))
  assert.ok(commands.length >= 2, 'publish job 必须包含 gh release view 与 create')
  for (const command of commands) {
    assert.match(
      command,
      /--repo "\$GITHUB_REPOSITORY"/,
      '无检出的 publish job 中 gh release 必须带 --repo "$GITHUB_REPOSITORY"，否则创建 Release 会报 not a git repository',
    )
  }
})
