import { createHash } from "node:crypto";
import { platform } from "node:os";
import { basename } from "node:path";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import type { SessionContextReason } from "@/reminders/state";
import type { RuntimeSessionSource } from "@/runtime-context";
import { detectShellContext, type ShellContext } from "@/utils/shell-context";
import { getVersion } from "@/version";
import { gatherGitContextSnapshot } from "./git-context";

export type SessionContextSource = RuntimeSessionSource;

export function getLocalTime(): string {
  const now = new Date();
  return now.toLocaleString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function getDeviceType(p: NodeJS.Platform = platform()): string {
  switch (p) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return p;
  }
}

async function getGitInfo(cwd?: string): Promise<{
  isGitRepo: boolean;
  branch?: string;
  recentCommits?: string;
  status?: string;
  gitUser?: string;
}> {
  const git = await gatherGitContextSnapshot({
    cwd,
    recentCommitLimit: 3,
    recentCommitFormat: "%h %s (%an)",
    statusLineLimit: 20,
  });

  if (!git.isGitRepo) {
    return { isGitRepo: false };
  }

  return {
    isGitRepo: true,
    branch: git.branch ?? "(unknown)",
    recentCommits: git.recentCommits ?? "(failed to get commits)",
    status: git.status || "(clean working tree)",
    gitUser: git.gitUser ?? "(not configured)",
  };
}

export interface BuildSessionContextOptions {
  cwd?: string;
  source?: SessionContextSource;
  reason?: SessionContextReason;
  shellContext?: ShellContext;
  platform?: NodeJS.Platform;
}

export function buildUnixShellLine(shellContext: ShellContext): string {
  const shellName =
    basename(shellContext.displayName) || shellContext.displayName;
  return `- **Shell**: ${shellName}\n`;
}

function getIntroText(
  source: SessionContextSource,
  reason: SessionContextReason,
): string {
  if (reason === "cwd_changed") {
    return "The working directory for this conversation has changed. Updated environment context follows.";
  }
  if (reason === "post_compaction") {
    return "Conversation history was compacted. Refreshed environment context follows.";
  }
  switch (source) {
    case "listen":
      return "This conversation is now connected to a Letta Code execution environment.";
    case "headless":
      return "The user has just initiated a new connection via the Letta Code headless client.";
    default:
      return "The user has just initiated a new connection via the [Letta Code CLI client](https://docs.letta.com/letta-code/index.md).";
  }
}

export function buildWindowsShellNotes(shellContext?: ShellContext): string {
  const detected = shellContext?.family;
  const displayName = shellContext?.displayName ?? "Windows shell";
  const shellLine = (() => {
    switch (detected) {
      case "powershell":
        return `- Detected shell: ${displayName}. Prefer PowerShell-safe commands, like \`$env:NAME="value"\`, and avoid Unix-only pipeline assumptions.`;
      case "cmd":
        return `- Detected shell: ${displayName}. Prefer cmd-safe commands, like \`set NAME=value\`, and avoid PowerShell-only syntax.`;
      case "bash":
        return `- Detected shell: ${displayName}. Use Unix shell syntax.`;
      default:
        return "- The Bash tool uses PowerShell or cmd.exe on Windows";
    }
  })();

  return `
## Windows Shell Notes
${shellLine}
- HEREDOC syntax (e.g., \`$(cat <<'EOF'...EOF)\`) does NOT work on Windows
- For multiline strings (git commits, PR bodies), use simple quoted strings instead
- Windows PowerShell 5.1: Do NOT redirect native stderr (\`2>&1\`, \`2>$null\`) in Bash tool commands; that turns benign stderr (e.g. git's LF/CRLF warnings) into exit code 1. Leave native stderr unredirected; the Bash tool already captures stderr separately.
`;
}

export async function buildSessionContext(
  options?: BuildSessionContextOptions,
): Promise<{ text: string; key: string } | null> {
  try {
    const cwd = options?.cwd ?? process.cwd();
    const source = options?.source ?? "interactive-cli";
    const reason = options?.reason ?? "initial_attach";
    const currentPlatform = options?.platform ?? platform();

    let version = "unknown";
    try {
      version = getVersion();
    } catch {}

    let deviceType = "unknown";
    try {
      deviceType = getDeviceType(currentPlatform);
    } catch {}

    let localTime = "unknown";
    try {
      localTime = getLocalTime();
    } catch {}

    let unixShellLine = "";
    if (currentPlatform !== "win32") {
      try {
        unixShellLine = buildUnixShellLine(
          options?.shellContext ??
            detectShellContext(process.env, currentPlatform),
        );
      } catch {}
    }

    const gitInfo = await getGitInfo(cwd);

    const header = `${SYSTEM_REMINDER_OPEN}
This is an automated message providing context about the user's environment.
${getIntroText(source, reason)}

## Device Information
- **Local time**: ${localTime}
`;
    let deviceInfo = `- **Device type**: ${deviceType}
${unixShellLine}- **Letta Code version**: ${version}
- **Current working directory**: ${cwd}
`;

    if (gitInfo.isGitRepo) {
      deviceInfo += `- **Git repository**: Yes (branch: ${gitInfo.branch})
- **Git user**: ${gitInfo.gitUser}

### Recent Commits
\`\`\`
${gitInfo.recentCommits}
\`\`\`

### Git Status
\`\`\`
${gitInfo.status}
\`\`\`
`;
    } else {
      deviceInfo += `- **Git repository**: No
`;
    }

    if (currentPlatform === "win32") {
      deviceInfo += buildWindowsShellNotes(options?.shellContext);
    }

    return {
      text: header + deviceInfo + SYSTEM_REMINDER_CLOSE,
      key: createHash("sha256").update(deviceInfo).digest("hex"),
    };
  } catch {
    return null;
  }
}
