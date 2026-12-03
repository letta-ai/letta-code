import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism, release } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const probePath = fileURLToPath(new URL("./loop-probe.js", import.meta.url));

export async function waitFor(predicate, label, timeoutMs, guard = () => {}) {
  const until = performance.now() + timeoutMs;
  do {
    guard();
    if (await predicate()) return;
    await sleep(15);
  } while (performance.now() < until);
  throw Error(`Timed out waiting for ${label}`);
}

export function canTrace() {
  return (
    process.platform === "linux" &&
    spawnSync("strace", ["-V"], { stdio: "ignore" }).status === 0
  );
}

export async function startProcess({
  runtime,
  entry,
  seed,
  root,
  baseUrl,
  floor,
  trace,
  generation,
  signal,
}) {
  const cwd = join(root, "cwd");
  await mkdir(cwd, { recursive: true });
  if (!floor)
    await writeFile(join(cwd, "bench-fixture.txt"), "benchmark marker\n");
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    SHELL: process.env.SHELL,
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LETTA_CONFIG_DIR: join(root, "config"),
    LETTA_SCRATCHPAD: join(root, "background"),
    LETTA_BASE_URL: baseUrl,
    LETTA_API_KEY: "local-benchmark-api-token",
    LETTA_CODE_TELEM: "0",
    LETTA_TELEMETRY_DISABLED: "1",
    DISABLE_AUTOUPDATER: "1",
    IGNORE_SELF_HOSTED_LISTENER_ERROR: "1",
    NO_COLOR: "1",
    LETTA_DEBUG: "0",
  };
  const args =
    runtime === "node"
      ? ["node", "--import", probePath]
      : [
          "bun",
          "--preload",
          probePath,
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
        ];
  if (floor) args.push("-e", "setInterval(() => {}, 60000)");
  else args.push(entry, "remote", "--computer-name", `bench-${seed}`);
  const prefix = join(root, `trace-${generation}`);
  if (trace)
    args.unshift(
      "strace",
      "-ff",
      "-ttt",
      "-e",
      "trace=fsync,fdatasync,clone,clone3,fork,vfork",
      "-o",
      prefix,
    );
  const child = spawn(args[0], args.slice(1), {
    cwd,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exited = false;
  let log = "";
  let pid, port;
  const done = new Promise((resolve) => {
    child.on("error", (error) => {
      log += error.message;
    });
    child.on("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  const capture = (data) => {
    log = (log + data).slice(-12000);
    if (!pid) {
      const match = /BENCH_PROBE (\d+) (\d+)\r?\n/.exec(log);
      if (match) {
        pid = Number(match[1]);
        port = match[2];
      }
    }
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  function check() {
    signal?.throwIfAborted();
    if (exited) throw Error(`Listener exited: ${log}`);
  }
  async function stop(signal = "SIGTERM") {
    if (!exited && child.pid) {
      try {
        if (pid) process.kill(pid, signal);
        else child.kill(signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await Promise.race([done, sleep(1500, undefined, { ref: false })]);
      if (!exited) {
        try {
          process.kill(
            process.platform === "win32" ? child.pid : -child.pid,
            "SIGKILL",
          );
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
    return done;
  }
  try {
    await waitFor(() => pid, "listener probe", 20_000, check);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    pid,
    prefix,
    check,
    stop,
    get log() {
      return log;
    },
    async probe(path, timeoutMs = 10_000) {
      const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      return response.json();
    },
  };
}

export async function readDurableScopes(root, baseUrl, scopes, firstKeys) {
  const namespace = createHash("sha256")
    .update(baseUrl)
    .digest("hex")
    .slice(0, 24);
  const directory = join(root, "config", "listener-state", namespace);
  const names = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (names.length < scopes.length) return [];
  const found = [];
  for (const scope of scopes) {
    const file = `${scope.agent_id}_${scope.conversation_id}.json`;
    if (!names.includes(file)) continue;
    const record = JSON.parse(await readFile(join(directory, file), "utf8"));
    const key = firstKeys.get(scope.conversation_id);
    if (
      record.agentId === scope.agent_id &&
      record.conversationId === scope.conversation_id &&
      record.runId === `run-${key}` &&
      record.durableInputIdentities?.some((identity) => identity.id === key)
    ) {
      found.push({ file, key, runId: record.runId });
    }
  }
  return found;
}

export async function readTrace(root, prefix, pid, startMs, endMs) {
  const threads = new Set([pid]);
  const clones = [];
  const byTid = {};
  const files = await readdir(root);
  if (!files.some((name) => join(root, name) === `${prefix}.${pid}`))
    throw Error(`Missing main TID trace for ${pid}`);
  for (const name of files) {
    const path = join(root, name);
    if (!path.startsWith(`${prefix}.`)) continue;
    const tid = Number(path.slice(prefix.length + 1));
    for (const line of (await readFile(path, "utf8")).split("\n")) {
      const clone = /clone3?\(.*CLONE_THREAD.*\)\s+= (\d+)/.exec(line);
      if (clone) clones.push([tid, Number(clone[1])]);
      const call = /^([\d.]+) (fsync|fdatasync)\(/.exec(line);
      if (!call || +call[1] * 1000 < startMs || +call[1] * 1000 > endMs)
        continue;
      byTid[tid] ??= { fsync: 0, fdatasync: 0 };
      byTid[tid][call[2]]++;
    }
  }
  for (let count = -1; count !== threads.size; ) {
    count = threads.size;
    for (const [parent, child] of clones)
      if (threads.has(parent)) threads.add(child);
  }
  const groups = Object.fromEntries(
    ["main", "workers", "children"].map((name) => [
      name,
      { fsync: 0, fdatasync: 0 },
    ]),
  );
  for (const [tid, totals] of Object.entries(byTid)) {
    const group =
      +tid === pid ? "main" : threads.has(+tid) ? "workers" : "children";
    for (const key of Object.keys(totals)) groups[group][key] += totals[key];
  }
  return { pid, byTid, groups };
}

export async function describeArm(entry, floor) {
  const runtime = {
    platform: process.platform,
    kernel: release(),
    cpus: availableParallelism(),
    driverVersion: process.version,
  };
  if (floor) return runtime;
  const revision = spawnSync(
    "git",
    ["-C", dirname(entry), "rev-parse", "HEAD"],
    { encoding: "utf8" },
  );
  return {
    ...runtime,
    checkout: revision.status === 0 ? revision.stdout.trim() : null,
    entrySha256: createHash("sha256")
      .update(await readFile(entry))
      .digest("hex"),
  };
}

export function fileSystem(root) {
  try {
    return execFileSync("findmnt", ["-no", "FSTYPE", "-T", root], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

export async function readPendingTerminals(root, baseUrl) {
  const dir = join(
    root,
    "config",
    "listener-terminal-state",
    Buffer.from(baseUrl).toString("base64url"),
  );
  const files = await readdir(dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const rows = [];
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    try {
      rows.push(
        ...JSON.parse(await readFile(join(dir, file), "utf8")).terminals,
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return rows;
}
