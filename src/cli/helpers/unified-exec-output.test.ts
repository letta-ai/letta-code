import { expect, test } from "bun:test";
import { formatUnifiedExecOutputForTui } from "./unified-exec-output";

function result(status: string, output = "") {
  return `Wall time: 0.1000 seconds\n${status}\nOriginal token count: 0\nOutput:\n${output}`;
}

test("a terminated command is visible even when empty completions are hidden", () => {
  const warning =
    "Command was terminated (SIGTERM); it may not have completed.";
  expect(formatUnifiedExecOutputForTui(result(warning))).toBe(warning);
  expect(
    formatUnifiedExecOutputForTui(result(warning), {
      hideEmptyCompletion: true,
    }),
  ).toBe(warning);
});

test("termination without a signal keeps partial output", () => {
  const warning = "Command was terminated; it may not have completed.";
  expect(formatUnifiedExecOutputForTui(result(warning, "partial\n"))).toBe(
    `${warning}\npartial`,
  );
});

test("successful empty polls stay hidden and output is not parsed as metadata", () => {
  const status = "Process exited with code 0";
  expect(
    formatUnifiedExecOutputForTui(result(status), {
      hideEmptyCompletion: true,
    }),
  ).toBe("");
  const output = "Command was terminated";
  expect(formatUnifiedExecOutputForTui(result(status, output))).toBe(output);
});
