import { expect, test } from "bun:test";
import { withNativeCliPath } from "./native-cli-env";

test("macOS workers search user installs before both Homebrew prefixes", () => {
  const env = { HOME: "/Users/dev", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  expect(withNativeCliPath(env, "darwin").PATH).toBe(
    `${env.PATH}:/Users/dev/.local/bin:/opt/homebrew/bin:/usr/local/bin`,
  );
});

test("macOS workers keep configured Homebrew precedence without duplicates", () => {
  const env = {
    HOME: "/Users/dev",
    PATH: "/usr/local/bin:/custom/bin:/opt/homebrew/bin:/usr/bin",
  };
  const result = withNativeCliPath(env, "darwin");
  expect(result.PATH).toBe(`${env.PATH}:/Users/dev/.local/bin`);
  expect(withNativeCliPath(result, "darwin")).toEqual(result);
});

test("Linux workers only append the user install directory", () => {
  const env = { HOME: "/home/dev", PATH: "/usr/bin:/bin" };
  expect(withNativeCliPath(env, "linux").PATH).toBe(
    "/usr/bin:/bin:/home/dev/.local/bin",
  );
});

test("Windows workers preserve case-insensitive search order", () => {
  const env = {
    Path: "C:\\Windows;C:\\USERS\\DEV\\.LOCAL\\BIN",
    USERPROFILE: "C:\\Users\\Dev",
    LOCALAPPDATA: "D:\\Local",
  };
  expect(withNativeCliPath(env, "win32").Path).toBe(
    `${env.Path};D:\\Local\\agy\\bin`,
  );
});
