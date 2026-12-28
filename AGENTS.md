# AGENTS.md

Guidance for all AI coding agents (Antigravity, Claude Code, OpenCode, Codex, Cursor, etc.) when working on this repository.

## graphify (optional)

`graphify` is an **optional** maintainer/agent tool — external contributors do not need it installed.

When both the `graphify` CLI and `graphify-out/graph.json` are present:

- When `graphify-out/graph.json` exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than `GRAPH_REPORT.md` or raw grep output.
- Dirty `graphify-out/` files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If `graphify-out/wiki/index.md` exists, use it for broad navigation instead of raw source browsing.
- Read `graphify-out/GRAPH_REPORT.md` only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed `graphify-out/graph.json` is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

## Architecture & Directory Layout

Super Productivity plugin (manifest v1) written in strict TypeScript 7 (`strict: true`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`) delivering an AI assistant inside a host-managed `<iframe>`.

```text
├── src/
│   ├── components/
│   │   ├── settings/
│   │   │   ├── ConnectionTab.svelte # Provider, API key, base URL & model catalog selector
│   │   │   ├── ExportTab.svelte     # Markdown/JSON export, session import & diagnostic log viewer
│   │   │   ├── ModelTab.svelte      # Reasoning effort/budget, OpenRouter & Google options
│   │   │   ├── PromptTab.svelte     # Custom rules, MCP endpoints, masked Bearer tokens & base prompt
│   │   │   ├── SkillsTab.svelte     # Slash-command skills manager & editor
│   │   │   └── types.ts             # Shared SettingsDraft interface
│   │   ├── App.svelte               # Root Svelte 5 shell, Memory modal & toast snack
│   │   ├── AttachmentChips.svelte   # Shared staged & message attachment chips
│   │   ├── ChatFeed.svelte          # Welcome cards, message rows, ⋮ menu & streaming bubble
│   │   ├── Composer.svelte          # Auto-growing input capsule, slash menu, attachments & mode toggle
│   │   ├── HeaderTabs.svelte        # Conversation tabs, inline rename & Lucide header icon actions
│   │   ├── Inspector.svelte         # Right Context & Run Settings drawer + token/cost meter
│   │   ├── MarkdownBody.svelte      # Sanitized GFM Markdown renderer wrapper
│   │   ├── Modal.svelte             # Reusable native <dialog> modal (0 KB, jsdom fallback)
│   │   ├── PlanDiffCard.svelte      # Interactive Plan-Diff approval card (Apply Selected / Undo Turn)
│   │   ├── SettingsModal.svelte     # 5-tab Settings modal shell
│   │   └── TurnTimeline.svelte      # Inline thought & tool timeline with per-step and turn Undo
│   ├── providers/
│   │   ├── google.ts      # Direct native Gemini v1beta REST adapter (SSE, thinkingConfig, grounding)
│   │   ├── http.ts        # Shared abort-aware HTTP retry engine (no 4xx retry) & EOF-flushing SSE reader
│   │   └── index.ts       # Provider registry, OpenAI headers, OpenRouter privacy/routing/plugins
│   ├── tools/
│   │   ├── schemas.ts     # 20 tool schemas (incl. propose_actions), READ_ONLY_TOOLS, getActiveTools()
│   │   ├── tasks.ts       # Task CRUD, batch re-parenting/adoption, scheduling, tracking & task undo
│   │   ├── validation.ts  # Zod v4 Mini runtime argument schemas & validateToolArgs()
│   │   └── workspace.ts   # Worklog, projects, tags, notes, navigation, memory, repeating tasks, counters
│   ├── agent.ts           # Shared ReAct agent loop, compaction, and context builder
│   ├── api.ts             # Streaming/non-streaming LLM dispatch, SSE parser, /compact LLM helper
│   ├── app.ts             # Thin Svelte 5 mount entry, agent/host bridge wiring & controller actions
│   ├── attachments.ts     # File/PDF/image reading, token estimation, multimodal payload builders
│   ├── bridge.ts          # Typed host <-> iframe postMessage protocol & event.source validator
│   ├── config.ts          # Provider presets, prompt builders, optional pricing calculation
│   ├── conversations.ts   # Pure conversation tab CRUD & message edit/delete/rerun/prune helpers
│   ├── date.ts            # Date and timeblock parsing (HH:MM / YYYY-MM-DD -> ms timestamp)
│   ├── diagnostics.ts     # Privacy-safe diagnostic dump & redacted error ring buffer
│   ├── host-adapter.ts    # Typed HostAdapter wrapper over PluginAPI (incl. http.fetch)
│   ├── host.ts            # Host-side background runner & MCP manager (bundled to plugin.js)
│   ├── embed.ts           # @rity/embed public mountRity() library entry (zero import side effects)
│   ├── main.ts            # Plugin iframe auto-bootstrap entry (calls startBootstrap() on #app)
│   ├── markdown.ts        # GFM Markdown renderer (marked + DOMPurify), MD exporter (with optional traces) & JSON trace exporter
│   ├── mcp.ts             # HTTP/SSE Model Context Protocol (MCP) client
│   ├── models.ts          # Live provider model catalog & dynamic reasoning metadata
│   ├── sessions.ts        # Session .json bundle export, .json/.md import & merge
│   ├── storage/
│   │   ├── conversations-store.ts # Keyed per-conversation sync storage, tombstones & merge
│   │   ├── secrets.ts             # Per-provider API keys & MCP Bearer token secret storage
│   │   ├── shared.ts              # Storage lock, adapter coercion & keyed sync capability check
│   │   └── sync-slim.ts           # Payload slimming for synced conversation blobs
│   ├── skills.ts          # Built-in (/today, /unstick, /triage, /exam, /prep, /compact) & custom skills
│   ├── state.svelte.ts    # Reactive Svelte 5 $state store & host postMessage helper ($state.snapshot)
│   ├── storage.ts         # Thin facade re-exporting src/storage/ + config/memory/pending-action persistence
│   ├── tools.ts           # Thin router & re-export facade over src/tools/ (TOOL_HANDLERS map + batch undo)
│   ├── types.ts           # Shared domain types, discriminated unions & PluginAPI global type bridge
│   └── version.ts         # Build-injected plugin version
├── styles/
│   └── tokens.css         # Theme-aware (dark + light) CSS variables, base reset, .md-body & shared primitives
├── scripts/
│   ├── dev-mock-api.js    # Mock window.PluginAPI injected by `vp dev` (dark/light/empty/demo=plan|overload|streaming|errors)
│   └── package.js         # Zero-dependency Node ZIP packager
├── evals/                 # LLM tool-calling eval & A/B benchmark harness (runner.ts)
├── test/
│   ├── attachments.test.ts
│   ├── audit-hardening.test.ts
│   ├── audit-regressions.test.ts
│   ├── date.test.ts
│   ├── embed.test.ts
│   ├── eval-stats.test.ts
│   ├── host-bridge.test.ts
│   ├── markdown.test.ts
│   ├── models.test.ts
│   ├── plan-diff.test.ts
│   ├── providers.test.ts
│   ├── release.test.ts
│   ├── sessions.test.ts
│   ├── skills-mcp.test.ts
│   ├── storage-tools.test.ts
│   └── ui-dom.test.ts
├── vite.config.ts         # Unified Vite+ 1.0 config (HMR dev, singlefile index.html, Vitest 5, Oxlint, Oxfmt)
├── vite.host.config.ts    # Vite+ build config for src/host.ts -> plugin.js (IIFE)
├── vite.embed.config.ts   # Vite+ ESM library build for src/embed.ts -> dist-embed/rity-embed.{js,css}
├── svelte.config.js       # Svelte 5 vitePreprocess config
├── tsconfig.json          # Strict TS 7 config referencing @super-productivity/plugin-api/global & unplugin-icons
├── tsconfig.svelte.json   # TS 7 + @sveltejs/ts-content-mapper config for `svelte-check --tsgo`
├── trivy.yaml             # Trivy vulnerability & misconfig scan config
├── lefthook.yml           # Parallel pre-commit (vp check, svelte-check, gitleaks) & pre-push (knip, tests)
├── .github/workflows/     # GitHub Actions CI (Gitleaks, SHA-pinned Trivy, vp check, svelte-check, knip, tests, build)
├── .gitleaks.toml         # Gitleaks configuration
├── justfile               # Task runner: setup, dev, fmt, check, build, zip, clean
├── index.template.html    # HTML layout shell
└── manifest.json          # Plugin registration & host permissions
```

## Key Concepts & Conventions

1. **Host Injection & Minimum Version:** `PluginAPI` is injected globally into `window` by Super Productivity (`minSupVersion: "20.3.2"` in `manifest.json`). TypeScript checks all calls against `@super-productivity/plugin-api` and Oxlint enforces `import/no-cycle: "error"` and `typescript/no-floating-promises: "error"`.
2. **ASK (Supervised) vs. AUTO (Direct) Permissions:**
   - Switched via **<kbd>Shift</kbd> + <kbd>Tab</kbd>** (stored internally as `"plan"` / `"build"` for backwards compatibility with saved skills and configs).
   - In **ASK mode (`"plan"`)**: only the 8 read-only tools (`get_tasks`, `get_task` with batch `task_ids[]`, `get_worklog`, `get_notes`, `open_in_app`, `get_repeating_tasks`, `get_counters`, `propose_actions`) are sent in the API schema — plus `complete_task` and `update_memory` when `config.askAutoApproveQuickWrites` is enabled. All other mutating tools are strictly filtered out and rejected in `executeTool`.
   - In **AUTO mode (`"build"`)**: all 20 consolidated tools (including batch `create_task` with `adopt_task_ids`, batch `update_task` with `parent_id` re-parenting via `batchUpdateForProject`, `get_task`, `manage_project`, `manage_tag`, `manage_repeating_task`, `track_time`, `propose_actions`) are active.
3. **Token, Prompt-Cache & Privacy Discipline:**
   - `runAgentTurn()` freezes `turnCtx` across tool rounds of a single turn so prompt caches (and uploaded PDF/image attachments) stay valid while the UI Inspector still refreshes live.
   - Working Memory is injected as a second system prompt (live via `resolveMemory()`), and `/compact` compacts chat history without modifying Working Memory.
   - `getLlmMessages()` trims completed prior-turn `reasoning`/`reasoning_details`/`thoughtSignature`, trims large `tool` outputs (>700 chars), and strips binary `base64`/`dataUrl` attachments from turns strictly before the second-to-last user message by default (`config.trimPriorHistory !== false`).
   - OpenRouter requests send top-level `cache_control: { type: "ephemeral" }` (automatic moving cache breakpoint across Anthropic, OpenAI, and Google models) and per-conversation `session_id` / `x-session-id`, and prefer authoritative `usage.cost` when returned.
   - `generateDiagnosticDump()` (`src/diagnostics.ts`) is strictly privacy-safe: it exports sanitized settings, catalog/context counts, per-turn token/cache metrics, and a redacted error ring buffer — never message text, task titles, Working Memory content, or API keys.
4. **Zero Hardcoded Models or Parameter Fallbacks:**
   - Default provider is `openrouter` (`https://openrouter.ai/api/v1`), with presets for `google` (`https://generativelanguage.googleapis.com/v1beta`, native REST) and `custom`.
   - Models are always fetched dynamically from the provider; optional parameters (`temperature`, `max_tokens`, thinking effort/budget) are omitted unless explicitly set.
   - Pricing is optional (`null` when unpriced by the provider, displayed as `—`).
5. **Source of Truth:**
   - Always edit files in `src/`, `styles/`, and `index.template.html`.
   - Both `index.html` and `plugin.js` are gitignored build artifacts generated by `pnpm run build` / `just build`.
6. **Versioning (SemVer, Bump on Release):**
   - Bump **once** right before cutting a release zip (not on every commit): `patch` for fixes/tweaks, `minor` for new backwards-compatible features, `major` for breaking changes.
   - Run `pnpm version patch|minor|major --no-git-tag-version` — the `"version"` script in `package.json` syncs `package.json` and `manifest.json` together, and Vite+ injects `__PLUGIN_VERSION__` into `src/version.ts` (parity enforced by `test/release.test.ts`).
7. **Bleeding-Edge Stack Guardrails (Critical for AI Agents):**
   - **Svelte 5 Runes only:** Use `$state`, `$derived`, `$effect`, `$props`, `$bindable`, `mount()`/`unmount()`, and lowercase DOM events (`onclick`, `oninput`, `onchange`) — never Svelte 4 `export let`, `$:`, `on:click`, or `new App()`.
   - **Module `$state`:** Never reassign an exported `let x = $state(...)`; mutate properties on an exported `$state` object (`ui.messages = ...`).
   - **Proxy unwrapping on `postMessage`:** Always wrap Svelte `$state` payloads in `$state.snapshot(...)` before `window.parent.postMessage` to prevent `DataCloneError`.
   - **Modal hydration in `$effect`:** Wrap draft initialization inside `untrack(() => { ... })` so typing into form fields never re-triggers the hydration effect.
   - **Native `<dialog>` modals (no `bits-ui`):** Use `src/components/Modal.svelte` (native `<dialog>` with `showModal()` and `jsdom` `open`-attribute fallback). Keep component CSS co-located in `<style>` blocks (only `styles/tokens.css` is global).
   - **Vite+ 1.0 & Icons:** Import `defineConfig` from `"vite-plus"`, Vitest helpers from `"vite-plus/test"`, and Lucide icons from `"~icons/lucide/*"`. Typecheck `.svelte` files with `svelte-check --tsgo --tsconfig ./tsconfig.svelte.json`.
8. **TypeScript & Validation Rules (Enforced by `vp check`, `svelte-check --tsgo`, Knip, and `lefthook.yml`):**
   - `tsconfig.json` enforces `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`.
   - Never use `any`, `as any`, non-null assertions (`!`), TypeScript suppression comments (`@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`), `oxlint-disable` or `@public` in `src/`, or `.only()` / `.skip()` in `test/`.
9. **`@rity/embed` Library Contracts (DO NOT BREAK):**
   - Keep `src/main.ts` as the only `#app` auto-bootstrap entry — `src/app.ts` and `src/embed.ts` must have zero import-time DOM side effects.
   - Never mutate `document.documentElement.dataset.theme` in embed mode (`mountEmbeddedApp()` scopes `data-theme` strictly to the target container).
   - Preserve active LLM turns (`activeAbortController`, `ui.isProcessing`, `ui.streamingRun`, `activeHost`, `mcpInvoke`) across `unmount()`, and release refs via `clearEmbeddedRefsIfIdle()` once idle.
   - Always `await`, `.catch()`, or explicitly `void` floating Promises (`typescript/no-floating-promises: "error"`).
   - For runtime boundary validation, use **Zod v4 Mini** (`import * as z from "zod/mini"`, not the full `zod` barrel, to keep `index.html` lean), and keep internal helpers unexported so `pnpm run deadcode` (`knip`) stays clean.
   - Run `just check` (or `pnpm run check`) before considering any task done — never relax `tsconfig.json`, `vite.config.ts`, or `knip.json` to silence an error.

## Git & Commits

- **Never modify git state unless explicitly asked by the user.** Do not run `git add`, `git commit`, `git push`, `git reset`, `git checkout`, `git rebase`, `git merge`, `git stash`, or any other command that alters repository history, staging, branches, or working tree state without an explicit request.
- When the user explicitly asks you to commit, **always follow Conventional Commits 1.0.0**:

1. Commits MUST be prefixed with a type, which consists of a noun, `feat`, `fix`, etc., followed by the OPTIONAL scope, OPTIONAL `!`, and REQUIRED terminal colon and space.
2. The type `feat` MUST be used when a commit adds a new feature to your application or library.
3. The type `fix` MUST be used when a commit represents a bug fix for your application.
4. A scope MAY be provided after a type. A scope MUST consist of a noun describing a section of the codebase surrounded by parenthesis, e.g., `fix(parser):`.
5. A description MUST immediately follow the colon and space after the type/scope prefix. The description is a short summary of the code changes, e.g., `fix: array parsing issue when multiple spaces were contained in string`.
6. A longer commit body MAY be provided after the short description, providing additional contextual information about the code changes. The body MUST begin one blank line after the description.
7. A commit body is free-form and MAY consist of any number of newline separated paragraphs.
8. One or more footers MAY be provided one blank line after the body. Each footer MUST consist of a word token, followed by either a `:<space>` or `<space>#` separator, followed by a string value (inspired by the git trailer convention).
9. A footer's token MUST use `-` in place of whitespace characters, e.g., `Acked-by` (this helps differentiate the footer section from a multi-paragraph body). An exception is made for `BREAKING CHANGE`, which MAY also be used as a token.
10. A footer's value MAY contain spaces and newlines, and parsing MUST terminate when the next valid footer token/separator pair is observed.
11. Breaking changes MUST be indicated in the type/scope prefix of a commit, or as an entry in the footer.
12. If included as a footer, a breaking change MUST consist of the uppercase text `BREAKING CHANGE`, followed by a colon, space, and description, e.g., `BREAKING CHANGE: environment variables now take precedence over config files`.
13. If included in the type/scope prefix, breaking changes MUST be indicated by a `!` immediately before the `:`. If `!` is used, `BREAKING CHANGE:` MAY be omitted from the footer section, and the commit description SHALL be used to describe the breaking change.
14. Types other than `feat` and `fix` MAY be used in your commit messages, e.g., `docs: update ref docs`.
15. The units of information that make up Conventional Commits MUST NOT be treated as case-sensitive by implementors, with the exception of `BREAKING CHANGE` which MUST be uppercase.
16. `BREAKING-CHANGE` MUST be synonymous with `BREAKING CHANGE`, when used as a token in a footer.

### Optional `jj` (Jujutsu) Rules for Maintainers

- External contributors use plain Git; `jj` is never required.
- **`jj` does NOT run Git hooks (`lefthook`).** Always run `just check` (or `pnpm run check`) manually before `jj git push`.
- In colocated mode, avoid mutating Git commands while a commit has conflicts; prefix local-only experiments with `wip:` or `private:` so `revsets.private-commits` blocks accidental pushes.
- Keep Conventional Commits 1.0.0 with `jj describe -m` / `jj commit -m`.

## Development Commands

```bash
# First-time setup (install deps + activate Lefthook Git hooks)
just setup

# Run everything: vp check, svelte-check, knip, vp test, gitleaks, trivy, build, zip, and graphify update
just

# Individual read-only checks & dev
just dev                   # Vite+ HMR dev server with mock PluginAPI (dark/light/empty/demo=plan)
just check                 # vp check + svelte-check --tsgo + knip + vp test run + gitleaks + trivy
just build-embed           # Build @rity/embed ESM + CSS into dist-embed/
pnpm run check             # vp check + svelte-check --tsgo + knip + vp test run
pnpm run typecheck:svelte  # svelte-check --tsgo --tsconfig ./tsconfig.svelte.json
pnpm run deadcode          # knip (unused files, exports, dependencies)
pnpm test                  # vp test run (Vitest 5 + @testing-library/svelte + jsdom)
pnpm run scan:secrets      # gitleaks detect
pnpm run scan:vulns        # trivy fs --config trivy.yaml .
```
