import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("V8 releases large response strings while diagnostic previews stay in the ring", async () => {
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("./chunk-log.ts", import.meta.url))],
    target: "node",
    format: "cjs",
  });
  const [bundle] = build.outputs;
  if (!build.success || !bundle) throw new Error(build.logs.join("\n"));
  const probe = `
    {
      const ring = module.exports.chunkLog;
      global.gc();
      const baseline = process.memoryUsage().heapUsed;
      for (let i = 0; i < 50; i++) {
        ring.append({ message_type: "assistant_message", content: String(i) + "x".repeat(256 * 1024) });
      }
      global.gc();
      console.log(JSON.stringify([ring.size, process.memoryUsage().heapUsed - baseline]));
    }
  `;
  const child = spawnSync("node", ["--expose-gc", "--input-type=commonjs"], {
    input: (await bundle.text()) + probe,
    encoding: "utf8",
  });
  expect(child.status, child.stderr).toBe(0);
  const [entries, retainedBytes] = JSON.parse(child.stdout);
  expect(entries).toBe(50);
  expect(retainedBytes).toBeLessThan(2 * 1024 * 1024);
});
