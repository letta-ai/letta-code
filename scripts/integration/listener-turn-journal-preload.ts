import { afterEach, beforeEach, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTurnRuleFixture } from "@/test-utils/listener-journal";
import { createAcceptedInputDispositionLedger } from "@/websocket/listener/input-disposition";
import * as lifecycle from "@/websocket/listener/lifecycle";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { bindTurnJournal } from "@/websocket/listener/state/journal-turn-store";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";

function installListenerJournalFixture(): void {
  const createRuntime = lifecycle.createRuntime;
  let cleanup: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "turn-rules-"));
    const oldRoot = process.env.LETTA_CONFIG_DIR;
    process.env.LETTA_CONFIG_DIR = root;
    const state = await ListenerStateStore.open({
      configRoot: root,
      serverUrl: "test",
    });
    const ledger = createAcceptedInputDispositionLedger({
      persistentPath: join(root, "inputs"),
    });
    await JournalInputLedger.attach(state, ledger);
    const bindings = [
      bindTurnJournal(
        state,
        defaultInterruptedTurnDirectory(),
        defaultTurnFinishedDirectory(),
      ),
    ];
    setTurnRuleFixture(state, bindings);
    const makeRuntime = spyOn(lifecycle, "createRuntime").mockImplementation(
      () => {
        const listener = createRuntime();
        listener.acceptedInputDispositionLedger = ledger;
        return listener;
      },
    );
    cleanup = async () => {
      makeRuntime.mockRestore();
      setTurnRuleFixture();
      for (const release of bindings) release();
      try {
        await state.close();
      } finally {
        if (oldRoot === undefined) delete process.env.LETTA_CONFIG_DIR;
        else process.env.LETTA_CONFIG_DIR = oldRoot;
        await rm(root, { recursive: true, force: true });
      }
    };
  });
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });
}

if (process.env.LETTA_LISTENER_STATE_JOURNAL === "1")
  installListenerJournalFixture();
