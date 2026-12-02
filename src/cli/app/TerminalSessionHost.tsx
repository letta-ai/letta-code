import { useApp } from "ink";
import { useEffect } from "react";

let handedOff = false;

export function TerminalSessionHost(props: {
  agentId: string;
  conversationId: string;
  cloud: boolean;
  name: string;
  updateNotification: string | null;
}) {
  const { exit } = useApp();
  useEffect(() => {
    if (handedOff) return;
    handedOff = true;
    exit();
    setImmediate(() => {
      process.stdin.ref();
      void import("@/cli/app/run-tui")
        .then(({ runEmbeddedTui }) => runEmbeddedTui(props))
        .then(
          () => process.exit(0),
          (error) => {
            process.stderr.write(
              `${error instanceof Error ? error.message : String(error)}\n`,
            );
            process.exit(1);
          },
        );
    });
  }, [exit, props]);
  return null;
}
