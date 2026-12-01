import { openEmbeddedTerminal } from "@/cli/app/embedded-terminal";
import { runScreen } from "./screen";
export async function runEmbedded(
  agentId: string,
  conversationId: string,
  cloud: boolean,
  update: string | null,
) {
  const controller = new AbortController();
  let cloudError: string | undefined;
  process.stdin.ref();
  try {
    const session = await openEmbeddedTerminal(
      agentId,
      conversationId,
      cloud,
      controller.signal,
      (message) => {
        cloudError = message;
      },
    );
    try {
      await runScreen(session.store, cloudError ?? update ?? undefined);
    } finally {
      await session.close();
    }
  } finally {
    controller.abort();
    process.stdin.unref();
  }
}
