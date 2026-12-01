import open from "open";
import { refreshModelCatalog } from "@/agent/remote-model-catalog";
import { createAttachedClient } from "@/cli/app/attached-client";
import { openEmbeddedTerminal } from "@/cli/app/embedded-terminal";
import { terminalSocket } from "@/cli/app/terminal-runtime-events";
import { TerminalSession } from "@/cli/app/terminal-session";
import { permissionMode } from "@/permissions/mode";
import { installConsoleSink } from "@/tui/console-sink";
import type { TuiSession } from "@/tui/session-port";
import { TuiApp, type TuiAppOptions } from "@/tui/tui-app";

function openUrl(url: string): void {
  void open(url, { wait: false }).catch(() => {});
}

export async function runTuiSession(
  session: TuiSession,
  options: TuiAppOptions,
  onStart?: (app: TuiApp) => void,
): Promise<void> {
  const app = new TuiApp(session, { openUrl, ...options });
  const stop = () => app.exit();
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  try {
    app.start();
    onStart?.(app);
    void session.connect();
    await app.waitUntilExit();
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
}): Promise<void> {
  if (values.cloud && values.connect && values.connect !== "cloud")
    throw new Error("Choose either --cloud or --connect <ws-url>");
  const address = values.connect ?? "cloud";
  const target =
    values.conversation === "default"
      ? values.agent
      : (values.conversation ?? values.agent);
  let activeStore: TerminalSession | undefined;
  const client = await createAttachedClient(
    address,
    terminalSocket((event) => activeStore?.receiveRuntimeEvent(event)),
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
    const store = new TerminalSession(
      (canUseTool, next) => client.resumeSession(next ?? id, { canUseTool }),
      client,
      undefined,
      catalog?.entries,
    );
    activeStore = store;
    await runTuiSession(store, {
      connectionMode: address === "cloud" ? "cloud" : "remote",
    });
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
  let cloudError: string | undefined;
  const reportCloud = (error?: string) => {
    if (!error || error === cloudError) return;
    cloudError = error;
    app?.addNotice(`Cloud registration unavailable: ${error}`);
  };
  try {
    const embedded = await openEmbeddedTerminal(
      options.agentId,
      options.conversationId,
      options.cloud,
      controller.signal,
      reportCloud,
    );
    try {
      await runTuiSession(
        embedded.store,
        {
          connectionMode: "embedded",
          embeddedCloud: options.cloud,
          initialName: options.name,
          updateNotification: options.updateNotification,
          onPermissionModeChange: (mode) => permissionMode.setMode(mode),
        },
        (started) => {
          app = started;
          if (cloudError)
            started.addNotice(`Cloud registration unavailable: ${cloudError}`);
        },
      );
    } finally {
      controller.abort();
      await embedded.close();
    }
  } finally {
    restoreConsole();
  }
}
