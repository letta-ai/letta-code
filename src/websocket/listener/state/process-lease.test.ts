import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessLease } from "@/websocket/listener/state/process-lease";
import { listenerJournalDirectory } from "@/websocket/listener/state/state-files";

test("two processes can contend for a dead predecessor and only one wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-lease-"));
  const dir = await listenerJournalDirectory(root, "test");
  const module = new URL("./process-lease.ts", import.meta.url).href;
  const script = `import {ProcessLease} from ${JSON.stringify(module)};try { const owner=await ProcessLease.acquire(process.argv[1]);console.log("owned");setInterval(()=>{},1000); } catch { console.log("busy");process.exitCode=2; }`;
  const start = () =>
    spawn(process.execPath, ["-e", script, dir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  const children: ReturnType<typeof start>[] = [];
  try {
    const dead = start();
    children.push(dead);
    expect(String((await once(dead.stdout, "data"))[0]).trim()).toBe("owned");
    const exited = once(dead, "exit");
    dead.kill("SIGKILL");
    await exited;
    const results = await Promise.all(
      [0, 1].map(async () => {
        const child = start();
        children.push(child);
        return String((await once(child.stdout, "data"))[0]).trim();
      }),
    );
    expect(results.sort()).toEqual(["busy", "owned"]);
  } finally {
    await Promise.all(
      children.map(async (c) => {
        if (c.exitCode !== null || c.signalCode) return;
        const done = once(c, "exit");
        c.kill("SIGKILL");
        await done;
      }),
    );
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(process.platform === "win32")(
  "a stopped executor retains its lease across an attempted takeover and resumes at its original gate",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "listener-stopped-"));
    const dir = await listenerJournalDirectory(root, "test");
    const module = new URL("./listener-state-store.ts", import.meta.url).href;
    const script = `import {ListenerStateStore} from ${JSON.stringify(module)};const s=await ListenerStateStore.open({configRoot:process.argv[1],serverUrl:"test"}); const ticket=s.apply(0,[{scope:"s",table:"test",key:"k",value:"v"}]);await s.durable(ticket);console.log("gate");for await(const b of process.stdin){await s.durable(ticket);console.log("sent");await s.close();break;}`;
    const child = spawn(process.execPath, ["-e", script, root], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      expect(String((await once(child.stdout, "data"))[0]).trim()).toBe("gate");
      child.kill("SIGSTOP");
      await expect(ProcessLease.acquire(dir)).rejects.toThrow("still running");
      const next = once(child.stdout, "data");
      child.stdin.write("continue\\n");
      child.kill("SIGCONT");
      expect(String((await next)[0]).trim()).toBe("sent");
    } finally {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, "exit");
        child.kill("SIGKILL");
        await done;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);

test("orderly handoff seals only the exact token; an old owner and a foreign seal cannot authorize output", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-handoff-"));
  const dir = await listenerJournalDirectory(root, "test");
  try {
    const first = await ProcessLease.acquire(dir);
    await first.release();
    const second = await ProcessLease.acquire(dir);
    expect(second.owner.epoch).toBe(first.owner.epoch + 1);
    expect(() => first.assertHeld()).toThrow();
    await first.release();
    await expect(ProcessLease.acquire(dir)).rejects.toThrow("still running");
    await writeFile(join(dir, `owner-${second.owner.epoch}.sealed`), "foreign");
    await expect(second.release()).rejects.toThrow("another owner");
    await expect(ProcessLease.acquire(dir)).rejects.toThrow("seal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
