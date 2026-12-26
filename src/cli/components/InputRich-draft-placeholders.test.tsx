import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { render } from "ink";
import { useState } from "react";
import { queuedDraft, terminalDraftContent } from "@/cli/app/terminal-draft";
import { translatePasteForImages } from "@/cli/helpers/clipboard";
import {
  allocateImage,
  buildMessageContentFromDisplay,
  getImage,
  releaseDiscardedPlaceholders,
} from "@/cli/helpers/paste-registry";
import type { LocalModAdapter } from "@/cli/mods/use-local-mod-adapter";
import { buildModInvocationContext } from "@/mods/context";
import { settingsManager } from "@/settings-manager";
import { MAX_INLINE_AUDIO_BYTES } from "@/utils/audio-media";
import { Input } from "./InputRich";

const CTRL_A = "\u0001";
const CTRL_K = "\u000b";
const CTRL_Y = "\u0019";
const ENTER = "\r";
const UP = "\u001b[A";

class NullOutput extends Writable {
  columns = 100;
  rows = 30;
  isTTY = true;

  override _write(
    _chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    callback();
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

type ContentParts = ReturnType<typeof buildMessageContentFromDisplay>;

function mountComposer() {
  const submissions: ContentParts[] = [];
  const stdin = new Readable({ read() {} }) as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  let setRestoredInput: (text: string | null) => void = () => {};
  function Composer() {
    const [restoredInput, setRestored] = useState<string | null>(null);
    setRestoredInput = setRestored;
    return (
      <Input
        streaming={false}
        tokenCount={0}
        thinkingMessage=""
        terminalWidth={100}
        shouldAnimate={false}
        onSubmit={async (message) => {
          submissions.push(buildMessageContentFromDisplay(message ?? ""));
          return { submitted: true };
        }}
        restoredInput={restoredInput}
        onRestoredInputConsumed={() => setRestored(null)}
        modContext={buildModInvocationContext({
          agent: { id: "agent-draft" },
        })}
        modAdapter={
          {
            hadModPanels: false,
            hasModSources: false,
            isLoading: false,
          } as unknown as LocalModAdapter
        }
      />
    );
  }
  const instance = render(<Composer />, {
    stdin,
    stdout: new NullOutput() as NullOutput & NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  return {
    submissions,
    async press(...keys: string[]) {
      await tick();
      for (const key of keys) {
        stdin.push(key);
        await tick();
      }
    },
    async restore(text: string) {
      setRestoredInput(text);
      await tick();
    },
    unmount() {
      instance.unmount();
      instance.cleanup();
    },
  };
}

let previousHome: string | undefined;
let tempHome: string;

beforeAll(async () => {
  previousHome = process.env.HOME;
  tempHome = mkdtempSync(join(tmpdir(), "letta-input-draft-placeholders-"));
  process.env.HOME = tempHome;
  await settingsManager.reset();
  await settingsManager.initialize();
});

afterAll(async () => {
  await settingsManager.reset();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(tempHome, { recursive: true, force: true });
});

describe("Input draft placeholders", () => {
  test("resolves BEL and ST terminated OSC 1337 images in paste order", () => {
    const osc = "\u001b]1337;File=type=image/png:";
    const paste = translatePasteForImages(
      `${osc}YQ==\u0007text${osc}Yg==\u001b\\`,
    );
    try {
      expect(buildMessageContentFromDisplay(paste)).toMatchObject([
        { type: "image", source: { media_type: "image/png", data: "YQ==" } },
        { type: "text", text: "text" },
        { type: "image", source: { media_type: "image/png", data: "Yg==" } },
      ]);
    } finally {
      releaseDiscardedPlaceholders(paste);
    }
  });

  test("resolves pasted audio paths in order and releases discarded attachments", () => {
    const file = join(tempHome, "voice note.mp3");
    const bytes = Buffer.from([0xff, 0xfb, 0]);
    writeFileSync(file, bytes);
    const audio = translatePasteForImages(`"${file}"`);
    expect(audio).toMatch(/^\[Audio #\d+\]$/);
    const image = `[Image #${allocateImage({ data: "YQ==", mediaType: "image/png" })}]`;
    releaseDiscardedPlaceholders(audio, [audio]);
    const content = terminalDraftContent(`${image}listen${audio}`);
    expect(content).toMatchObject([
      { type: "image" },
      { type: "text", text: "listen" },
      {
        type: "audio",
        source: {
          type: "base64",
          filename: "voice note.mp3",
          media_type: "audio/mpeg",
          data: bytes.toString("base64"),
        },
      },
    ]);
    const audioOnly = terminalDraftContent(audio);
    expect(audioOnly).toEqual(content?.slice(-1));
    const recall = queuedDraft(content);
    releaseDiscardedPlaceholders(image + audio);
    const restored = recall?.() ?? "";
    expect(terminalDraftContent(restored)).toEqual(content);
    releaseDiscardedPlaceholders(restored);
    expect(buildMessageContentFromDisplay(audio)).toEqual([
      { type: "text", text: audio },
    ]);
    truncateSync(file, MAX_INLINE_AUDIO_BYTES + 1);
    const errors: string[] = [];
    expect(translatePasteForImages(file, (error) => errors.push(error))).toBe(
      file,
    );
    expect(errors).toHaveLength(1);
  });

  test("preserves WAV timing when resolving a pasted path", () => {
    const file = join(tempHome, "voice.wav");
    const data =
      "UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAAAAAAAAAAAAAA==";
    writeFileSync(file, Buffer.from(data, "base64"));
    const audio = translatePasteForImages(file);
    try {
      expect(buildMessageContentFromDisplay(audio)).toMatchObject([
        {
          type: "audio",
          source: { data, duration_seconds: 0.001, sample_rate: 8_000 },
        },
      ]);
    } finally {
      releaseDiscardedPlaceholders(audio);
    }
  });

  test("Ctrl+K then Ctrl+Y sends the yanked image, not a dangling placeholder", async () => {
    const id = allocateImage({ data: "iVBORw0KGgo=", mediaType: "image/png" });
    const composer = mountComposer();
    try {
      await composer.press(`[Image #${id}] tail`, CTRL_A, CTRL_K, CTRL_Y);
      await composer.press(ENTER);
    } finally {
      composer.unmount();
    }

    expect(composer.submissions).toHaveLength(1);
    expect(composer.submissions[0]?.map((part) => part.type)).toEqual([
      "image",
      "text",
    ]);
  });
});

describe("Input draft holders", () => {
  test("re-sending a recalled entry frees the parked draft's image", async () => {
    const id = allocateImage({ data: "iVBORw0KGgo=", mediaType: "image/png" });
    const composer = mountComposer();
    try {
      await composer.press("hello", ENTER, `[Image #${id}]`, UP, UP, ENTER);
      expect(getImage(id)).toBeUndefined();
    } finally {
      composer.unmount();
    }
    const hello: ContentParts = [{ type: "text", text: "hello" }];
    expect(composer.submissions).toEqual([hello, hello]);
  });

  test("a restored input dropped because the composer has text is released", async () => {
    const id = allocateImage({ data: "iVBORw0KGgo=", mediaType: "image/png" });
    const composer = mountComposer();
    try {
      await composer.press("draft");
      await composer.restore(`[Image #${id}] retry`);
      expect(getImage(id)).toBeUndefined();

      await composer.press(ENTER);
    } finally {
      composer.unmount();
    }
    expect(composer.submissions).toEqual([[{ type: "text", text: "draft" }]]);
  });
});
