import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, sep } from "node:path";
import { grep } from "./grep";
import { ls } from "./ls";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tool-output-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("Grep counts the same matches for a file and its directory", async () => {
  const file = join(dir, "example.txt");
  await writeFile(file, "match\nother\nmatch\n");
  for (const path of [file, dir]) {
    const result = await grep({ path, pattern: "match", output_mode: "count" });
    expect(result).toMatchObject({ matches: 2, files: 1 });
    expect(result.output.split("\n")[0]).toBe(`${file}:2`);
  }
});

test("LS keeps one trailing separator for empty and populated directories", async () => {
  const path = dir + sep;
  expect((await ls({ path })).content[0]?.text).toBe(
    `${path} (empty directory)`,
  );
  await writeFile(join(dir, "example.txt"), "");
  expect((await ls({ path })).content[0]?.text).toBe(
    `- ${dirname(dir)}${sep}\n  - ${basename(dir)}${sep}\n    - example.txt`,
  );
});

test("LS lists children directly under the filesystem root", async () => {
  const { root } = parse(dir);
  const lines = (await ls({ path: root })).content[0]?.text.split("\n");
  expect(lines?.[0]).toBe(`- ${root}`);
  expect(lines?.[1]).toMatch(/^ {2}- [^/\\]/);
});
