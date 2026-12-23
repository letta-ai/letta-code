import { expect, test } from "bun:test";
import { truncateStatuslineText, truncateToWidth } from "./formatting";

test("statusline labels never end in half an emoji or a detached accent", () => {
  expect(truncateStatuslineText("abcd🚀agent", 8)).toBe("abcd...");
  expect(truncateStatuslineText("Ae\u0301BC", 2)).toBe("A");
  expect(truncateStatuslineText("abcdefghij", 8)).toBe("abcde...");
});

test("width truncation keeps joined emoji together", () => {
  expect(truncateToWidth("👩‍💻abcd", 3)).toBe("👩‍💻…");
});
