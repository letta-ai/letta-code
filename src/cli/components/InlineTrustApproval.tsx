import { Box, Text, useInput } from "ink";
import { useMemo, useState } from "react";
import stringWidth from "string-width";
import {
  useTerminalRows,
  useTerminalWidth,
} from "@/cli/hooks/use-terminal-width";
import { colors } from "./colors";

function wrapPreview(text: string, columns: number) {
  const lines: string[] = [];
  let line = "";
  let width = 0;
  for (const char of text) {
    const size = stringWidth(char);
    if (char === "\n" || width + size > columns) {
      lines.push(line);
      line = "";
      width = 0;
      if (char === "\n") continue;
    }
    line += char;
    width += size;
  }
  return [...lines, line];
}

export function InlineTrustApproval({
  preview,
  isFocused,
  onApprove,
  onDeny,
  onCancel,
}: {
  preview?: string;
  isFocused: boolean;
  onApprove: () => void;
  onDeny: (reason: string) => void;
  onCancel?: () => void;
}) {
  const columns = Math.max(1, useTerminalWidth() - 2);
  const rows = Math.max(1, useTerminalRows() - 12);
  const lines = useMemo(
    () => wrapPreview(preview ?? "Reading settings…", columns),
    [preview, columns],
  );
  const [page, setPage] = useState(0);
  const last = Math.ceil(lines.length / rows) - 1;
  const current = Math.min(last, page);
  useInput(
    (input, key) => {
      if (key.escape || (key.ctrl && input === "c")) onCancel?.();
      else if (input === "n") onDeny("Workspace trust declined.");
      else if (key.leftArrow) setPage(Math.max(0, current - 1));
      else if (key.rightArrow) setPage(Math.min(last, current + 1));
      else if (preview && current === last && input === "y") onApprove();
    },
    { isActive: isFocused },
  );
  return (
    <Box flexDirection="column">
      <Text bold color={colors.approval.header}>
        TrustWorkspace
      </Text>
      <Text>
        {lines.slice(current * rows, (current + 1) * rows).join("\n")}
      </Text>
      <Text bold>
        {last > 0 && `←/→ ${current + 1}/${last + 1} · `}
        {preview && current === last && "y approve · "}n deny · Esc cancel
      </Text>
    </Box>
  );
}
