import { DEFAULT_PRODUCT_STATUS_ORDER } from "@/cli/display/product-status/order";
import { truncateToWidth } from "@/cli/display/statusline/formatting";
import {
  getPlacedModPanels,
  newestPanel,
  renderModPanelLines,
} from "@/cli/display/statusline/panels";
import type { ModPanel } from "@/mods/types";
import type { StatuslinePanels } from "@/types/terminal-customizations";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import {
  createListenerModContext,
  getLoadedListenerModAdapters,
} from "@/websocket/listener/mod-adapter";
import { getConversationPermissionModeState } from "@/websocket/listener/permission-mode";
import type { ConversationRuntime } from "@/websocket/listener/types";
import { getCurrentModelScopeSnapshot } from "./model-toolset";

const modelContext = new WeakMap<
  ConversationRuntime,
  {
    expires: number;
    value: ReturnType<typeof getCurrentModelScopeSnapshot>;
  }
>();

export async function renderStatuslinePanels(
  runtime: ConversationRuntime,
  width: number,
): Promise<StatuslinePanels | undefined> {
  const { agentId, listener, conversationId } = runtime;
  const panels = Object.assign(
    {},
    ...getLoadedListenerModAdapters(listener, agentId).map(
      (adapter) => adapter.getSnapshot().registry.ui.panels,
    ),
  ) as Record<string, ModPanel>;
  const all = Object.values(panels);
  if (!all.length) return undefined;

  let cached = modelContext.get(runtime);
  if (!cached || cached.expires <= Date.now()) {
    cached = {
      expires: Date.now() + 15_000,
      value: getCurrentModelScopeSnapshot({ agentId, conversationId }),
    };
    modelContext.set(runtime, cached);
  }
  const model = await cached.value.catch(() => undefined);
  const context = createListenerModContext({
    agent: agentId ? { id: agentId, name: model?.agentName } : null,
    sessionId: conversationId,
    workingDirectory:
      runtime.activeWorkingDirectory ??
      getConversationWorkingDirectory(listener, agentId, conversationId),
    modelIdentifier: model?.modelHandle,
    permissionMode: getConversationPermissionModeState(
      listener,
      agentId,
      conversationId,
    ).mode,
    toolset: runtime.currentToolset,
  });
  context.terminalWidth = width;
  context.lastRunId = runtime.activeRunId;
  const size = model?.llmConfig?.context_window ?? 0;
  const used = runtime.contextTracker.lastContextTokens;
  context.contextWindow = {
    ...context.contextWindow,
    size,
    usedPercentage: size > 0 ? (used / size) * 100 : null,
    remainingPercentage: size > 0 ? 100 - (used / size) * 100 : null,
  };
  const render = (list: (ModPanel | null)[]) =>
    list
      .flatMap((panel) =>
        panel ? renderModPanelLines(panel, width, context) : [],
      )
      .slice(0, 8)
      .map((line) => truncateToWidth(line, width));

  return {
    above: render(
      getPlacedModPanels(panels, "above").filter(
        (panel) => panel.order > DEFAULT_PRODUCT_STATUS_ORDER,
      ),
    ),
    product: render([
      newestPanel(
        all.filter((panel) => panel.order === DEFAULT_PRODUCT_STATUS_ORDER),
      ),
    ]),
    primary: render([newestPanel(all.filter((panel) => panel.order === 0))]),
    below: render(getPlacedModPanels(panels, "below")),
  };
}
