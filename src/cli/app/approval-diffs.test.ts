import { expect, test } from "bun:test";
import { cacheApprovalDiffs } from "@/cli/app/approval-diffs";
import type { AdvancedDiffSuccess } from "@/cli/helpers/diff";
import { computeDiffPreviews } from "@/helpers/diff-preview";

test("maps distinct ApplyPatch previews through full paths even with identical basenames", async () => {
  const input = {
    input:
      "*** Begin Patch\n*** Add File: a/config.txt\n+alpha\n*** Add File: b/config.txt\n+beta\n*** End Patch",
  };
  const previews = await computeDiffPreviews("ApplyPatch", input);
  expect(previews.map(({ fileName }) => fileName)).toEqual([
    "a/config.txt",
    "b/config.txt",
  ]);
  const diffs = new Map<string, AdvancedDiffSuccess>();
  cacheApprovalDiffs(diffs, "call", "ApplyPatch", input, previews);
  expect(diffs.get("call:a/config.txt")?.hunks[0]?.lines).toContainEqual({
    raw: "+alpha",
  });
  expect(diffs.get("call:b/config.txt")?.hunks[0]?.lines).toContainEqual({
    raw: "+beta",
  });
  expect(diffs.has("call")).toBe(false);
  cacheApprovalDiffs(
    diffs,
    "windows",
    "ApplyPatch",
    input,
    previews.map((preview) => ({
      ...preview,
      fileName: preview.fileName.replaceAll("/", "\\"),
    })),
  );
  expect(diffs.get("windows:a/config.txt")?.hunks[0]?.lines).toContainEqual({
    raw: "+alpha",
  });
  expect(diffs.get("windows:b/config.txt")?.hunks[0]?.lines).toContainEqual({
    raw: "+beta",
  });
  diffs.clear();
  cacheApprovalDiffs(
    diffs,
    "legacy",
    "ApplyPatch",
    input,
    previews.map((preview) => ({ ...preview, fileName: "config.txt" })),
  );
  expect(diffs.has("legacy:a/config.txt")).toBe(false);
  expect(diffs.has("legacy:b/config.txt")).toBe(false);
});
