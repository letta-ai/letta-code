import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { TestDirectory } from "@/test-utils/test-fs";
import { edit } from "@/tools/impl/edit";

function utf16leWithBom(content: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(content, "utf16le"),
  ]);
}

describe("Edit tool", () => {
  let testDir: TestDirectory;

  afterEach(() => {
    testDir?.cleanup();
  });

  test("uses expected_replacements as a safety check", async () => {
    testDir = new TestDirectory();
    const file = testDir.createFile("duplicate.txt", "foo bar foo baz");

    await expect(
      edit({
        file_path: file,
        old_string: "foo",
        new_string: "qux",
        expected_replacements: 1,
      }),
    ).rejects.toThrow("Expected 1 occurrence but found 2");
  });

  test("rejects UTF-16LE files without modifying them", async () => {
    testDir = new TestDirectory();
    const file = testDir.createFile("utf16.md", "");
    const original = utf16leWithBom("hello\n");
    writeFileSync(file, original);

    await expect(
      edit({
        file_path: file,
        old_string: "hello",
        new_string: "goodbye",
      }),
    ).rejects.toThrow(
      `File is not valid UTF-8 text: ${file}. Detected UTF-16LE BOM; convert the file to UTF-8 and retry.`,
    );

    expect(Buffer.compare(readFileSync(file), original)).toBe(0);
  });

  test("handles CRLF line endings (Windows compatibility)", async () => {
    testDir = new TestDirectory();
    const file = testDir.createFile("crlf.txt", "");
    writeFileSync(file, "line1\r\nline2\r\nline3\r\n", "utf-8");

    const result = await edit({
      file_path: file,
      old_string: "line1\nline2",
      new_string: "changed1\nchanged2",
    });

    expect(result.replacements).toBe(1);
    const content = readFileSync(file, "utf-8");
    expect(content).toContain("changed1");
    expect(content).toContain("changed2");
  });

  test("handles mixed line endings", async () => {
    testDir = new TestDirectory();
    const file = testDir.createFile("mixed.txt", "");
    writeFileSync(file, "function foo() {\r\n  return 1;\r\n}\r\n", "utf-8");

    const result = await edit({
      file_path: file,
      old_string: "function foo() {\n  return 1;\n}",
      new_string: "function bar() {\n  return 2;\n}",
    });

    expect(result.replacements).toBe(1);
    const content = readFileSync(file, "utf-8");
    expect(content).toContain("function bar()");
    expect(content).toContain("return 2");
  });
});
