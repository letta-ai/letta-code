import { expect, test } from "bun:test";
import { truncateArray, truncateByChars } from "./truncation";

test.each<[number, string, string]>([
  [-1, "", ""],
  [0, "", ""],
  [1, "a", ""],
  [3, "ab", "f"],
  [4, "ab", "ef"],
])("middle truncation respects a limit of %i", (limit, start, end) => {
  const input = "abcdef";
  const options = { useMiddleTruncation: true };
  const shown = start.length + end.length;
  const omitted = input.length - shown;
  const text = truncateByChars(input, limit, "test", options);
  const list = truncateArray(
    [...input],
    limit,
    (items) => items.join(""),
    "items",
    "test",
    options,
  );
  expect(text.content.split("\n\n[")[0]).toBe(
    `${start}\n... [${omitted} characters omitted] ...\n${end}`,
  );
  expect(list.content.split("\n")[0]).toBe(start + end);
  expect(list.content).toContain(`${omitted} items omitted`);
  for (const result of [text, list]) {
    expect(result.content).toContain(`showing ${shown} of 6`);
  }
});
