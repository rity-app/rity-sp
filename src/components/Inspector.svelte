<script lang="ts">
  import { untrack } from "svelte";
  import IconRefreshCw from "~icons/lucide/refresh-cw";
  import { getLlmMessages } from "../agent.ts";
  import { estimateDiscussionTokens } from "../attachments.ts";
  import {
    DEFAULT_PROVIDER,
    formatModeLabel,
    inferProvider,
    MAX_MESSAGES,
    PROVIDERS,
  } from "../config.ts";
  import { getLocalTodayStr } from "../date.ts";
  import { getActiveHost } from "../host-adapter.ts";
  import { getMcpStatusSummary } from "../mcp.ts";
  import { formatTokens, loadCatalogIntoState } from "../models.ts";
  import {
    findCatalogModel,
    getCatalogStateSlice,
    openSettingsModal,
    setInspectorOpen,
    ui,
  } from "../state.svelte.ts";
  import { loadProviderApiKey, saveConfig } from "../storage.ts";
  import { toStorageApi } from "../storage/shared.ts";
  import type { PluginConfig, ProviderId } from "../types.ts";
  import MarkdownBody from "./MarkdownBody.svelte";

  interface Props {
    onRefreshContext: () => void | Promise<void>;
    onCompact: () => void | Promise<void>;
  }

  let { onRefreshContext, onCompact }: Props = $props();

  let runStatus = $state("");

  const provider = $derived(inferProvider(ui.config));
  const llmMsgs = $derived(
    getLlmMessages(ui.messages, {
      trimPriorHistory: ui.config?.trimPriorHistory !== false,
    }),
  );
  const estTokens = $derived(
    estimateDiscussionTokens(llmMsgs, ui.composerDraft, ui.stagedAttachments)
      .total,
  );
  const activeTokens = $derived(
    Math.max(ui.tokenStats.totalTokens || 0, estTokens),
  );
  const catModel = $derived(findCatalogModel(ui.config?.model));
  const contextLimit = $derived(catModel?.contextLength || 128_000);
  const pct = $derived(
    Math.min(100, Math.round((activeTokens / contextLimit) * 100)),
  );
  const userTurns = $derived(llmMsgs.filter((m) => m.role === "user").length);
  const shortModel = $derived(
    ui.config?.model
      ? ui.config.model.includes("/")
        ? ui.config.model.split("/").slice(1).join("/")
        : ui.config.model
      : "No model",
  );
  const mcpServers = $derived(
    ui.hostAvailable && ui.hostMcpSummary
      ? ui.hostMcpSummary
      : getMcpStatusSummary(),
  );
  const totalActive = $derived(
    ui.totalActiveTaskCount || ui.cachedActiveTasks.length,
  );
  const efforts = $derived(
    catModel?.reasoning?.supportedEfforts || ["low", "medium", "high"],
  );
  const isCompacting = $derived(
    ui.isProcessing &&
      Boolean(ui.thinkingLabel?.toLowerCase().includes("compact")),
  );

  async function refreshRunCatalog(force = false): Promise<void> {
    const curCfg = ui.config;
    const prov = inferProvider(curCfg);
    const baseUrl = (curCfg?.baseUrl || PROVIDERS[prov]?.baseUrl || "").replace(
      /\/+$/,
      "",
    );
    const apiKey = curCfg?.apiKey || "";
    if (baseUrl) runStatus = "Loading models…";
    const res = await loadCatalogIntoState(getCatalogStateSlice(), {
      provider: prov,
      baseUrl,
      apiKey,
      force,
    });
    runStatus = res.message;
  }

  $effect(() => {
    if (ui.inspectorOpen && ui.inspectorTab === "run") {
      untrack(() => {
        void refreshRunCatalog(false);
      });
    }
  });

  async function persistPatch(patch: Partial<PluginConfig>): Promise<void> {
    const base: PluginConfig = ui.config
      ? { ...ui.config }
      : { provider: DEFAULT_PROVIDER };
    const next: PluginConfig = { ...base, ...patch };
    const nextProv = inferProvider(next);
    next.provider = nextProv;
    if (patch.model !== undefined) {
      next.providerModels = {
        ...next.providerModels,
        [nextProv]: patch.model,
      };
      const cat = findCatalogModel(patch.model);
      if (cat?.pricing) {
        next.modelPricing = cat.pricing;
      } else if (patch.model !== base.model) {
        delete next.modelPricing;
      }
    }
    ui.config = next;
    const host = getActiveHost();
    if (host) {
      await saveConfig(host, next);
    }
  }

  async function handleProviderChange(nextProvider: ProviderId): Promise<void> {
    const preset = PROVIDERS[nextProvider];
    const host = getActiveHost();
    const storedKey = host
      ? await loadProviderApiKey(toStorageApi(host), nextProvider, {
          allowLegacyFallback: nextProvider === "openrouter",
        })
      : "";
    const nextModel = ui.config?.providerModels?.[nextProvider] || "";
    const nextBaseUrl = preset?.baseUrl
      ? preset.baseUrl
      : nextProvider === "custom" &&
          ui.config &&
          inferProvider(ui.config) === "custom"
        ? ui.config.baseUrl
        : "";
    await persistPatch({
      provider: nextProvider,
      apiKey: storedKey,
      baseUrl: nextBaseUrl,
      model: nextModel,
      reasoningEffort: "",
      reasoningBudget: undefined,
    });
    ui.modelCatalog = [];
    await refreshRunCatalog(true);
  }
</script>

<div
  class="inspector-backdrop{ui.inspectorOpen ? '' : ' hidden'}"
  aria-hidden="true"
  onclick={() => setInspectorOpen(false)}
></div>
<aside
  id="inspector-drawer"
  class="context-inspector{ui.inspectorOpen ? '' : ' hidden'}"
  aria-label="Context Inspector"
>
  <div class="inspector-header">
    <div class="inspector-header-title">
      <span>Inspector</span>
      <span id="insp-date" class="inspector-date-chip">
        {getLocalTodayStr()}
      </span>
    </div>
    <div class="inspector-header-actions">
      <span id="insp-mode-badge" class="inspector-badge {ui.currentMode}">
        {formatModeLabel(ui.currentMode)}
      </span>
      <button
        type="button"
        id="insp-refresh-btn"
        class="inspector-icon-btn"
        title="Refresh context"
        onclick={() => void onRefreshContext()}
      >
        <IconRefreshCw width={13} height={13} aria-hidden="true" />
      </button>
    </div>
  </div>

  <div class="inspector-tabs" role="tablist">
    <button
      type="button"
      id="insp-tab-context"
      class="inspector-tab{ui.inspectorTab === 'context' ? ' active' : ''}"
      role="tab"
      aria-selected={ui.inspectorTab === "context"}
      onclick={() => {
        ui.inspectorTab = "context";
      }}
    >
      Context
    </button>
    <button
      type="button"
      id="insp-tab-run"
      class="inspector-tab{ui.inspectorTab === 'run' ? ' active' : ''}"
      role="tab"
      aria-selected={ui.inspectorTab === "run"}
      onclick={() => {
        ui.inspectorTab = "run";
      }}
    >
      Run Settings
    </button>
  </div>

  {#if ui.inspectorTab === "context"}
    <div id="insp-pane-context" class="inspector-content">
      <section
        class="inspector-section{ui.workingMemory.trim() ? '' : ' is-empty'}"
      >
        <div class="inspector-section-title">
          <span>Working Memory</span>
          <button
            type="button"
            id="insp-edit-memory-btn"
            class="inspector-text-btn"
            onclick={() => {
              ui.memoryModalOpen = true;
            }}
          >
            Edit
          </button>
        </div>
        <div id="insp-memory-preview" class="inspector-memory-box">
          {#if ui.workingMemory.trim()}
            <MarkdownBody text={ui.workingMemory} className="md-body" />
          {:else}
            <span class="inspector-empty">No notes recorded yet</span>
          {/if}
        </div>
      </section>

      {#if ui.cachedSelectedTask}
        <section id="insp-selected-section" class="inspector-section">
          <div class="inspector-section-title">
            <span>Focused Task</span>
          </div>
          <div id="insp-selected-task" class="inspector-focused-card">
            <strong>{ui.cachedSelectedTask.title}</strong>
            {#if ui.cachedSelectedTask.notes}
              <div class="inspector-focused-notes">
                {ui.cachedSelectedTask.notes.slice(0, 140)}
              </div>
            {/if}
          </div>
        </section>
      {/if}

      <section class="inspector-section">
        <div class="inspector-section-title">
          <span>Active Tasks</span>
          <span id="insp-tasks-count" class="inspector-badge">
            {totalActive}
          </span>
        </div>
        <ul id="insp-tasks-list" class="inspector-list">
          {#if ui.cachedActiveTasks.length === 0}
            <li class="inspector-empty">No active tasks</li>
          {:else}
            {#each ui.cachedActiveTasks.slice(0, 15) as t (t.id)}
              <li class="inspector-item clickable">
                <button
                  type="button"
                  class="inspector-item-btn"
                  title="Click to reference in chat"
                  onclick={() => {
                    ui.composerDraft = `Focus on task "${t.title}" (ID: ${t.id}): `;
                  }}
                >
                  <span class="inspector-item-title">{t.title}</span>
                  {#if t.date || t.time}
                    <span class="inspector-item-meta">
                      {[t.date, t.time].filter(Boolean).join(" ")}
                    </span>
                  {/if}
                </button>
              </li>
            {/each}
          {/if}
        </ul>
      </section>

      <section class="inspector-section">
        <div class="inspector-section-title">
          <span>Context &amp; Cost</span>
          <span id="insp-ctx-pct" class="inspector-badge">{pct}%</span>
        </div>
        <div class="inspector-meter-card">
          <div class="meter-row">
            <span id="insp-token-text">
              ~{formatTokens(activeTokens)} tokens
            </span>
            <strong id="insp-cost-text">
              {ui.tokenStats.sessionCost !== null
                ? `$${ui.tokenStats.sessionCost.toFixed(4)}`
                : "—"}
            </strong>
          </div>
          <div class="meter-bar-track">
            <div
              id="insp-ctx-fill"
              class="meter-bar-fill"
              style="width: {pct}%"
            ></div>
          </div>
          <div class="meter-row">
            <span id="insp-turns-text" class="meter-model">
              {userTurns} {userTurns === 1 ? "turn" : "turns"} ({
                llmMsgs.length
              }/{MAX_MESSAGES})
            </span>
            <span id="insp-model-text" class="meter-model">{shortModel}</span>
          </div>
        </div>
        <button
          type="button"
          id="insp-compact-btn"
          class="btn-secondary full-width-btn"
          disabled={ui.isProcessing}
          onclick={() => {
            if (typeof window !== "undefined" && window.innerWidth <= 900) {
              setInspectorOpen(false);
            }
            void onCompact();
          }}
        >
          {isCompacting ? "Compacting…" : "Compact Context"}
        </button>
      </section>

      <section class="inspector-section">
        <div class="inspector-section-title">
          <span>MCP Servers</span>
          <span id="insp-mcp-count" class="inspector-badge">
            {mcpServers.length}
          </span>
        </div>
        <ul id="insp-mcp-list" class="inspector-list">
          {#if mcpServers.length === 0}
            <li class="inspector-empty">None configured</li>
          {:else}
            {#each mcpServers as srv (srv.url)}
              <li class="inspector-item">
                <div class="mcp-server-item">
                  <span class="mcp-status-dot {srv.status}"></span>
                  <span class="inspector-item-title" title={srv.url}>
                    {srv.url.replace(/^https?:\/\//, "")}
                  </span>
                  <span class="inspector-item-meta">{srv.toolCount} tools</span>
                </div>
              </li>
            {/each}
          {/if}
        </ul>
      </section>
    </div>
  {:else}
    <div id="insp-pane-run" class="inspector-content">
      <div class="run-settings-group">
        <label for="run-provider">Provider</label>
        <select
          id="run-provider"
          value={provider}
          onchange={(e) =>
            void handleProviderChange(e.currentTarget.value as ProviderId)
          }
        >
          <option value="openrouter">OpenRouter</option>
          <option value="google">Google AI Studio</option>
          <option value="custom">Custom (OpenAI-compatible)</option>
        </select>
      </div>

      <div class="run-settings-group">
        <div class="field-header-row">
          <label for="run-model">Model</label>
          <button
            type="button"
            id="run-refresh-models"
            class="inspector-text-btn"
            onclick={() => void refreshRunCatalog(true)}
          >
            &#8635; Refresh
          </button>
        </div>
        <input
          id="run-model"
          type="text"
          list="model-options"
          placeholder="Select or type model ID…"
          value={ui.config?.model || ""}
          onchange={(e) =>
            void persistPatch({ model: e.currentTarget.value.trim() })
          }
        />
        <div id="run-model-status" class="model-info">
          {runStatus ||
            (ui.modelCatalog.length
              ? `${ui.modelCatalog.length} models loaded`
              : "")}
        </div>
      </div>

      <div class="run-settings-group">
        <label for="run-reasoningEffort">Thinking / Reasoning Effort</label>
        <input
          id="run-reasoningEffort"
          type="text"
          list="reasoning-effort-options"
          placeholder="Provider default"
          value={ui.config?.reasoningEffort || ""}
          onchange={(e) => {
            const effort = e.currentTarget.value.trim();
            const patch: Partial<PluginConfig> = { reasoningEffort: effort };
            if (effort && provider === "google") {
              patch.reasoningBudget = undefined;
            }
            void persistPatch(patch);
          }}
        />
      </div>

      {#if provider === "openrouter"}
        <div id="run-openrouter-section" class="run-settings-section">
          <label class="checkbox-label">
            <input
              id="run-orZdr"
              type="checkbox"
              checked={Boolean(ui.config?.orZdr)}
              onchange={(e) =>
                void persistPatch({ orZdr: e.currentTarget.checked })
              }
            />
            <span>Zero Data Retention (ZDR)</span>
          </label>
          <label class="checkbox-label">
            <input
              id="run-orWebSearch"
              type="checkbox"
              checked={Boolean(ui.config?.orWebSearch)}
              onchange={(e) =>
                void persistPatch({ orWebSearch: e.currentTarget.checked })
              }
            />
            <span>Web Search plugin</span>
          </label>
          <div class="run-settings-group settings-subrow">
            <label for="run-orDataCollection">Data Collection</label>
            <select
              id="run-orDataCollection"
              value={ui.config?.orDataCollection || ""}
              onchange={(e) =>
                void persistPatch({
                  orDataCollection: e.currentTarget.value as
                    | ""
                    | "deny"
                    | "allow",
                })
              }
            >
              <option value="">Provider default</option>
              <option value="deny">Deny</option>
              <option value="allow">Allow</option>
            </select>
          </div>
        </div>
      {/if}

      {#if provider === "google"}
        <div id="run-google-section" class="run-settings-section">
          <label class="checkbox-label">
            <input
              id="run-googleIncludeThoughts"
              type="checkbox"
              checked={ui.config?.googleIncludeThoughts !== false}
              onchange={(e) =>
                void persistPatch({
                  googleIncludeThoughts: e.currentTarget.checked,
                })
              }
            />
            <span>Include thought summaries</span>
          </label>
          <label class="checkbox-label">
            <input
              id="run-googleSearchGrounding"
              type="checkbox"
              checked={Boolean(ui.config?.googleSearchGrounding)}
              onchange={(e) =>
                void persistPatch({
                  googleSearchGrounding: e.currentTarget.checked,
                })
              }
            />
            <span>Google Search grounding</span>
          </label>
        </div>
      {/if}

      <div class="run-settings-section">
        <label class="checkbox-label">
          <input
            id="run-showThoughts"
            type="checkbox"
            checked={ui.config?.showThoughts !== false}
            onchange={(e) =>
              void persistPatch({ showThoughts: e.currentTarget.checked })
            }
          />
          <span>Show thoughts in chat</span>
        </label>
        <label class="checkbox-label">
          <input
            id="run-showToolCalls"
            type="checkbox"
            checked={ui.config?.showToolCalls !== false}
            onchange={(e) =>
              void persistPatch({ showToolCalls: e.currentTarget.checked })
            }
          />
          <span>Show tool calls in chat</span>
        </label>
      </div>

      <details class="settings-details">
        <summary>Parameters (Budget, Temp, Max)</summary>
        <div class="settings-details-body">
          <div class="run-settings-group">
            <label for="run-reasoningBudget">Reasoning Budget (tokens)</label>
            <input
              id="run-reasoningBudget"
              type="number"
              min={0}
              placeholder="Default"
              value={ui.config?.reasoningBudget ?? ""}
              onchange={(e) => {
                const raw = e.currentTarget.value.trim();
                const parsed = raw !== "" ? Number.parseInt(raw, 10) : null;
                const valid = parsed !== null && Number.isFinite(parsed);
                const patch: Partial<PluginConfig> = {
                  reasoningBudget: valid ? parsed : undefined,
                };
                if (valid && provider === "google") {
                  patch.reasoningEffort = "";
                }
                void persistPatch(patch);
              }}
            />
          </div>
          <div class="run-settings-row-2">
            <div class="run-settings-group">
              <label for="run-temperature">Temperature</label>
              <input
                id="run-temperature"
                type="number"
                step="0.1"
                min={0}
                max={2}
                placeholder="Default"
                value={ui.config?.temperature ?? ""}
                onchange={(e) => {
                  const raw = e.currentTarget.value.trim();
                  const parsed = raw !== "" ? Number.parseFloat(raw) : null;
                  void persistPatch({
                    temperature:
                      parsed !== null && Number.isFinite(parsed)
                        ? parsed
                        : undefined,
                  });
                }}
              />
            </div>
            <div class="run-settings-group">
              <label for="run-maxTokens">Max Tokens</label>
              <input
                id="run-maxTokens"
                type="number"
                min={1}
                placeholder="Default"
                value={ui.config?.maxTokens ?? ""}
                onchange={(e) => {
                  const raw = e.currentTarget.value.trim();
                  const parsed = raw !== "" ? Number.parseInt(raw, 10) : null;
                  void persistPatch({
                    maxTokens:
                      parsed !== null && Number.isFinite(parsed)
                        ? parsed
                        : undefined,
                  });
                }}
              />
            </div>
          </div>
        </div>
      </details>

      <button
        type="button"
        id="run-open-settings"
        class="btn-secondary full-width-btn"
        onclick={() => openSettingsModal("connection")}
      >
        All Settings (Keys, Prompt, MCP)…
      </button>
    </div>
  {/if}

  <datalist id="reasoning-effort-options">
    {#each efforts as eff (eff)}
      <option value={eff}></option>
    {/each}
  </datalist>
</aside>

<style>
  .context-inspector {
    width: 270px;
    border-left: 1px solid var(--chat-border);
    background: var(--chat-surface);
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    overflow-y: auto;
    font-size: 11.5px;
  }

  .context-inspector.hidden {
    display: none;
  }

  .inspector-backdrop {
    display: none;
  }

  @media (max-width: 900px) {
    .inspector-backdrop:not(.hidden) {
      display: block;
      position: fixed;
      inset: 42px 0 0 0;
      background: rgba(0, 0, 0, 0.45);
      z-index: 35;
    }

    .context-inspector {
      position: fixed;
      right: 0;
      top: 42px;
      bottom: 0;
      z-index: 40;
      box-shadow: -8px 0 28px rgba(0, 0, 0, 0.55);
    }
  }

  .inspector-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 9px 12px;
    border-bottom: 1px solid var(--chat-border);
    background: rgba(0, 0, 0, 0.1);
  }

  .inspector-header-title {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.2px;
  }

  .inspector-date-chip {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--chat-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .inspector-header-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .inspector-icon-btn {
    background: none;
    border: none;
    color: var(--chat-text-muted);
    cursor: pointer;
    padding: 2px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
  }

  .inspector-icon-btn :global(svg) {
    width: 14px;
    height: 14px;
  }

  .inspector-icon-btn:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
  }

  .inspector-tabs {
    display: flex;
    padding: 6px 10px;
    gap: 4px;
    border-bottom: 1px solid var(--chat-border);
    background: var(--chat-surface);
    flex-shrink: 0;
  }

  .inspector-tab {
    flex: 1;
    background: transparent;
    border: 1px solid transparent;
    color: var(--chat-text-muted);
    font-size: 11px;
    font-weight: 600;
    padding: 5px 8px;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.12s ease;
  }

  .inspector-tab:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
  }

  .inspector-tab.active {
    color: var(--chat-primary);
    background: var(--chat-primary-dim);
    border-color: color-mix(in srgb, var(--chat-primary) 25%, transparent);
  }

  .inspector-content {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .inspector-section-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    color: var(--chat-text-dim);
    margin-bottom: 6px;
  }

  .inspector-badge {
    font-family: var(--font-mono);
    font-size: 9.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--chat-primary-dim);
    color: var(--chat-primary);
    font-variant-numeric: tabular-nums;
  }

  .inspector-badge.build {
    background: var(--chat-accent-dim);
    color: var(--chat-accent);
  }

  .inspector-badge.plan {
    background: var(--chat-plan-dim);
    color: var(--chat-plan);
  }

  .inspector-memory-box {
    background: var(--chat-bg);
    border: 1px solid var(--chat-border);
    border-left: 2px solid var(--chat-primary);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 11px;
    line-height: 1.45;
    max-height: 160px;
    overflow-y: auto;
    color: var(--chat-text);
  }

  .inspector-section.is-empty .inspector-memory-box {
    background: transparent;
    border: none;
    border-left: none;
    padding: 0;
    overflow: visible;
    max-height: none;
  }

  .inspector-section.is-empty .inspector-section-title {
    margin-bottom: 3px;
  }

  .inspector-list {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 180px;
    overflow-y: auto;
  }

  .inspector-item {
    font-size: 11.5px;
    padding: 5px 8px;
    border-radius: 5px;
    background: var(--chat-surface-hover);
    border: 1px solid var(--chat-border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
  }

  .inspector-item.clickable {
    cursor: pointer;
    transition: all 0.12s ease;
  }

  .inspector-item.clickable:hover {
    background: var(--chat-surface-hover);
    border-color: color-mix(in srgb, var(--chat-primary) 40%, transparent);
  }

  .inspector-item-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    padding: 0;
  }

  .inspector-item-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }

  .inspector-item-meta {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--chat-primary);
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }

  .inspector-empty {
    font-size: 11px;
    color: var(--chat-text-dim);
    font-style: italic;
    padding: 4px 0;
  }

  .inspector-focused-card {
    padding: 7px 9px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--chat-primary) 6%, transparent);
    border: 1px solid color-mix(in srgb, var(--chat-primary) 22%, transparent);
    font-size: 11.5px;
    line-height: 1.4;
  }

  .inspector-focused-notes {
    font-size: 10.5px;
    color: var(--chat-text-muted);
    margin-top: 3px;
  }

  .inspector-meter-card {
    background: var(--chat-bg);
    border: 1px solid var(--chat-border);
    border-radius: 6px;
    padding: 9px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .meter-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
  }

  .meter-row strong {
    font-family: var(--font-mono);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .meter-model {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--chat-text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 140px;
  }

  .meter-bar-track {
    width: 100%;
    height: 4px;
    background: var(--chat-surface-active);
    border-radius: 2px;
    overflow: hidden;
    margin-top: 2px;
  }

  .meter-bar-fill {
    height: 100%;
    background: var(--chat-primary);
    border-radius: 2px;
    transition:
      width 0.25s ease,
      background 0.25s ease;
  }

  .full-width-btn {
    width: 100%;
    margin-top: 6px;
    text-align: center;
  }

  .mcp-server-item {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
  }

  .mcp-status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .mcp-status-dot.connected {
    background: var(--chat-accent);
  }

  .mcp-status-dot.connecting {
    background: var(--chat-warn);
  }

  .mcp-status-dot.error {
    background: var(--chat-danger);
  }

  .run-settings-group {
    margin-bottom: 10px;
  }

  .run-settings-group label {
    display: block;
    font-size: 11px;
    font-weight: 500;
    color: var(--chat-text-muted);
    margin-bottom: 4px;
  }

  .run-settings-group input,
  .run-settings-group select {
    width: 100%;
    padding: 6px 8px;
    background: var(--chat-bg);
    border: 1px solid var(--chat-border);
    border-radius: 6px;
    color: var(--chat-text);
    font-size: 12px;
    font-family: var(--font-sans);
    outline: none;
    transition: border-color 0.12s ease;
  }

  .run-settings-group input:focus,
  .run-settings-group select:focus {
    border-color: var(--chat-primary);
  }
</style>
