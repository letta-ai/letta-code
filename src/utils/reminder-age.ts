export function reminderAgeLines(
  kind: "Note" | "Prompt",
  writtenAtMs: number,
  nowMs: number,
): string[] {
  if (!Number.isFinite(writtenAtMs)) return [];
  const elapsed = Math.max(0, nowMs - writtenAtMs);
  const minutes = Math.floor(elapsed / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const age = days ? `${days}d` : hours ? `${hours}h` : `${minutes}m`;
  const lines = [`${kind} written ${age} ago.`];
  if (elapsed > 3_600_000) {
    lines.push(
      `Stale ${kind.toLowerCase()}. Verify current state before acting.`,
    );
  }
  return lines;
}
