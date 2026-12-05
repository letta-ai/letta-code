import { exportListenerState } from "@/websocket/listener/state/legacy-export";
import { openListenerNamespace } from "@/websocket/listener/state/legacy-import";
import { killAtListenerCut } from "./listener-crash-cut";

const [configRoot, serverUrl, action, point] = process.argv.slice(2);
if (!configRoot || !serverUrl) throw new Error("Missing listener namespace");
function stop(at: string) {
  if (at === point) killAtListenerCut(at);
}
if (action === "import")
  await (
    await openListenerNamespace({
      configRoot,
      serverUrl,
      enabled: true,
      step: stop,
    })
  )?.close();
else if (action === "export")
  await exportListenerState({ configRoot, serverUrl, step: stop });
else throw new Error("Unknown listener transition");
