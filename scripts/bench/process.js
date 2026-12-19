import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism, release } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { trackChild } from "./child-process.js";
import { journalEvidence, terminalNamespace } from "./journal-evidence.js";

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
  journal,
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
    LETTA_LISTENER_STATE_JOURNAL: journal ? "1" : "0",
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
  const ownGroup =
    process.platform !== "win32" &&
    process.env.LETTA_BENCH_INHERIT_PROCESS_GROUP !== "1";
  const child = spawn(args[0], args.slice(1), {
    cwd,
    env,
    detached: ownGroup,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lifetime = trackChild(child, { ownGroup });
  let log = "";
  let pid, port, lastLoopSample;
  const probeLines = createInterface({ input: child.stdout });
  probeLines.on("line", (line) => {
    if (line.startsWith("BENCH_LOOP ")) {
      try {
        const sample = JSON.parse(line.slice("BENCH_LOOP ".length));
        if (sample.pid === pid && sample.samples > 0) lastLoopSample = sample;
      } catch {}
    }
  });
  child.on("error", (error) => {
    log += error.message;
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
    if (lifetime.exited) throw Error(`Listener exited: ${log}`);
  }
  function stop(signal) {
    return lifetime.stop(signal, pid);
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
    get lastLoopSample() {
      return lastLoopSample;
    },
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

export async function readPendingTerminals(
  root,
  baseUrl,
  journal = false,
  scope,
) {
  if (journal)
    return [
      ...(await journalEvidence(root, baseUrl, "terminals", scope)).values(),
    ];
  const dir = join(
    root,
    "config",
    "listener-terminal-state",
    terminalNamespace(baseUrl, scope),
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
