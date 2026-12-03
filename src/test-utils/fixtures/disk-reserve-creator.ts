import { spyOn } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { DiskReserve } from "@/utils/disk-reserve";

const [path, bytes, pauseAt = "opened"] = process.argv.slice(2);
if (!path || !bytes) throw new Error("Expected a reserve path and byte count");

async function pause(stage: string) {
  if (stage !== pauseAt || !process.send) return;
  const resume = once(process, "message");
  process.send(stage);
  await resume;
  process.disconnect?.();
}

const open = fs.open;
const opens = spyOn(fs, "open").mockImplementation(async (...args) => {
  if (args[1] === "wx") await pause("before-open");
  const file = await open(...args);
  if (args[1] === "wx") await pause("opened");
  return file;
});
const rename = fs.rename;
spyOn(fs, "rename").mockImplementation(async (...args) => {
  if (args[1] === path) await pause("before-publish");
  return rename(...args);
});
const reserve = new DiskReserve(path, () => {}, Number(bytes));
await reserve.update({
  path: dirname(path),
  totalBytes: 20 * 1024 ** 3,
  availableBytes: 10 * 1024 ** 3,
});
console.log(opens.mock.calls.filter(([, flags]) => flags === "wx").length);
