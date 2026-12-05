import { describe, expect, test } from "bun:test";
import { startOAuthCallbackServer } from "./mcp-oauth-callback";

describe("MCP OAuth callback server", () => {
  test("ignores callbacks with a mismatched state", async () => {
    const server = await startOAuthCallbackServer();
    server.expectedState.value = "state-1";
    const waiting = server.waitForCallback();
    try {
      const url = new URL(server.redirectUrl);
      url.searchParams.set("code", "code-1");
      url.searchParams.set("domain", "us5.datadoghq.com");
      url.searchParams.set("state", "other");
      const response = await fetch(url);
      await response.text();
      expect(response.status).toBe(400);
    } finally {
      server.close();
    }
    await expect(waiting).rejects.toThrow("MCP OAuth flow was cancelled");
  });
});
