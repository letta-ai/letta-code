import { expect, spyOn, test } from "bun:test";
import Letta from "@letta-ai/letta-client";
import { APIBackend } from "@/backend";
import { runMessagesSubcommand } from "./messages";

const date = (n: number) =>
  new Date(Date.UTC(2025, 0, 1, 0, 0, n)).toISOString();

async function list(args: string[], pages: number[][]) {
  const queries: URLSearchParams[] = [];
  const client = new Letta({
    apiKey: "test-key",
    baseURL: "https://example.test",
    fetch: async (url) => {
      const page = pages[queries.length] ?? [];
      queries.push(new URL(String(url)).searchParams);
      return Response.json(page.map((n) => ({ id: String(n), date: date(n) })));
    },
  });
  const stdout = spyOn(console, "log").mockImplementation(() => {});
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runMessagesSubcommand(
      ["list", "--agent", "agent-1", ...args],
      {
        initializeSettings: async () => {},
        getBackend: () => new APIBackend({ getClient: async () => client }),
      },
    );
    const warning = stderr.mock.calls.flat().join(" ");
    expect(code, warning).toBe(0);
    const messages: { id: string }[] = JSON.parse(stdout.mock.calls[0]?.[0]);
    return { queries, warning, ids: messages.map((m) => Number(m.id)) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

const page = Array.from({ length: 200 }, (_, i) => i + 1);

test("default descending order counts 20 matches beyond the first page", async () => {
  const result = await list(
    ["--end-date", date(30), "--after", "5"],
    [page.map((n) => 231 - n), page.slice(5, 30).reverse()],
  );
  expect(result.ids).toEqual(page.slice(10, 30));
  expect(result.queries[1]?.get("before")).toBe("31");
  expect(result.queries[1]?.get("after")).toBe("5");
  expect(result.warning).toBe("");
});

test.each(["asc", "desc"])(
  "%s stops at the far boundary of an inclusive window",
  async (order) => {
    const pages = [[...page], page.map((n) => n + 200)];
    const asc = order === "asc";
    const start = asc ? 210 : 185;
    const result = await list(
      [
        "--conversation",
        "conv-1",
        "--order",
        order,
        "--start-date",
        date(start),
        "--end-date",
        date(start + 5),
      ],
      asc ? pages : pages.reverse().map((p) => p.reverse()),
    );
    expect(result.ids).toEqual([
      start,
      start + 1,
      start + 2,
      start + 3,
      start + 4,
      start + 5,
    ]);
    expect(result.queries).toHaveLength(2);
    expect(result.queries[1]?.get("after")).toBe(asc ? "200" : "201");
    expect(result.warning).toBe("");
  },
);

test("warns when the scan ends before reaching the window", async () => {
  const result = await list(
    ["--end-date", date(0), "--max-pages", "1"],
    [[...page].reverse()],
  );
  expect(result.ids).toEqual([]);
  expect(result.warning).toContain("truncated");
});

test("large limits fetch the remainder in a second request", async () => {
  const result = await list(
    ["--limit", "203", "--order", "asc"],
    [page, [201, 202, 203]],
  );
  expect(result.queries.map((q) => q.get("limit"))).toEqual(["200", "3"]);
  expect(result.ids).toEqual([...page, 201, 202, 203]);
  expect(result.warning).toBe("");
});

test("explicit limits count matches across overlapping pages", async () => {
  const result = await list(
    ["--start-date", date(200), "--order", "asc", "--limit", "2"],
    [page, [200, 201, 202]],
  );
  expect(result.ids).toEqual([200, 201]);
  expect(result.warning).toBe("");
});

test("a repeated cursor stops the scan with a warning", async () => {
  const result = await list(
    ["--start-date", date(201), "--order", "asc"],
    [page, page],
  );
  expect(result.queries).toHaveLength(2);
  expect(result.ids).toEqual([]);
  expect(result.warning).toContain("truncated");
});
