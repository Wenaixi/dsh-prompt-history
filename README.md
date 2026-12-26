# dsh-prompt-history

[English](./README.md) | [中文](./README.zh.md)

[![npm](https://img.shields.io/npm/v/@wenaixi%2Fdsh-prompt-history?label=npm&color=CB3837)](https://www.npmjs.com/package/@wenaixi/dsh-prompt-history)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.4.x-7c3aed)](https://github.com/deepseek-ai/deepseek-harness)
[![Node](https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-5FA04E)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D11-F69220)](https://pnpm.io)

<p align="center">
  <img src="./assets/icon.png" alt="@wenaixi/dsh-prompt-history" width="128" height="128"><br/>
  <em>Terminal-style input for the DeepSeek Harness Web GUI composer: Claude Code-style prompt history, selection copy/quote, and right-click paste.</em>
</p>

DeepSeek Harness (DSH) Web GUI input composer enhancement plugin. Accurately recreates Claude Code's arrow-key prompt history recall and double-Escape workflows, provides selection toolbar quotation/auto-copy, right-click Linux-style direct paste, and unblocks inline slash completion under claimed command states. Pure client-side UI behavior with zero third-party dependencies, issuing zero model requests.

> **Package name:** the npm package is `@wenaixi/dsh-prompt-history`; the unscoped `dsh-prompt-history` is the upstream legacy package (1.13.4) and must not be installed.

## Installation

Requires the DSH runtime (`npm i -g @deepseek-ai/dsh`). This release supports the DSH 0.4 line only (`engines.dsh: >=0.4.0-alpha.1 <=0.4.99`, including alpha, rc and stable releases from 0.4.0-alpha.1 through 0.4.99); the 0.3 line is no longer supported. Node and pnpm floors are specified in the badges above. The examples below use the `web` profile; substitute your own profile name.

```bash
# A — npm channel (recommended, installs latest release)
dsh plugin --profile <profile> add @wenaixi/dsh-prompt-history

# B — GitHub direct install (bypasses mirror latency)
dsh plugin --profile <profile> add github:Wenaixi/dsh-prompt-history

# Verify configuration parsing
dsh --profile <profile> --dump-config | grep -A2 "dsh-prompt-history"

# Launch session — refresh the page to use immediately
dsh --profile <profile>
```

To pin a specific version, append `@<version>` or `#v<version>` to the package name (check `npm view @wenaixi/dsh-prompt-history version` for current releases).

Local development or offline tarball installation:

```bash
git clone https://github.com/Wenaixi/dsh-prompt-history && cd dsh-prompt-history
pnpm install && pnpm build && node --experimental-strip-types --test test/*.test.ts
dsh plugin --profile <profile> add ./                           # Install from local directory
pnpm pack && dsh plugin --profile <profile> add ./wenaixi-dsh-prompt-history-*.tgz

# Update / Uninstall
dsh plugin --profile <profile> add @wenaixi/dsh-prompt-history
dsh plugin --profile <profile> remove @wenaixi/dsh-prompt-history
```

## What It Is

A keyboard-first ergonomics suite tailored for the DSH browser composer.

During routine LLM-assisted development, manually retyping previous prompts, navigating across multi-line drafts, and repeatedly switching to the mouse for selection copying break the developer's train of thought. `@wenaixi/dsh-prompt-history` bridges mature terminal command-line muscle memory and Claude Code interaction patterns directly into the DSH browser workspace.

Client-side architectural boundaries:
- **Zero session event pollution**: emits no synthetic session events and leaves the agent execution loop intact;
- **Zero model requests**: pure UI behavior consuming zero model tokens;
- **Zero external network endpoints**: hosts no HTTP services; all configurations strictly adhere to the host `ConfigForm` contract;
- **Safe execution boundary**: recalled and quoted text only populates the local composer draft; content is never dispatched to the model until the user presses Enter.

## Core Features

### 1. Claude Code-Style Arrow-Key & Emacs History Recall
- **Backward traversal on the first visual row (↑ or Ctrl+P)**: when the caret rests on the first visual row of the composer, pressing ↑ or `Ctrl+P` walks backward through historical prompts starting from the newest entry. The caret parks at the beginning of each recalled line; reaching the oldest entry stops without wrapping.
- **Forward traversal on the last visual row (↓ or Ctrl+N)**: while in history browsing mode with the caret on the last visual row, pressing ↓ or `Ctrl+N` moves toward newer prompts, parking the caret at the line end. Traversing past the newest entry faithfully restores the original draft typed prior to browsing (restoring an empty line if started empty).
- **Edit exits browsing**: typing any character while browsing history immediately exits browsing mode, retaining the current draft.
- **Visual row wrapping & multi-line geometric detection**: utilizes actual screen geometry (`getBoundingClientRect`). Whether a draft wraps across multiple visual rows due to width limits (Visual Row Wrapping) or contains true linebreaks, arrow keys first traverse across visual rows; history recall is gated strictly at the top or bottom edges, eliminating accidental history jumps while editing multi-line text.
- **Consecutive duplicate deduplication**: strictly conforms to Claude Code specification; submitting identical prompts consecutively collapses duplicates into a single entry, preventing consecutive identical recalls.
- **IME composition guard**: host `[data-composer-composing]` attribute and native `isComposing` guards ensure that arrow keys never trigger history recall while converting IME candidates.
- **Three Up/Down history scopes**: by default (Same workspace) ↑/↓ recall prompts shared with member sessions of the same workspace; you can switch to Current session only or All sessions. Double-Esc and Ctrl+R search always stay limited to the current session.

### 2. Reverse Interactive History Search (Ctrl+R & Double-Escape)
- **Ctrl+R shortcut**: matches official Claude Code terminal behavior; pressing `Ctrl+R` inside the composer immediately summons the reverse search overlay. Pressing `Ctrl+R` again while searching cycles to older matches.
- **Always current-session only**: regardless of the Up/Down history scope, Ctrl+R and double-Esc search list only prompts submitted in the current session.
- **Double-Escape trigger**: with an empty composer draft, pressing Escape twice within 800 ms also brings up the prompt-history overlay (only when there is history to show).
- **Real-time filtering & highlighting**: keyboard focus remains on the composer. Typing performs live substring and character subsequence fuzzy matching (`fuzzyMatch`, e.g., typing `dpl` matches `deploy now`), visually highlighting matched characters in the list.
- **Direct keyboard control**: ↑ and ↓ navigate the active highlight (clamped at boundaries without wrapping, never modifying the underlying draft), Home and End jump to edges, Enter or Tab populates the highlighted item, and Escape closes the overlay, restoring the prior draft.
- **Relative timestamps & wide-screen preview**: each row displays a localized relative age indicator (`5 min ago` in English, `5分钟前` in Chinese, following the UI language). On viewports ≥ 1000px wide, a right-hand pane provides an expanded multi-line preview of the highlighted item. The footer live-counts "matches / total".

### 3. Double-Escape Smart Draft Clearing
- With a non-empty composer draft, the first Escape displays a subtle hint ("Esc again to clear") while passing the event through;
- Pressing Escape a second time within 800 ms saves the current draft into history and clears the composer (the cleared content remains recallable via ↑);
- Double-Escape can be toggled in settings; when disabled, Escape is handed entirely back to the host. It also requires the history master switch (`historyEnabled`) to be on.

### 4. Universal Input Formats & Lossless Long-Session Recall
- **Universal input format coverage**: seamlessly supports standard prompts as well as slash commands (faithfully reconstructing full `/cmd args` prototypes), interactive question replies, and dynamic command inputs.
- **Chat snapshot read surface**: the engine reads the host chat viewport through `order` + `nodes.get(key)`; when `order` is not yet projected or empty it returns no messages (DSH 0.4 removed the legacy-node fallback). Lossless recall of long sessions is guaranteed by the input-side local history ring, not by the host snapshot.
- **Instant reactive sync & seq deduplication**: instant reconciliation upon session switching; optimistic local drafts seamlessly merge with authoritative host echo events with zero cross-session pollution.

### 5. Text Selection Copy & Quotation
Non-empty text selections are handled per the selected mode:
- **Toolbar mode (default)**: for selections inside the composer card, floating "Copy" and "Quote" buttons appear above the selection. Clicking Copy writes to the system clipboard without flooding clipboard history; clicking Quote inserts the selected text into the composer as a markdown `>` blockquote. Selections elsewhere on the page (chat messages, code blocks) get no toolbar and are not copied in this mode.
- **Auto mode**: terminal-style; selecting text anywhere on the page instantly writes it to the system clipboard.
- **Off mode**: disables intervention, preserving default browser selection behavior.

### 6. Right-Click Direct Paste
Right-clicking inside the composer pastes the clipboard without opening a context menu, matching Linux terminal behavior. Plain text, together with any chips already in the draft, goes through the same `insertText` pipeline as Ctrl+V. Image attachments are preserved only when the native paste command (`execCommand('paste')`) succeeds; when it is restricted and the code falls back to the async Clipboard API, only text is inserted.

### 7. Claimed Inline Slash Completion
When the host claims a parameterized command (e.g., `/plan `), it transitions the input guard to the `claimed` tier. In vanilla DSH, `detectTrigger` unconditionally ignores subsequent slashes, preventing autocomplete for commands like `/plan /dsh-plugin-dev`. This plugin wraps the trigger controller and dynamically downgrades the guard to `plain` when the caret rests on an inline slash preceded by text, allowing parameter completions to trigger as expected while strictly suppressing false positives like URLs and `//`.

### 8. Three Up/Down History Scopes: Current Session / Same Workspace (Default) / All Sessions
History is persisted to browser `localStorage` in plaintext. Each session owns exactly one log under `dsh-prompt-history.session:<id>`; that log is the single source of truth and is bounded by the configured capacity limit. The Up/Down history scope (`historyScope`) only selects which stored session logs the ↑/↓ (and Ctrl+P/N) view aggregates; switching scopes never copies, rewrites, or deletes any session log:

- `session` (Current session only): read only the current session's own log.
- `workspace` (Same workspace, **the default**): Same workspace (the default) aggregates member session logs of that workspace from the stable workspace UUID and member `sessionIds` in the host workspace snapshot. While the workspace is unresolved, or on an older host without the workspace service, the view falls back safely to the current session log; it never guesses from directory paths or leaks another workspace's prompts.
- `global` (All sessions): aggregate every stored session log, and while this scope is explicitly selected also read the legacy `dsh-prompt-history.global` archive for compatibility (sourced legacy records are idempotently seeded back into their own session logs; records without a source stay in the global view only).

**Double-Esc and Ctrl+R history search always list only the current session's log**, regardless of the Up/Down scope; an empty Draft with no current-session history does not open the picker. Built-in presets (including "Extended") never change `historyScope`. There is no live cross-tab sync. The per-session key is a whole-ring overwrite: that path does not read and merge the disk copy, so two tabs writing the same session can overwrite each other (a known limitation). Workspace and global views are re-aggregated from session logs on load, session/workspace switches, and message ingestion. The legacy global key `dsh-prompt-history.global` is kept as a read-only archive: the current version never overwrites or deletes it. When "Ignore leading space" is enabled, the echo-suppression guard lives in a separate key and stores only non-cryptographic fingerprints (FNV-1a) and event identities, never the ignored prompt text. Short prompts can be recovered from those fingerprints by offline dictionary enumeration; the guard only guarantees that no plaintext is stored and that nothing leaves the device.

## Keybindings Summary

| Shortcut / Gesture | Context | Behavior |
|---|---|---|
| `↑` / `Ctrl+P` | Composer first visual row | Recalls older prompt history (navigates visual rows first in multi-line), caret at start |
| `↓` / `Ctrl+N` | Composer last visual row (browsing) | Recalls newer prompt history (caret at end; restores original draft at bottom) |
| `Ctrl+R` | Inside composer | Opens reverse history search; pressing again cycles to older matches |
| `Esc × 2` | Empty draft (within 800ms) | Opens the history picker overlay |
| `Esc × 2` | Non-empty draft (within 800ms) | First shows clear hint; second saves draft to history & clears input |
| `↑` / `↓` | Inside history picker | Moves active highlight (clamped at edges, no wrapping) |
| `Home` / `End` | Inside history picker | Jumps to the top / bottom of the history list |
| `Enter` / `Tab` | Inside history picker | Fills the highlighted entry into composer & closes overlay |
| `Esc` | Inside history picker | Closes overlay and restores previous composer draft |
| Right-click | Inside composer | Pastes clipboard text directly without opening context menu |
| Text selection | Inside composer card | Shows the Copy/Quote toolbar (Toolbar mode) or copies directly (Auto mode) |
| Text selection | Elsewhere on the page | Copies directly in Auto mode; no toolbar in Toolbar mode |

## Configuration Panel

Open **Plugin Manager -> @wenaixi/dsh-prompt-history -> Card Details** in the DSH Web interface to access the embedded settings panel.

The panel features a self-drawn shell implementing write-on-change semantics without a Save button. Any toggle or radio selection immediately commits atomically to the profile's `cordis.patch.yml` via host contracts:

The presets (Minimal / Standard / Extended) only apply everyday experience switches and never change `historyScope`. The three-way scope selector is the only control for what Up/Down recall can see. The legacy `globalHistory` field is kept only for configuration migration and older clients; it mirrors `historyScope === 'global'` and is no longer rendered in the UI.

| Setting | Key | Default | Description |
|---|---|---|---|
| After selecting text | `copyMode` | `toolbar` | `toolbar` (floating buttons) / `auto` (copy on select) / `off` (disabled) |
| Up/Down history | `historyEnabled` | `true` | History master switch: disabling hands ↑/↓, Ctrl+P/N, Ctrl+R and double-Esc back to the host and stops recording new prompts |
| Double Escape | `doubleEsc` | `true` | Disabling hands Escape completely back to the host |
| Max history entries | `maxHistoryItems` | `100` | Capacity cap for the history ring and picker (50 / 100 / 200 / 500 / 1000) |
| Relative time | `relativeTime` | `true` | Displays a localized relative timestamp on each row (e.g., `5 min ago`; follows the UI language) |
| Fuzzy match | `fuzzyMatch` | `true` | Enables character subsequence fuzzy filtering in history search |
| Up/Down history scope | `historyScope` | `workspace` | `session` current session only / `workspace` member sessions of the same workspace (default) / `global` all sessions; double-Esc and Ctrl+R search always stay current-session only |
| Right-click paste | `rightClickPaste` | `true` | Pastes clipboard directly on right-click; off restores context menu |
| Ignore leading space | `ignoreLeadingSpace` | `false` | Omits prompts with leading space from history (matches Bash ignorespace for privacy; the persistent echo guard stores only non-cryptographic fingerprints (FNV-1a) and event identities, never the ignored text; short prompts can be recovered by offline dictionary enumeration, so the guard only guarantees no plaintext at rest and no cross-device transfer) |

Configuration data flow:
```
Card UI -> SettingsCardController -> ConfigForm.mutate
        -> Host SettingsController -> dsh-settings
        -> config-editor -> profile/cordis.patch.yml
```

## Directory Structure

```
src/
  index.ts                 # Host entrypoint; declares volatile configuration schema
  client/
    index.ts               # Client entrypoint; registers conversation.input.right & config slots, installs the inputTriggers sessionOf patch
    card-controller.ts     # SettingsCardController: write-on-change mutation controller
    claim-guard.ts         # Pure function hasInlineSlash: inline slash trigger rule
    draft-submission.ts    # Draft-to-session attribution: keeps a stale draft out of another session's history
    editor.ts              # Composer DOM traversal, caret computation, Lexical line parsing
    feedback.ts            # Toast notifications for copy feedback and clear hints
    history-engine.ts      # Headless state machine: storage ring, seq dedupe, browsing, double-Esc, search
    history-model.ts       # Pure model: ring buffer, search, clamp, relative time formatting
    history-overlay.ts     # History overlay controller: DOM skeleton, highlight slices, viewport placement
    i18n.ts                # Module-level translator for non-React code (T reads the active locale)
    input-triggers.ts      # Reversible sessionOf patch: relaxes the claimed inline-slash guard to plain
    InputHistory.tsx       # Core interaction: arrow recall, double-Esc picker, quote & paste
    workspace-context.ts   # Host workspace snapshot subscription: resolves workspaceId and member sessionIds, falls back to session
    locales.ts             # Bilingual i18n dictionaries (zh / en)
    nodes.ts               # Session snapshot message extraction
    paste.ts               # Right-click paste insertion with truthful feedback (empty clipboard / host refusal)
    prefs.ts               # Config domain model: snapshot store, normalization, health diagnosis & self-healing
    SettingsCard.tsx       # Settings panel component: custom shell, official Switch, radio cards
locale/                    # Plugin metadata i18n files (zh.json / en.json)
test/                      # Pure functional unit test suite
cordis.patch.yml           # Default profile patch declaration
package.json               # Module manifest and platform contracts
```

## Development & Gates

Maintains strict engineering discipline with complete type checking, unit tests, and build verification gates:

```bash
# 1. Type checking
node node_modules/typescript/bin/tsc --noEmit

# 2. Type checking including test/ (tsconfig.test.json covers src and test)
pnpm typecheck:test

# 3. Two-stage build: tsc declarations + tsdown bundle
#    Build before testing: client-manifest checks that lib/ is newer than src/.
pnpm build

# 4. Pure functional unit tests (must run after the build)
node --experimental-strip-types --test test/*.test.ts

# 5. Dry-run tarball manifest gate (shared script checks missing, forbidden and undeclared files)
npm pack --dry-run --json --ignore-scripts > pack.json
node scripts/verify-pack-manifest.mjs pack.json   # delete pack.json afterwards (it is gitignored)

# 6. README badges must match engines.dsh
node scripts/update-badges.mjs --check

# 7. Theme token gate against the committed rc.4 snapshot (CI runs this unconditionally;
#    set DSH_UI_THEME_DIR and run pnpm verify:tokens for an optional host cross-check)
pnpm verify:tokens test/fixtures/ui-theme-rc4
```

The client bundle is emitted as a standard DSH `__ModuleLoader__` CJS factory closure, resolving dependencies entirely via host peer injections. Production artifacts weigh approximately 55 KB gzipped.

## FAQ

**Why does modifying settings fail with `settings/rejected` after an upgrade?**
The Host usually rejects a save because a value is invalid (for example a history limit outside 10-1000). Click "Auto-heal now" on the settings card: it rewrites all 10 fields with the current valid values and resubmits them to the Host.

**Why is there no Save button on the settings card?**
The plugin follows modern desktop and terminal tool design principles: settings take effect immediately upon change. Every toggle or selection change invokes `ConfigForm.mutate` against the host store, serialized and guarded by revision preconditions.

**Do shortcuts conflict when the slash command menu is open?**
No. The plugin includes an active menu avoidance guard (detecting `[role="listbox"]` and `[data-trigger-menu]`). While a host suggestion dropdown is open, the plugin yields all key handling back to the host (not just the arrow keys: Ctrl+R, Esc and Home/End are skipped as well); when its own history picker is active, it takes precedence smoothly.

## Changelog

For detailed version history and release notes, see [CHANGELOG.md](./CHANGELOG.md).

## Contributing

Issues and Pull Requests are welcome. Before contributing, please review [CONTRIBUTING.md](./CONTRIBUTING.md).

## License & Credits

- Released under the [MIT License](./LICENSE).
- Interaction ergonomics inspired by [Anthropic Claude Code](https://docs.anthropic.com/en/docs/agents-and-tools/claude-code).
- Built on the runtime architecture of [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).
- Architecture and plugin patterns guided by [dsh-plugin-dev](https://github.com/Wenaixi/dsh-plugin-dev).
