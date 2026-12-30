import { describe, expect, test } from "bun:test";
import { createDraftPlaceholderDiscards } from "@/cli/helpers/draft-placeholder-discards";
import {
  allocateImage,
  allocatePaste,
  buildMessageContentFromDisplay,
  getImage,
} from "@/cli/helpers/paste-registry";

function allocateDraftImage(): { id: number; display: string } {
  const id = allocateImage({ data: "iVBORw0KGgo=", mediaType: "image/png" });
  return { id, display: `[Image #${id}]` };
}

describe("dropped draft holders", () => {
  test("consume-without-restore releases the restored input against the live composer", () => {
    const restored = allocateDraftImage();

    createDraftPlaceholderDiscards().release(restored.display, [
      "already typing",
      "",
      null,
      null,
    ]);

    expect(getImage(restored.id)).toBeUndefined();
  });

  test("consume-without-restore keeps an image the composer or queue still references", () => {
    const shared = allocateDraftImage();
    const queued = allocateDraftImage();
    const dropped = allocateDraftImage();

    createDraftPlaceholderDiscards().release(
      `${shared.display} ${queued.display} ${dropped.display}`,
      [`keep ${shared.display}`, "", null, null, queued.display],
    );

    expect(getImage(shared.id)).toBeDefined();
    expect(getImage(queued.id)).toBeDefined();
    expect(getImage(dropped.id)).toBeUndefined();
  });

  test("a stale parked-draft copy keeps the entry until the holder is zeroed", () => {
    const discards = createDraftPlaceholderDiscards();
    const parked = allocateDraftImage();

    discards.release(parked.display, ["git status", parked.display, null]);
    expect(getImage(parked.id)).toBeDefined();

    discards.release(parked.display, ["git status", "", null]);
    expect(getImage(parked.id)).toBeUndefined();
  });
});

test("a retained paste keeps literal arrows when the composer submits line breaks", () => {
  const id = allocatePaste("one↵two\nthree");
  const paste = `[Pasted text #${id} +2 lines]`;
  const draft = `before↵${paste}↵after`;
  const discards = createDraftPlaceholderDiscards();
  discards.release(paste, [draft]);
  try {
    expect(buildMessageContentFromDisplay(draft)).toEqual([
      { type: "text", text: "before\none↵two\nthree\nafter" },
    ]);
  } finally {
    discards.release(draft, []);
  }
});
