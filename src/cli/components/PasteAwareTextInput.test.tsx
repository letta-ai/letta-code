import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import chalk from "chalk";
import { render } from "ink";
import { useState } from "react";
import stripAnsi from "strip-ansi";
import { PasteAwareTextInput } from "./PasteAwareTextInput";

class MultiReadStdin extends EventEmitter {
  isTTY = true;
  private queue: string[] = [];

  setRawMode(): this {
    return this;
  }
  setEncoding(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }

  read(): string | null {
    return this.queue.length > 0 ? (this.queue.shift() as string) : null;
  }

  pushReads(chunks: string[]): void {
    this.queue.push(...chunks);
    this.emit("readable");
  }
}

class CaptureStream extends Writable {
  columns = 80;
  rows = 24;
  isTTY = true;
  frames: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    this.frames.push(String(chunk));
    callback();
  }
}

const INVERSE_ON = "\u001b[7m";

function renderedCaret(frames: string[]): number | null {
  const frame = [...frames].reverse().find((f) => f.includes(INVERSE_ON));
  if (!frame) return null;
  return Array.from(
    stripAnsi(frame.slice(0, frame.indexOf(INVERSE_ON))).replace(/\r?\n/g, ""),
  ).length;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 40));

interface Observed {
  changes: string[];
  moves: number[];
  value: string;
  caret: number | null;
  renderedCaret: number | null;
}

function Harness({ observed }: { observed: Observed }) {
  const [value, setValue] = useState("");
  return (
    <PasteAwareTextInput
      value={value}
      onChange={(next) => {
        observed.changes.push(next);
        observed.value = next;
        setValue(next);
      }}
      onSubmit={() => {}}
      onCursorMove={(offset) => {
        observed.moves.push(offset);
        observed.caret = offset;
      }}
      focus
    />
  );
}

async function typeInReads(groups: string[][]): Promise<Observed> {
  const observed: Observed = {
    changes: [],
    moves: [],
    value: "",
    caret: null,
    renderedCaret: null,
  };
  const stdin = new MultiReadStdin();
  const stdout = new CaptureStream() as CaptureStream & NodeJS.WriteStream;
  const previousLevel = chalk.level;
  chalk.level = 1;
  const instance = render(<Harness observed={observed} />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout,
    stderr: stdout,
    debug: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });

  try {
    await tick();
    for (const group of groups) {
      stdin.pushReads(group);
      await tick();
    }
    await tick();
  } finally {
    instance.unmount();
    chalk.level = previousLevel;
  }
  observed.renderedCaret = renderedCaret(stdout.frames);
  return observed;
}

describe("PasteAwareTextInput multi-read input commits (#4493)", () => {
  test("keeps the caret at the end when one commit arrives as two reads in one tick", async () => {
    const observed = await typeInReads([["日本", "語"]]);
    expect(observed.value).toBe("日本語");
    expect(observed.caret).toBe(3);
    expect(observed.renderedCaret).toBe(3);
  });

  test("is independent of IME/CJK input: ASCII split across two reads in one tick", async () => {
    const observed = await typeInReads([["ab", "c"]]);
    expect(observed.value).toBe("abc");
    expect(observed.caret).toBe(3);
    expect(observed.renderedCaret).toBe(3);
  });
});

describe("PasteAwareTextInput word shortcuts", () => {
  test.each([
    ["CSI-u Ctrl+W", "\x1b[119;5u"],
    ["CSI-u Ctrl+Backspace", "\x1b[127;5u"],
    ["CSI-u Alt+Backspace", "\x1b[127;3u"],
    ["modifyOtherKeys Ctrl+W", "\x1b[27;5;119~"],
    ["modifyOtherKeys Ctrl+Backspace", "\x1b[27;5;127~"],
    ["modifyOtherKeys Alt+Backspace", "\x1b[27;3;127~"],
    ["legacy Ctrl+W", "\x17"],
    ["legacy Alt+Backspace", "\x1b\x7f"],
    ["legacy Alt+BS", "\x1b\b"],
  ])("%s deletes only the previous word", async (_, sequence) => {
    const observed = await typeInReads([
      ["one two three"],
      ["\x1bb"],
      [sequence],
    ]);
    expect(observed.changes).toEqual(["one two three", "one three"]);
    expect(observed.caret).toBe(4);
  });

  test.each([
    ["CSI-u Alt+B", "\x1b[98;3u"],
    ["modifyOtherKeys Alt+B", "\x1b[27;3;98~"],
    ["Ctrl+Left", "\x1b[1;5D"],
    ["Alt+Left", "\x1b[1;3D"],
  ])("%s moves back one word", async (_, sequence) => {
    const observed = await typeInReads([["one two three"], [sequence], ["!"]]);
    expect(observed.value).toBe("one two !three");
    expect(observed.moves).not.toContain(12);
  });

  test.each([
    ["CSI-u Alt+F", "\x1b[102;3u"],
    ["modifyOtherKeys Alt+F", "\x1b[27;3;102~"],
    ["Ctrl+Right", "\x1b[1;5C"],
    ["Alt+Right", "\x1b[1;3C"],
  ])("%s moves forward one word", async (_, sequence) => {
    const observed = await typeInReads([
      ["one two three"],
      ["\x01"],
      [sequence],
      ["!"],
    ]);
    expect(observed.value).toBe("one !two three");
    expect(observed.moves).not.toContain(1);
  });

  test("legacy Ctrl+H still deletes a single character", async () => {
    const observed = await typeInReads([["one two"], ["\x08"]]);
    expect(observed.value).toBe("one tw");
    expect(observed.caret).toBe(6);
  });

  test("CSI-u release events do not repeat a deletion", async () => {
    const observed = await typeInReads([
      ["one two"],
      ["\x1b[119;5:1u"],
      ["\x1b[119;5:3u"],
    ]);
    expect(observed.value).toBe("one ");
  });
});
