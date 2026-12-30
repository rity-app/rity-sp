import { type HostAdapter, resolveHostAdapter } from "./host-adapter.ts";
import { executeMcpTool, isMcpTool, isReadOnlyMcpTool } from "./mcp.ts";
import {
  ASK_QUICK_WRITE_TOOLS,
  getActiveTools,
  READ_ONLY_TOOLS,
  tools,
} from "./tools/schemas.ts";
import {
  getActiveTaskId,
  revertTaskUndoAction,
  setActiveTaskId,
  TASK_TOOL_HANDLERS,
  type ToolHandler,
} from "./tools/tasks.ts";
import { validateToolArgs } from "./tools/validation.ts";
import {
  getMemoryAccessor,
  setMemoryAccessor,
  WORKSPACE_TOOL_HANDLERS,
} from "./tools/workspace.ts";
import type { AgentMode, UndoPayload } from "./types.ts";

export {
  getActiveTools,
  READ_ONLY_TOOLS,
  setActiveTaskId,
  setMemoryAccessor,
  tools,
};

const TOOL_HANDLERS: Record<string, ToolHandler> = {
  ...TASK_TOOL_HANDLERS,
  ...WORKSPACE_TOOL_HANDLERS,
};

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  apiOrHost: PluginAPI | HostAdapter,
  currentMode: AgentMode,
  currentTaskId?: string | null,
  options?: { askAutoApproveQuickWrites?: boolean },
): Promise<unknown> {
  const host = resolveHostAdapter(apiOrHost);
  if (currentTaskId !== undefined && getActiveTaskId() === null) {
    setActiveTaskId(currentTaskId);
  }
  try {
    if (currentMode === "plan") {
      const allowedNative =
        READ_ONLY_TOOLS.includes(name) ||
        (Boolean(options?.askAutoApproveQuickWrites) &&
          ASK_QUICK_WRITE_TOOLS.includes(name));
      const allowedMcp = isMcpTool(name) && isReadOnlyMcpTool(name);
      if (!allowedNative && !allowedMcp) {
        return {
          error: `Action blocked: ${name} is not permitted in ASK mode. Use propose_actions or switch to AUTO mode to execute changes.`,
        };
      }
    }

    if (isMcpTool(name)) {
      return await executeMcpTool(name, args);
    }

    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      return { error: `Unknown tool: ${name}` };
    }
    const validation = validateToolArgs(name, args);
    if (!validation.ok) {
      return { error: validation.error };
    }
    return await handler(validation.data, host, {
      currentMode,
      ...(currentTaskId !== undefined ? { currentTaskId } : {}),
    });
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export async function revertToolAction(
  undoPayload: UndoPayload | null | undefined,
  apiOrHost: PluginAPI | HostAdapter | null | undefined,
): Promise<boolean> {
  if (!undoPayload || !apiOrHost) return false;
  const host = resolveHostAdapter(apiOrHost);
  if (undoPayload.type === "batch" && Array.isArray(undoPayload.items)) {
    let any = false;
    for (let i = undoPayload.items.length - 1; i >= 0; i--) {
      if (await revertToolAction(undoPayload.items[i], host)) {
        any = true;
      }
    }
    return any;
  }
  const taskReverted = await revertTaskUndoAction(undoPayload, host);
  if (taskReverted !== null) return taskReverted;

  if (undoPayload.type === "restore_memory") {
    await getMemoryAccessor(host).set(undoPayload.previous || "");
    return true;
  }
  if (undoPayload.type === "delete_created_project" && undoPayload.projectId) {
    if (typeof host.workspace.deleteProject !== "function") return false;
    await host.workspace.deleteProject(undoPayload.projectId);
    return true;
  }
  if (
    undoPayload.type === "restore_project" &&
    undoPayload.projectId &&
    undoPayload.snapshot
  ) {
    if (typeof host.workspace.updateProject !== "function") return false;
    await host.workspace.updateProject(
      undoPayload.projectId,
      undoPayload.snapshot as Parameters<PluginAPI["updateProject"]>[1],
    );
    return true;
  }
  if (
    undoPayload.type === "restore_tag" &&
    undoPayload.tagId &&
    undoPayload.snapshot
  ) {
    if (typeof host.workspace.updateTag !== "function") return false;
    await host.workspace.updateTag(
      undoPayload.tagId,
      undoPayload.snapshot as Parameters<PluginAPI["updateTag"]>[1],
    );
    return true;
  }
  if (undoPayload.type === "restore_counter" && undoPayload.counterId) {
    if (undoPayload.action === "set_today") {
      if (typeof host.workspace.setSimpleCounterToday === "function") {
        await host.workspace.setSimpleCounterToday(
          undoPayload.counterId,
          undoPayload.value ?? 0,
        );
        return true;
      }
      if (typeof host.workspace.setCounter === "function") {
        await host.workspace.setCounter(
          undoPayload.counterId,
          undoPayload.value ?? 0,
        );
        return true;
      }
      return false;
    }
    if (undoPayload.action === "set_date") {
      if (
        typeof host.workspace.setSimpleCounterDate !== "function" ||
        !undoPayload.date
      ) {
        return false;
      }
      await host.workspace.setSimpleCounterDate(
        undoPayload.counterId,
        undoPayload.date,
        undoPayload.value ?? 0,
      );
      return true;
    }
    if (undoPayload.action === "toggle") {
      if (typeof host.workspace.toggleSimpleCounter !== "function") {
        return false;
      }
      await host.workspace.toggleSimpleCounter(undoPayload.counterId);
      return true;
    }
    if (undoPayload.action === "meta" && undoPayload.snapshot) {
      if (typeof host.workspace.updateSimpleCounter !== "function") {
        return false;
      }
      await host.workspace.updateSimpleCounter(
        undoPayload.counterId,
        undoPayload.snapshot,
      );
      return true;
    }
    return false;
  }
  if (undoPayload.type === "restore_order" && undoPayload.contextId) {
    if (typeof host.workspace.reorderTasks !== "function") return false;
    await host.workspace.reorderTasks(
      undoPayload.taskIds,
      undoPayload.contextId,
      undoPayload.contextType,
    );
    return true;
  }
  if (
    undoPayload.type === "restore_repeat_cfg" &&
    undoPayload.repeatCfgId &&
    undoPayload.snapshot
  ) {
    if (typeof host.workspace.updateTaskRepeatCfg !== "function") return false;
    await host.workspace.updateTaskRepeatCfg(
      undoPayload.repeatCfgId,
      undoPayload.snapshot,
    );
    return true;
  }
  return false;
}
