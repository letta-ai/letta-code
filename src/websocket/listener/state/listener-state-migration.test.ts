import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TestDirectory } from "@/test-utils/test-fs";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import {
  commitInputDisposition,
  createAcceptedInputDispositionLedger,
  loadDurableQueuedInputEntries,
  ordinaryInputIdentity,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import { inputDispositionPersistentPath } from "@/websocket/listener/input-disposition-path";
import { createRuntime } from "@/websocket/listener/lifecycle";
import * as formatFiles from "@/websocket/listener/state/listener-format";
import {
  listenerNamespace,
  pathInfo,
} from "@/websocket/listener/state/listener-format";
import { adoptListenerStateScope } from "@/websocket/listener/state/listener-state-migration";
import {
  listenerStateScope,
  scopedStateHash,
  setListenerStateScope,
} from "@/websocket/listener/state/listener-state-scope";

const SERVER = "https://api.example.test";
const directories: TestDirectory[] = [];

afterEach(() => {
  setListenerStateScope(null);
  for (const directory of directories.splice(0)) directory.cleanup();
});

function configRoot(): string {
  const directory = new TestDirectory();
  directories.push(directory);
  return directory.path;
}

function listenerAt(root: string, scope: string) {
  const listener = createRuntime();
  listener.acceptedInputDispositionLedger =
    createAcceptedInputDispositionLedger({
      persistentPath: inputDispositionPersistentPath(SERVER, root, scope),
    });
  return getOrCreateScopedRuntime(listener, "agent-shared", "conversation-1");
}

function queueInput(
  runtime: ReturnType<typeof listenerAt>,
  clientMessageId: string,
) {
  const identity = ordinaryInputIdentity(clientMessageId);
  if (!identity) throw new Error("expected identity");
  const admission = reserveInputDisposition(runtime, identity);
  if (admission.kind !== "reserved") throw new Error("expected reservation");
  expect(
    commitInputDisposition(runtime, admission.reservation, "queued", {
      incoming: {
        type: "message",
        agentId: "agent-shared",
        conversationId: "conversation-1",
        messages: [
          {
            role: "user",
            content: "hello",
            client_message_id: clientMessageId,
          },
        ],
      },
    }),
  ).toBe(true);
}

async function seedUnscopedState(root: string) {
  const ns = listenerNamespace(root, SERVER);
  await mkdir(ns.journal, { recursive: true });
  await writeFile(ns.ledger, "legacy-ledger");
  await writeFile(join(ns.journal, "generation"), "1");
  await mkdir(ns.turns, { recursive: true });
  await writeFile(join(ns.turns, "turn.json"), "legacy-turn");
  await mkdir(ns.terminals, { recursive: true });
  await writeFile(join(ns.terminals, "terminal.json"), "legacy-terminal");
}

test("listeners sharing a config root keep separate durable input queues", () => {
  const root = configRoot();
  const primary = listenerAt(root, "desktop-primary:device");
  const secondary = listenerAt(root, "desktop-direct-cloud:device");
  queueInput(primary, "primary-input");

  expect(
    loadDurableQueuedInputEntries(primary.listener).map(
      (entry) => entry.payload.identity.id,
    ),
  ).toEqual(["primary-input"]);
  expect(loadDurableQueuedInputEntries(secondary.listener)).toEqual([]);
});

test("the first eligible listener adopts unscoped state and later listeners start empty", async () => {
  const root = configRoot();
  await seedUnscopedState(root);

  await adoptListenerStateScope("desktop-direct-cloud:device", SERVER, root);
  expect(listenerStateScope()).toBe("desktop-direct-cloud:device");
  const secondary = listenerNamespace(root, SERVER);
  setListenerStateScope(null);
  await adoptListenerStateScope("desktop-primary:device", SERVER, root);
  const primary = listenerNamespace(root, SERVER);
  setListenerStateScope(null);
  await adoptListenerStateScope("server-other", SERVER, root);
  const other = listenerNamespace(root, SERVER);
  setListenerStateScope(null);
  const legacy = listenerNamespace(root, SERVER);

  expect(
    new Set([
      primary.directory,
      secondary.directory,
      other.directory,
      legacy.directory,
    ]).size,
  ).toBe(4);
  expect(await readFile(primary.ledger, "utf8")).toBe("legacy-ledger");
  expect(await readFile(join(primary.journal, "generation"), "utf8")).toBe("1");
  expect(await readFile(join(primary.turns, "turn.json"), "utf8")).toBe(
    "legacy-turn",
  );
  expect(await readFile(join(primary.terminals, "terminal.json"), "utf8")).toBe(
    "legacy-terminal",
  );
  for (const ns of [secondary, other, legacy]) {
    for (const path of [ns.ledger, ns.turns, ns.terminals])
      expect(await pathInfo(path)).toBeUndefined();
  }
});

test("an interrupted adoption resumes for the same listener only", async () => {
  const root = configRoot();
  await seedUnscopedState(root);
  const legacy = listenerNamespace(root, SERVER);
  const claim = join(
    dirname(legacy.directory),
    `${scopedStateHash(SERVER, null)}.listener-owner`,
  );
  await writeFile(claim, "desktop-primary:device");

  await adoptListenerStateScope("server-other", SERVER, root);
  setListenerStateScope(null);
  expect(await readFile(legacy.ledger, "utf8")).toBe("legacy-ledger");

  await adoptListenerStateScope("desktop-primary:device", SERVER, root);
  const primary = listenerNamespace(root, SERVER);
  expect(await readFile(primary.ledger, "utf8")).toBe("legacy-ledger");
  expect(await readFile(join(primary.turns, "turn.json"), "utf8")).toBe(
    "legacy-turn",
  );
});

test("desktop local-backend listeners never claim unscoped state", async () => {
  const root = configRoot();
  await seedUnscopedState(root);

  await adoptListenerStateScope("desktop-local-backend:device", SERVER, root);
  expect(listenerStateScope()).toBe("desktop-local-backend:device");
  const secondary = listenerNamespace(root, SERVER);
  setListenerStateScope(null);
  const legacy = listenerNamespace(root, SERVER);
  expect(await readFile(legacy.ledger, "utf8")).toBe("legacy-ledger");
  expect(await pathInfo(secondary.ledger)).toBeUndefined();

  await adoptListenerStateScope("desktop-primary:device", SERVER, root);
  const primary = listenerNamespace(root, SERVER);
  expect(await readFile(primary.ledger, "utf8")).toBe("legacy-ledger");
  expect(await readFile(join(primary.turns, "turn.json"), "utf8")).toBe(
    "legacy-turn",
  );
});

test("adoption proceeds when a locked legacy directory cannot be moved", async () => {
  const codes = ["EPERM", "EBUSY", "EACCES", "ENOENT", "EEXIST", "ENOTEMPTY"];
  for (const code of codes) {
    const root = configRoot();
    await seedUnscopedState(root);
    const fault = spyOn(formatFiles, "moveEntry").mockImplementation(
      async () => {
        throw Object.assign(new Error("locked"), { code });
      },
    );
    try {
      await adoptListenerStateScope("desktop-primary:device", SERVER, root);
      expect(listenerStateScope()).toBe("desktop-primary:device");
      const scoped = listenerNamespace(root, SERVER);
      setListenerStateScope(null);
      const legacy = listenerNamespace(root, SERVER);
      expect(await readFile(legacy.ledger, "utf8")).toBe("legacy-ledger");
      expect(await pathInfo(scoped.ledger)).toBeUndefined();
    } finally {
      fault.mockRestore();
      setListenerStateScope(null);
    }
  }

  const root = configRoot();
  await seedUnscopedState(root);
  const fault = spyOn(formatFiles, "moveEntry").mockImplementation(async () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  try {
    await expect(
      adoptListenerStateScope("desktop-primary:device", SERVER, root),
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect(listenerStateScope()).toBeNull();
  } finally {
    fault.mockRestore();
  }
});
