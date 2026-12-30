# Rity for Super Productivity

Rity is a Super Productivity plugin (requires SP 20.3.2+) that adds a supervised AI task agent inside the app. You can paste notes, emails, or rough plans to create and schedule tasks, reorganize projects, read your notes and worklog, or hook up external MCP tools.

It works with OpenRouter, Google AI Studio (native Gemini REST API), or any OpenAI-compatible endpoint such as Ollama, vLLM, or LiteLLM.

## Install

1. Download `rity-sp.zip` from the latest [GitHub Release](https://github.com/rity-app/rity-sp/releases).
2. Open Super Productivity and go to **Settings -> Plugins -> Upload Plugin ZIP**.
3. Select `rity-sp.zip` and enable **Rity**.
4. Open Rity from the sidebar or shortcut and add your provider API key (or local custom endpoint) in **Settings**.

## How Rity compares in Super Productivity

| Feature                                              | Rity (`rity-sp`)                              | SP built-in AI Command | SP built-in MCP server         |
| ---------------------------------------------------- | --------------------------------------------- | ---------------------- | ------------------------------ |
| Platforms                                            | Desktop, Web (mobile best-effort)             | Built-in               | Desktop only (external client) |
| Providers                                            | OpenRouter, Google AI Studio, Custom / Ollama | Anthropic (BYOK)       | External client                |
| Supervised Plan-Diff + `±15m` tweaks + Undo Turn     | Yes (`ASK` / `AUTO`)                          | Preview & apply        | Depends on client              |
| PDFs, images, text attachments, MCP & Working Memory | Yes                                           | No                     | No                             |
| Slash skills & live cost/token Inspector             | Yes                                           | No                     | No                             |

## What it does

### ASK (Supervised) and AUTO (Direct) permissions

Press <kbd>Shift</kbd> + <kbd>Tab</kbd> to switch permission modes at any time.

- **ASK mode (Supervised, default)** runs read-only tools freely and routes all task/workspace edits (including deletions such as `delete_task` and `manage_project` delete) through `propose_actions` to render an interactive **Plan Diff** checklist card (check/uncheck items, nudge scheduled times by `±15m`, edit titles inline, click **Apply Selected**, or roll everything back with **Undo Turn**; destructive rows are flagged in red, unchecked by default when mixed with non-destructive changes, and still require a confirmation dialog on apply). In Settings -> Prompt & Tools, you can optionally enable **Auto-approve quick check-offs** to allow `complete_task` and `update_memory` directly in ASK mode.
- **AUTO mode (Direct)** executes tools immediately against Super Productivity (20 built-in tools plus any connected MCP servers). Undo is supported for task create/update/complete/plan, reorder, project create/update, tag update, repeat config update, habit counter updates, and Working Memory; permanent deletions, creating tags/repeat configs, timer toggles, and external MCP writes are not undoable (and turn summaries explicitly report any non-undoable steps). Turns with multiple undoable edits have an **Undo Turn** button that rolls them back in reverse order, and applied/created tasks link directly to the task in Super Productivity.

### Providers, models, and thinking

You can switch between OpenRouter, Google AI Studio, and Custom servers in Settings. API keys are stored separately per provider, and local custom servers do not require a key. Models are fetched live from the provider's `/models` endpoint (with context size, reasoning support, and pricing when available), or you can type any model ID manually.

Thinking/reasoning controls adjust to whatever the selected model reports and are left out of the request when unset. During multi-step tool calls, thoughts and tool results appear inline in order (`Thought` -> `tool_name` -> final reply). You can hide thoughts or tool calls in Settings, and prior-turn thoughts and large tool outputs are trimmed from resent history by default to keep token usage down.

For OpenRouter, Settings exposes Zero Data Retention (ZDR), data collection policy, provider routing (sort, allow, ignore, order), fallback models, web search, context compression, and automatic `response-healing` on `/compact`. For Google AI Studio, it supports thought summaries, `thoughtSignature` preservation across tool turns, and Google Search grounding.

### Files, skills, memory, and MCP

- **Attachments:** Upload text, code, Markdown, CSV, JSON, PDFs, or images using the paperclip button, drag-and-drop, or paste (`Ctrl+V`). Large images (>600 KB) are auto-compressed to max 2048px JPEG before upload, clicking any image thumbnail opens a full-size zoom lightbox, and prior-turn binaries are pruned from resent payloads when Trim Prior History is enabled. Text files are kept with the conversation; binary files (images and PDFs) stay in memory for the current session so they do not bloat cloud sync. A live token estimate sits in the composer footer.
- **Skills:** Built-in slash commands (`/today`, `/unstick`, `/triage`, `/exam`, `/prep`, `/compact`) can be edited, added, or reset in Settings -> Skills.
- **Working memory:** A persistent second system prompt (self-maintained by the assistant) for ongoing project context, schedules, or preferences; `/compact` summarizes chat history without modifying Working Memory.
- **MCP:** Connect external MCP servers over HTTP or SSE. Colliding tool names across multiple servers are disambiguated automatically.
- **Super Productivity integration:** Creates, updates, batches, re-parents/groups (`batchUpdateForProject`), tags, reorders, and schedules tasks, repeating tasks, projects, tags, and habit counters. Also reads SP notes (`get_notes`), navigates in-app (`open_in_app`), adds an **AI Triage** button to Project/Tag/Today headers, and adds actions to the task right-click menu.

### Chat UI and exports

Messages support inline editing with **Save & Rerun**, per-turn rerun/copy/delete (with a prompt to revert task edits when deleting a turn that changed tasks), clickable task links on created/updated steps, a 1-click **Retry** button on error banners, a clear **Active Context Summary** compaction card showing what the AI reads after `/compact`, and per-message token/cost stats. The right drawer has quick **Run Settings** and a context/token inspector.

From Settings -> Import & Export, you can download a conversation as `.md` (optionally including thoughts and tool calls), download the full trace as `.json`, export a redacted diagnostic JSON with per-turn token/cache metrics and recent errors, export all sessions as a `.json` bundle, and import sessions from a `.json` bundle, a Full Trace `.json`, or any `.md` transcript.

## Keyboard shortcuts

| Shortcut                            | Action       | Notes                                                                                             |
| ----------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| <kbd>Shift</kbd> + <kbd>Tab</kbd>   | Toggle mode  | Switch between ASK (Supervised) and AUTO (Direct) permissions                                     |
| <kbd>Esc</kbd> <kbd>Esc</kbd>       | Stop agent   | Cancel the current run or retry; keeps completed actions                                          |
| <kbd>Enter</kbd>                    | Send message | Default send shortcut (switch to <kbd>Ctrl</kbd>+<kbd>Enter</kbd> in Settings -> Model & Privacy) |
| <kbd>Shift</kbd> + <kbd>Enter</kbd> | New line     | Insert a line break in the composer                                                               |
| <kbd>Ctrl</kbd> + <kbd>B</kbd>      | Toggle panel | Show or hide the right Context / Run Settings drawer                                              |

## Configuration

Open **Settings** from the gear button in the header (or click the model name in the footer to open **Run Settings** in the side drawer).

| Setting                    | Default             | Notes                                                                     |
| -------------------------- | ------------------- | ------------------------------------------------------------------------- |
| Provider                   | `OpenRouter`        | `OpenRouter`, `Google AI Studio`, or `Custom (OpenAI-compatible)`         |
| API Key                    | Stored per provider | Required for OpenRouter and Google AI Studio; optional for Custom         |
| Base URL                   | Provider preset     | Editable when `Custom` is selected                                        |
| Model                      | Live catalog        | Searchable list from the active provider, or any manually typed model ID  |
| Thinking / Reasoning       | Provider default    | Effort level or token budget; omitted when left blank                     |
| Max Tokens                 | Provider default    | Optional output token cap; omitted when left blank                        |
| Temperature                | Provider default    | Optional sampling temperature (0.0 - 2.0); omitted when left blank        |
| Trim Prior History         | Enabled             | Drops older thoughts and trims large tool outputs on later turns          |
| OpenRouter Privacy/Routing | OpenRouter only     | ZDR, data collection, provider sort/allow/ignore/order, fallbacks, search |
| Google AI Studio Options   | Google only         | Thought summaries toggle and Google Search grounding                      |
| Custom Rules               | Empty               | Extra instructions appended to the system prompt                          |
| System Prompt              | Default prompt      | Editable base prompt with reset                                           |

## Development

The plugin is written in strict TypeScript 7 (`src/*.ts`, `src/state.svelte.ts`) and Svelte 5 (`src/components/*.svelte`) with four runtime dependencies (`svelte`, `marked`, `dompurify`, `zod/mini`), managed with `pnpm`. **Vite+ 1.0 (`vp`)** (Vite 8 / Rolldown + Vitest 5 + Oxlint + Oxfmt) and `vite-plugin-singlefile` bundle it into two gitignored build artifacts for Super Productivity: a standalone `index.html` (iframe UI) and `plugin.js` (background host).

```text
src/
  components/      # Svelte 5 Runes + native <dialog> + Lucide icons (App, AttachmentChips, HeaderTabs, ChatFeed, Composer, Inspector, Modal, SettingsModal, settings/*, PlanDiffCard, TurnTimeline, MarkdownBody)
  providers/       # OpenRouter/OpenAI presets, shared HTTP/SSE engine, native Gemini adapter
  tools/           # Tool schemas, task CRUD/batch/undo, workspace/notes/counters
  agent.ts         # Agent loop, compaction, context snapshot
  api.ts           # Streaming and non-streaming LLM calls, SSE parser
  app.ts           # Thin Svelte 5 mount entry, agent wiring, host bridge client
  attachments.ts   # File/PDF/image parsing, token estimation, multimodal payloads
  bridge.ts        # Typed host <-> iframe postMessage protocol
  config.ts        # Provider defaults, prompts, cost calculation
  conversations.ts # Conversation tab CRUD and message edit/delete/rerun/prune helpers
  date.ts          # Date/time parsing and SP day-rollover offsets
  diagnostics.ts   # Redacted diagnostic dump and error ring buffer
  host-adapter.ts  # Typed HostAdapter wrapper over PluginAPI
  host.ts          # Background runner and MCP manager (compiled to plugin.js)
  markdown.ts      # marked + DOMPurify renderer, .md and .json exporters
  mcp.ts           # Streamable HTTP / SSE MCP client with Bearer auth
  models.ts        # Live model catalog normalization
  sessions.ts      # Session .json bundle export, .json/.md import and merge
  skills.ts        # Built-in and custom slash skills
  state.svelte.ts  # Reactive Svelte 5 $state store and host postMessage helper
  storage.ts       # Keyed synced storage, per-provider secrets, backup recovery
  tools.ts         # Tool router and batch undo dispatcher
  types.ts         # Shared types and PluginAPI global bridge
  version.ts       # Build-injected version
styles/            # Shared theme tokens (tokens.css); component CSS is co-located in Svelte <style> blocks
scripts/           # dev-mock-api.js (mock SP host for vp dev), package.js (zip + sha256)
evals/             # LLM tool-calling eval & A/B benchmark harness (runner.ts)
test/              # Vitest 5 unit tests and @testing-library/svelte + jsdom UI tests
```

### Commands

```bash
# Install dependencies and enable Lefthook git hooks
just setup

# Run checks, build index.html + plugin.js, package zip, and update graph
just

# Start local HMR dev server with mock PluginAPI (supports ?theme=light, ?empty=1, ?demo=plan)
just dev

# Run full verification without `just`
pnpm run check && pnpm run build
```

## License

Licensed under the **PolyForm Internal Use License 1.0.0**, with an additional permission explicitly granting **personal, non-commercial use by individuals** (see the top of [LICENSE](LICENSE)).

**TL;DR (plain-English summary, not legally binding — the `LICENSE` file governs):**

- **You can:** Use Rity for personal use or internal business use, and modify it locally for your own use.
- **You can:** Fork this repo on GitHub solely to submit pull requests back to `rity-app/rity-sp`.
- **Anything else:** Please shoot me a message—open an issue on GitHub or email `lucasgh@mailbox.org`. I'm generally open to chatting about exceptions, forks, or any other questions.

Third-party licenses for bundled libraries are in [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).

See [SECURITY.md](SECURITY.md) for vulnerability reporting and data handling details.

### Contributors

Thanks to [@minorflunky](https://github.com/minorflunky) for contributing to this project.
