import { expect, test } from "bun:test";
import { withNativeCliPath } from "./native-cli-env";

test("appends Windows install directories after existing search paths", () => {
  const env = {
    Path: "C:\\Windows;;C:\\USERS\\DEV\\.LOCAL\\BIN;",
    USERPROFILE: "C:\\Users\\Dev",
    HOME: "C:\\Other",
    LOCALAPPDATA: "D:\\Local",
  };
  expect(withNativeCliPath(env, "win32")).toEqual({
    ...env,
    Path: "C:\\Windows;C:\\USERS\\DEV\\.LOCAL\\BIN;D:\\Local\\agy\\bin",
  });
});

test("preserves an uppercase Windows PATH and falls back to the home directory", () => {
  const env = {
    PATH: "",
    Path: "C:\\Duplicate",
    HOME: "C:\\Users\\Dev",
  };
  expect(withNativeCliPath(env, "win32")).toEqual({
    HOME: env.HOME,
    PATH: "C:\\Users\\Dev\\.local\\bin;C:\\Users\\Dev\\AppData\\Local\\agy\\bin",
  });
});

test("adds a Windows Path when no key exists", () => {
  const env = { USERPROFILE: "C:\\Users\\Dev" };
  expect(withNativeCliPath(env, "win32")).toEqual({
    ...env,
    Path: "C:\\Users\\Dev\\.local\\bin;C:\\Users\\Dev\\AppData\\Local\\agy\\bin",
  });
});

test("keeps POSIX search order and avoids appending the same path twice", () => {
  const env = { HOME: "/home/dev" };
  const result = withNativeCliPath(env, "linux");
  expect(result.PATH).toBe("/usr/bin:/bin:/home/dev/.local/bin");
  expect(withNativeCliPath(result, "linux")).toEqual(result);
});
