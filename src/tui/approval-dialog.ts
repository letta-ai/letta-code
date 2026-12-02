import { relative } from "node:path";
import { Input, Text } from "@earendil-works/pi-tui";
import type { Approval } from "@/cli/app/terminal-snapshot";
import { isFileWriteTool, isShellTool } from "@/cli/helpers/tool-name-mapping";
import { type Choice, Picker } from "@/tui/picker";
import { sanitizeText } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { argumentDiffs, previewDiffs, renderFileDiffs } from "@/tui/transcript";
import type { DiffPreview } from "@/types/protocol_v2";
export const DENIED_BY_USER = "Denied by user";
export class ApprovalDialog extends Picker {
  constructor(
    request: Approval,
    session: Pick<TuiSession, "snapshot" | "decide">,
    cwd: string,
  ) {
    const decide = (response: Parameters<TuiSession["decide"]>[1]) => {
      if (session.snapshot().approvals[0] === request)
        session.decide(request, response);
    };
    const reason = new Input({ prompt: "Reason: " });
    const deny = () =>
      decide({
        behavior: "deny",
        message: reason.getValue().trim() || DENIED_BY_USER,
      });
    const path = String(request.input.file_path ?? request.input.path ?? "");
    const title = isShellTool(request.name)
      ? "Run this command?"
      : isFileWriteTool(request.name)
        ? "Write to " +
          (cwd && path.startsWith(`${cwd}/`) ? relative(cwd, path) : path) +
          "?"
        : `Run ${request.name}?`;
    super(title, deny, false);
    const suggestion = request.context?.permissionSuggestions?.[0];
    const choices: Choice[] = [
      { label: "1. Yes", choose: () => decide({ behavior: "allow" }) },
    ];
    if (suggestion)
      choices.push({
        label: `2. ${suggestion.text}`,
        choose: () =>
          decide({ behavior: "allow", updatedPermissions: [suggestion.id] }),
      });
    choices.push({
      label: `${choices.length + 1}. No, and tell Letta Code what to do differently`,
      input: reason,
      choose: deny,
    });
    this.replace(choices);
    const previews = request.context?.diffs as DiffPreview[] | undefined;
    const diffs = previews?.length
      ? previewDiffs(previews)
      : argumentDiffs(request.name, request.input);
    const description = new Text(
      sanitizeText(request.input.command ?? JSON.stringify(request.input)),
      1,
      0,
    );
    this.detail = (width) =>
      diffs.length
        ? renderFileDiffs(diffs, width)
        : [...description.render(width)];
  }
}
