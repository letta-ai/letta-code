import type { AdvancedDiffSuccess } from "@/cli/helpers/diff";
import type { DiffPreview } from "@/types/protocol_v2";

export function sessionDiff(
  preview: Extract<DiffPreview, { mode: "advanced" }>,
): AdvancedDiffSuccess {
  return {
    mode: "advanced",
    fileName: preview.fileName,
    oldStr: "",
    newStr: "",
    hunks: preview.hunks.map((hunk) => ({
      oldStart: hunk.oldStart,
      newStart: hunk.newStart,
      lines: hunk.lines.map((line) => ({
        raw:
          (line.type === "add" ? "+" : line.type === "remove" ? "-" : " ") +
          line.content,
      })),
    })),
  };
}
