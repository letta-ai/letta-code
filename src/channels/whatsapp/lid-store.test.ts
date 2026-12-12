import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WHATSAPP_LID_SUFFIX,
  WHATSAPP_PHONE_SUFFIX,
} from "@/channels/whatsapp/jid";
import { createLidStore } from "@/channels/whatsapp/lid-store";

const L = WHATSAPP_LID_SUFFIX;
const P = WHATSAPP_PHONE_SUFFIX;
const lid = (n: string) => `${n}${L}`;
const phone = (n: string) => `${n}${P}`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lid-store-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("lid-store", () => {
  test("conflict: old mapping preserved", () => {
    const store = createLidStore(join(dir, "s.json"));
    const lj = lid("333444555");
    store.record(lj, phone("58414666666"));
    expect(store.record(lj, phone("58414777777"))).toEqual({
      status: "conflict",
      existingPhoneJid: phone("58414666666"),
      requestedPhoneJid: phone("58414777777"),
    });
    expect(store.resolve(lj)).toBe(phone("58414666666"));
  });

  test("corrupt JSON safe startup", () => {
    const fp = join(dir, "corrupt.json");
    writeFileSync(fp, "{ invalid json :::", "utf8");
    const store = createLidStore(fp);
    store.record(lid("123"), phone("58414999999"));
    expect(store.resolve(lid("123"))).toBe(phone("58414999999"));
  });

  test("invalid persisted entries ignored on load", () => {
    const fp = join(dir, "mixed.json");
    const vl = lid("777888999");
    const vp = phone("58414000001");
    writeFileSync(
      fp,
      JSON.stringify({
        entries: [
          { lid: vl, phone: vp },
          { lid: phone("58414000002"), phone: vp },
          { lid: vl, phone: lid("111222333") },
          { lid: "not-a-jid", phone: vp },
          { lid: lid("444555666"), phone: "garbage" },
        ],
      }),
      "utf8",
    );
    const store = createLidStore(fp);
    expect(store.resolve(vl)).toBe(vp);
    expect(store.resolve(lid("444555666"))).toBeNull();
  });

  test("duplicate LID with conflicting phones omitted on load", () => {
    const fp = join(dir, "cd.json");
    const dl = lid("666777888");
    const kl = lid("111222333");
    writeFileSync(
      fp,
      JSON.stringify({
        entries: [
          { lid: dl, phone: phone("58414000030") },
          { lid: kl, phone: phone("58414000032") },
          { lid: dl, phone: phone("58414000031") },
        ],
      }),
      "utf8",
    );
    const store = createLidStore(fp);
    expect(store.resolve(dl)).toBeNull();
    expect(store.resolve(kl)).toBe(phone("58414000032"));
  });

  test("atomic flush writes valid JSON + reloads", () => {
    const fp = join(dir, "atomic.json");
    const store = createLidStore(fp);
    store.record(lid("121212121"), phone("58414000003"));
    store.record(lid("343434343"), phone("58414000004"));
    store.flush();

    expect(existsSync(fp)).toBe(true);
    expect(JSON.parse(readFileSync(fp, "utf8")).entries).toHaveLength(2);

    const reloaded = createLidStore(fp);
    expect(reloaded.resolve(lid("121212121"))).toBe(phone("58414000003"));
    expect(reloaded.resolve(lid("343434343"))).toBe(phone("58414000004"));
  });
});
