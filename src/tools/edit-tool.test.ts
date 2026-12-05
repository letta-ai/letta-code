import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { edit, unescapeOverEscapedString } from "@/tools/impl/edit";

describe("unescapeOverEscapedString", () => {
  test("preserves \\$ to avoid over-correcting shell/regex contexts", () => {
    const input = "echo \\$HOME";
    expect(unescapeOverEscapedString(input)).toBe("echo \\$HOME");
  });
});

describe("edit tool", () => {
  let tempDir: string;
  let testFile: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "edit-test-"));
    testFile = path.join(tempDir, "test.txt");
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test("falls back to unescaping when direct match fails", async () => {
    const original = "line1\nline2\nline3";
    await fs.writeFile(testFile, original);

    const result = await edit({
      file_path: testFile,
      old_string: "line1\\nline2",
      new_string: "replaced",
    });

    expect(result.replacements).toBe(1);
    const content = await fs.readFile(testFile, "utf-8");
    expect(content).toBe("replaced\nline3");
  });

  test("preserves new_string as-is even when old_string needed unescaping", async () => {
    const original = "line1\nline2\nline3";
    await fs.writeFile(testFile, original);

    const result = await edit({
      file_path: testFile,
      old_string: "line1\\nline2",
      new_string: "keep\\nliteral",
    });

    expect(result.replacements).toBe(1);
    const content = await fs.readFile(testFile, "utf-8");
    expect(content).toBe("keep\\nliteral\nline3");
  });
});
