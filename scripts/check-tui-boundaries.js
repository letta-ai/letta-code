#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { glob } from "glob";

const TUI_FORBIDDEN_PACKAGES = ["ink", "react"];
const TUI_FORBIDDEN_PREFIXES = ["src/cli/components/", "src/cli/hooks/"];
const IMPORT_PATTERN =
  /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

export async function checkTuiBoundaries(rootDir) {
  const srcDir = join(rootDir, "src");
  let violations = 0;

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
            TUI_FORBIDDEN_PREFIXES.some((prefix) =>
              resolved.startsWith(prefix),
            )))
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

  return violations;
}

if (import.meta.main) {
  const violations = await checkTuiBoundaries(process.cwd());
  if (violations) {
    console.error(
      `Found ${violations} boundary violation${violations === 1 ? "" : "s"}.`,
    );
    process.exitCode = 1;
  } else {
    console.log("No layer boundary violations");
  }
}
