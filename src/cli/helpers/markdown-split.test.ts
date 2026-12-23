import { expect, test } from "bun:test";
import { findLastSafeSplitPoint } from "./markdown-split";

test("a leading open fence has no prefix to commit while streaming", () => {
  const block = ["```ts", "const n = 1;\n\n".repeat(120)].join("\n");
  for (const text of [block, `${block}more`]) {
    expect(findLastSafeSplitPoint(text)).toBe(text.length);
  }

  const intro = "Example:\n\n";
  expect(findLastSafeSplitPoint(intro + block)).toBe(intro.length);
});
