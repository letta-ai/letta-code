#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { glob } from "glob";
import ts from "typescript";

const rootDir = process.cwd();
const srcDir = join(rootDir, "src");

const RULES = [
  {
    layer: "tools",
    forbidden: ["cli"],
    description:
      "tools/ run in headless and agent contexts — they must not import from cli/",
  },
  {
    layer: "backend",
    forbidden: ["cli", "websocket"],
    description:
      "backend/ is a low-level abstraction — it must not import from cli/ or websocket/",
  },
  {
    layer: "providers",
    forbidden: ["agent", "cli"],
    description:
      "providers/ are pure LLM adapters — they must not import from agent/ or cli/",
  },
  {
    layer: "websocket/listener",
    forbidden: ["backend/api/client", "backend/api/conversations"],
    description:
      "websocket/listener/ uses the getBackend() abstraction — it must not import the raw API client or conversations module directly",
  },
  {
    layer: "cli/app",
    forbidden: ["backend/api/conversations"],
    description:
      "cli/app/ uses the getBackend() abstraction for conversation operations — it must not import the raw conversations module directly",
  },
  {
    layer: "telemetry",
    forbidden: ["cli", "agent", "websocket", "tools"],
    description:
      "telemetry/ is a leaf observer — it must not import from cli/, agent/, websocket/, or tools/ (only backend/api/ for submitting data is permitted)",
  },
  {
    layer: "sandbox",
    forbidden: [
      "cli",
      "agent",
      "tools",
      "websocket",
      "backend",
      "providers",
      "permissions",
      "channels",
      "cron",
      "telemetry",
    ],
    description:
      "sandbox/ is a pure leaf — it generates sandbox argv/profiles from plain paths. It must not import from any domain layer; callers resolve paths and pass them in",
  },
];

function buildPattern(forbidden) {
  return new RegExp(`from\\s+["'\`]@/(${forbidden.join("|")})/`, "g");
}

const listenerWeakMaps = new Set([
  "background-process-snapshot.ts:snapshots",
  "connection-owners.ts:byListener",
  "connection-state-sync.ts:gitRefreshQueues",
  "connection.ts:resumeStateByRuntime",
  "external-tools.ts:registeredToolsByRuntime",
  "external-tools.ts:lastSubmittingConnectionByRuntime",
  "external-tools.ts:connectionIdByRegistrationKey",
  "failed-teleport-cleanup.ts:cleanupStates",
  "inbound-frame.ts:frames",
  "input-frame-router.ts:admissions",
  "outbound-delivery.ts:sentByGeneration",
  "outbound-order.ts:scopes",
  "queue-update-outbound.ts:pendingQueueEmitsByRuntime",
  "queued-input-handoff.ts:admitting",
  "recorded-run-resolution.ts:missingRuns",
  "recover-recorded-turn.ts:recovering",
  "recover-recorded-turn.ts:retryTimers",
  "recovered-approval-retry.ts:retryStates",
  "recovery-ownership.ts:retryCounts",
  "runtime.ts:authorityEpochByRuntime",
  "runtime.ts:watcherIdleStopsByListener",
  "runtime.ts:sidebandScopesByListener",
  "scoped-recovery.ts:schedules",
  "single-flight.ts:pending",
  "startup-recovery.ts:discovery",
  "state/input-journal-runtime.ts:unbind",
  "state/input-journal-runtime.ts:opening",
  "state/input-output.ts:admissions",
  "state/journal-executors.ts:executors",
  "state/journal-turn-values.ts:staged",
  "state/journal-turn-values.ts:links",
  "subagent-state-cache.ts:projections",
  "subagent-state-cache.ts:audiences",
  "terminal-promotion-retry.ts:retries",
  "terminal-promotion-retry.ts:expirations",
  "turn-finished-replay.ts:replayInFlight",
  "wire-json.ts:decoded",
]);

function checkListenerWeakMaps(file, content) {
  if (!content.includes("WeakMap")) return;
  const source = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  function visit(node) {
    if (
      ts.isNewExpression(node) &&
      /(?:^|\.)WeakMap$/.test(node.expression.getText(source)) &&
      (!node.typeArguments?.length ||
        /runtime|\b(?:object|any)\b/i.test(
          node.typeArguments[0].getText(source),
        ))
    ) {
      const name = node.parent.name?.getText(source);
      const key = `${file.slice("src/websocket/listener/".length)}:${name}`;
      if (!listenerWeakMaps.delete(key)) {
        const { line } = source.getLineAndCharacterOfPosition(
          node.getStart(source),
        );
        console.error(
          `${file}:${line + 1} New runtime-keyed or untyped listener WeakMap. Keep turn state in TurnLifecycle and other state on its owning runtime.`,
        );
        violations++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

let violations = 0;

for (const rule of RULES) {
  const files = await glob(`src/${rule.layer}/**/*.{ts,tsx}`, {
    cwd: rootDir,
    ignore: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts"],
  });

  const pattern = buildPattern(rule.forbidden);

  for (const file of files.sort()) {
    const content = readFileSync(join(rootDir, file), "utf-8");
    if (rule.layer === "websocket/listener")
      checkListenerWeakMaps(file, content);
    const lines = content.split("\n");

    lines.forEach((line, i) => {
      pattern.lastIndex = 0;
      if (pattern.test(line)) {
        if (violations === 0) {
          console.error("\n❌ Layer boundary violations found:\n");
        }
        console.error(`  ${file}:${i + 1}`);
        console.error(`    ${line.trim()}`);
        console.error(`    ↳ ${rule.description}\n`);
        violations++;
      }
    });
  }
}

const TUI_FORBIDDEN_PACKAGES = ["ink", "react"];
const TUI_FORBIDDEN_PREFIXES = ["src/cli/components/", "src/cli/hooks/"];
const IMPORT_PATTERN =
  /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function runtimeImports(file) {
  const content = readFileSync(join(rootDir, file), "utf-8");
  const specifiers = [];
  for (const match of content.matchAll(IMPORT_PATTERN)) {
    const typeOnly =
      match[2] !== undefined ||
      /^\{(\s*type\s+[^,}]+,?)+\s*\}$/.test((match[3] ?? "").trim());
    const specifier = match[4] ?? match[5] ?? match[6];
    if (specifier && !typeOnly) specifiers.push(specifier);
  }
  return specifiers;
}

function resolveSource(fromFile, specifier) {
  let base;
  if (specifier.startsWith("@/")) base = join(srcDir, specifier.slice(2));
  else if (specifier.startsWith("."))
    base = join(rootDir, dirname(fromFile), specifier);
  else return null;
  const stripped = base.replace(/\.(js|ts|tsx)$/, "");
  for (const candidate of [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    join(stripped, "index.ts"),
    join(stripped, "index.tsx"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile())
      return relative(rootDir, candidate).split("\\").join("/");
  }
  return null;
}

function packageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function reportTui(file, detail) {
  if (violations === 0)
    console.error("\n❌ Layer boundary violations found:\n");
  console.error(`  ${file}`);
  console.error(`    ${detail}`);
  console.error(
    "    ↳ tui/ is the pi-tui frontend — it must not reach ink, react, cli/components/, cli/hooks/, or any .tsx module, directly or transitively\n",
  );
  violations++;
}

const tuiFiles = (
  await glob("src/tui/**/*.ts", {
    cwd: rootDir,
    ignore: ["**/*.test.ts", "**/*.spec.ts"],
  })
).sort();

for (const file of tuiFiles) {
  const specifiers = new Set([
    ...runtimeImports(file),
    ...[
      ...readFileSync(join(rootDir, file), "utf-8").matchAll(
        /from\s+["']([^"']+)["']/g,
      ),
    ].map((match) => match[1]),
  ]);
  for (const specifier of specifiers) {
    const resolved = resolveSource(file, specifier);
    if (
      TUI_FORBIDDEN_PACKAGES.includes(packageName(specifier)) ||
      (resolved &&
        (resolved.endsWith(".tsx") ||
          TUI_FORBIDDEN_PREFIXES.some((prefix) => resolved.startsWith(prefix))))
    )
      reportTui(file, `imports ${specifier}`);
  }
}

const tuiTrail = new Map(tuiFiles.map((file) => [file, [file]]));
const tuiQueue = [...tuiFiles];
while (tuiQueue.length > 0) {
  const file = tuiQueue.shift();
  const trail = tuiTrail.get(file);
  const direct = trail.length === 1;
  for (const specifier of runtimeImports(file)) {
    if (TUI_FORBIDDEN_PACKAGES.includes(packageName(specifier))) {
      if (direct) continue;
      reportTui(trail[0], `reaches ${specifier} via ${trail.join(" → ")}`);
      continue;
    }
    const resolved = resolveSource(file, specifier);
    if (!resolved || tuiTrail.has(resolved)) continue;
    if (resolved.endsWith(".tsx")) {
      if (direct) continue;
      reportTui(trail[0], `reaches ${resolved} via ${trail.join(" → ")}`);
      continue;
    }
    if (!/\.ts$/.test(resolved)) continue;
    tuiTrail.set(resolved, [...trail, resolved]);
    tuiQueue.push(resolved);
  }
}

for (const key of listenerWeakMaps) {
  console.error(`Remove obsolete listener WeakMap allowance for ${key}`);
  violations++;
}

if (violations > 0) {
  console.error(
    `Found ${violations} boundary violation${violations === 1 ? "" : "s"}.`,
  );
  console.error(
    "For import violations, move the helper to a shared layer or invert the dependency.\n",
  );
  process.exit(1);
} else {
  console.log("✅ No layer boundary violations found.");
}
