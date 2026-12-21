/**
 * Standalone build for dsh-prompt-history: a node-half lib plus the browser
 * client bundle in the DSH __ModuleLoader__ closure-factory format. Externals
 * (react and the official @deepseek-ai platform packages) are resolved from
 * the browser module table, never bundled; everything else inlines.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UserConfig } from 'tsdown'
import { clientSrcHash, hostSrcHash } from './scripts/client-src-hash.ts'

const ROOT = path.dirname(fileURLToPath(import.meta.url))

/**
 * The plugin id stamped into the __ModuleLoader__.load handoff. Must equal the
 * package name exactly: client-modules resolves each loader row's entry id from
 * the row's module specifier, and a combo batch fails with "loaded without
 * registering <id>" when the registered id differs (2.0.1 renamed the package
 * to @wenaixi/dsh-prompt-history but kept the old id — clients never loaded).
 */
const ID = '@wenaixi/dsh-prompt-history'

/**
 * 构建输入指纹：写进 client banner，由 test/client-manifest.test.ts 重算比对。
 * 只看 mtime 的门禁识别不了「配置或清单改了但没重建」，也挡不住被保留的旧时间戳。
 */
const SRC_HASH = clientSrcHash(ROOT)
const HOST_SRC_HASH = hostSrcHash(ROOT)

/** Platform-module externals answered by the browser module table at runtime. */
const EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-api-session-controller/client',
  '@deepseek-ai/dsh-client-ui-session/client',
  '@deepseek-ai/dsh-session/types',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-conversation/client',
  '@deepseek-ai/dsh-client-ui-renderer/client',
  '@deepseek-ai/dsh-client-ui-plugin-manager/client',
  '@deepseek-ai/dsh-client-ui-settings/client',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots',
]

const NODE_ENV = 'production'

export default [
  {
    name: ID,
    entry: ['src/index.ts'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    banner: `/* src-hash: ${HOST_SRC_HASH} */`,
  } satisfies UserConfig,
  {
    name: `${ID}/client`,
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    dts: false,
    // 发布白名单不含 .map，打开 sourcemap 只会让产物带悬空的 sourceMappingURL。
    sourcemap: false,
    clean: false,
    external: EXTERNALS,
    define: {
      'process.env.NODE_ENV': JSON.stringify(NODE_ENV),
      'import.meta.env.MODE': JSON.stringify(NODE_ENV),
      'import.meta.env': JSON.stringify({ MODE: NODE_ENV }),
    },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: `/* src-hash: ${SRC_HASH} */\nwindow.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, factory: (require) => {`,
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  } satisfies UserConfig,
]
