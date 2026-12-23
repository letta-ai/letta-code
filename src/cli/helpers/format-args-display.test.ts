import { expect, test } from "bun:test";
import { parsePatchInput } from "./format-args-display";

test("patch summaries ignore header examples in added lines", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: README.md",
    "@@",
    "+*** Add File: example.txt",
    "*** End Patch",
  ].join("\n");
  expect(parsePatchInput(patch)).toEqual({ kind: "update", path: "README.md" });
});

test("patch summaries follow operation order across file types", () => {
  const patch = [
    "*** Begin Patch",
    "*** Delete File: old name.txt",
    "*** Add File: new.txt",
    "+new",
    "*** End Patch",
  ].join("\r\n");
  expect(parsePatchInput(patch)).toEqual({
    kind: "delete",
    path: "old name.txt",
  });
});

test("patch summaries still recognize additions and reject plain text", () => {
  expect(parsePatchInput("*** Add File: new.txt\n+new")).toEqual({
    kind: "add",
    path: "new.txt",
  });
  expect(parsePatchInput("Example: *** Update File: old.txt")).toBeNull();
});
