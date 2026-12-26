import { expect, test } from "bun:test";
import { parsePatchInput } from "./format-args-display";
import { formatUnifiedExecOutputForTui } from "./unified-exec-output";

test.each([
  ["Command was terminated; it may not have completed.", ""],
  ["Command was terminated (SIGTERM); it may not have completed.", "partial"],
] as const)("keeps termination metadata with output %s", (warning, output) => {
  const text = [
    "Wall time: 0.0100 seconds",
    warning,
    "Original token count: 1",
    "Output:",
    output,
  ].join("\n");
  expect(
    formatUnifiedExecOutputForTui(text, { hideEmptyCompletion: true }),
  ).toBe([warning, output].filter(Boolean).join("\n"));
});

test("the first patch header determines the operation even when a file is added later", () => {
  const input =
    "*** Begin Patch\n*** Delete File: old.txt\n*** Add File: new.txt\n+hello\n*** End Patch";
  expect(parsePatchInput(input)).toEqual({ kind: "delete", path: "old.txt" });
});

test("patch content cannot supply a file header", () => {
  expect(
    parsePatchInput("+*** Add File: example\n-*** Delete File: old"),
  ).toBeNull();
});
