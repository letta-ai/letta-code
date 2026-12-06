export function journalRequested(): boolean {
  return process.env.LETTA_LISTENER_STATE_JOURNAL === "1";
}
