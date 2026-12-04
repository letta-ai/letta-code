import { redactGitAuthInText } from "@/agent/memory-git";
import { debugWarn } from "@/utils/debug";

const remoteOrAuthFailure =
  /authentication failed|authorization failed|could not read (?:username|password)|permission denied \(publickey\)|repository not found|no such remote|does not appear to be a git repository|could not (?:resolve host|read from remote repository)|(?:returned error:|HTTP(?: status)?|remote:)\s*(?:401|403)\b/i;

export function summarizeMemorySyncFailure(detail: string): string {
  const lines = redactGitAuthInText(detail)
    .replace(/^git .*? failed(?: \(ETIMEDOUT\))?:[ \t]*/m, "")
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !/^(?:hint:|To |From |Cloning into |Command failed:)/i.test(line),
    );
  const cause = lines.find((line) => remoteOrAuthFailure.test(line));
  const summary = (cause ?? lines[0] ?? "Git operation failed.")
    .replace(/^(?:fatal|error|remote):\s*/i, "")
    .replace(
      /^!\s*\[rejected\].*\(non-fast-forward\)$/,
      "Remote rejected a non-fast-forward push.",
    );
  const compact = summary.length > 160 ? `${summary.slice(0, 157)}…` : summary;
  return cause && !compact.endsWith("Check the Git remote and credentials.")
    ? `${compact} Check the Git remote and credentials.`
    : compact;
}

export function reportMemorySyncFailure(
  context: string,
  error: unknown,
): string {
  const detail = redactGitAuthInText(
    error instanceof Error ? error.message : String(error),
  );
  debugWarn("memfs-git", `${context}: ${detail}`);
  return `${context}: ${summarizeMemorySyncFailure(detail)}`;
}
