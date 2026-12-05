import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";

for (const gate of [
  "input",
  "tool-before",
  "tool-after",
  "terminal",
  "teleport",
]) {
  for (const side of ["before", "after"]) {
    test(`a process killed ${side} the ${gate} gate recovers the matching evidence`, async () => {
      const root = await mkdtemp(join(tmpdir(), "journal-gate-"));
      const child = spawn(
        process.execPath,
        [
          "scripts/integration/listener-journal-gate-fixture.ts",
          root,
          gate,
          side,
        ],
        {
          env: {
            ...process.env,
            LETTA_CONFIG_DIR: root,
            LETTA_BASE_URL: "http://localhost:1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const exited = once(child, "exit");
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      let errors = "";
      child.stderr.on("data", (data) => {
        errors = (errors + data).slice(-5000);
      });
      const lines: string[] = [];
      try {
        for await (const line of createInterface({ input: child.stdout })) {
          if (!line.startsWith("observed ")) continue;
          lines.push(line);
          child.kill("SIGKILL");
          break;
        }
        await exited;
        expect(lines, errors).toEqual([
          side === "before" ? "observed blocked" : "observed effect",
        ]);
        const store = await ListenerStateStore.open({
          configRoot: root,
          serverUrl: "test",
        });
        try {
          const turn = journalTurns(store);
          const key = getConversationRuntimeKey("agent", "conv");
          await turn.materialize(key);
          const header = turn.turns.reader("agent", "conv").main();
          const after = side === "after";
          if (gate === "input") {
            const rows = [...store.scope("inputs", key)];
            expect(rows.length).toBe(after ? 1 : 0);
            expect(header?.firstSendOtids).toEqual(
              after ? ["first"] : undefined,
            );
            expect(header?.durableInputIdentities).toEqual(
              after ? [{ domain: "input", id: "cm" }] : undefined,
            );
            expect(header?.actingUserId).toBe(after ? "actor" : undefined);
          } else if (gate === "tool-before") {
            expect(header?.unstartedToolCallIds).toEqual(after ? [] : ["call"]);
            expect(header?.results.length).toBe(after ? 1 : 0);
          } else if (gate === "tool-after") {
            const result = header?.results[0];
            if (result?.type !== "tool")
              throw new Error("Missing recovery result");
            expect(result.tool_return).toBe(
              after ? "z".repeat(180000) : "outcome unknown",
            );
          } else if (gate === "terminal") {
            const row = turn.terminals.reader("agent", "conv").get()
              ?.terminals[0];
            expect(row?.owner.terminalIdentity).toBe(after ? "id" : undefined);
            expect(row?.claim?.connectionId).toBe(
              after ? "conn-source" : undefined,
            );
            expect(row?.requiredConsumerIds).toEqual(
              after ? ["slack:one"] : undefined,
            );
          } else {
            expect(header?.teleport?.ready).toBe(after ? true : undefined);
            if (after) {
              expect(header?.teleport?.intentRevision).toBeTruthy();
              expect(header?.teleport?.committedRevision).toBe(
                header?.teleport?.intentRevision,
              );
              expect(header?.teleport?.readyRevision).toBe(header?.revision);
            }
          }
        } finally {
          await store.close();
        }
      } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
        await exited;
        await rm(root, { recursive: true, force: true });
      }
    }, 90_000);
  }
}
