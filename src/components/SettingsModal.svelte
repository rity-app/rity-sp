<script lang="ts">
  import { untrack } from "svelte";
  import {
    DEFAULT_BASE_PROMPT,
    DEFAULT_BASE_URL,
    DEFAULT_PROVIDER,
    inferProvider,
    MAX_CONVERSATIONS,
    PROVIDERS,
  } from "../config.ts";
  import {
    clearDiagnosticErrors,
    generateDiagnosticDump,
  } from "../diagnostics.ts";
  import { getActiveHost } from "../host-adapter.ts";
  import { getMcpStatusSummary, syncMcpServers } from "../mcp.ts";
  import { loadCatalogIntoState } from "../models.ts";
  import { type MergeResult, parseSessionImport } from "../sessions.ts";
  import {
    type EditableSkill,
    getEditableSkills,
    normalizeSkillCommand,
    serializeSkillsDraft,
  } from "../skills.ts";
  import {
    findCatalogModel,
    getCatalogStateSlice,
    postToHost,
    type SettingsTabId,
    showSnack,
    ui,
  } from "../state.svelte.ts";
  import {
    loadProviderApiKey,
    saveConfig,
    saveConversations,
  } from "../storage.ts";
  import { toStorageApi } from "../storage/shared.ts";
  import type { Conversation, PluginConfig, ProviderId } from "../types.ts";
  import Modal from "./Modal.svelte";
  import ConnectionTab from "./settings/ConnectionTab.svelte";
  import ExportTab from "./settings/ExportTab.svelte";
  import ModelTab from "./settings/ModelTab.svelte";
  import PromptTab from "./settings/PromptTab.svelte";
  import SkillsTab from "./settings/SkillsTab.svelte";
  import type { SettingsDraft } from "./settings/types.ts";

  interface Props {
    onImportConversations: (imported: Conversation[]) => Promise<MergeResult>;
  }

  let { onImportConversations }: Props = $props();

  const TABS: Array<{ id: SettingsTabId; label: string }> = [
    { id: "connection", label: "Connection" },
    { id: "model", label: "Model & Privacy" },
    { id: "prompt", label: "Prompt & Tools" },
    { id: "skills", label: "Skills" },
    { id: "export", label: "Import & Export" },
  ];

  let draft = $state<SettingsDraft>({
    provider: DEFAULT_PROVIDER,
    apiKey: "",
    baseUrl: "",
    model: "",
    modelStatus: "",
    reasoningEffort: "",
    reasoningBudget: "",
    reasoningExclude: false,
    temperature: "",
    maxTokens: "",
    trimPriorHistory: true,
    showThoughts: true,
    showToolCalls: true,
    sendWithEnter: true,
    orZdr: false,
    orDataCollection: "",
    orSort: "",
    orRequireParams: false,
    orAllowFallbacks: true,
    orOnlyProviders: "",
    orIgnoreProviders: "",
    orOrderProviders: "",
    orFallbackModels: "",
    orWebSearch: false,
    orWebEngine: "auto",
    orContextCompression: false,
    googleIncludeThoughts: true,
    googleSearchGrounding: false,
    askAutoApproveQuickWrites: false,
    syncConversations: true,
    customRules: "",
    mcpEndpoints: "",
    mcpTokens: "",
    mcpTokensMasked: true,
    mcpStdioServers: [],
    basePrompt: DEFAULT_BASE_PROMPT,
    skillsDraft: [],
    editingSkillIdx: null,
    skillCmd: "",
    skillName: "",
    skillMode: "plan",
    skillDesc: "",
    skillPrompt: "",
    debugText: "",
    debugTitle: "Diagnostic Log",
  });

  async function triggerFileDownload(
    filename: string,
    content: string,
    mimeType: string,
  ): Promise<void> {
    const host = getActiveHost();
    if (host?.workspace.downloadFile) {
      await host.workspace.downloadFile(filename, content);
      return;
    }
    const blob = new Blob([content], { type: mimeType || "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function buildDebugDumpObject() {
    const activeHost = getActiveHost();
    const rawApi = activeHost?.rawPluginApi;
    const secretsMode = activeHost?.secretsAvailable
      ? "bridge"
      : typeof rawApi?.getSecret === "function" &&
          typeof rawApi?.setSecret === "function"
        ? "native"
        : activeHost && !rawApi
          ? "embed"
          : "localStorage-fallback";
    return generateDiagnosticDump({
      config: ui.config,
      messages: ui.messages,
      currentMode: ui.currentMode,
      tokenStats: ui.tokenStats,
      modelCatalogLoadState: ui.modelCatalogLoadState,
      modelCatalogCount: ui.modelCatalog.length,
      cachedActiveWorkContext: ui.cachedActiveWorkContext,
      conversationCount: ui.conversations?.list.length || 0,
      workingMemoryLength: ui.workingMemory.length,
      activeTasksSampleCount: ui.cachedActiveTasks.length,
      totalActiveTaskCount: ui.totalActiveTaskCount,
      hostAvailable: ui.hostAvailable,
      mcpStatus:
        ui.hostAvailable && Array.isArray(ui.hostMcpSummary)
          ? ui.hostMcpSummary
          : getMcpStatusSummary(),
      hostCfg: rawApi?.cfg ?? null,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
      capabilities: {
        hasRawPluginApi: Boolean(rawApi),
        hasGetSecret: typeof rawApi?.getSecret === "function",
        hasSetSecret: typeof rawApi?.setSecret === "function",
        hasDeleteSecret: typeof rawApi?.deleteSecret === "function",
        hasListSyncedDataKeys: typeof rawApi?.listSyncedDataKeys === "function",
        hasDownloadFile:
          typeof activeHost?.workspace.downloadFile === "function",
        hasHttpFetch: typeof activeHost?.http.fetch === "function",
      },
      secretsMode,
      errorBanner: ui.errorBanner,
    });
  }

  function buildDebugDumpText(): string {
    return JSON.stringify(buildDebugDumpObject(), null, 2);
  }

  async function refreshCatalog(
    prov: ProviderId,
    rawBase: string,
    key: string,
    force = false,
  ): Promise<void> {
    const cleanBase = (
      prov === "custom"
        ? rawBase
        : rawBase || PROVIDERS[prov]?.baseUrl || DEFAULT_BASE_URL
    ).replace(/\/+$/, "");
    if (cleanBase) draft.modelStatus = "Loading models from provider…";
    const res = await loadCatalogIntoState(getCatalogStateSlice(), {
      provider: prov,
      baseUrl: cleanBase,
      apiKey: key,
      force,
    });
    draft.modelStatus = res.message;
  }

  $effect(() => {
    if (!ui.settingsOpen) return;
    untrack(() => {
      const cfg = ui.config;
      const prov = inferProvider(cfg);
      const preset = PROVIDERS[prov] || PROVIDERS[DEFAULT_PROVIDER];
      const nextBaseUrl = cfg?.baseUrl || preset.baseUrl || "";
      const nextApiKey = cfg?.apiKey || "";
      const viewer = ui.debugViewer;

      draft = {
        provider: prov,
        apiKey: nextApiKey,
        baseUrl: nextBaseUrl,
        model: cfg?.model || "",
        modelStatus: draft.modelStatus,
        reasoningEffort: cfg?.reasoningEffort || "",
        reasoningBudget:
          cfg?.reasoningBudget !== undefined ? String(cfg.reasoningBudget) : "",
        reasoningExclude: Boolean(cfg?.reasoningExclude),
        temperature:
          cfg?.temperature !== undefined ? String(cfg.temperature) : "",
        maxTokens: cfg?.maxTokens !== undefined ? String(cfg.maxTokens) : "",
        trimPriorHistory: cfg?.trimPriorHistory !== false,
        showThoughts: cfg?.showThoughts !== false,
        showToolCalls: cfg?.showToolCalls !== false,
        sendWithEnter: cfg?.sendWithEnter !== false,
        orZdr: Boolean(cfg?.orZdr),
        orDataCollection: cfg?.orDataCollection || "",
        orSort: cfg?.orSort || "",
        orRequireParams: Boolean(cfg?.orRequireParams),
        orAllowFallbacks: cfg?.orAllowFallbacks !== false,
        orOnlyProviders: cfg?.orOnlyProviders || "",
        orIgnoreProviders: cfg?.orIgnoreProviders || "",
        orOrderProviders: cfg?.orOrderProviders || "",
        orFallbackModels: cfg?.orFallbackModels || "",
        orWebSearch: Boolean(cfg?.orWebSearch),
        orWebEngine: cfg?.orWebEngine || "auto",
        orContextCompression: Boolean(cfg?.orContextCompression),
        googleIncludeThoughts: cfg?.googleIncludeThoughts !== false,
        googleSearchGrounding: Boolean(cfg?.googleSearchGrounding),
        askAutoApproveQuickWrites: Boolean(cfg?.askAutoApproveQuickWrites),
        syncConversations: cfg?.syncConversations !== false,
        customRules: cfg?.customRules || "",
        mcpEndpoints: cfg?.mcpEndpoints || "",
        mcpTokens: Object.entries(cfg?.mcpAuthTokens || {})
          .map(([u, tok]) => `${u} = ${tok}`)
          .join("\n"),
        mcpTokensMasked: true,
        mcpStdioServers: (cfg?.mcpStdioServers || []).map((s) => ({
          ...s,
          ...(s.args ? { args: s.args.slice() } : {}),
        })),
        basePrompt: cfg?.basePrompt || DEFAULT_BASE_PROMPT,
        skillsDraft: getEditableSkills(cfg),
        editingSkillIdx: null,
        skillCmd: "",
        skillName: "",
        skillMode: "plan",
        skillDesc: "",
        skillPrompt: "",
        debugText: viewer ? viewer.text : buildDebugDumpText(),
        debugTitle: viewer ? viewer.title : "Diagnostic Log",
      };

      void refreshCatalog(prov, nextBaseUrl, nextApiKey, false);
    });
  });

  function closeModal(): void {
    ui.settingsOpen = false;
    ui.debugViewer = null;
  }

  async function handleProviderSwitch(nextProv: ProviderId): Promise<void> {
    draft.provider = nextProv;
    const preset = PROVIDERS[nextProv];
    if (preset?.baseUrl) {
      draft.baseUrl = preset.baseUrl;
    } else if (nextProv === "custom") {
      draft.baseUrl =
        ui.config && inferProvider(ui.config) === "custom"
          ? ui.config.baseUrl || ""
          : "";
    }
    const host = getActiveHost();
    const storedKey = host
      ? await loadProviderApiKey(toStorageApi(host), nextProv, {
          allowLegacyFallback: nextProv === "openrouter",
        })
      : "";
    draft.apiKey = storedKey || "";
    draft.model =
      ui.config?.providerModels?.[nextProv] ||
      (ui.config && inferProvider(ui.config) === nextProv
        ? ui.config.model || ""
        : "");
    draft.reasoningEffort = "";
    draft.reasoningBudget = "";
    ui.modelCatalog = [];
    await refreshCatalog(nextProv, draft.baseUrl, draft.apiKey, true);
  }

  function openSkillEditor(idx: number | null): void {
    draft.editingSkillIdx = idx === null ? -1 : idx;
    const existing = idx !== null && idx >= 0 ? draft.skillsDraft[idx] : null;
    draft.skillCmd = existing?.command || "";
    draft.skillName = existing?.name || "";
    draft.skillMode = existing?.mode === "build" ? "build" : "plan";
    draft.skillDesc = existing?.description || "";
    draft.skillPrompt = existing?.prompt || "";
  }

  function applySkillEditor(): boolean {
    const cmd = normalizeSkillCommand(draft.skillCmd);
    if (!cmd) {
      showSnack("Skill command is required (e.g. /focus)", "ERROR");
      return false;
    }
    if (cmd === "/compact") {
      showSnack("/compact is reserved for context compaction.", "ERROR");
      return false;
    }
    const prompt = draft.skillPrompt.trim();
    if (!prompt) {
      showSnack("Skill prompt instructions are required.", "ERROR");
      return false;
    }
    const list = draft.skillsDraft.slice();
    const editIdx = draft.editingSkillIdx;
    const dupIdx = list.findIndex(
      (s, i) => s.command.toLowerCase() === cmd.toLowerCase() && i !== editIdx,
    );
    if (dupIdx !== -1) {
      showSnack(`Skill "${cmd}" already exists.`, "ERROR");
      return false;
    }
    const entry: EditableSkill = {
      command: cmd,
      name: draft.skillName.trim() || cmd.slice(1),
      description: draft.skillDesc.trim(),
      mode: draft.skillMode,
      prompt,
    };
    if (editIdx !== null && editIdx >= 0 && editIdx < list.length) {
      list[editIdx] = entry;
    } else {
      list.push(entry);
    }
    draft.skillsDraft = list;
    draft.editingSkillIdx = null;
    return true;
  }

  async function handleSave(): Promise<void> {
    if (draft.editingSkillIdx !== null) {
      if (!applySkillEditor()) {
        ui.settingsTab = "skills";
        return;
      }
    }
    const prov = draft.provider;
    const preset = PROVIDERS[prov] || PROVIDERS[DEFAULT_PROVIDER];
    const key = draft.apiKey.trim();
    const cleanBaseUrl =
      prov === "custom" ? draft.baseUrl.trim() : preset.baseUrl;
    const modelVal = draft.model.trim();

    if (preset.requiresApiKey && !key) {
      showSnack(`API Key is required for ${preset.label}`, "ERROR");
      return;
    }
    if (prov === "custom" && !cleanBaseUrl) {
      showSnack("Base URL is required for Custom provider", "ERROR");
      return;
    }
    if (!modelVal) {
      showSnack("Please select or enter a Model ID", "ERROR");
      return;
    }

    const parsedMaxTokens = draft.maxTokens.trim()
      ? Number.parseInt(draft.maxTokens.trim(), 10)
      : null;
    const parsedTemp = draft.temperature.trim()
      ? Number.parseFloat(draft.temperature.trim())
      : null;
    const parsedBudget = draft.reasoningBudget.trim()
      ? Number.parseInt(draft.reasoningBudget.trim(), 10)
      : null;

    const mcpAuthTokens: Record<string, string> = {};
    for (const line of draft.mcpTokens.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const u = line.slice(0, idx).trim();
      const tok = line.slice(idx + 1).trim();
      if (u && tok) mcpAuthTokens[u] = tok;
    }

    const { customSkills, disabledDefaultSkills } = serializeSkillsDraft(
      draft.skillsDraft,
    );
    const trimmedBasePrompt = draft.basePrompt.trim();

    const cfg: PluginConfig = {
      provider: prov,
      apiKey: key,
      baseUrl: cleanBaseUrl,
      model: modelVal,
      providerModels: {
        ...ui.config?.providerModels,
        [prov]: modelVal,
      },
      temperature:
        parsedTemp !== null && Number.isFinite(parsedTemp)
          ? parsedTemp
          : undefined,
      maxTokens:
        parsedMaxTokens !== null && Number.isFinite(parsedMaxTokens)
          ? parsedMaxTokens
          : undefined,
      reasoningEffort: draft.reasoningEffort.trim(),
      reasoningBudget:
        parsedBudget !== null && Number.isFinite(parsedBudget)
          ? parsedBudget
          : undefined,
      reasoningExclude: draft.reasoningExclude,
      orZdr: draft.orZdr,
      orDataCollection: draft.orDataCollection,
      orSort: draft.orSort,
      orRequireParams: draft.orRequireParams,
      orAllowFallbacks: draft.orAllowFallbacks,
      orOnlyProviders: draft.orOnlyProviders.trim(),
      orIgnoreProviders: draft.orIgnoreProviders.trim(),
      orOrderProviders: draft.orOrderProviders.trim(),
      orFallbackModels: draft.orFallbackModels.trim(),
      orWebSearch: draft.orWebSearch,
      orWebEngine: draft.orWebEngine,
      orContextCompression: draft.orContextCompression,
      trimPriorHistory: draft.trimPriorHistory,
      googleIncludeThoughts: draft.googleIncludeThoughts,
      googleSearchGrounding: draft.googleSearchGrounding,
      showThoughts: draft.showThoughts,
      showToolCalls: draft.showToolCalls,
      sendWithEnter: draft.sendWithEnter,
      askAutoApproveQuickWrites: draft.askAutoApproveQuickWrites,
      syncConversations: draft.syncConversations,
      customRules: draft.customRules.trim(),
      customSkills,
      disabledDefaultSkills,
      mcpEndpoints: draft.mcpEndpoints.trim(),
      mcpAuthTokens,
      mcpStdioServers: draft.mcpStdioServers.map((s) => ({
        ...s,
        ...(s.args ? { args: s.args.slice() } : {}),
      })),
      ...(trimmedBasePrompt && trimmedBasePrompt !== DEFAULT_BASE_PROMPT
        ? { basePrompt: trimmedBasePrompt }
        : {}),
    };

    const catEntry = findCatalogModel(cfg.model);
    const prevConfig = ui.config;
    if (catEntry?.pricing) {
      cfg.modelPricing = catEntry.pricing;
    } else if (
      ui.config &&
      ui.config.model === cfg.model &&
      inferProvider(ui.config) === prov &&
      ui.config.modelPricing
    ) {
      cfg.modelPricing = ui.config.modelPricing;
    }

    ui.config = cfg;
    const wasChatSyncOff = prevConfig?.syncConversations === false;
    const host = getActiveHost();
    if (host) {
      const saveRes = await saveConfig(host, cfg);
      if (!saveRes.secretSaved && key) {
        showSnack(
          "Could not save API key to secure storage. Check Diagnostic Log.",
          "ERROR",
        );
        return;
      }
      if (
        wasChatSyncOff &&
        cfg.syncConversations !== false &&
        ui.conversations
      ) {
        // Re-enabled: upload chats that were kept local-only while sync was off.
        const convs = ui.conversations;
        await saveConversations(
          host,
          convs,
          ui.messages,
          ui.tokenStats,
          ui.turnActions,
          { dirtyIds: convs.list.map((c) => c.id), metaDirty: true },
        );
      }
    }
    if (ui.hostAvailable) {
      postToHost({ type: "sync-mcp", force: true });
    } else {
      await syncMcpServers(cfg, { force: true });
    }
    closeModal();
    showSnack("Settings saved!");
  }

  async function handleImportFile(file: File): Promise<void> {
    try {
      const text = await file.text();
      const parsed = parseSessionImport(text, { filename: file.name });
      const currentCount = ui.conversations?.list.length || 0;
      const incoming = parsed.conversations;
      if (currentCount + incoming.length > MAX_CONVERSATIONS) {
        const msg = `Importing ${incoming.length} chat(s) will exceed the ${MAX_CONVERSATIONS}-chat limit and evict oldest chats. Continue?`;
        const host = getActiveHost();
        const ok = host
          ? await host.ui.confirm("Import Sessions", `<p>${msg}</p>`, "Import")
          : typeof globalThis.confirm === "function"
            ? globalThis.confirm(msg)
            : true;
        if (!ok) return;
      }
      const res = await onImportConversations(incoming);
      showSnack(`Imported ${res.added} conversation(s)`);
    } catch (err) {
      showSnack(
        err instanceof Error ? err.message : "Failed to import file",
        "ERROR",
      );
    }
  }
</script>

<Modal
  open={ui.settingsOpen}
  overlayId="settings-overlay"
  panelClass="settings-panel settings-modal-shell"
  ariaLabel="Settings"
  onClose={closeModal}
>
  <div class="settings-modal-header">
    <h3>Settings</h3>
    <div class="settings-tabs" role="tablist">
      {#each TABS as t (t.id)}
        <button
          type="button"
          class="settings-tab"
          class:active={ui.settingsTab === t.id}
          data-settings-tab={t.id}
          role="tab"
          aria-selected={ui.settingsTab === t.id}
          onclick={() => {
            ui.settingsTab = t.id;
            if (t.id === "export" && !ui.debugViewer) {
              draft.debugText = buildDebugDumpText();
              draft.debugTitle = "Diagnostic Log";
            }
          }}
        >
          {t.label}
        </button>
      {/each}
    </div>
  </div>

  <div class="settings-modal-body">
    {#if ui.settingsTab === "connection"}
      <ConnectionTab
        bind:draft
        onProviderSwitch={handleProviderSwitch}
        onRefreshCatalog={refreshCatalog}
      />
    {:else if ui.settingsTab === "model"}
      <ModelTab bind:draft />
    {:else if ui.settingsTab === "prompt"}
      <PromptTab bind:draft />
    {:else if ui.settingsTab === "skills"}
      <SkillsTab
        bind:draft
        onOpenSkillEditor={openSkillEditor}
        onApplySkillEditor={applySkillEditor}
      />
    {:else if ui.settingsTab === "export"}
      <ExportTab
        bind:draft
        onDownload={triggerFileDownload}
        onImportFile={handleImportFile}
        onRefreshDebug={() => {
          ui.debugViewer = null;
          draft.debugTitle = "Diagnostic Log";
          draft.debugText = buildDebugDumpText();
        }}
        onClearDebug={() => {
          clearDiagnosticErrors();
          if (ui.hostAvailable) {
            postToHost({ type: "clear-logs" });
          }
          ui.debugViewer = null;
          draft.debugTitle = "Diagnostic Log";
          draft.debugText = buildDebugDumpText();
        }}
      />
    {/if}
  </div>

  <div class="settings-modal-footer">
    <button
      type="button"
      id="settings-cancel"
      class="btn-cancel"
      onclick={closeModal}
    >
      Cancel
    </button>
    <button
      type="button"
      id="settings-save"
      class="btn-save"
      onclick={() => void handleSave()}
    >
      Save
    </button>
  </div>
</Modal>

<style>
  .settings-modal-header {
    padding: 16px 20px 0;
    border-bottom: 1px solid var(--chat-border);
    background: var(--chat-surface);
    flex-shrink: 0;
  }

  .settings-modal-header h3 {
    margin-bottom: 12px;
  }

  .settings-tabs {
    display: flex;
    gap: 4px;
    overflow-x: auto;
  }

  .settings-tab {
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--chat-text-muted);
    font-size: 12px;
    font-weight: 500;
    padding: 7px 10px 9px;
    cursor: pointer;
    white-space: nowrap;
  }

  .settings-tab:hover {
    color: var(--chat-text);
  }

  .settings-tab:focus-visible {
    outline-offset: -2px;
  }

  .settings-tab.active,
  .settings-tab[aria-selected="true"] {
    color: var(--chat-primary);
    border-bottom-color: var(--chat-primary);
    font-weight: 600;
  }

  .settings-modal-body {
    padding: 16px 20px;
    overflow-y: auto;
    flex: 1;
    min-height: 0;
  }

  .settings-modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px 20px;
    border-top: 1px solid var(--chat-border);
    background: var(--chat-surface);
    flex-shrink: 0;
  }

  .settings-modal-footer button {
    padding: 7px 14px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    border: none;
  }
</style>
