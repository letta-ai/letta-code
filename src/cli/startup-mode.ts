export function isHeadlessStartup(
  flags: { prompt?: boolean; run?: boolean },
  stdinIsTTY: boolean | undefined,
  firstPositional: string | null | undefined,
): boolean {
  if (flags.prompt || flags.run) {
    return true;
  }

  if (firstPositional) {
    return false;
  }

  return stdinIsTTY !== true;
}
