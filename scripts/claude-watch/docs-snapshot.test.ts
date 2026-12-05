import { describe, expect, test } from "bun:test";
import {
  captureDocsSnapshot,
  DEFAULT_LLMS_URL,
  OFFICIAL_CHANGELOG_URL,
} from "./docs-snapshot.ts";

const INDEX = "https://docs.example/llms.txt";
const TOOLS = "https://docs.example/en/tools.md";

function fixtureFetch(
  fixtures: Record<string, string>,
  calls: string[] = [],
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const body = fixtures[url];
    return body === undefined
      ? new Response("missing", { status: 404 })
      : new Response(body, { status: 200 });
  }) as typeof fetch;
}

describe("official docs capture", () => {
  test("refuses indexed and redirected pages outside the authoritative docs origin", async () => {
    await expect(
      captureDocsSnapshot({
        indexUrl: INDEX,
        retries: 0,
        fetch: fixtureFetch({
          [INDEX]: "https://127.0.0.1/internal.md",
        }),
      }),
    ).rejects.toThrow("outside https://docs.example");

    const redirectingFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === INDEX) return new Response(TOOLS);
      return new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/metadata.md" },
      });
    }) as typeof fetch;
    await expect(
      captureDocsSnapshot({
        indexUrl: INDEX,
        retries: 0,
        fetch: redirectingFetch,
      }),
    ).rejects.toThrow("outside https://docs.example");
  });

  test.each([
    [DEFAULT_LLMS_URL, "https://claude.com/docs/other-page"],
    [DEFAULT_LLMS_URL, "https://claude.com/docs/claude-tag?redirect=other"],
    [INDEX, "https://claude.com/docs/claude-tag"],
  ])("rejects unapproved redirects from %s to %s", async (indexUrl, target) => {
    const calls: string[] = [];
    await expect(
      captureDocsSnapshot({
        indexUrl,
        retries: 0,
        fetch: async (input) => {
          const url = String(input);
          calls.push(url);
          if (url === indexUrl)
            return new Response(new URL("/en/tools.md", indexUrl).toString());
          if (url === OFFICIAL_CHANGELOG_URL)
            return new Response("# Changelog");
          return new Response(null, {
            status: 307,
            headers: { location: target },
          });
        },
      }),
    ).rejects.toThrow("Refusing documentation URL");
    expect(calls).not.toContain(target);
  });
});
