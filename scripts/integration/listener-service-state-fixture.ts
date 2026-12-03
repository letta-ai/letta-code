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
import { rememberInputDisposition } from "@/websocket/listener/input-disposition";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { prepareCommittedQueuedTurn } from "@/websocket/listener/queue";
import { initializeInputJournal } from "@/websocket/listener/state/input-journal-runtime";
import { finishListenerTurn } from "@/websocket/listener/turn-terminal";
import type { CronTurnStart } from "@/websocket/listener/types";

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
  process.kill(process.pid, "SIGKILL");
} else if (action === "origin-swap") {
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
  await prepareCommittedQueuedTurn(runtime, { parkedOriginator: "parked" });
  process.kill(process.pid, "SIGKILL");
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
  process.kill(process.pid, "SIGKILL");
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
      otid: turn?.dequeuedBatch.items[0]?.id,
      attribution: {},
    });
  }
  process.kill(process.pid, "SIGKILL");
} else throw new Error("Unknown service fixture action");
await store.close();
