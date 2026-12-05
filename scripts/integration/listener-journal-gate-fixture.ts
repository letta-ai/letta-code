import { join } from "node:path";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import {
  commitAdmittedInput,
  createAcceptedInputDispositionLedger,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { bindTurnJournal } from "@/websocket/listener/state/journal-turn-store";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { writeAt } from "@/websocket/listener/state/state-files";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";
import { handleTeleportRequest } from "@/websocket/listener/teleport";
import { createTurnCheckpoint } from "@/websocket/listener/turn-checkpoint";
import {
  createTurnFinishedStore,
  replayPendingTurnFinishedToConnection,
} from "@/websocket/listener/turn-finished-replay";

const [root, gate, side] = process.argv.slice(2);
if (!root || !gate || !side)
  throw new Error("Missing journal fixture arguments");
const report = (name: string) =>
  process.stdout.write("observed " + name + "\n");
let armed = false;
const state = await ListenerStateStore.open({
  configRoot: root,
  serverUrl: "test",
  io: {
    write: async (file, bytes, offset) => {
      if (armed && side === "before") {
        report("blocked");
        await new Promise<void>(() => {});
      }
      await writeAt(file, bytes, offset);
    },
  },
});
bindTurnJournal(
  state,
  defaultInterruptedTurnDirectory(),
  defaultTurnFinishedDirectory(),
);
const listener = createRuntime();
listener.connectionId = "conn-source";
listener.acceptedInputDispositionLedger = createAcceptedInputDispositionLedger({
  persistentPath: join(root, "inputs"),
});
await JournalInputLedger.attach(state, listener.acceptedInputDispositionLedger);
const runtime = getOrCreateScopedRuntime(listener, "agent", "conv");
const socket = {
  readyState: 1,
  bufferedAmount: 0,
  isOpen: () => true,
  send(data: string) {
    const frame = JSON.parse(data);
    if (
      frame.type === "turn_finished" ||
      (frame.type === "teleport_ready" && frame.success)
    )
      report("effect");
  },
};
const conn = "conn-source";
openListenerConnection({
  runtime: listener,
  connectionId: conn,
  writer: socket as never,
  options: {
    connectionId: conn,
    connectionName: "Test",
    wsUrl: "ws://localhost",
    deviceId: "device",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  },
});
subscribeListenerConnection(listener, conn, {
  agent_id: "agent",
  conversation_id: "conv",
});
markListenerConnectionInitialized(listener, conn);
runtime.activeConnectionId = conn;
process.stdin.resume();
setInterval(() => {}, 60000);
if (gate === "input") {
  const identity = { domain: "input", id: "cm" } as const;
  const reservation = reserveInputDisposition(runtime, identity);
  if (reservation.kind !== "reserved")
    throw new Error("Input reservation failed");
  await state.durable(state.scopeTicket(runtime.key));
  armed = true;
  if (
    !(await commitAdmittedInput(runtime, reservation.reservation, "started", {
      incoming: {
        type: "message",
        messages: [{ role: "user", content: "hello", otid: "first" }],
        durableInputIdentities: [identity],
        terminalConsumerIds: ["slack:one"],
        actingUserId: "actor",
      },
    }))
  )
    throw new Error("Input admission failed");
  report("effect");
} else if (gate === "tool-before" || gate === "tool-after") {
  const checkpoint = createTurnCheckpoint(
    runtime,
    { current: undefined },
    undefined,
  );
  await checkpoint(
    {
      toolCallIds: ["call"],
      unstartedToolCallIds: ["call"],
      requestOtid: "request",
    },
    "before_tool_execution",
  );
  if (gate === "tool-after")
    await checkpoint(
      {
        unstartedToolCallIds: [],
        results: [
          {
            type: "tool",
            tool_call_id: "call",
            status: "error",
            tool_return: "outcome unknown",
          },
        ],
      },
      "before_tool_execution",
    );
  armed = true;
  await checkpoint(
    {
      unstartedToolCallIds: [],
      results: [
        {
          type: "tool",
          tool_call_id: "call",
          status: gate === "tool-before" ? "error" : "success",
          tool_return:
            gate === "tool-before" ? "outcome unknown" : "z".repeat(180000),
        },
      ],
    },
    gate === "tool-before" ? "before_tool_execution" : "after_tool_execution",
  );
  report("effect");
} else if (gate === "terminal") {
  const store = createTurnFinishedStore();
  armed = true;
  store.put(
    "agent",
    "conv",
    {
      type: "turn_finished",
      turn_id: "turn",
      stop_reason: "end_turn",
      terminal_consumer_ids: ["slack:one"],
    },
    {
      connectionId: conn,
      canRotate: false,
      lineageId: null,
      terminalIdentity: "id",
    },
  );
  replayPendingTurnFinishedToConnection(socket as never, runtime, conn, store);
} else {
  armed = true;
  handleTeleportRequest({
    listener,
    connectionId: conn,
    command: {
      type: "teleport_request",
      request_id: "request",
      teleport_id: "move",
      runtime: { agent_id: "agent", conversation_id: "conv" },
      target: {
        connection_id: "target",
        device_id: "target",
        connection_name: "Target",
      },
    },
  });
}
