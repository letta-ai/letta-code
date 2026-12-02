import { describe, expect, test } from "bun:test";
import {
  formatMemoryReadSummary,
  summarizeMemoryRead,
} from "@/cli/helpers/memory-read-summary";
import { getDisplayToolName } from "@/cli/helpers/tool-name-mapping";

function summary(text: string): string | null {
  const parsed = summarizeMemoryRead(text);
  return parsed ? formatMemoryReadSummary(parsed) : null;
}

function directory(head: string, tail: string[]): string {
  return [
    '<memory_content path="people">',
    head,
    "",
    "Memory directory: /home/user/.letta/memory",
    "Paths in this memory are relative to the memory directory.",
    ...tail,
    "</memory_content>",
  ].join("\n");
}

describe("summarizeMemoryRead", () => {
  test("counts lines inside a memory file", () => {
    expect(
      summary(
        '<memory_content path="people/ada.md" description="Ada">\nline one\nline two\nline three\n</memory_content>',
      ),
    ).toBe("Read 3 lines");
    expect(
      summary('<memory_content path="a.md">\nonly\n</memory_content>'),
    ).toBe("Read 1 line");
  });

  test("ignores truncation notices on file reads", () => {
    const text = [
      '<memory_content path="big.md">',
      "a",
      "b",
      "",
      "[File truncated: showing lines 1-2 of 5000 total lines. Use Read with offset and limit on the full file to read other sections.]",
      "",
      "[Full file: /home/user/.letta/memory/big.md]",
      "</memory_content>",
    ].join("\n");
    expect(summary(text)).toBe("Read 2 lines");
  });

  test("summarizes directory reads with an index", () => {
    const text = directory("# People\nindex body", [
      "",
      "<memory_files>",
      "  <file>people/a.md</file>",
      '  <file description="b">people/b.md</file>',
      "</memory_files>",
      "",
      "<deferred-memory>",
      "  <directory>people/team</directory>",
      "</deferred-memory>",
    ]);
    expect(summary(text)).toBe("Read index + 2 files, 1 dir");
  });

  test("summarizes directory reads without an index", () => {
    const note = "<note>No MEMORY.md index in this directory.</note>";
    expect(
      summary(
        directory(note, [
          "",
          "<deferred-memory>",
          "  <directory>people/x</directory>",
          "  <directory>people/y</directory>",
          "</deferred-memory>",
        ]),
      ),
    ).toBe("Read 2 dirs");
    expect(summary(directory(note, []))).toBe("Empty memory directory");
    expect(summary(directory("# Index", []))).toBe("Read index");
  });

  test("reports truncated directory listings", () => {
    const text = directory("# Index", [
      "",
      "<memory_files>",
      "  <file>people/a.md</file>",
      "</memory_files>",
      "[Output truncated: showing 1 of 1,204 entries.]",
      "[Full listing: /home/user/.letta/memory/people]",
    ]);
    expect(summary(text)).toBe("Read index + 1 file (showing 1 of 1204)");
  });

  test("does not treat index text mentioning the footer as a directory", () => {
    const text =
      '<memory_content path="notes.md">\nintro\n\nMemory directory: /tmp\nmore\n</memory_content>';
    expect(summary(text)).toBe("Read 4 lines");
  });

  test("falls back for non-memory output", () => {
    expect(summary("Memory is not available on this machine.")).toBeNull();
    expect(summary('<memory_content path="x">\nunterminated')).toBeNull();
  });
});

describe("getDisplayToolName", () => {
  test("labels the read-only Memory tool like Read", () => {
    expect(getDisplayToolName("Memory")).toBe("Read memory");
    expect(getDisplayToolName("memory")).toBe("Memory");
  });
});
