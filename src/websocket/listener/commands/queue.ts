import type WebSocket from "ws";
import type { RemoveQueueItemCommand } from "@/types/protocol_v2";
import type { ResumeQueueCommand } from "@/types/queue-update-protocol";
import { scheduleQueuePump } from "@/websocket/listener/queue";
import { emitQueueUpdateIfOpen } from "@/websocket/listener/queue-update-outbound";
import {
  afterInputCommit,
  inputConnectionGuard,
} from "@/websocket/listener/state/input-output";
import type {
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "@/websocket/listener/types";
import type { GetOrCreateScopedRuntime, SafeSocketSend } from "./types";

export async function handleQueueCommand(
  command: ResumeQueueCommand | RemoveQueueItemCommand,
  deps: {
    listener: ListenerRuntime;
    socket: WebSocket;
    opts: StartListenerOptions;
    processQueuedTurn: ProcessQueuedTurn;
    getOrCreateScopedRuntime: GetOrCreateScopedRuntime;
    safeSocketSend: SafeSocketSend;
  },
): Promise<void> {
  const scopedRuntime = deps.getOrCreateScopedRuntime(
    deps.listener,
    command.runtime.agent_id,
    command.runtime.conversation_id || "default",
  );
  if (command.type === "remove_queue_item") {
    const journal = deps.listener.acceptedInputDispositionLedger?.journal;
    const current = journal
      ? inputConnectionGuard(deps.listener, deps.opts.connectionId)
      : undefined;
    const cancelled = scopedRuntime.queueRuntime.cancelItems([command.item_id]);
    const ticket = journal?.store.scopeTicket(scopedRuntime.key);
    const removed = await cancelled.catch(() => 0);
    if (deps.listener.acceptedInputDispositionLedger?.journal !== journal)
      return;
    return afterInputCommit(
      deps.listener,
      scopedRuntime.key,
      () => {
        deps.safeSocketSend(
          deps.socket,
          {
            type: "remove_queue_item_response",
            request_id: command.request_id,
            success: removed > 0,
            item_id: command.item_id,
          },
          "remove_queue_item_response",
          "remove_queue_item",
          current,
        );
        emitQueueUpdateIfOpen(deps.listener, command.runtime);
      },
      current,
      ticket,
    );
  }

  const resumed = scopedRuntime.queueRuntime.resume();
  scheduleQueuePump(
    scopedRuntime,
    deps.socket,
    deps.opts,
    deps.processQueuedTurn,
  );
  if (command.request_id) {
    deps.safeSocketSend(
      deps.socket,
      {
        type: "resume_queue_response",
        request_id: command.request_id,
        runtime: command.runtime,
        resumed,
        success: true,
      },
      "resume_queue_response",
      "resume_queue",
    );
  }
}
