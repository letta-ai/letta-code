import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { validateMemoryFileFrontmatter } from "@/memory-frontmatter";
import { execBounded } from "@/utils/bounded-process";
import { debugLog } from "@/utils/debug";
import {
  MEMORY_CONSTRAINTS_CONFIG_PATH,
  MEMORY_CONSTRAINTS_VALIDATOR_NAME,
  MEMORY_CONSTRAINTS_VALIDATOR_SCRIPT,
} from "./memory-constraints";

const MEMORY_LAYOUT_POLICY = "letta-memory-layout-policy";
type MemoryLayoutPolicy = "legacy-only" | "root-marker" | "shared-memory";

export function buildPreCommitHookScript(
  options: {
    execPath?: string;
    electron?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const bashPath =
    platform === "win32"
      ? execPath
          .replaceAll("\\", "/")
          .replace(
            /^([A-Za-z]):\//,
            (_match, drive: string) => `/${drive.toLowerCase()}/`,
          )
      : execPath;
  const quotedPath = `'${bashPath.replaceAll("'", `'"'"'`)}'`;
  const electron = options.electron ?? Boolean(process.versions.electron);

  return `#!/usr/bin/env bash
# Validate frontmatter in staged memory .md files
# Installed by Letta Code CLI

errors=""
memory_files=()

run_memory_node() {
  ${electron ? "ELECTRON_RUN_AS_NODE=1 " : ""}${quotedPath} "$@"
}

repo_root=$(git rev-parse --show-toplevel) || exit $?
cd -- "$repo_root" || exit $?

memory_layout_policy_file="$(git rev-parse --git-common-dir 2>/dev/null)/${MEMORY_LAYOUT_POLICY}"
memory_layout_policy=$(cat "$memory_layout_policy_file" 2>/dev/null || true)

validate_memory_constraints() {
  if { [ "$memory_layout_policy" = "root-marker" ] && \
       { git cat-file -e ":MEMORY.md" 2>/dev/null || \
         git cat-file -e "HEAD:MEMORY.md" 2>/dev/null; }; } || \
     git cat-file -e ":${MEMORY_CONSTRAINTS_CONFIG_PATH}" 2>/dev/null || \
     git cat-file -e "HEAD:${MEMORY_CONSTRAINTS_CONFIG_PATH}" 2>/dev/null; then
    run_memory_node "$(git rev-parse --git-common-dir)/hooks/${MEMORY_CONSTRAINTS_VALIDATOR_NAME}" || exit $?
  fi
}

validate_memory_files() {
  [ "$1" = "legacy" ] && [ "\${#memory_files[@]}" -eq 0 ] && return
  local result
  result=$(run_memory_node - "$1" "$memory_layout_policy" "\${memory_files[@]}" <<'LETTA_MEMORY_FRONTMATTER'
const { execFileSync, spawnSync } = require("node:child_process");
const validateMemoryFileFrontmatter = ${validateMemoryFileFrontmatter.toString()};
const [format, policy, ...stagedPaths] = process.argv.slice(2);
const gitOptions = { encoding: "utf8", maxBuffer: Infinity, stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
let currentPath;
try {
  const entries = stagedPaths.map((path) => ({ path }));
  const indexed = new Set();
  if (format === "memfs-v2") {
    const snapshot = execFileSync("git", ["ls-files", "--stage", "--full-name", "-z", "--", "*.md"], gitOptions);
    for (const entry of snapshot.split("\\0")) {
      if (!entry) continue;
      const separator = entry.indexOf("\\t");
      const [mode, oid, stage] = entry.slice(0, separator).split(" ");
      const path = entry.slice(separator + 1);
      if (stage !== "0") throw new Error(path + ": unmerged index entry (stage " + stage + ")");
      if (mode === "160000") continue;
      entries.push({ path, oid });
      indexed.add(path);
    }
  }
  for (const { path, oid } of entries) {
    currentPath = path;
    if (format === "memfs-v2") {
      if (path.startsWith("skills/")) continue;
      if (policy === "root-marker") {
        let slash = path.lastIndexOf("/");
        let projected = true;
        while (slash >= 0) {
          if (!indexed.has(path.slice(0, slash) + "/MEMORY.md")) {
            projected = false;
            break;
          }
          slash = path.lastIndexOf("/", slash - 1);
        }
        if (!projected) continue;
      }
    }
    const content = execFileSync("git", format === "memfs-v2" ? ["cat-file", "blob", oid] : ["show", ":0:" + path], gitOptions);
    let previousContent = null;
    if (format === "legacy") {
      const previous = spawnSync("git", ["show", "HEAD:" + path], gitOptions);
      if (previous.error) throw previous.error;
      if (previous.status === 0) previousContent = previous.stdout;
    }
    const errors = validateMemoryFileFrontmatter({ path, content, previousContent, format });
    for (const error of errors) console.log("  " + error);
  }
} catch (error) {
  const detail = error?.stderr?.toString().trim() || error?.message || String(error);
  console.error("Memory validation could not read Git contents. No files were committed.");
  console.error("  " + (currentPath && !detail.includes(currentPath) ? currentPath + ": " : "") + detail);
  process.exitCode = 1;
}
LETTA_MEMORY_FRONTMATTER
  ) || exit $?
  if [ -n "$result" ]; then
    errors="$errors\\n$result"
  fi
}

use_v2_validation=false
case "$memory_layout_policy" in
  shared-memory) use_v2_validation=true ;;
  root-marker)
    if git cat-file -e ":MEMORY.md" 2>/dev/null || \
       git cat-file -e "HEAD:MEMORY.md" 2>/dev/null; then
      use_v2_validation=true
    fi
    ;;
esac

if [ "$use_v2_validation" = "true" ]; then
  while IFS= read -r -d '' file; do
    if [[ "$file" =~ ^skills/[^/]+\\.md$ ]]; then
      errors="$errors\\n  $file: invalid skill path (skills must be folders). Use skills/<name>/SKILL.md"
    fi
  done < <(git diff --cached --name-only -z --diff-filter=ACMR)

  validate_memory_files "memfs-v2"

  if [ -n "$errors" ]; then
    echo "Memory validation failed:"
    echo -e "$errors"
    exit 1
  fi
  validate_memory_constraints
  exit 0
fi

# Skills must always be directories: skills/<name>/SKILL.md
# Reject legacy flat skill files (both current and legacy repo layouts).
while IFS= read -r -d '' file; do
  if [[ "$file" =~ ^(memory/)?skills/[^/]+\\.md$ ]]; then
    errors="$errors\\n  $file: invalid skill path (skills must be folders). Use skills/<name>/SKILL.md"
  fi
done < <(git diff --cached --name-only -z --diff-filter=ACMR)

# Match .md files under system/ or reference/ (with optional memory/ prefix).
# Skip skill SKILL.md files — they use a different frontmatter format.
# NUL-delimited so paths containing spaces or quotes stay intact.
while IFS= read -r -d '' file; do
  if [[ "$file" =~ ^(memory/)?(system|reference)/.*\\.md$ ]]; then
    memory_files+=("$file")
  fi
done < <(git diff --cached --name-only -z --diff-filter=ACM)
validate_memory_files "legacy"

if [ -n "$errors" ]; then
  echo "Frontmatter validation failed:"
  echo -e "$errors"
  exit 1
fi
validate_memory_constraints
`;
}

export const PRE_COMMIT_HOOK_SCRIPT = buildPreCommitHookScript();

export async function installHookFile(
  path: string,
  content: string,
  executable = false,
  {
    platform = process.platform,
    accessFile = access,
    renameFile = rename,
    removeFile = rm,
    delay = (ms: number) => sleep(ms),
  } = {},
): Promise<void> {
  const expected = Buffer.from(content);

  async function matches(): Promise<boolean> {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size !== expected.length) return false;
      if (executable && platform !== "win32") {
        await accessFile(path, constants.X_OK);
      }
      return (await readFile(path)).equals(expected);
    } catch {
      return false;
    }
  }

  if (await matches()) return;

  function isWindowsLockError(error: unknown): boolean {
    return (
      platform === "win32" &&
      ["EPERM", "EBUSY", "EACCES"].includes(
        (error as NodeJS.ErrnoException)?.code ?? "",
      )
    );
  }

  async function retryWindowsFileOperation(operation: () => Promise<void>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (attempt >= 7 || !isWindowsLockError(error)) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  }

  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await writeFile(temporary, expected, { flag: "wx" });
    if (executable) await chmod(temporary, 0o755);
    try {
      await retryWindowsFileOperation(() => renameFile(temporary, path));
      renamed = true;
    } catch (error) {
      if (!isWindowsLockError(error) || !(await matches())) throw error;
    }
  } finally {
    if (!renamed) {
      await retryWindowsFileOperation(() =>
        removeFile(temporary, { force: true }),
      ).catch(() => {});
    }
  }
}

async function installPreCommitHookWithPolicy(
  dir: string,
  policy: MemoryLayoutPolicy,
): Promise<void> {
  const hooksDir = join(dir, ".git", "hooks");
  const hookPath = join(hooksDir, "pre-commit");

  await mkdir(hooksDir, { recursive: true });

  await installHookFile(
    join(hooksDir, MEMORY_CONSTRAINTS_VALIDATOR_NAME),
    MEMORY_CONSTRAINTS_VALIDATOR_SCRIPT,
  );
  await installHookFile(join(dir, ".git", MEMORY_LAYOUT_POLICY), `${policy}\n`);
  await installHookFile(hookPath, PRE_COMMIT_HOOK_SCRIPT, true);
  debugLog("memfs-git", "Installed pre-commit hook");
}

export function installPreCommitHook(
  dir: string,
  allowRootMemoryLayout = false,
): Promise<void> {
  return installPreCommitHookWithPolicy(
    dir,
    allowRootMemoryLayout ? "root-marker" : "legacy-only",
  );
}

export async function hasRootMemoryMarker(dir: string): Promise<boolean> {
  try {
    await access(join(dir, "MEMORY.md"));
    return true;
  } catch {}
  try {
    await execBounded("git", ["cat-file", "-e", "HEAD:MEMORY.md"], {
      cwd: dir,
      timeoutMs: 5_000,
    });
    return true;
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== "number") throw error;
    return false;
  }
}

export async function installLocalMemoryPreCommitHook(
  dir: string,
): Promise<void> {
  await installPreCommitHookWithPolicy(
    dir,
    (await hasRootMemoryMarker(dir)) ? "root-marker" : "legacy-only",
  );
}

export function installSharedMemoryPreCommitHook(dir: string): Promise<void> {
  return installPreCommitHookWithPolicy(dir, "shared-memory");
}

export const POST_COMMIT_HOOK_SCRIPT = `#!/usr/bin/env bash
# Letta Code: push memfs commits to the configured memory-repository remote.
# Installed by Letta Code CLI. Do not edit by hand — regenerated on startup.
url=$(git config --local --get letta.memoryRepository.url 2>/dev/null)
[ -z "$url" ] && exit 0
branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null) || exit 0
[ -z "$branch" ] && exit 0
# Reflection and other harness worktrees commit on temporary branches; only the
# main MemFS checkout should push to the optional memory repository remote.
[ "$branch" != "main" ] && exit 0
log="$(git rev-parse --git-dir)/memory-repository-push.log"
(
  {
    printf '\\n--- %s %s on %s ---\\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$(git rev-parse --short HEAD)" "$branch"
    GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never GIT_ASKPASS= SSH_ASKPASS= git push --quiet "$url" "$branch":"$branch" 2>&1
    echo "exit=$?"
  } >> "$log" 2>&1
) &
disown 2>/dev/null || true
exit 0
`;

export async function installPostCommitHook(dir: string): Promise<void> {
  const hooksDir = join(dir, ".git", "hooks");
  const hookPath = join(hooksDir, "post-commit");

  await mkdir(hooksDir, { recursive: true });

  await installHookFile(hookPath, POST_COMMIT_HOOK_SCRIPT, true);
  debugLog("memfs-git", "Installed post-commit memory-repository hook");
}

export async function installMemoryGitHooks(dir: string): Promise<void> {
  await installPreCommitHook(dir, true);
  await installPostCommitHook(dir);
}
