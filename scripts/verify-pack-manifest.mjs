#!/usr/bin/env node
/**
 * 发布包清单门禁（CI 与本地共用）。
 *
 * 旧门禁只做「必含子集」的单向检查且内联在 ci.yml 与 release.yml 两份里：
 * 多打包了 test/map/CLAUDE.md 或缩小 src/* 通配时仍全绿。这里改为共享脚本，
 * 同时校验缺项（missing）、禁止入包类别（forbidden）、未在 files 声明白名单内
 * 的额外文件（unexpected）与未知通配导出前缀（unsupported）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE_MUST = [
  'package.json', 'README.md', 'README.zh.md', 'CHANGELOG.md', 'CONTRIBUTING.md',
  'LICENSE', 'assets/icon.png', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json',
]
const FORBIDDEN_PREFIXES = ['test/', 'scripts/', 'docs/', '.github/', '.claude/', '.superpowers/', 'node_modules/']
const FORBIDDEN_BASENAMES = new Set(['CLAUDE.md', 'pack.json'])

/** 禁止入包类别：测试/脚本/文档/CI 目录、CLAUDE.md、pack.json、.env*、sourcemap 与 tgz。 */
function isForbidden(file) {
  const normalized = file.replaceAll('\\', '/')
  if (FORBIDDEN_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  if (FORBIDDEN_BASENAMES.has(base)) return true
  if (base.startsWith('.env')) return true
  return normalized.endsWith('.map') || normalized.endsWith('.tgz')
}

/** 实际入包文件是否在 package.json files 声明的白名单内（package.json 恒允许）。 */
function allowedByFiles(file, files) {
  if (file === 'package.json') return true
  for (const raw of files ?? []) {
    const entry = String(raw).replace(/^\.\//, '').replace(/\/+$/, '')
    if (entry === '') continue
    if (entry.includes('*') || entry.includes('?')) {
      if (path.matchesGlob(file, entry)) return true
      continue
    }
    if (/\.[^/]+$/.test(entry)) {
      if (file === entry) return true
    } else if (file === entry || file.startsWith(`${entry}/`)) {
      return true
    }
  }
  return false
}

/**
 * 校验发布包清单。返回四类问题列表，全为空才算通过。
 * localeFiles 为 `locale/*.json` 的完整相对路径；repoFiles 为仓库 `src/**` 的完整相对路径。
 */
export function verifyPackManifest({ packFiles, pkg, repoFiles = [], localeFiles = [] }) {
  const must = new Set(BASE_MUST)
  const unsupported = []
  const addTarget = (target) => {
    if (typeof target === 'string') {
      const rel = target.replace(/^\.\//, '')
      if (rel.includes('*')) {
        const prefix = rel.slice(0, rel.indexOf('*'))
        if (prefix === 'locale/') {
          for (const file of localeFiles) if (file.startsWith('locale/') && file.endsWith('.json')) must.add(file)
        } else if (prefix === 'src/') {
          for (const file of repoFiles) if (file.startsWith('src/')) must.add(file)
        } else {
          unsupported.push(`unsupported wildcard export: ${rel}`)
        }
      } else {
        must.add(rel)
      }
    } else if (Array.isArray(target)) {
      for (const nested of target) addTarget(nested)
    } else if (target && typeof target === 'object') {
      for (const nested of Object.values(target)) addTarget(nested)
    }
  }
  addTarget(pkg?.main)
  addTarget(pkg?.types)
  addTarget(pkg?.exports)
  const patch = pkg?.dsh?.bundle?.patch
  for (const p of Array.isArray(patch) ? patch : patch ? [patch] : []) {
    if (typeof p === 'string') must.add(p.replace(/^\.\//, ''))
  }

  const actual = new Set(packFiles)
  const missing = [...must].filter((file) => !actual.has(file)).sort()
  const forbidden = packFiles.filter(isForbidden).sort()
  const unexpected = packFiles.filter((file) => !allowedByFiles(file, pkg?.files)).sort()
  return { missing, forbidden, unexpected, unsupported }
}

function listFiles(dir, rel, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, childRel, out)
    else if (entry.isFile()) out.push(childRel)
  }
  return out
}

function readPackFiles(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  const files = entry?.files
  if (!Array.isArray(files)) throw new Error(`pack.json 缺少 files 数组：${file}`)
  return files.map((f) => (typeof f === 'string' ? f : String(f.path).replaceAll('\\', '/')))
}

function main() {
  const packPath = process.argv[2] ?? 'pack.json'
  const root = process.cwd()
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const packFiles = readPackFiles(packPath)
  const repoFiles = listFiles(path.join(root, 'src'), 'src')
  const localeFiles = existsSync(path.join(root, 'locale'))
    ? readdirSync(path.join(root, 'locale')).filter((f) => f.endsWith('.json')).map((f) => `locale/${f}`)
    : []
  const result = verifyPackManifest({ packFiles, pkg, repoFiles, localeFiles })
  const problems = []
  if (result.missing.length > 0) problems.push(`发布包缺少关键文件: ${result.missing.join(', ')}`)
  if (result.forbidden.length > 0) problems.push(`发布包含有禁止入包的文件: ${result.forbidden.join(', ')}`)
  if (result.unexpected.length > 0) problems.push(`发布包含有 files 白名单未声明的文件: ${result.unexpected.join(', ')}`)
  if (result.unsupported.length > 0) problems.push(result.unsupported.join('; '))
  if (problems.length > 0) {
    for (const line of problems) console.error(line)
    process.exit(1)
  }
  console.log(`发布包清单通过：${packFiles.length} 个文件`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main()
}
