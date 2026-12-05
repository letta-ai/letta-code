import {
  findLatestStableReleaseAfter,
  listStableReleases,
  type Release,
} from "./release-analysis.ts";

function release(tag: string, publishedAt: string): Release {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/openai/codex/releases/tag/${tag}`,
    body: `Notes for ${tag}`,
    published_at: publishedAt,
  };
}

const STABLES = [
  release("rust-v0.1.0", "2026-08-01T00:00:00Z"),
  release("rust-v0.2.0", "2026-08-02T00:00:00Z"),
  release("rust-v0.3.0", "2026-08-03T00:00:00Z"),
];

describe("Codex stable release range", () => {
  test("fails instead of skipping an unavailable cursor", () => {
    expect(() => findLatestStableReleaseAfter(STABLES, "rust-v0.0.9")).toThrow(
      "Could not find terminal release rust-v0.0.9",
    );
  });
});

describe("Codex GitHub release fetch", () => {
  test("stops after the bounded retry budget", async () => {
    const sleeps: number[] = [];
    let requests = 0;

    const result = listStableReleases({
      fetchImpl: (async () => {
        requests++;
        return new Response("Gateway Timeout", { status: 504 });
      }) as typeof fetch,
      sleep: async (delayMs) => {
        sleeps.push(delayMs);
      },
    });

    await expect(result).rejects.toThrow(
      "GitHub releases API failed (504): Gateway Timeout",
    );
    expect(requests).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("stops retrying disconnected bodies at the existing budget", async () => {
    const sleeps: number[] = [];
    let requests = 0;
    const result = listStableReleases({
      fetchImpl: (async () => {
        requests++;
        return new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new TypeError("fetch failed: ECONNRESET"));
            },
          }),
        );
      }) as typeof fetch,
      sleep: async (delayMs) => {
        sleeps.push(delayMs);
      },
    });

    await expect(result).rejects.toThrow("after 3 attempts");
    expect(requests).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("does not retry malformed JSON", async () => {
    const sleeps: number[] = [];
    let requests = 0;
    const result = listStableReleases({
      fetchImpl: (async () => {
        requests++;
        return new Response("not JSON");
      }) as typeof fetch,
      sleep: async (delayMs) => {
        sleeps.push(delayMs);
      },
    });

    await expect(result).rejects.toBeInstanceOf(SyntaxError);
    expect(requests).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
