# ui-theme 0.3.0-rc.4 固定令牌快照

- 来源包：`@deepseek-ai/dsh-client-ui-theme@0.3.0-rc.4`（随本机全局 npm 安装的 `@deepseek-ai/dsh` 提供，只读提取）。
- 原目录：`node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles`（9 个 CSS 文件：base.css、brand-font.css、corner-shape.css、design-platform.css、focus.css、gradient-shadow-text.css、onboarding.css、scrollbar.css、shiki.css）。
- 内容：只保留全部 `--dsw-*` 令牌名定义，共 453 个，放在 `tokens.css` 的 `:root` 块中。
- 用途：`test/theme-tokens.test.ts` 离线递归扫描 `src/client/**/*.{ts,tsx}` 的全部引用，对照本快照断言无缺失；CI 的 Theme token gate 用 `pnpm verify:tokens test/fixtures/ui-theme-rc4` 无条件执行，不再因缺少宿主检出而静默跳过。
- 更新方式：宿主升级后重新从目标版本 ui-theme 的 styles 目录提取并更新本目录与总数说明，不改运行时依赖。
