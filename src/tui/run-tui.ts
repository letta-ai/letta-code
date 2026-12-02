import open from "open";
import { refreshModelCatalog } from "@/agent/remote-model-catalog";
import { createAttachedClient } from "@/cli/app/attached-client";
import { openEmbeddedTerminal } from "@/cli/app/embedded-terminal";
import { terminalSocket } from "@/cli/app/terminal-runtime-events";
import { TerminalSession } from "@/cli/app/terminal-session";
import { permissionMode } from "@/permissions/mode";
import { installConsoleSink } from "@/tui/console-sink";
import type { TuiSession } from "@/tui/session-port";
import { TuiApp } from "@/tui/tui-app";

const openUrl = (url: string) => open(url, { wait: false }).catch(() => {});

async function runTuiSession(session: TuiSession, app: TuiApp) {
  const stop = () => app.exit();
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  try {
    app.start();

    void session.connect();
    await app.waitUntilExit();
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
    app.stop();
    session.close();
  }
}

export async function runAttachedTui({
  cloud,
  connect,
  conversation,
  agent,
}: {
  cloud?: boolean;
  connect?: string;
  conversation?: string;
  agent?: string;
}): Promise<void> {
  if (cloud && connect && connect !== "cloud")
    throw new Error("Choose either --cloud or --connect <ws-url>");
  const address = connect ?? "cloud";
  const target = conversation === "default" ? agent : (conversation ?? agent);
  let store: TerminalSession | undefined;
  const client = await createAttachedClient(
    address,
    terminalSocket((event) => store?.receiveRuntimeEvent(event)),
  );
  const restoreConsole = installConsoleSink();
  try {
    const id = target ?? (await client.agents.list({ limit: 1 }))[0]?.id;
    if (!id) throw new Error("No agents available on this app server");
    if (address === "cloud") await refreshModelCatalog().catch(() => false);
    const catalog =
      address === "cloud"
        ? await client.models.list().catch(() => undefined)
        : undefined;
    store = new TerminalSession(
      (canUseTool, next) => client.resumeSession(next ?? id, { canUseTool }),
      client,
      undefined,
      catalog?.entries,
    );

    const connectionMode = address === "cloud" ? "cloud" : "remote";
    await runTuiSession(store, new TuiApp(store, { connectionMode, openUrl }));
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
  let app: TuiApp | undefined;
  let notice = "";
  const reportCloud = (error?: string) => {
    if (error) {
      notice = `Cloud registration unavailable: ${error}`;
      app?.hint(notice);
    }
  };
  let embedded: Awaited<ReturnType<typeof openEmbeddedTerminal>> | undefined;
  try {
    embedded = await openEmbeddedTerminal(
      options.agentId,
      options.conversationId,
      options.cloud,
      controller.signal,
      reportCloud,
    );
    app = new TuiApp(embedded.store, {
      connectionMode: "embedded",
      openUrl,
      embeddedCloud: options.cloud,
      updateNotification: options.updateNotification,
      onPermissionModeChange: (mode) => permissionMode.setMode(mode),
    });
    if (notice) app.hint(notice);
    await runTuiSession(embedded.store, app);
  } finally {
    controller.abort();
    await embedded?.close().finally(restoreConsole);
    if (!embedded) restoreConsole();
  }
}
