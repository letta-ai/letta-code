import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveInboundIdentity } from "@/channels/whatsapp/identity";
import {
  WHATSAPP_GROUP_SUFFIX,
  WHATSAPP_LID_SUFFIX,
  WHATSAPP_PHONE_SUFFIX,
} from "@/channels/whatsapp/jid";
import { createLidStore } from "@/channels/whatsapp/lid-store";

const P = WHATSAPP_PHONE_SUFFIX;
const L = WHATSAPP_LID_SUFFIX;
const G = WHATSAPP_GROUP_SUFFIX;
const lid = (n: string) => `${n}${L}`;
const phone = (n: string) => `${n}${P}`;
const group = (n: string) => `${n}${G}`;
const SELF_PHONE = phone("58412000000");
const GRP = group("120363");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "identity-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("resolveInboundIdentity — direct", () => {
  test("PN-form DM with senderLid learns mapping for later hint-less LID DM", () => {
    const store = createLidStore(join(dir, "s.json"));
    const lj = lid("12344321");
    const pn = phone("58412222223");

    const first = resolveInboundIdentity(
      {
        selfPhoneJid: SELF_PHONE,
        remoteJid: pn,
        senderPn: pn,
        senderLid: lj,
      },
      store,
    );
    expect(first?.chatId).toBe(pn);
    expect(first?.senderId).toBe("58412222223");
    expect(first?.observedMappings).toEqual([{ lidJid: lj, phoneJid: pn }]);
    expect(store.resolve(lj)).toBeNull();

    store.record(lj, pn);
    const later = resolveInboundIdentity(
      { selfPhoneJid: SELF_PHONE, remoteJid: lj },
      store,
    );
    expect(later?.chatId).toBe(pn);
    expect(later?.senderId).toBe("58412222223");
    expect(later?.observedMappings).toEqual([]);
  });

  test("conflicting direct PN candidates reject without persistence", () => {
    const store = createLidStore(join(dir, "s.json"));
    const lj = lid("24681357");
    const r = resolveInboundIdentity(
      {
        selfPhoneJid: SELF_PHONE,
        remoteJid: phone("58412222225"),
        senderPn: phone("58412222226"),
        senderLid: lj,
      },
      store,
    );
    expect(r).toBeNull();
    expect(store.resolve(lj)).toBeNull();
  });

  test("invalid optional hints cannot become canonical identities or mappings", () => {
    const store = createLidStore(join(dir, "s.json"));
    const pn = phone("58412222227");
    const r = resolveInboundIdentity(
      {
        selfPhoneJid: SELF_PHONE,
        remoteJid: pn,
        senderPn: `not-a-phone${P}`,
        senderLid: `not-a-lid${L}`,
      },
      store,
    );
    expect(r?.chatId).toBe(pn);
    expect(r?.senderId).toBe("58412222227");
    expect(r?.observedMappings).toEqual([]);
    expect(store.resolve(`not-a-lid${L}`)).toBeNull();
  });

  test("LID DM existing conflicting mapping: null", () => {
    const store = createLidStore(join(dir, "s.json"));
    const lj = lid("14141414");
    store.record(lj, phone("58415000001"));
    const r = resolveInboundIdentity(
      {
        selfPhoneJid: SELF_PHONE,
        remoteJid: lj,
        senderPn: phone("58415000002"),
      },
      store,
    );
    expect(r).toBeNull();
    expect(store.resolve(lj)).toBe(phone("58415000001"));
  });
});

describe("resolveInboundIdentity — groups", () => {
  test("unresolved group LID participant: null", () => {
    expect(
      resolveInboundIdentity({
        selfPhoneJid: SELF_PHONE,
        remoteJid: GRP,
        participant: lid("00000001"),
      }),
    ).toBeNull();
  });

  test("same LID with conflicting participantPn + senderPn → null (store)", () => {
    const store = createLidStore(join(dir, "s.json"));
    const lj = lid("44556600");
    const r = resolveInboundIdentity(
      {
        selfPhoneJid: SELF_PHONE,
        remoteJid: GRP,
        participant: lj,
        participantPn: phone("58419000001"),
        senderPn: phone("58419000002"),
      },
      store,
    );
    expect(r).toBeNull();
    expect(store.resolve(lj)).toBeNull();
  });

  test("first new + second conflicts with existing store → null", () => {
    const store = createLidStore(join(dir, "s.json"));
    const exLid = lid("55667701");
    store.record(exLid, phone("58419000010"));
    const newLid = lid("55667702");
    const newPhone = phone("58419000011");
    const r = resolveInboundIdentity(
      {
        selfPhoneJid: SELF_PHONE,
        remoteJid: GRP,
        participant: exLid,
        participantPn: newPhone,
        participantLid: newLid,
      },
      store,
    );
    expect(r).toBeNull();
    expect(store.resolve(exLid)).toBe(phone("58419000010"));
    expect(store.resolve(newLid)).toBeNull();
  });
});
