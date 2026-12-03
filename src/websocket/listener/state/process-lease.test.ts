import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessLease } from "@/websocket/listener/state/process-lease";
import { listenerJournalDirectory } from "@/websocket/listener/state/state-files";

test("two processes can contend for a dead predecessor and only one wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-lease-"));
  const dir = await listenerJournalDirectory(root, "test");
  const module = new URL("./process-lease.ts", import.meta.url).href;
  const script = `import {ProcessLease} from ${JSON.stringify(module)};try { const owner=await ProcessLease.acquire(process.argv[1], 70);console.log("owned");setInterval(()=>{},1000); } catch { console.log("busy");process.exitCode=2; }`;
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
      await expect(ProcessLease.acquire(dir, 30)).rejects.toThrow(
        "still running",
      );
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
    await expect(ProcessLease.acquire(dir, 30)).rejects.toThrow(
      "still running",
    );
    await writeFile(join(dir, `owner-${second.owner.epoch}.sealed`), "foreign");
    await expect(second.release()).rejects.toThrow("another owner");
    await expect(ProcessLease.acquire(dir, 30)).rejects.toThrow("seal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a replacement waits for the seal and a stale own-PID token can be reclaimed", async () => {
  const root = await mkdtemp(join(tmpdir(), "listener-replacement-"));
  const dir = await listenerJournalDirectory(root, "test");
  try {
    const first = await ProcessLease.acquire(dir);
    const next = ProcessLease.acquire(dir, 1500);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await first.release();
    const replacement = await next;
    expect(replacement.owner.epoch).toBe(2);
    await replacement.release();
    const planted = { ...replacement.owner, epoch: 3, token: "stale" };
    await writeFile(join(dir, "owner-3"), JSON.stringify(planted));
    const recovered = await ProcessLease.acquire(dir, 0);
    expect(recovered.owner.epoch).toBe(4);
    await recovered.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "owner takeover needs the same host and PID namespace or proof of a previous boot on that host",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "listener-domains-"));
    const dir = await listenerJournalDirectory(root, "test");
    try {
      const first = await ProcessLease.acquire(dir);
      await first.release();
      const path = join(dir, "owner-2");
      const owner = {
        ...first.owner,
        epoch: 2,
        token: "prior",
        pid: 2147483647,
      };
      for (const other of [
        { hostname: "different-host", boot_id: "different-boot" },
        { pid_ns_inode: "1" },
        { boot_id: 123 },
        { boot_id: "invalid" },
        { hostname: undefined },
      ]) {
        await writeFile(path, JSON.stringify({ ...owner, ...other }));
        await expect(ProcessLease.acquire(dir, 0)).rejects.toThrow("identity");
      }
      await writeFile(
        path,
        JSON.stringify({
          ...owner,
          pid: process.pid,
          boot_id: crypto.randomUUID(),
        }),
      );
      const next = await ProcessLease.acquire(dir, 0);
      expect(next.owner.epoch).toBe(3);
      await next.release();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "an unreaped zombie cannot hold the next executor out",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "listener-zombie-"));
    const dir = await listenerJournalDirectory(root, "test");
    try {
      const first = await ProcessLease.acquire(dir);
      await first.release();
      const zombieParent = spawn(
        "node",
        [
          "-e",
          "const {spawn}=require('node:child_process'); const fs=require('node:fs'); const child=spawn(process.execPath,['-e','']); fs.writeSync(1,String(child.pid)+'\\n'); fs.readSync(0,Buffer.alloc(1),0,1,null)",
        ],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      try {
        const pid = Number(
          String((await once(zombieParent.stdout, "data"))[0]).trim(),
        );
        let ticks = "";
        for (let i = 0; i < 100; i++) {
          const text = await readFile(`/proc/${pid}/stat`, "utf8");
          const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
          if (fields[0] === "Z") {
            ticks = fields[19] ?? "";
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(ticks).toBeTruthy();
        await writeFile(
          join(dir, "owner-2"),
          JSON.stringify({
            ...first.owner,
            epoch: 2,
            token: "exited",
            pid,
            started: ticks,
            start_ticks: ticks,
          }),
        );
        const next = await ProcessLease.acquire(dir, 0);
        expect(next.owner.epoch).toBe(3);
        await next.release();
      } finally {
        const done = once(zombieParent, "exit");
        zombieParent.stdin.end();
        await done;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
