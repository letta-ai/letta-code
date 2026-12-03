import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lspManager } from "./manager";

let root: string;
const keys = [
  "PATH",
  "LETTA_ENABLE_LSP",
  "LETTA_DISABLE_LSP_DOWNLOAD",
  "LSP_TEST_DIR",
] as const;
let saved: (string | undefined)[];

async function executable(name: string, code: string): Promise<void> {
  const script = join(root, `${name}.cjs`);
  await writeFile(script, code);
  const win = process.platform === "win32";
  await writeFile(
    join(root, win ? `${name}.cmd` : name),
    win
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
}

beforeEach(async () => {
  saved = keys.map((key) => process.env[key]);
  root = await mkdtemp(join(tmpdir(), "lsp-child-"));
  process.env.PATH = root + delimiter + (process.env.PATH ?? "");
  process.env.LSP_TEST_DIR = root;
  process.env.LETTA_ENABLE_LSP = "1";
  delete process.env.LETTA_DISABLE_LSP_DOWNLOAD;
  await writeFile(join(root, "main.py"), "x = 1");
  await lspManager.initialize(root);
});
afterEach(async () => {
  try {
    await lspManager.shutdown();
  } finally {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
    await rm(root, { recursive: true, force: true });
  }
});

async function pidIn(file: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const pid = Number(
      await readFile(join(root, file), "utf8").catch(() => ""),
    );
    if (pid > 0) return pid;
    if (Date.now() >= deadline)
      throw new Error("Child failed to reach barrier");
    await delay(10);
  }
}

test("100 reads share a startup, one cancellation preserves other readers, the last cancellation reaps the uninitialized server", async () => {
  await executable(
    "pyright-langserver",
    `
    const fs = require("node:fs"); const root = process.env.LSP_TEST_DIR;
    if (process.argv.includes("--version")) { fs.appendFileSync(root+"/checks","x"); process.exit(0); }
    fs.appendFileSync(root+"/servers","x"); fs.writeFileSync(root+"/pid", String(process.pid));
    setInterval(() => {}, 10000);
  `,
  );
  process.env.PATH = ".";
  process.env.LETTA_DISABLE_LSP_DOWNLOAD = "1";
  const first = new AbortController();
  const rest = new AbortController();
  const reads = Array.from({ length: 100 }, (_, i) =>
    lspManager
      .touchFile("main.py", false, root, i ? rest.signal : first.signal)
      .catch((error) => error),
  );
  const pid = await pidIn("pid");
  first.abort();
  expect((await reads[0]).name).toBe("AbortError");
  expect(() => process.kill(pid, 0)).not.toThrow();
  rest.abort();
  expect(
    (await Promise.all(reads)).every((error) => error.name === "AbortError"),
  ).toBe(true);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await readFile(join(root, "servers"), "utf8")).toBe("x");
  expect(await readFile(join(root, "checks"), "utf8")).toBe("x");
}, 10000);

test("two project roots share a missing server installation and reap npm on cancellation", async () => {
  await executable("pyright-langserver", "process.exit(1)");
  await executable(
    "npm",
    `
    const fs = require("node:fs"); const root = process.env.LSP_TEST_DIR;
    fs.appendFileSync(root+"/installs", "x"); fs.writeFileSync(root+"/npm-pid", String(process.pid));
    setInterval(() => {}, 10000);
  `,
  );
  const other = join(root, "other");
  await mkdir(other);
  const abort = new AbortController();
  const reads = [root, other].map((cwd) =>
    lspManager
      .touchFile("main.py", false, cwd, abort.signal)
      .catch((error) => error),
  );
  const pid = await pidIn("npm-pid");
  abort.abort();
  await Promise.all(reads);
  expect(await readFile(join(root, "installs"), "utf8")).toBe("x");
  expect(() => process.kill(pid, 0)).toThrow();
}, 10000);

test("rejecting an oversized LSP frame reaps the server and permits a fresh startup", async () => {
  await executable(
    "pyright-langserver",
    `
    const fs = require("node:fs"); const root = process.env.LSP_TEST_DIR;
    if (process.argv.includes("--version")) process.exit(0);
    fs.appendFileSync(root+"/pids", process.pid+"\\n");
    process.stdout.write("Content-Length: 999999999\\r\\n\\r\\n");
    setInterval(() => {}, 10000);
  `,
  );
  await lspManager.touchFile("main.py", false, root);
  await lspManager.touchFile("main.py", false, root);
  const pids = (await readFile(join(root, "pids"), "utf8")).trim().split("\n");
  expect(pids).toHaveLength(2);
  for (const pid of pids) expect(() => process.kill(Number(pid), 0)).toThrow();
});

test("a shared server decodes fragmented UTF-8 diagnostics, receives one didOpen, and exits on shutdown", async () => {
  await executable(
    "pyright-langserver",
    `
    if (process.argv.includes("--version")) process.exit(0);
    const fs = require("node:fs"), root = process.env.LSP_TEST_DIR;
    let buffer = Buffer.alloc(0);
    function send(message) {
      const body = Buffer.from(JSON.stringify({jsonrpc:"2.0", ...message}));
      const head = Buffer.from("Content-Length: "+body.length+"\\r\\n\\r\\n");
      process.stdout.write(head.subarray(0,4));
      process.stdout.write(Buffer.concat([head.subarray(4),body.subarray(0,body.length-2)]));
      process.stdout.write(body.subarray(-2));
    }
    process.stdin.on("data", chunk => {
      buffer = Buffer.concat([buffer,chunk]);
      for (;;) {
        const end = buffer.indexOf("\\r\\n\\r\\n");
        if (end<0) return;
        const length = Number(buffer.toString("ascii",0,end).split(":")[1]), next=end+4+length;
        if (buffer.length<next) return;
        const msg=JSON.parse(buffer.toString("utf8",end+4,next));
        buffer=buffer.subarray(next);
        if (msg.method==="initialize" || msg.method==="shutdown") send({id:msg.id,result:{}});
        if (msg.method==="textDocument/didOpen") {
          fs.appendFileSync(root+"/opens", "x");
          for (const name of ["old", "recent"]) {
            send({method:"textDocument/publishDiagnostics",params:{uri:msg.params.textDocument.uri+"."+name,diagnostics:[{message:"x".repeat(4*1024*1024)}]}});
          }
          send({method:"textDocument/publishDiagnostics", params:{uri:msg.params.textDocument.uri,diagnostics:[{message:"café",range:{start:{line:0,character:0},end:{line:0,character:1}}}]}});
        }
      }
    });
    fs.writeFileSync(root+"/server",String(process.pid));
  `,
  );
  await writeFile(join(root, "main.py"), "x = 'é'");
  await Promise.all(
    Array.from({ length: 20 }, () =>
      lspManager.touchFile("main.py", false, root),
    ),
  );
  const deadline = Date.now() + 3000;
  while (!lspManager.getDiagnostics(join(root, "main.py")).length) {
    if (Date.now() > deadline) throw new Error("Missing diagnostics");
    await delay(10);
  }
  expect(lspManager.getDiagnostics(join(root, "main.py"))[0]?.message).toBe(
    "café",
  );
  expect(lspManager.getDiagnostics(join(root, "main.py.old"))).toHaveLength(0);
  expect(lspManager.getDiagnostics(join(root, "main.py.recent"))).toHaveLength(
    1,
  );
  expect(await readFile(join(root, "opens"), "utf8")).toBe("x");
  const pid = await pidIn("server");
  await lspManager.shutdown();
  expect(() => process.kill(pid, 0)).toThrow();
});
