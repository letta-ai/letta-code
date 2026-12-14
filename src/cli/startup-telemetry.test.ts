import { describe, expect, test } from "bun:test";
import { formatStartupCommandForTelemetry } from "@/cli/startup-telemetry";

describe("formatStartupCommandForTelemetry", () => {
  test("drops headless prompt text and keeps flags with values", () => {
    expect(
      formatStartupCommandForTelemetry([
        "--backend",
        "local",
        "-p",
        "summarize the secret plan",
        "--model",
        "opus-4.5",
        "--output-format=stream-json",
        "--yolo",
      ]),
    ).toBe(
      "--backend local -p --model opus-4.5 --output-format=stream-json --yolo",
    );
    expect(
      formatStartupCommandForTelemetry([
        "--run",
        "-a",
        "agent-123",
        "do the thing",
      ]),
    ).toBe("--run -a agent-123");
  });

  test("drops system-custom values in both forms", () => {
    expect(
      formatStartupCommandForTelemetry([
        "--system-custom",
        "you are private",
        "--new",
      ]),
    ).toBe("--system-custom --new");
    expect(
      formatStartupCommandForTelemetry(["--system-custom=you are private"]),
    ).toBe("--system-custom");
  });

  test("drops everything after the option terminator", () => {
    expect(
      formatStartupCommandForTelemetry(["-p", "--", "--model", "not a flag"]),
    ).toBe("-p");
  });

  test("drops values of unknown flags", () => {
    expect(
      formatStartupCommandForTelemetry([
        "--unknown",
        "value",
        "--header=private",
        "--new",
      ]),
    ).toBe("--unknown --header --new");
  });

  test("omits freeform values and keeps allowlisted option values", () => {
    expect(
      formatStartupCommandForTelemetry([
        "--env",
        "PRIVATE=value",
        "--name=private",
        "--prompt=private",
        "--skills=/private/path",
        "--permission-mode",
        "plan",
        "--input-format=stream-json",
      ]),
    ).toBe(
      "--env --name --prompt --skills --permission-mode plan --input-format=stream-json",
    );
  });

  test("does not record attached text as a cluster of short flags", () => {
    expect(
      formatStartupCommandForTelemetry(["-Z=private", "-p=private", "--new"]),
    ).toBe("-Z -p --new");
  });
});
