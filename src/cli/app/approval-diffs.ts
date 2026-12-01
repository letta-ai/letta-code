import { sessionDiff } from "@/cli/components/SessionDiff";
import type { AdvancedDiffSuccess } from "@/cli/helpers/diff";
import {
  normalizePatchPath,
  parsePatchOperations,
} from "@/cli/helpers/format-args-display";
import { isPatchTool } from "@/cli/helpers/tool-name-mapping";
import type { DiffPreview } from "@/types/protocol_v2";
import type { StaticItem } from "./types";

export function releasePrecomputedDiffPayloads(
  diffs: Map<string, AdvancedDiffSuccess>,
  toolCallId: string,
): void {
  const direct = diffs.get(toolCallId);
  if (direct) {
    direct.oldStr = "";
    direct.newStr = "";
  }
  const compoundPrefix = `${toolCallId}:`;
  for (const [key, diff] of diffs) {
    if (key.startsWith(compoundPrefix)) {
      diff.oldStr = "";
      diff.newStr = "";
    }
  }
}

export function releaseCommittedDiffPayloads(
  diffs: Map<string, AdvancedDiffSuccess>,
  items: StaticItem[],
  processedItemIds: Set<string>,
): void {
  for (const item of items) {
    if (processedItemIds.has(item.id)) continue;
    processedItemIds.add(item.id);
    if (item.kind === "tool_call" && item.toolCallId) {
      releasePrecomputedDiffPayloads(diffs, item.toolCallId);
    } else if (item.kind === "approval_preview") {
      releasePrecomputedDiffPayloads(diffs, item.toolCallId);
    }
  }
}

export function cacheApprovalDiffs(
  diffs: Map<string, AdvancedDiffSuccess>,
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  previews: readonly DiffPreview[],
): void {
  const patch = isPatchTool(toolName);
  const keyPath = patch ? normalizePatchPath : (path: string) => path;
  const patchPaths =
    patch && typeof input.input === "string"
      ? parsePatchOperations(input.input)
          .filter((op) => op.kind !== "delete")
          .map((op) => normalizePatchPath(op.path))
      : [];
  const fileNameCounts = new Map<string, number>();
  for (const preview of previews) {
    const fileName = keyPath(preview.fileName);
    fileNameCounts.set(fileName, (fileNameCounts.get(fileName) ?? 0) + 1);
  }
  for (const preview of previews) {
    const fileName = keyPath(preview.fileName);
    if (preview.mode !== "advanced" || fileNameCounts.get(fileName) !== 1)
      continue;
    const diff = sessionDiff(preview);
    diffs.set(`${toolCallId}:${fileName}`, diff);
    if (previews.length === 1) diffs.set(toolCallId, diff);
    if (patchPaths.includes(fileName)) continue;
    const matchingPaths = patchPaths.filter(
      (path) => path.split("/").at(-1) === fileName,
    );
    if (matchingPaths.length === 1)
      diffs.set(`${toolCallId}:${matchingPaths[0]}`, diff);
  }
}
