import { spyOn } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { DiskReserve } from "@/utils/disk-reserve";

const [path, bytes] = process.argv.slice(2);
if (!path || !bytes) throw new Error("Expected a reserve path and byte count");

const open = fs.open;
const opens = spyOn(fs, "open").mockImplementation(async (...args) => {
  const file = await open(...args);
  if (args[1] === "wx" && process.send) {
    const resume = once(process, "message");
    process.send("opened");
    await resume;
    process.disconnect?.();
  }
  return file;
});
const reserve = new DiskReserve(path, () => {}, Number(bytes));
await reserve.update({
  path: dirname(path),
  totalBytes: 20 * 1024 ** 3,
  availableBytes: 10 * 1024 ** 3,
});
console.log(opens.mock.calls.filter(([, flags]) => flags === "wx").length);
