import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAutocompleteProvider } from "./file-autocomplete";

const fd = Bun.which("fd") ?? Bun.which("fdfind");

test.skipIf(!fd).each(["-draft", "a[b]"])(
  "completes literal filename %s with fd",
  async (name) => {
    const dir = await mkdtemp(join(tmpdir(), "autocomplete-"));
    try {
      await writeFile(join(dir, name), "");
      const provider = new FileAutocompleteProvider(dir, fd);
      const input = `@${name}`;
      const result = await provider.getSuggestions(input, input.length, {
        signal: new AbortController().signal,
      });
      expect(result?.items.map((item) => item.value)).toEqual([input]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
