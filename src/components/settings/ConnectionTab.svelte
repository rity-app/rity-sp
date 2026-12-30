<script lang="ts">
  import { formatPrice, formatTokens } from "../../models.ts";
  import { findCatalogModel } from "../../state.svelte.ts";
  import type { ProviderId } from "../../types.ts";
  import type { SettingsDraft } from "./types.ts";

  interface Props {
    draft: SettingsDraft;
    onProviderSwitch: (next: ProviderId) => Promise<void>;
    onRefreshCatalog: (
      prov: ProviderId,
      base: string,
      key: string,
      force: boolean,
    ) => Promise<void>;
  }

  let {
    draft = $bindable(),
    onProviderSwitch,
    onRefreshCatalog,
  }: Props = $props();

  const selectedModelInfo = $derived(findCatalogModel(draft.model));
</script>

<div class="settings-tab-pane" data-settings-pane="connection">
  <div class="settings-field">
    <label for="cfg-provider">Provider</label>
    <select
      id="cfg-provider"
      value={draft.provider}
      onchange={(e) =>
        void onProviderSwitch(e.currentTarget.value as ProviderId)
      }
    >
      <option value="openrouter">OpenRouter</option>
      <option value="google">Google AI Studio (Gemini)</option>
      <option value="custom">Custom (OpenAI-compatible)</option>
    </select>
  </div>

  <div class="settings-field">
    <label for="cfg-apiKey">API Key (stored locally, never synced)</label>
    <input
      id="cfg-apiKey"
      type="password"
      autocomplete="off"
      placeholder={
        draft.provider === "google"
          ? "AIza..."
          : draft.provider === "openrouter"
            ? "sk-or-v1-..."
            : "Optional for local Ollama / LM Studio"
      }
      bind:value={draft.apiKey}
    />
  </div>

  {#if draft.provider === "custom"}
    <div class="settings-field">
      <label for="cfg-baseUrl">Base URL (OpenAI-compatible)</label>
      <input
        id="cfg-baseUrl"
        type="text"
        placeholder="http://localhost:11434/v1"
        bind:value={draft.baseUrl}
      />
    </div>
  {/if}

  <div class="settings-field">
    <div class="field-header-row">
      <label for="cfg-model">Model ID</label>
      <button
        type="button"
        id="cfg-refresh-models"
        class="inspector-text-btn"
        onclick={() =>
          void onRefreshCatalog(
            draft.provider,
            draft.baseUrl,
            draft.apiKey,
            true,
          )
        }
      >
        &#8635; Refresh
      </button>
    </div>
    <input
      id="cfg-model"
      type="text"
      list="model-options"
      placeholder="Select or type model ID…"
      bind:value={draft.model}
    />
    <div class="model-info">
      {selectedModelInfo
        ? [
            selectedModelInfo.contextLength
              ? `Context ${formatTokens(selectedModelInfo.contextLength)}`
              : null,
            selectedModelInfo.pricing
              ? `In ${formatPrice(selectedModelInfo.pricing.input)} / Out ${formatPrice(selectedModelInfo.pricing.output)}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ") || draft.modelStatus
        : draft.modelStatus}
    </div>
  </div>
</div>
