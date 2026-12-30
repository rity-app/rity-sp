<script lang="ts">
  import { getEditableSkills } from "../../skills.ts";
  import type { SettingsDraft } from "./types.ts";

  interface Props {
    draft: SettingsDraft;
    onOpenSkillEditor: (idx: number | null) => void;
    onApplySkillEditor: () => boolean;
  }

  let {
    draft = $bindable(),
    onOpenSkillEditor,
    onApplySkillEditor,
  }: Props = $props();
</script>

<div class="settings-tab-pane" data-settings-pane="skills">
  {#if draft.editingSkillIdx === null}
    <div id="cfg-skills-list-view">
      <div class="field-header-row">
        <span class="model-info">
          Built-in <code>/compact</code> is always available.
        </span>
        <div class="skills-header-btns">
          <button
            type="button"
            id="cfg-reset-skills"
            class="inspector-text-btn"
            onclick={() => {
              draft.skillsDraft = getEditableSkills(null);
            }}
          >
            Reset to Defaults
          </button>
          <button
            type="button"
            id="cfg-new-skill"
            class="btn-secondary"
            onclick={() => onOpenSkillEditor(null)}
          >
            + New Skill
          </button>
        </div>
      </div>
      <div id="cfg-skills-list" class="skills-manager-list">
        {#if draft.skillsDraft.length === 0}
          <div class="skills-empty-state">
            No skills configured. Click <strong>+ New Skill</strong> or
            <strong>Reset to Defaults</strong>.
          </div>
        {:else}
          {#each draft.skillsDraft as sk, idx (`${sk.command}_${idx}`)}
            <div class="skill-card-row">
              <div class="skill-card-main">
                <div class="skill-card-top">
                  <span class="skill-card-cmd">{sk.command}</span>
                  <span class="skill-card-name">{sk.name || sk.command}</span>
                  <span
                    class="welcome-card-tag {sk.mode === 'build'
                      ? 'build'
                      : 'plan'}"
                  >
                    {sk.mode === "build" ? "AUTO" : "ASK"}
                  </span>
                </div>
                {#if sk.description}
                  <div class="skill-card-desc">{sk.description}</div>
                {/if}
              </div>
              <div class="skill-card-actions">
                <button
                  type="button"
                  class="inspector-text-btn skill-edit-btn"
                  onclick={() => onOpenSkillEditor(idx)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  class="inspector-text-btn skill-delete-btn"
                  onclick={() => {
                    draft.skillsDraft = draft.skillsDraft.filter(
                      (_, i) => i !== idx,
                    );
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          {/each}
        {/if}
      </div>
    </div>
  {:else}
    <div id="cfg-skills-editor-view">
      <div class="field-header-row">
        <button
          type="button"
          id="cfg-skill-back"
          class="inspector-text-btn"
          onclick={() => {
            draft.editingSkillIdx = null;
          }}
        >
          &larr; Back to Skills
        </button>
      </div>
      <div class="run-settings-row-2">
        <div class="settings-field">
          <label for="cfg-skill-cmd">Slash Command</label>
          <input
            id="cfg-skill-cmd"
            type="text"
            placeholder="/focus"
            bind:value={draft.skillCmd}
          />
        </div>
        <div class="settings-field">
          <label for="cfg-skill-mode">Mode</label>
          <select id="cfg-skill-mode" bind:value={draft.skillMode}>
            <option value="plan">ASK (Supervised)</option>
            <option value="build">AUTO (Direct)</option>
          </select>
        </div>
      </div>
      <div class="settings-field">
        <label for="cfg-skill-name">Display Name</label>
        <input id="cfg-skill-name" type="text" bind:value={draft.skillName} />
      </div>
      <div class="settings-field">
        <label for="cfg-skill-desc">Short Description</label>
        <input id="cfg-skill-desc" type="text" bind:value={draft.skillDesc} />
      </div>
      <div class="settings-field">
        <label for="cfg-skill-prompt">Prompt Template</label>
        <textarea
          id="cfg-skill-prompt"
          rows={4}
          bind:value={draft.skillPrompt}
        ></textarea>
      </div>
      <div class="settings-actions">
        <button
          type="button"
          id="cfg-skill-cancel"
          class="btn-secondary"
          onclick={() => {
            draft.editingSkillIdx = null;
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          id="cfg-skill-apply"
          class="btn-save"
          onclick={() => void onApplySkillEditor()}
        >
          Apply Skill
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  .skills-header-btns {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .skills-manager-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .skill-card-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding: 9px 11px;
    background: var(--chat-bg);
    border: 1px solid var(--chat-border);
    border-radius: 7px;
    transition: border-color 0.15s ease;
  }

  .skill-card-row:hover {
    border-color: var(--chat-border-strong);
  }

  .skill-card-main {
    min-width: 0;
    flex: 1;
  }

  .skill-card-top {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
  }

  .skill-card-cmd {
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    color: var(--chat-primary);
  }

  .skill-card-name {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--chat-text);
  }

  .skill-card-desc {
    font-size: 11px;
    color: var(--chat-text-muted);
    margin-top: 3px;
    line-height: 1.35;
  }

  .skill-card-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .skill-delete-btn:hover {
    color: var(--chat-danger);
  }

  .skills-empty-state {
    padding: 18px 12px;
    text-align: center;
    font-size: 12px;
    color: var(--chat-text-muted);
    border: 1px dashed var(--chat-border);
    border-radius: 7px;
  }

  #cfg-skill-back {
    justify-self: start;
  }
</style>
