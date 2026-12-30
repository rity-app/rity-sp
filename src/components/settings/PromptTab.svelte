<script lang="ts">
  import { DEFAULT_BASE_PROMPT } from "../../config.ts";
  import { getMcpStdioSession, syncMcpServers } from "../../mcp.ts";
  import { ui } from "../../state.svelte.ts";
  import type { McpServerStatus, McpStdioServerConfig } from "../../types.ts";
  import type { SettingsDraft } from "./types.ts";

  let { draft = $bindable() }: { draft: SettingsDraft } = $props();

  const stdioAvailable = $derived(getMcpStdioSession() !== null);

  let newId = $state("");
  let newCommand = $state("");
  let newArgs = $state("");
  let testBusy = $state(false);
  let testStatuses = $state<McpServerStatus[] | null>(null);

  function addStdioServer(preset?: McpStdioServerConfig): void {
    const id = (preset?.id ?? newId).trim();
    const command = (preset?.command ?? newCommand).trim();
    const args = preset?.args
      ? preset.args.slice()
      : newArgs.trim().split(/\s+/).filter(Boolean);
    if (!id || !command) return;
    if (draft.mcpStdioServers.some((s) => s.id === id)) return;
    draft.mcpStdioServers = [
      ...draft.mcpStdioServers,
      {
        id,
        command,
        ...(args.length > 0 ? { args } : {}),
        protocolVersion: preset?.protocolVersion ?? "2025-11-25",
        enabled: true,
      },
    ];
    if (!preset) {
      newId = "";
      newCommand = "";
      newArgs = "";
    }
  }

  function removeStdioServer(id: string): void {
    draft.mcpStdioServers = draft.mcpStdioServers.filter((s) => s.id !== id);
  }

  function toggleStdioServer(id: string, enabled: boolean): void {
    draft.mcpStdioServers = draft.mcpStdioServers.map((s) =>
      s.id === id ? { ...s, enabled } : s,
    );
  }

  async function testStdioConnections(): Promise<void> {
    testBusy = true;
    try {
      const results = await syncMcpServers(
        {
          ...ui.config,
          mcpEndpoints: draft.mcpEndpoints.trim(),
          mcpStdioServers: draft.mcpStdioServers,
        },
        { force: true },
      );
      testStatuses = results.filter((s) => s.url.startsWith("stdio://"));
    } finally {
      testBusy = false;
    }
  }
</script>

<div class="settings-tab-pane" data-settings-pane="prompt">
  <label class="checkbox-label">
    <input
      id="cfg-askAutoApproveQuickWrites"
      type="checkbox"
      bind:checked={draft.askAutoApproveQuickWrites}
    />
    <span>
      Auto-approve quick check-offs (<code>complete_task</code>,
      <code>update_memory</code>) in ASK mode
    </span>
  </label>

  <div class="settings-field">
    <label for="cfg-customRules">Custom Rules / Preferences</label>
    <textarea
      id="cfg-customRules"
      rows={3}
      placeholder="- Default duration: 30m&#10;- Group items under parent task&#10;- Tag #library for deep work"
      bind:value={draft.customRules}
    ></textarea>
  </div>

  <div class="settings-field">
    <label for="cfg-mcpEndpoints">
      MCP Server Endpoints (HTTP / SSE URLs, one per line)
    </label>
    <textarea
      id="cfg-mcpEndpoints"
      rows={2}
      placeholder="http://localhost:8000/mcp&#10;http://localhost:8001/sse"
      bind:value={draft.mcpEndpoints}
    ></textarea>
  </div>

  <div class="settings-field">
    <div class="field-header-row">
      <label for="cfg-mcpTokens">
        MCP Bearer Tokens (optional, local-only, never synced)
      </label>
      <button
        type="button"
        id="cfg-mcpTokens-toggle"
        class="inspector-text-btn"
        aria-pressed={!draft.mcpTokensMasked}
        onclick={() => {
          draft.mcpTokensMasked = !draft.mcpTokensMasked;
        }}
      >
        {draft.mcpTokensMasked ? "Show" : "Hide"}
      </button>
    </div>
    <textarea
      id="cfg-mcpTokens"
      class="secret-textarea{draft.mcpTokensMasked ? ' masked' : ''}"
      rows={2}
      autocomplete="off"
      spellcheck={false}
      placeholder="http://127.0.0.1:3876/mcp = your-bearer-token"
      bind:value={draft.mcpTokens}
    ></textarea>
  </div>

  {#if stdioAvailable}
    <div class="settings-field stdio-section" id="cfg-mcpStdio-section">
      <div class="field-header-row">
        <span class="stdio-title">
          Local MCP (<code>stdio</code>) Servers (desktop-only, never synced)
        </span>
        <button
          type="button"
          id="cfg-mcpStdio-test"
          class="inspector-text-btn"
          disabled={testBusy || draft.mcpStdioServers.length === 0}
          onclick={() => void testStdioConnections()}
        >
          {testBusy ? "Testing…" : "Test Connection"}
        </button>
      </div>

      <div class="stdio-presets">
        <button
          type="button"
          class="inspector-text-btn"
          onclick={() =>
            addStdioServer({
              id: "graphify",
              command: "graphify-mcp",
              protocolVersion: "2025-11-25",
              enabled: true,
            })
          }
        >
          + Graphify
        </button>
        <button
          type="button"
          class="inspector-text-btn"
          onclick={() =>
            addStdioServer({
              id: "obsidian",
              command: "obsidian-mcp",
              protocolVersion: "2025-11-25",
              enabled: true,
            })
          }
        >
          + Obsidian MCP
        </button>
      </div>

      {#if draft.mcpStdioServers.length > 0}
        <ul class="stdio-list">
          {#each draft.mcpStdioServers as srv (srv.id)}
            {const st = $derived(
              testStatuses?.find((s) => s.url === `stdio://${srv.id}`),
            )}
            <li class="stdio-item">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  checked={srv.enabled !== false}
                  onchange={(e) =>
                    toggleStdioServer(
                      srv.id,
                      (e.currentTarget as HTMLInputElement).checked,
                    )
                  }
                />
                <span>
                  <strong>{srv.id}</strong>:
                  <code>
                    {srv.command}{srv.args?.length
                      ? ` ${srv.args.join(" ")}`
                      : ""}
                  </code>
                </span>
              </label>
              {#if st}
                <span
                  class="stdio-status {st.status === 'connected'
                    ? 'ok'
                    : 'err'}"
                >
                  {st.status === "connected"
                    ? `${st.toolCount} tools`
                    : st.error || st.status}
                </span>
              {/if}
              <button
                type="button"
                class="inspector-text-btn"
                onclick={() => removeStdioServer(srv.id)}
              >
                Remove
              </button>
            </li>
          {/each}
        </ul>
      {/if}

      <div class="stdio-add-row">
        <input
          type="text"
          placeholder="id (e.g. graphify)"
          aria-label="Local MCP server ID"
          bind:value={newId}
        />
        <input
          type="text"
          placeholder="command (allowlisted)"
          aria-label="Local MCP server command"
          bind:value={newCommand}
        />
        <input
          type="text"
          placeholder="args (optional)"
          aria-label="Local MCP server arguments"
          bind:value={newArgs}
        />
        <button
          type="button"
          class="inspector-text-btn"
          onclick={() => addStdioServer()}
        >
          Add
        </button>
      </div>
    </div>
  {/if}

  <details class="settings-details">
    <summary>System Prompt</summary>
    <div class="settings-details-body">
      <div class="field-header-row">
        <label for="cfg-basePrompt">Base System Prompt</label>
        <button
          type="button"
          class="inspector-text-btn"
          onclick={() => {
            draft.basePrompt = DEFAULT_BASE_PROMPT;
          }}
        >
          Reset Default
        </button>
      </div>
      <textarea
        id="cfg-basePrompt"
        rows={5}
        bind:value={draft.basePrompt}
      ></textarea>
    </div>
  </details>
</div>

<style>
  .secret-textarea.masked {
    -webkit-text-security: disc;
  }
  .stdio-section {
    gap: 6px;
  }
  .stdio-title {
    font-size: 12px;
    font-weight: 500;
  }
  .stdio-presets,
  .stdio-add-row {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    align-items: center;
  }
  .stdio-add-row input {
    flex: 1 1 100px;
    min-width: 0;
  }
  .stdio-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .stdio-item {
    display: flex;
    align-items: center;
    gap: 8px;
    justify-content: space-between;
    font-size: 12px;
  }
  .stdio-status.ok {
    color: var(--success, #2e7d32);
  }
  .stdio-status.err {
    color: var(--danger, #c62828);
  }
</style>
