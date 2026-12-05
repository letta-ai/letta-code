import { describe, expect, test } from "bun:test";
import { redactUrl } from "@/cli/commands/memory-repository";

describe("redactUrl", () => {
  test("masks credentials in HTTPS URLs", () => {
    expect(redactUrl("https://user:token@host/path")).toBe(
      "https://user:***@host/path",
    );
  });
});
