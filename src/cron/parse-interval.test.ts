import { describe, expect, test } from "bun:test";
import {
  cronMatchesTime,
  isValidCron,
  parseAt,
  parseEvery,
} from "@/cron/parse-interval";

describe("parseEvery", () => {
  test("equivalent hourly intervals fire on the same schedule across midnight", () => {
    const hourly = parseEvery("5h");
    expect(hourly?.cron).toBe("0 */4 * * *");
    const minutes = parseEvery("300m");
    expect(
      cronMatchesTime(
        minutes?.cron ?? "",
        new Date("2026-04-02T04:00:00Z"),
        "UTC",
      ),
    ).toBe(true);
    expect(minutes).toEqual(hourly);
    expect(parseEvery("18000s")).toEqual(hourly);
    expect(parseEvery("120m")).toEqual(parseEvery("2h"));
    expect(parseEvery("2880m")).toEqual(parseEvery("48h"));
  });

  test("days — rejects steps with no legal day-of-month", () => {
    expect(parseEvery("32d")).toBeNull();
  });
});

describe("parseAt", () => {
  test("relative times require a positive interval and a representable date", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(parseAt("in 0m", now)).toBeNull();
    expect(parseAt("in -1h", now)).toBeNull();
    expect(parseAt("in 9007199254740992m", now)).toBeNull();
    expect(parseAt("in 2400000000h", now)).toBeNull();
    expect(parseAt("in 30 minutes", now)?.scheduledFor).toEqual(
      new Date("2026-01-01T00:30:00Z"),
    );
  });

  test("RFC 3339 timestamp requires a timezone and a future instant", () => {
    const now = new Date("2026-09-24T05:56:00Z");
    expect(parseAt("2026-09-24T09:00:00", now)).toBeNull();
    expect(parseAt("2026-09-23T09:00:00-07:00", now)).toBeNull();
  });

  test("RFC 3339 timestamp rejects normalized calendar and clock values", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(parseAt("2026-02-30T09:00:00-08:00", now)).toBeNull();
    expect(parseAt("2026-09-24T24:00:00-07:00", now)).toBeNull();
    expect(parseAt("2026-09-24T09:60:00-07:00", now)).toBeNull();
    expect(parseAt("2026-09-24T09:00:00-24:00", now)).toBeNull();
    expect(parseAt("2028-02-29T09:00:00-08:00", now)).not.toBeNull();
  });
});

describe("isValidCron", () => {
  test.each([
    "* * *",
    "abc * * * *",
    "1, * * * *",
    "5/10 * * * *",
    "60 * * * *",
    "0 0 0 * *",
    "0 0 * */13 *",
    "0 0 * * 8",
    "0-59/0 * * * *",
    "59-0 * * * *",
  ])("rejects invalid expression %s", (expression) => {
    expect(isValidCron(expression)).toBe(false);
  });
});

describe("cronMatchesTime", () => {
  test.each([
    ["0 0 */3 * *", "2026-03-03T00:00:00Z", true],
    ["0 0 */3 * *", "2026-03-01T00:00:00Z", false],
    ["0 0 * */3 *", "2026-03-01T00:00:00Z", true],
    ["0 0 * */3 *", "2026-01-01T00:00:00Z", false],
    ["0 0 */3,15 * *", "2026-03-15T00:00:00Z", true],
    ["0 0 */32,15 * *", "2026-03-15T00:00:00Z", true],
    ["0 0 */32 * *", "2026-03-01T00:00:00Z", false],
  ])("preserves legacy one-based steps for %s at %s", (expr, iso, expected) => {
    expect(cronMatchesTime(expr, new Date(iso), "UTC")).toBe(expected);
  });

  test("day-of-month and day-of-week OR semantics", () => {
    const date = new Date("2026-03-26T09:00:00");

    expect(cronMatchesTime("0 9 15 * 4", date)).toBe(true);

    expect(cronMatchesTime("0 9 26 * 1", date)).toBe(true);

    expect(cronMatchesTime("0 9 15 * 1", date)).toBe(false);

    expect(cronMatchesTime("0 9 26 * *", date)).toBe(true);
    expect(cronMatchesTime("0 9 15 * *", date)).toBe(false);

    expect(cronMatchesTime("0 9 * * 4", date)).toBe(true);
    expect(cronMatchesTime("0 9 * * 1", date)).toBe(false);
  });

  test("preserves the absolute minute across the host DST fallback fold", () => {
    const script = `
      import { cronMatchesTime } from "./src/cron/parse-interval";
      const secondOneThirty = new Date("2026-11-01T09:30:45Z");
      console.log(JSON.stringify({
        due: cronMatchesTime("30 9 * * *", secondOneThirty, "UTC"),
        previousHour: cronMatchesTime("30 8 * * *", secondOneThirty, "UTC"),
      }));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, TZ: "America/Los_Angeles" },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      due: true,
      previousHour: false,
    });
  });

  test("preserves wall-clock semantics across target-timezone DST", () => {
    const timezone = "America/Los_Angeles";
    const springForward = new Date("2026-03-08T10:00:00Z");
    expect(cronMatchesTime("0 2 * * *", springForward, timezone)).toBe(false);
    expect(cronMatchesTime("0 3 * * *", springForward, timezone)).toBe(true);

    const firstOne = new Date("2026-11-01T08:00:00Z");
    const secondOne = new Date("2026-11-01T09:00:00Z");
    expect(cronMatchesTime("0 1 * * *", firstOne, timezone)).toBe(true);
    expect(cronMatchesTime("0 1 * * *", secondOne, timezone)).toBe(true);
  });
});
