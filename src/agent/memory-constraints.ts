import {
  DEFAULT_MEMORY_CONSTRAINTS_CONFIG,
  MEMORY_CONSTRAINTS_CONFIG_PATH,
  parseMemoryConstraintsConfig,
  validateMemoryTreeConstraints,
} from "@/memory-constraints";

export { MEMORY_CONSTRAINTS_CONFIG_PATH } from "@/memory-constraints";
export const MEMORY_CONSTRAINTS_VALIDATOR_NAME = "letta-memory-constraints.cjs";
export const MEMORY_CONSTRAINTS_UPDATE_ENV = "LETTA_MEMORY_CONSTRAINTS_UPDATE";

export const MEMORY_CONSTRAINTS_VALIDATOR_SCRIPT = String.raw`"use strict";

const { execFile, spawn } = require("node:child_process");
const { constants } = require("node:fs");
const { open } = require("node:fs/promises");
const exec = require("node:util").promisify(execFile);
const { resolve } = require("node:path");

const CONFIG_PATH = ${JSON.stringify(MEMORY_CONSTRAINTS_CONFIG_PATH)};
const parseMemoryConstraintsConfig = ${parseMemoryConstraintsConfig.toString()};
const validateMemoryTreeConstraints = ${validateMemoryTreeConstraints.toString()};
const DEFAULT_CONFIG = ${JSON.stringify(DEFAULT_MEMORY_CONSTRAINTS_CONFIG)};
const CONFIG_UPDATE_ENV = ${JSON.stringify(MEMORY_CONSTRAINTS_UPDATE_ENV)};
const LAYOUT_POLICY_FILE = "letta-memory-layout-policy";
const AUDIT_MODE = process.argv.includes("--audit");
let activeLayoutPolicy = "legacy-only";

async function runGit(args, encoding = "utf8") {
  const { stdout } = await exec("git", args, { encoding, windowsHide: true });
  return stdout;
}

async function gitSucceeds(args) {
  try {
    await runGit(args);
    return true;
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return false;
  }
}

function parseConfig(content, errors) {
  try {
    return parseMemoryConstraintsConfig(content);
  } catch (error) {
    errors.push(...error.message.split("\n"));
    return null;
  }
}

async function readLayoutPolicy() {
  const layoutArgument = process.argv.indexOf("--layout");
  if (layoutArgument >= 0) {
    const policy = process.argv[layoutArgument + 1];
    if (["legacy-only", "root-marker", "shared-memory"].includes(policy)) {
      return policy;
    }
  }
  const commonDir = (await runGit(["rev-parse", "--git-common-dir"])).trim();
  let file;
  try {
    file = await open(resolve(commonDir, LAYOUT_POLICY_FILE), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (file) {
    try {
      const buffer = Buffer.alloc(256);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === buffer.length) throw new Error("Invalid memory layout policy");
      const policy = buffer.toString("utf8", 0, bytesRead).trim();
      if (!AUDIT_MODE || policy === "legacy-only" || policy === "shared-memory") return policy;
      if (policy === "root-marker") {
        return (await runGit(["rev-list", "-n", "1", "HEAD", "--", "MEMORY.md"])).trim()
          ? "root-marker" : "legacy-only";
      }
    } finally {
      await file.close();
    }
  }
  return AUDIT_MODE && await gitSucceeds(["cat-file", "-e", "HEAD:MEMORY.md"]) ? "root-marker" : "legacy-only";
}

let scopedToChanges = false;

function warn(warnings) {
  if (warnings.length === 0) return;
  console.error("Memory validation warnings (existing problems this commit does not change):");
  for (const warning of warnings) console.error("  " + warning);
  console.error("A later commit that changes these files must also fix these problems.");
  console.error("");
}

function report(errors) {
  if (errors.length === 0) return;
  if (AUDIT_MODE) {
    console.error("Memory constraints failed:");
  } else {
    console.error("Memory validation blocked this commit.");
    console.error("No files were committed. Your staged changes are still present.");
    console.error(
      scopedToChanges
        ? "These problems are in files this commit adds, changes or removes."
        : "Validation checks the complete repository, so these problems may predate your staged changes.",
    );
    console.error("");
    console.error("Fix these problems:");
  }
  for (const error of errors) console.error("  " + error);
  if (!AUDIT_MODE) {
    console.error("");
    if (activeLayoutPolicy === "root-marker") {
      console.error(
        "Move non-core detail out of root Markdown and behind MEMORY.md indexes.",
      );
    }
    console.error("Split files above their per-file limit, then retry the commit.");
    if (errors.some((error) => error.includes("read-only"))) {
      console.error("Restore protected files to HEAD; ask the user to change readOnlyFiles if an edit is needed.");
    }
    console.error(
      "Limits come from .memfs.config.json, or the Letta Code defaults when it is absent.",
    );
    console.error(
      "Do not raise or disable these limits unless the user explicitly approves it.",
    );
  }
  process.exit(1);
}

async function main() {
  const errors = [];
  const layoutPolicy = await readLayoutPolicy();
  activeLayoutPolicy = layoutPolicy;
  const configChanged = !(await gitSucceeds([
    "diff",
    "--cached",
    "--quiet",
    "--",
    CONFIG_PATH,
  ]));
  const acceptedRevision = await gitSucceeds(["rev-parse", "--verify", "HEAD"])
    ? (await runGit(["rev-parse", "HEAD"])).trim()
    : null;
  if (configChanged && process.env[CONFIG_UPDATE_ENV] !== "1") {
    errors.push(
      CONFIG_PATH + " is protected and requires human approval to change",
    );
  }

  const hasConfig = await gitSucceeds(["cat-file", "-e", ":" + CONFIG_PATH]);
  const hasV2Root =
    layoutPolicy === "root-marker" &&
    (AUDIT_MODE ||
      await gitSucceeds(["cat-file", "-e", ":MEMORY.md"]) ||
      await gitSucceeds(["cat-file", "-e", "HEAD:MEMORY.md"]));
  if (!hasConfig && !hasV2Root) {
    report(errors);
    return;
  }

  let config = DEFAULT_CONFIG;
  if (hasConfig) {
    const mode = (await runGit(["ls-files", "--stage", "--", CONFIG_PATH])).split(" ", 1)[0];
    if (!mode.startsWith("100")) {
      errors.push(CONFIG_PATH + ": constraint config must be a regular file");
      report(errors);
    }

    const parsedConfig = parseConfig(await runGit(["show", ":" + CONFIG_PATH]), errors);
    if (!parsedConfig || errors.length > 0) report(errors);
    config =
      layoutPolicy === "root-marker"
        ? { ...DEFAULT_CONFIG, ...parsedConfig }
        : parsedConfig;
  }

  // Block only problems this commit introduces, matching server-side push
  // validation. Pre-existing problems elsewhere are reported as warnings.
  // Audits, first commits and approved policy changes check the whole tree.
  const changedPaths = !AUDIT_MODE && acceptedRevision && !configChanged
    ? (await runGit(["diff", "--cached", "--name-only", "--no-renames", "-z", acceptedRevision, "--"])).split("\0").filter(Boolean)
    : undefined;
  scopedToChanges = changedPaths !== undefined;
  const warnings = [];
  errors.push(...await validateMemoryTreeConstraints({
    async countCharacters(path) {
      return new Promise((resolveCount, reject) => {
        const child = spawn("git", ["show", ":0:" + path], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let characters = 0;
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { for (const character of chunk) characters++; });
        child.stderr.on("data", (chunk) => { if (stderr.length < 65536) stderr += chunk; });
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolveCount(characters) : reject(new Error(stderr || "git show failed for " + path)));
      });
    },
    async listFiles() {
      return (await runGit(["ls-files", "--stage", "-z"])).split("\0").filter(Boolean).map((entry) => {
        const separator = entry.indexOf("\t");
        return { path: entry.slice(separator + 1), mode: entry.split(" ", 1)[0] };
      });
    },
    async readFile(path) {
      return runGit(["show", ":0:" + path], "buffer");
    },
  }, {
    config,
    layout: layoutPolicy,
    requireRootMarker: AUDIT_MODE || await gitSucceeds(["cat-file", "-e", "HEAD:MEMORY.md"]),
    changedPaths,
    warnings,
    acceptedTree: {
      async listFiles() {
        if (!acceptedRevision) return [];
        return (await runGit(["ls-tree", "-r", "-z", acceptedRevision])).split("\0").filter(Boolean).map((entry) => {
          const separator = entry.indexOf("\t");
          return { path: entry.slice(separator + 1), mode: entry.split(" ", 1)[0] };
        });
      },
      async readFile(path) {
        if (!acceptedRevision || !(await gitSucceeds(["cat-file", "-e", acceptedRevision + ":" + path]))) return null;
        return runGit(["show", acceptedRevision + ":" + path], "buffer");
      },
    },
  }));

  warn(warnings);
  report(errors);
}

main().catch((error) => {
  console.error("Memory constraints failed:");
  console.error("  " + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
`;
