import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteSessionLog } from "./listen-log";

describe("RemoteSessionLog", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "letta-listen-log-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("redacts parsed and malformed WS events before writing", () => {
    const log = new RemoteSessionLog({ dir });
    log.init();
    log.wsEvent("recv", "client", {
      type: "browser_device_mcp_oauth",
      handoff_key: "live-bearer-handoff",
      nested: {
        code: "oauth-code",
        state: "oauth-state",
        access_token: "provider-token",
        error: "raw-provider-error",
      },
    });
    log.wsEvent("recv", "lifecycle", {
      type: "_ws_unparseable",
      raw: '{"handoff_key":"malformed-live-bearer"',
    });

    const content = readFileSync(log.path, "utf8");
    expect(content).toContain("[REDACTED]");
    expect(content).toContain("[REDACTED_UNPARSEABLE_WS_PAYLOAD]");
    for (const secret of [
      "live-bearer-handoff",
      "oauth-code",
      "oauth-state",
      "provider-token",
      "raw-provider-error",
      "malformed-live-bearer",
    ]) {
      expect(content).not.toContain(secret);
    }
  });

  test("bounds total directory size by pruning to maxFiles on rotation", () => {
    const log = new RemoteSessionLog({ dir, maxBytes: 64, maxFiles: 3 });
    log.init();
    for (let i = 0; i < 100; i++) {
      log.log(`line ${i} ${"x".repeat(40)}`);
    }
    const files = readdirSync(dir).filter((f) => f.endsWith(".log"));
    expect(files.length).toBeLessThanOrEqual(3);
    for (const file of files) {
      const size = statSync(join(dir, file)).size;
      expect(size).toBeLessThan(64 + 128);
    }
  });
});
