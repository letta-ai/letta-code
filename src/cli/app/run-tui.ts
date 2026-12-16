import open from "open";
import { refreshModelCatalog } from "@/agent/remote-model-catalog";
import { createAttachedClient } from "@/cli/app/attached-client";
import { openEmbeddedTerminal } from "@/cli/app/embedded-terminal";
import { terminalSocket } from "@/cli/app/terminal-runtime-events";
import { TerminalSession } from "@/cli/app/terminal-session";
import { normalizeConversationShorthandFlags } from "@/cli/flag-utils";
import { permissionMode } from "@/permissions/mode";
import type { TuiSession } from "@/tui/session-port";
import { TuiApp, type TuiAppOptions } from "@/tui/tui-app";
import { installConsoleSink } from "@/utils/console-sink";
import { debugWarn } from "@/utils/debug";

export async function runTuiSession(
  session: TuiSession,
  options: TuiAppOptions,
  onStart?: (app: TuiApp) => void,
): Promise<string | undefined> {
  const openUrl = (url: string) =>
    void open(url, { wait: false }).catch(() => {});
  const app = new TuiApp(session, { openUrl, ...options });
  const stop = () => app.exit();
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  try {
    app.start();
    onStart?.(app);
    void session.connect();
    await app.waitUntilExit();
    return session.snapshot().exitMessage;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
    app.stop();
    session.close();
  }
}

export async function runAttachedTui(values: {
  cloud?: boolean;
  connect?: string;
  conversation?: string;
  agent?: string;
  new?: boolean;
}): Promise<void> {
  if (values.cloud && values.connect && values.connect !== "cloud")
    throw new Error("Choose either --cloud or --connect <ws-url>");
  const address = values.connect ?? "cloud";
  const cloud = address === "cloud";
  const { specifiedConversationId: conversation, specifiedAgentId: agent } =
    normalizeConversationShorthandFlags({
      specifiedConversationId: values.conversation,
      specifiedAgentId: values.agent,
    });
  const target = conversation === "default" ? agent : (conversation ?? agent);
  let store: TerminalSession | undefined;
  const socket = terminalSocket((event) => store?.receiveRuntimeEvent(event));
  const client = await createAttachedClient(address, socket);
  const restoreConsole = installConsoleSink();
  try {
    const newAgent = values.new
      ? (agent ??
        (conversation && conversation !== "default"
          ? (await client.conversations.retrieve(conversation)).agent_id
          : undefined))
      : undefined;
    const selected =
      (values.new ? newAgent : target) ??
      (await client.agents.list({ limit: 1 }))[0]?.id;
    if (!selected) throw new Error("No agents available on this app server");
    const id = values.new
      ? (await client.conversations.create({ agentId: selected })).id
      : selected;
    if (cloud) await refreshModelCatalog().catch(() => false);
    const catalog = cloud ? await client.models.list().catch(() => null) : null;
    store = new TerminalSession(
      (canUseTool, next) => client.resumeSession(next ?? id, { canUseTool }),
      client,
      undefined,
      catalog?.entries,
    );
    await runTuiSession(store, { connectionMode: cloud ? "cloud" : "remote" });
  } finally {
    restoreConsole();
    await client.close();
  }
}

export async function runEmbeddedTui(options: {
  agentId: string;
  conversationId: string;
  cloud: boolean;
  name: string;
  updateNotification: string | null;
}): Promise<void> {
  const restoreConsole = installConsoleSink();
  const controller = new AbortController();
  const { agentId, conversationId, cloud, name, updateNotification } = options;
  const notice =
    "Cloud registration unavailable. See the debug log for details.";
  let app: TuiApp | undefined;
  let exitMessage: string | undefined;
  let registrationFailed = false;
  const report = (error?: string) => {
    if (error) {
      debugWarn("embedded-terminal", error);
      if (!registrationFailed) app?.addNotice(notice);
    }
    registrationFailed = Boolean(error);
  };
  try {
    const { signal } = controller;
    const start = [agentId, conversationId, cloud, signal, report] as const;
    const embedded = await openEmbeddedTerminal(...start);
    const host: TuiAppOptions = {
      connectionMode: "embedded",
      embeddedCloud: cloud,
      initialName: name,
      updateNotification,
      onPermissionModeChange: (mode) => permissionMode.setMode(mode),
    };
    try {
      exitMessage = await runTuiSession(embedded.store, host, (started) => {
        app = started;
        if (registrationFailed) started.addNotice(notice);
      });
    } finally {
      controller.abort();
      await embedded.close();
    }
  } finally {
    restoreConsole();
  }
  if (exitMessage) console.log(exitMessage);
}
