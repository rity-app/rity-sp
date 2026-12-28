<script lang="ts">
  import { DEFAULT_BASE_PROMPT } from "../../config.ts";
  import type { SettingsDraft } from "./types.ts";

  let { draft = $bindable() }: { draft: SettingsDraft } = $props();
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
      <textarea id="cfg-basePrompt" rows={5} bind:value={draft.basePrompt}
      ></textarea>
    </div>
  </details>
</div>

<style>
  .secret-textarea.masked {
    -webkit-text-security: disc;
  }
</style>
