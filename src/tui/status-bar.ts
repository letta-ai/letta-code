import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sessionDisplayEffort } from "@/cli/app/session-model-selection";
import { sanitizeLine } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { theme } from "@/tui/theme";

export function footerLines(
  session: TuiSession,
  width: number,
  hint: string,
  branch: string,
) {
  const state = session.snapshot();
  const cwd = sanitizeLine(state.device?.workingDirectory);
  const location = branch ? `${cwd} (${sanitizeLine(branch)})` : cwd;
  const effort = sessionDisplayEffort(state);
  const model = sanitizeLine(session.modelDisplayName);
  const who = [sanitizeLine(state.agentName), model]
    .filter(Boolean)
    .join(" · ");
  const identity = effort ? `${who} (${effort})` : who;
  const status = [
    state.activity ?? state.status,
    state.tokens == null ? "" : `${state.tokens} tokens`,
  ]
    .filter(Boolean)
    .join(" · ");
  function line(left: string, right: string) {
    const end = truncateToWidth(right, width);
    const room = width - visibleWidth(end);
    const start = truncateToWidth(left, Math.max(0, room - 1));
    return theme.dim(
      start + " ".repeat(Math.max(0, room - visibleWidth(start))) + end,
    );
  }
  return [
    line(location, `${state.device?.permissionMode ?? ""} mode`),
    hint ? truncateToWidth(hint, width) : line(sanitizeLine(status), identity),
  ];
}
