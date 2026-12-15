# Filesystem Sandbox

OS-level filesystem sandboxing on Linux and macOS is best-effort containment
that keeps accidental or confused agents from reading or modifying another
agent's memory or writing outside their intended scope. It is not a security
boundary against prompt injection or adversarial agents; see `SECURITY.md`.

## Layer Boundary

`src/sandbox/` is a pure leaf layer. It compiles `SandboxSpec` into OS-specific
sandbox argv/profiles and must import only `node:*` and `@/utils/` — never
domain layers (`permissions/`, `agent/`, `tools/`, `cli/`, `websocket/`).
Domain policies and named profiles live in `src/permissions/memory-perimeter.ts`
and `src/permissions/sandbox-profiles.ts`.

## Named Profiles

Every caller compiles down to one `SandboxSpec` IR (`src/sandbox/spec.ts`) via
`src/permissions/sandbox-profiles.ts`:

- **`memory-write`** — Whole-process (`defaultWrite: "deny"`, PID/session
  isolated). Default ON for `reflection`, `init`, and `memory` subagents;
  opt-in via `--sandbox memory-write` and `@letta-ai/letta-code/memory-confinement`.
  Writable only on the carved memory scope and per-run scratchpad (plus local
  backend storage minus `memfs/` in local mode); `~/.letta` stays read-only.
- **`read-only`** — Whole-process (`defaultWrite: "deny"`, PID/session
  isolated). No writes to memory, workspace, or `~/.letta`. Default ON for
  `recall`; opt-in via `--sandbox read-only` and `createSandboxLauncher`.
- **`cross-agent`** — Whole-process (`defaultWrite: "allow"`, `fail-closed`),
  opt-in via `letta -p --sandbox cross-agent` and `createSandboxLauncher`.
  Workspace/home writable, self/parent agent dir writable, sibling agent memory
  and transcripts denied.
- **`workspace`** — Per-command (`defaultWrite: "deny"`, `fail-closed`,
  `isolatePid: false`, `baseWritableRoots: []`) for app-server `runtime_start`
  with `workspace_sandbox`. Composes `isolationRoot` with cross-agent denied
  trees (`agents`, `memfs`, `transcripts`).
- **`process-only`** — Per-command (`defaultWrite: "allow"`, `best-effort`,
  `isolatePid: true`, `newSession: false`, `dieWithParent: false`, no
  filesystem rules) for headless shell tool spawns (`Bash`, `exec_command`,
  `Monitor`). Prevents shell commands from seeing or signaling the parent CLI
  process while preserving foreground `SIGTERM` cleanup, `run_in_background`
  survival, host `/dev`, and leaving `LETTA_SANDBOX` unchanged.

## Enforcement Surfaces

1. **Whole-process spawns:** `reflection`, `init`, `memory`, `recall`,
   opt-in `letta -p --sandbox <profile>`, and programmatic launchers.
2. **Per-command runtime sandboxes:** `workspace` wraps `Bash`, `exec_command`,
   `Monitor`, and `rg` (`Glob`/`Grep`). `process-only` wraps headless `Bash`,
   `exec_command`, and `Monitor` (best-effort; skipped for `rg`).
3. **In-process file guards:** `workspace-sandbox.ts` and legacy
   `cross-agent-guard.ts` guard in-process file tools (interactive TUI shells
   are not OS-sandboxed).

## Backends

- **Seatbelt (macOS):** `detectSandboxBackend()` probes
  `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`. Emits
  `(allow file-read-metadata (literal ...))` only for denied roots and
  intermediate ancestors of carved paths so `cwd` inside carved memory dirs
  works while `stat`/`lstat` on sibling files inside denied subtrees stays
  blocked. Emits `signal`/`process-info*` same-sandbox restrictions only when
  `process.isolatePid === true`.
- **bwrap (Linux):** `detectSandboxBackend()` probes
  `bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc /bin/true`.
  Emits `--unshare-user`, `--unshare-pid` (when `isolatePid`), `--new-session`
  only when `isolatePid && newSession`, `--die-with-parent` (unless
  `dieWithParent === false`), `--dev-bind / /` for pure `process-only` specs
  (otherwise `--ro-bind`/`--bind` + `--dev /dev`), `--proc /proc`, skips
  nonexistent `deniedRoots`, pre-creates `ensureWritableRoots` on the host
  before wrapping, and remounts masked tmpfs overlays read-only (`--remount-ro`)
  after carves.
- **Windows (`win32`):** Out of scope; `detectSandboxBackend()` returns
  `backend: null` cleanly, and `wrapLauncher()` enforces `fail-closed` (throw)
  vs. `best-effort` (warn once and return `null`).

## Cross-Backend Perimeter

Defined once in `src/permissions/memory-perimeter.ts`:
- `<configDir>/agents` and `~/.letta/agents`
- `<localBackendDir>/memfs` and `<configDir>/lc-local-backend/memfs`
- `<configDir>/transcripts`, `~/.letta/transcripts`, and `LETTA_TRANSCRIPT_ROOT`

Own/parent agent transcript roots (`<transcriptRoot>/<sanitizedAgentId>`) and
explicit `TRANSCRIPT_PATH` are carved read-only; default per-run scratchpads
live under `<configDir>/tmp/sandbox/<runId>`.

## Environment Variables

- `LETTA_FS_SANDBOX=0|false` — disables default-on subagent sandboxing only
  (never disables explicit `--sandbox`, `workspace`, or programmatic launchers)
- `LETTA_FS_SANDBOX=strict` — upgrades default-on subagents from `best-effort`
  to `fail-closed`
- `LETTA_SHELL_PID_ISOLATION=0|false` — disables default-on headless per-command
  PID/signal isolation (`process-only`)
- `LETTA_SANDBOX=<backend>` — sentinel exported into sandboxed children
- `LETTA_SANDBOX_SCRATCH_DIR` — per-run writable scratch dir for confined writers
- `LETTA_SANDBOX_READONLY_CONFIG=1` — signals confined children to skip config
  disk writes under read-only `~/.letta`

Use existing isolation checks to exercise the effective filesystem decision on
the affected backend. Avoid tests that only inspect launcher arguments.
