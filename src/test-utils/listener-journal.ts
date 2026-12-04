import { afterEach, beforeEach } from "bun:test";
import { TestDirectory } from "@/test-utils/test-fs";
import { bindTurnJournal } from "@/websocket/listener/state/journal-turn-store";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import type { ConversationRuntime } from "@/websocket/listener/types";

let fixture:
  | { state: ListenerStateStore; bindings: Array<() => void> }
  | undefined;

export function setTurnRuleFixture(
  state?: ListenerStateStore,
  bindings: Array<() => void> = [],
): void {
  fixture = state ? { state, bindings } : undefined;
}

export function turnRuleDirectory(directory: string): string {
  if (fixture) fixture.bindings.push(bindTurnJournal(fixture.state, directory));
  return directory;
}

export async function settleTurnOutput(
  runtime: ConversationRuntime,
): Promise<void> {
  const state = runtime.listener.acceptedInputDispositionLedger.journal?.store;
  if (!state) return;
  await state.durable(state.scopeTicket(runtime.key));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

export function isolateTurnFiles(): void {
  let directory: TestDirectory | undefined;
  let prior: string | undefined;
  beforeEach(() => {
    if (fixture) return;
    directory = new TestDirectory();
    prior = process.env.LETTA_CONFIG_DIR;
    process.env.LETTA_CONFIG_DIR = directory.path;
  });
  afterEach(() => {
    if (!directory) return;
    if (prior === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = prior;
    directory.cleanup();
    directory = undefined;
  });
}
