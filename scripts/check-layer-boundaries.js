#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { glob } from "glob";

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

let violations = 0;

for (const rule of RULES) {
  const files = await glob(`src/${rule.layer}/**/*.{ts,tsx}`, {
    cwd: rootDir,
    ignore: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts"],
  });

  const pattern = buildPattern(rule.forbidden);

  for (const file of files.sort()) {
    const content = readFileSync(join(rootDir, file), "utf-8");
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

// Direct imports: stricter than the transitive walk below, since even
// type-only `from` imports of forbidden modules are rejected here. The Set
// keeps each specifier to a single report per file.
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
  // A tui/ file's own imports were already reported by the direct pass.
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

if (violations > 0) {
  console.error(
    `Found ${violations} boundary violation${violations === 1 ? "" : "s"}.`,
  );
  console.error(
    "Fix by moving the helper to a shared layer (utils/, types/) or inverting the dependency.\n",
  );
  process.exit(1);
} else {
  console.log("✅ No layer boundary violations found.");
}
