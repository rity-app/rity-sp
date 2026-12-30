<script lang="ts">
  import { findCatalogModel } from "../../state.svelte.ts";
  import type { SettingsDraft } from "./types.ts";

  let { draft = $bindable() }: { draft: SettingsDraft } = $props();

  const draftEfforts = $derived(
    findCatalogModel(draft.model)?.reasoning?.supportedEfforts || [
      "low",
      "medium",
      "high",
    ],
  );
</script>

<div class="settings-tab-pane" data-settings-pane="model">
  <div class="settings-field">
    <label for="cfg-reasoningEffort">Thinking / Reasoning Effort</label>
    <input
      id="cfg-reasoningEffort"
      type="text"
      list="settings-reasoning-effort-options"
      placeholder="Provider default (e.g. low, medium, high)"
      value={draft.reasoningEffort}
      oninput={(e) => {
        const val = e.currentTarget.value;
        draft.reasoningEffort = val;
        if (val.trim() && draft.provider === "google") {
          draft.reasoningBudget = "";
        }
      }}
    />
    <datalist id="settings-reasoning-effort-options">
      {#each draftEfforts as ef (ef)}
        <option value={ef}></option>
      {/each}
    </datalist>
  </div>

  <label class="checkbox-label">
    <input
      id="cfg-sendWithEnter"
      type="checkbox"
      bind:checked={draft.sendWithEnter}
    />
    <span>Press Enter to send (Shift+Enter for newline)</span>
  </label>
  <label class="checkbox-label">
    <input
      id="cfg-showThoughts"
      type="checkbox"
      bind:checked={draft.showThoughts}
    />
    <span>Show thought summaries in chat</span>
  </label>
  <label class="checkbox-label">
    <input
      id="cfg-showToolCalls"
      type="checkbox"
      bind:checked={draft.showToolCalls}
    />
    <span>Show tool call steps in chat</span>
  </label>

  <details class="settings-details">
    <summary>Advanced Parameters</summary>
    <div class="settings-details-body">
      <div class="settings-field">
        <label for="cfg-reasoningBudget">
          Reasoning Token Budget (optional)
        </label>
        <input
          id="cfg-reasoningBudget"
          type="number"
          min={0}
          placeholder="Provider default"
          value={draft.reasoningBudget}
          oninput={(e) => {
            const val = e.currentTarget.value;
            draft.reasoningBudget = val;
            if (val.trim() && draft.provider === "google") {
              draft.reasoningEffort = "";
            }
          }}
        />
      </div>

      <div class="run-settings-row-2">
        <div class="settings-field">
          <label for="cfg-temperature">Temperature</label>
          <input
            id="cfg-temperature"
            type="number"
            step="0.1"
            min={0}
            max={2}
            placeholder="Default"
            bind:value={draft.temperature}
          />
        </div>
        <div class="settings-field">
          <label for="cfg-maxTokens">Max Output Tokens</label>
          <input
            id="cfg-maxTokens"
            type="number"
            min={1}
            placeholder="Default"
            bind:value={draft.maxTokens}
          />
        </div>
      </div>

      <label class="checkbox-label">
        <input
          id="cfg-trimPriorHistory"
          type="checkbox"
          bind:checked={draft.trimPriorHistory}
        />
        <span>Trim prior-turn thoughts, binaries &amp; large tool outputs</span>
      </label>
    </div>
  </details>

  {#if draft.provider === "openrouter"}
    <details class="settings-details">
      <summary>OpenRouter Privacy, Routing &amp; Plugins</summary>
      <div class="settings-details-body">
        <label class="checkbox-label">
          <input id="cfg-orZdr" type="checkbox" bind:checked={draft.orZdr} />
          <span>Zero Data Retention (ZDR)</span>
        </label>
        <label class="checkbox-label">
          <input
            id="cfg-reasoningExclude"
            type="checkbox"
            bind:checked={draft.reasoningExclude}
          />
          <span>Exclude reasoning tokens from response</span>
        </label>
        <label class="checkbox-label">
          <input
            id="cfg-orWebSearch"
            type="checkbox"
            bind:checked={draft.orWebSearch}
          />
          <span>Web Search plugin</span>
        </label>
        {#if draft.orWebSearch}
          <div class="settings-field">
            <label for="cfg-orWebEngine">Web Search Engine</label>
            <select id="cfg-orWebEngine" bind:value={draft.orWebEngine}>
              <option value="auto">Auto</option>
              <option value="native">Native</option>
              <option value="exa">Exa</option>
            </select>
          </div>
        {/if}
        <label class="checkbox-label">
          <input
            id="cfg-orContextCompression"
            type="checkbox"
            bind:checked={draft.orContextCompression}
          />
          <span>Middle-out context compression</span>
        </label>
        <label class="checkbox-label">
          <input
            id="cfg-orRequireParams"
            type="checkbox"
            bind:checked={draft.orRequireParams}
          />
          <span>Require parameters support</span>
        </label>
        <label class="checkbox-label">
          <input
            id="cfg-orAllowFallbacks"
            type="checkbox"
            bind:checked={draft.orAllowFallbacks}
          />
          <span>Allow provider fallbacks</span>
        </label>
        <div class="run-settings-row-2">
          <div class="settings-field">
            <label for="cfg-orDataCollection">Data Collection</label>
            <select
              id="cfg-orDataCollection"
              bind:value={draft.orDataCollection}
            >
              <option value="">Default</option>
              <option value="deny">Deny</option>
              <option value="allow">Allow</option>
            </select>
          </div>
          <div class="settings-field">
            <label for="cfg-orSort">Provider Sort</label>
            <select id="cfg-orSort" bind:value={draft.orSort}>
              <option value="">Default</option>
              <option value="price">Price</option>
              <option value="throughput">Throughput</option>
              <option value="latency">Latency</option>
            </select>
          </div>
        </div>
        <div class="settings-field">
          <label for="cfg-orOnlyProviders">
            Only Providers (comma-separated)
          </label>
          <input
            id="cfg-orOnlyProviders"
            type="text"
            bind:value={draft.orOnlyProviders}
          />
        </div>
        <div class="settings-field">
          <label for="cfg-orIgnoreProviders">
            Ignore Providers (comma-separated)
          </label>
          <input
            id="cfg-orIgnoreProviders"
            type="text"
            bind:value={draft.orIgnoreProviders}
          />
        </div>
        <div class="settings-field">
          <label for="cfg-orOrderProviders">
            Provider Order (comma-separated)
          </label>
          <input
            id="cfg-orOrderProviders"
            type="text"
            bind:value={draft.orOrderProviders}
          />
        </div>
        <div class="settings-field">
          <label for="cfg-orFallbackModels">
            Fallback Models (comma-separated)
          </label>
          <input
            id="cfg-orFallbackModels"
            type="text"
            bind:value={draft.orFallbackModels}
          />
        </div>
      </div>
    </details>
  {/if}

  {#if draft.provider === "google"}
    <div class="run-settings-section">
      <label class="checkbox-label">
        <input
          id="cfg-googleIncludeThoughts"
          type="checkbox"
          bind:checked={draft.googleIncludeThoughts}
        />
        <span>Include thought summaries</span>
      </label>
      <label class="checkbox-label">
        <input
          id="cfg-googleSearchGrounding"
          type="checkbox"
          bind:checked={draft.googleSearchGrounding}
        />
        <span>Google Search grounding</span>
      </label>
    </div>
  {/if}
</div>
