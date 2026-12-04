import assert from "node:assert/strict";
import {
  admitMcpOriginatorDelivery,
  mcpOriginatorAuthorityPermitsUse,
} from "@/agent/mcp-originator-authority";
import { authorityPersistentPathForServer } from "@/agent/mcp-originator-authority-file";
import {
  type CronOccurrence,
  createCronFire,
  cronOccurrenceId,
} from "@/cron/cron-fire";
import { addTask, listTasks } from "@/cron/cron-store";
import { acquireDurableFileLock } from "@/utils/durable-lock-async";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { enqueueInboundUserMessage } from "@/websocket/listener/inbound-queue";
import {
  commitAdmittedInput,
  rememberInputDisposition,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import { createInterruptedTurnStore } from "@/websocket/listener/interrupted-turn-record";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { prepareCommittedQueuedTurn } from "@/websocket/listener/queue";
import { recoverRecordedTurns } from "@/websocket/listener/recover-recorded-turn";
import { setActiveRuntime } from "@/websocket/listener/runtime";
import { initializeInputJournal } from "@/websocket/listener/state/input-journal-runtime";
import { finishListenerTurn } from "@/websocket/listener/turn-terminal";
import type { CronTurnStart } from "@/websocket/listener/types";
import { killAtListenerCut } from "./listener-crash-cut";

const [action] = process.argv.slice(2);
const listener = createRuntime();
await initializeInputJournal(listener);
const store = listener.acceptedInputDispositionLedger.journal?.store;
const log = listener.journalCronOccurrences;
assert.ok(store && log);
const agentId = "agent-test",
  conversationId = "conv-service";
const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
if (action === "terminal" || action === "input-terminal") {
  assert.ok((await admitMcpOriginatorDelivery("origin", 8)).admitted);
  const serverUrl = process.env.LETTA_BASE_URL;
  assert.ok(serverUrl);
  await acquireDurableFileLock(authorityPersistentPathForServer(serverUrl));
  const lease = runtime.turnLifecycle.begin({
    origin: "approval_recovery",
    workingDirectory: "/project",
  });
  const identity = { domain: "input" as const, id: "terminal-input" };
  if (action === "input-terminal")
    assert.ok(
      rememberInputDisposition(runtime, identity, "started", {
        incoming: {
          type: "message",
          agentId,
          conversationId,
          messages: [{ role: "user", content: "complete", otid: identity.id }],
        },
      }),
    );
  assert.ok(
    finishListenerTurn(runtime, lease, {
      stopReason: "end_turn",
      turnId: "terminal",
      agentId,
      conversationId,
      mcpOriginatorSuperRunId: "origin",
      durableInputIdentities: action === "input-terminal" ? [identity] : [],
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send() {},
      },
      terminalConsumerIds: ["consumer"],
      persistTerminalWithoutConsumers: true,
      forgetWork() {},
    }).finished,
  );
  await store.durable(store.scopeTicket(runtime.key));
  killAtListenerCut(action);
} else if (action === "observed-origin") {
  const id = { domain: "input" as const, id: "observed" };
  assert.ok((await admitMcpOriginatorDelivery("origin", 8)).admitted);
  const reserved = reserveInputDisposition(runtime, id);
  assert.ok(reserved.kind === "reserved");
  const incoming = {
    type: "message" as const,
    agentId,
    conversationId,
    messages: [{ role: "user" as const, content: "observed", otid: "request" }],
    durableInputIdentities: [id],
    mcpOriginatorSuperRunId: "origin",
    mcpOriginatorTokenPresent: true,
  };
  assert.ok(
    await commitAdmittedInput(runtime, reserved.reservation, "queued", {
      incoming,
    }),
  );
  assert.ok(enqueueInboundUserMessage(runtime, incoming));
  assert.ok((await prepareCommittedQueuedTurn(runtime))());
  const turns = createInterruptedTurnStore(),
    previous = turns.readOrThrow(agentId, conversationId);
  assert.ok(previous?.mcpOriginatorIds?.includes("origin"));
  turns.write(
    { ...previous, runId: "observed", pendingSend: undefined },
    previous.revision,
  );
  await store.durable(store.scopeTicket(runtime.key));
  killAtListenerCut(action);
} else if (action === "recover-origin") {
  setActiveRuntime(listener);
  await acquireDurableFileLock(
    authorityPersistentPathForServer(process.env.LETTA_BASE_URL ?? ""),
  );
  type Recovery = NonNullable<Parameters<typeof recoverRecordedTurns>[1]>;
  await recoverRecordedTurns(
    listener,
    {
      canRecover: async () => true,
      backend: {
        retrieveAgent: async () => ({}),
        retrieveRun: async () => ({
          status: "completed",
          stop_reason: "end_turn",
        }),
      } as unknown as Recovery["backend"],
      resume: (async () => ({
        pendingApprovals: [],
      })) as unknown as Recovery["resume"],
      acquireClaim: (async () => ({
        owned: true,
        release: async () => {},
        complete: async () => true,
      })) as unknown as Recovery["acquireClaim"],
    },
    { agentId, conversationId },
  );
  await store.durable(store.scopeTicket(runtime.key));
  killAtListenerCut(action);
} else if (action === "origin-swap" || action === "cancel-swap") {
  for (const id of ["parked", "next"])
    assert.ok((await admitMcpOriginatorDelivery(id, 4)).admitted);
  const item = runtime.queueRuntime.enqueue({
    kind: "message",
    source: "user",
    content: "next turn",
    agentId,
    conversationId,
  });
  assert.ok(item);
  runtime.queuedMessagesByItemId.set(item.id, {
    type: "message",
    messages: [{ role: "user", content: "next turn", otid: "next-message" }],
    agentId,
    conversationId,
    mcpOriginatorSuperRunId: "next",
    mcpOriginatorTokenPresent: true,
  });
  const take = await prepareCommittedQueuedTurn(runtime, {
    parkedOriginator: "parked",
  });
  if (action === "cancel-swap") {
    assert.equal(await mcpOriginatorAuthorityPermitsUse("next", 4), "yes");
    assert.equal(await mcpOriginatorAuthorityPermitsUse("parked", 4), "yes");
    assert.equal(take(false), null);
    assert.equal(runtime.queueRuntime.length, 1);
    assert.equal(store.rowCount("originator_intents"), 0);
  } else assert.ok(take());
  await store.durable(store.scopeTicket(runtime.key));
  killAtListenerCut(action);
} else if (action === "cancel-restart") {
  for (const id of ["parked", "next"])
    assert.equal(await mcpOriginatorAuthorityPermitsUse(id, 4), "yes");
} else if (action === "swap-restart") {
  for (const id of ["parked", "next"])
    assert.equal(await mcpOriginatorAuthorityPermitsUse(id, 5), "no");
  assert.equal([...store.rows("originator_intents")].length, 0);
} else if (action === "authority-restart") {
  assert.equal(await mcpOriginatorAuthorityPermitsUse("origin", 9), "no");
  assert.equal([...store.rows("originator_intents")].length, 0);
} else if (action === "claim") {
  const at = new Date();
  const task = (
    await addTask({
      name: "wake",
      description: "",
      cron: "* * * * *",
      agent_id: agentId,
      conversation_id: conversationId,
      recurring: false,
      scheduled_for: at,
      prompt: "recover the prompt",
    })
  ).task;
  const occurrence: CronOccurrence = {
    id: cronOccurrenceId(task.id, at, "automatic"),
    taskId: task.id,
    text: task.prompt,
    agentId,
    conversationId,
    at: at.toISOString(),
    trigger: "automatic",
  };
  assert.deepEqual(await log.claim([occurrence]), [occurrence.id]);
  killAtListenerCut(action);
} else if (action === "start" || action === "project") {
  const [row] = await log.claimed();
  assert.ok(row);
  let enqueues = 0;
  const fire = createCronFire<CronTurnStart>({
    log,
    accepts: () => true,
    enqueue(occurrence) {
      assert.deepEqual(occurrence, row);
      const item = runtime.queueRuntime.enqueue(
        {
          kind: "cron_prompt",
          source: "cron",
          cronTaskId: row.taskId,
          cronOccurrenceId: row.id,
          text: row.text,
          agentId,
          conversationId,
        },
        { preserveExisting: true },
      );
      assert.ok(item);
      enqueues++;
      return true;
    },
    projected() {},
    skipped: async () => {
      throw new Error("Unexpected skip");
    },
  });
  listener.waitForCronProjection = fire.projected;
  await fire.recover();
  await fire.recover();
  assert.equal(enqueues, 1);
  const [task] = await listTasks();
  assert.equal(task?.fire_count, 1);
  assert.equal(task?.status, "fired");
  if (action === "start") {
    const take = await prepareCommittedQueuedTurn(runtime);
    const turn = take();
    assert.equal(turn?.queuedTurn.cronOccurrenceIds?.[0], row.id);
    assert.equal((await log.claimed()).length, 0);
    assert.deepEqual(turn?.queuedTurn.messages[0], {
      role: "user",
      content: row.text,
      otid: row.id,
      attribution: {},
    });
  }
  killAtListenerCut(action);
} else throw new Error("Unknown service fixture action");
await store.close();
