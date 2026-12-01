import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGitAuthArgs,
  buildMemfsGitProxyArgs,
  buildNonInteractiveGitEnv,
  getAgentRootDir,
  getGitRemoteUrl,
  getMemoryRepoDir,
  isMemfsRemoteUrlForAgent,
  isRepairableMemfsRemoteUrl,
  maybeUpdateMemoryRemoteOrigin,
  normalizeCredentialBaseUrl,
  redactGitAuthInText,
  shouldConfigurePersistentMemfsCredentialHelper,
} from "@/agent/memory-git";
import { formatGitCredentialHelperPath } from "@/agent/memory-git-windows-credentials";
import { pullMemory, syncMemoryRepo } from "@/agent/memory-sync";
import {
  __orgCredentialsTestUtils,
  activateOrgCredentials,
} from "@/auth/org-credentials-session";
import { __testSetBackend, type Backend } from "@/backend";
import {
  __testOverrideGetClient,
  getMemfsServerUrl,
} from "@/backend/api/client";

const ORIGINAL_LETTA_BASE_URL = process.env.LETTA_BASE_URL;
const ORIGINAL_LETTA_MEMFS_BASE_URL = process.env.LETTA_MEMFS_BASE_URL;
const ORIGINAL_LETTA_DESKTOP_MODE = process.env.LETTA_DESKTOP_MODE;
const ORIGINAL_LETTA_MEMFS_GIT_PROXY_BASE_URL =
  process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL;
const ORIGINAL_LETTA_API_KEY = process.env.LETTA_API_KEY;

let tempDirs: string[] = [];

afterEach(() => {
  __orgCredentialsTestUtils.reset();
  __testSetBackend(null);
  __testOverrideGetClient(null);

  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];

  if (ORIGINAL_LETTA_BASE_URL === undefined) {
    delete process.env.LETTA_BASE_URL;
  } else {
    process.env.LETTA_BASE_URL = ORIGINAL_LETTA_BASE_URL;
  }

  if (ORIGINAL_LETTA_MEMFS_BASE_URL === undefined) {
    delete process.env.LETTA_MEMFS_BASE_URL;
  } else {
    process.env.LETTA_MEMFS_BASE_URL = ORIGINAL_LETTA_MEMFS_BASE_URL;
  }

  if (ORIGINAL_LETTA_DESKTOP_MODE === undefined) {
    delete process.env.LETTA_DESKTOP_MODE;
  } else {
    process.env.LETTA_DESKTOP_MODE = ORIGINAL_LETTA_DESKTOP_MODE;
  }

  if (ORIGINAL_LETTA_MEMFS_GIT_PROXY_BASE_URL === undefined) {
    delete process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL;
  } else {
    process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL =
      ORIGINAL_LETTA_MEMFS_GIT_PROXY_BASE_URL;
  }

  if (ORIGINAL_LETTA_API_KEY === undefined) {
    delete process.env.LETTA_API_KEY;
  } else {
    process.env.LETTA_API_KEY = ORIGINAL_LETTA_API_KEY;
  }
});

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "memory-git-auth-"));
  tempDirs.push(dir);
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeBareGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "memory-git-remote-"));
  tempDirs.push(dir);
  execSync("git init --bare -b main", { cwd: dir, stdio: "ignore" });
  return dir;
}

function commitFile(repo: string, fileName: string, content: string): string {
  writeFileSync(join(repo, fileName), content, "utf-8");
  git(repo, `add ${fileName}`);
  git(repo, `commit -m ${fileName}`);
  return git(repo, "rev-parse HEAD").trim();
}

function makeSyncedRepo(): { repo: string; remote: string } {
  const remote = makeBareGitRepo();
  const repo = makeGitRepo();
  git(repo, "config user.name Test");
  git(repo, "config user.email test@example.com");
  git(repo, `remote add origin ${remote}`);
  commitFile(repo, "initial.md", "initial");
  git(repo, "push -u origin main");
  return { repo, remote };
}

function cloneRepo(remote: string): string {
  const repo = mkdtempSync(join(tmpdir(), "memory-git-clone-"));
  tempDirs.push(repo);
  execSync(`git clone ${remote} .`, { cwd: repo, stdio: "ignore" });
  git(repo, "config user.name Test");
  git(repo, "config user.email test@example.com");
  return repo;
}

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitOrEmpty(cwd: string, args: string): string {
  try {
    return git(cwd, args);
  } catch {
    return "";
  }
}

describe("normalizeCredentialBaseUrl", () => {
  test("normalizes Letta Cloud URL to origin", () => {
    expect(normalizeCredentialBaseUrl("https://api.letta.com")).toBe(
      "https://api.letta.com",
    );
  });

  describe("getGitRemoteUrl", () => {
    test("builds remote URL from provided base URL", () => {
      expect(getGitRemoteUrl("agent-123", "http://localhost:51338/")).toBe(
        "http://localhost:51338/v1/git/agent-123/state.git",
      );
    });

    test("prefers LETTA_MEMFS_BASE_URL over LETTA_BASE_URL when base URL is omitted", () => {
      process.env.LETTA_BASE_URL = "http://localhost:51338";
      process.env.LETTA_MEMFS_BASE_URL = "https://selfhost.example.com";
      expect(getGitRemoteUrl("agent-123")).toBe(
        "https://selfhost.example.com/v1/git/agent-123/state.git",
      );
    });

    test("defaults to api.letta.com when LETTA_MEMFS_BASE_URL is unset, even if LETTA_BASE_URL is localhost", () => {
      process.env.LETTA_BASE_URL = "http://localhost:51338";
      delete process.env.LETTA_MEMFS_BASE_URL;
      delete process.env.LETTA_DESKTOP_MODE;
      expect(getGitRemoteUrl("agent-123")).toBe(
        "https://api.letta.com/v1/git/agent-123/state.git",
      );
    });

    test("keeps canonical memfs URL stable in desktop proxy transport sessions", () => {
      process.env.LETTA_BASE_URL = "http://localhost:51338";
      delete process.env.LETTA_MEMFS_BASE_URL;
      process.env.LETTA_DESKTOP_MODE = "1";
      process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:51338";

      expect(getMemfsServerUrl()).toBe("https://api.letta.com");
      expect(getGitRemoteUrl("agent-123")).toBe(
        "https://api.letta.com/v1/git/agent-123/state.git",
      );
    });

    test("uses desktop proxy as a transient git transport rewrite for network commands", () => {
      process.env.LETTA_BASE_URL = "http://localhost:51338";
      delete process.env.LETTA_MEMFS_BASE_URL;
      process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:51338";

      expect(buildMemfsGitProxyArgs(["push"])).toEqual([
        "-c",
        "url.http://localhost:51338/v1/git/.insteadOf=https://api.letta.com/v1/git/",
      ]);
      expect(buildMemfsGitProxyArgs(["pull", "--ff-only"])).toEqual([
        "-c",
        "url.http://localhost:51338/v1/git/.insteadOf=https://api.letta.com/v1/git/",
      ]);
    });

    test("does not apply desktop proxy rewrite to local git config reads", () => {
      delete process.env.LETTA_MEMFS_BASE_URL;
      process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:51338";

      expect(buildMemfsGitProxyArgs(["remote", "get-url", "origin"])).toEqual(
        [],
      );
      expect(buildMemfsGitProxyArgs(["config", "--local", "--list"])).toEqual(
        [],
      );
      expect(buildMemfsGitProxyArgs(["status", "--porcelain"])).toEqual([]);
    });

    test("does not proxy explicit self-hosted memfs URLs", () => {
      process.env.LETTA_MEMFS_BASE_URL = "https://selfhost.example.com";
      process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:51338";

      expect(buildMemfsGitProxyArgs(["push"])).toEqual([]);
      expect(getGitRemoteUrl("agent-123")).toBe(
        "https://selfhost.example.com/v1/git/agent-123/state.git",
      );
    });

    test("does not persist credential helpers when desktop proxy transport is active", () => {
      delete process.env.LETTA_MEMFS_BASE_URL;
      process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:51338";

      expect(shouldConfigurePersistentMemfsCredentialHelper()).toBe(false);
    });
  });

  describe("isMemfsRemoteUrlForAgent", () => {
    test("returns true for this agent's memfs HTTP URL", () => {
      expect(
        isMemfsRemoteUrlForAgent(
          "http://localhost:51338/v1/git/agent-123/state.git/",
          "agent-123",
        ),
      ).toBe(true);
    });

    test("returns false for different agent ID", () => {
      expect(
        isMemfsRemoteUrlForAgent(
          "http://localhost:51338/v1/git/agent-999/state.git",
          "agent-123",
        ),
      ).toBe(false);
    });

    test("returns false for non-memfs remotes", () => {
      expect(isMemfsRemoteUrlForAgent("/tmp/remote.git", "agent-123")).toBe(
        false,
      );
    });

    test("recognizes malformed but repairable memfs remotes", () => {
      expect(
        isRepairableMemfsRemoteUrl(
          "http://localhost:57294/v1/git",
          "agent-123",
        ),
      ).toBe(true);
      expect(
        isRepairableMemfsRemoteUrl(
          "http://localhost:57294/v1/git/agent-123",
          "agent-123",
        ),
      ).toBe(true);
      expect(
        isRepairableMemfsRemoteUrl(
          "http://localhost:57294/v1/git/agent-999/state.git",
          "agent-123",
        ),
      ).toBe(false);
    });
  });

  test("strips trailing slashes", () => {
    expect(normalizeCredentialBaseUrl("https://api.letta.com///")).toBe(
      "https://api.letta.com",
    );
  });

  test("drops path/query/fragment and keeps origin", () => {
    expect(
      normalizeCredentialBaseUrl(
        "https://api.letta.com/custom/path?foo=bar#fragment",
      ),
    ).toBe("https://api.letta.com");
  });

  test("preserves explicit port", () => {
    expect(normalizeCredentialBaseUrl("http://localhost:8283/v1/")).toBe(
      "http://localhost:8283",
    );
  });

  test("falls back to trimmed value when URL parsing fails", () => {
    expect(normalizeCredentialBaseUrl("not-a-valid-url///")).toBe(
      "not-a-valid-url",
    );
  });
});

describe("formatGitCredentialHelperPath", () => {
  test("normalizes slashes and escapes whitespace for helper command parsing", () => {
    expect(
      formatGitCredentialHelperPath(
        String.raw`C:\Users\Jane Doe\.letta\agents\agent-1\memory\.git\letta-credential-helper.cmd`,
      ),
    ).toBe(
      "C:/Users/Jane\\ Doe/.letta/agents/agent-1/memory/.git/letta-credential-helper.cmd",
    );
  });
});

describe("git auth hardening", () => {
  test("auth args pass Basic auth and suppress inherited credential helpers", () => {
    const args = buildGitAuthArgs("token-123");

    expect(args.slice(0, 2)).toEqual(["-c", "credential.helper="]);
    expect(args).toContain("core.askPass=");
    expect(args.join("\n")).toContain("http.extraHeader=Authorization: Basic");
  });

  test("does NOT add hosted routing header when LETTA_MEMFS_BACKEND is unset", () => {
    const args = buildGitAuthArgs("token-123", { PATH: "/usr/bin" });
    expect(args.join("\n")).not.toContain("x-letta-memfs-backend");
  });

  test("adds hosted routing header when LETTA_MEMFS_BACKEND=hosted", () => {
    const args = buildGitAuthArgs("token-123", {
      LETTA_MEMFS_BACKEND: "hosted",
    });
    expect(args.join("\n")).toContain(
      "http.extraHeader=x-letta-memfs-backend: hosted",
    );
  });

  test("does NOT add hosted routing header for other LETTA_MEMFS_BACKEND values", () => {
    for (const value of ["memfs-py", "dual", "HOSTED", ""]) {
      const args = buildGitAuthArgs("token-123", {
        LETTA_MEMFS_BACKEND: value,
      });
      expect(args.join("\n")).not.toContain("x-letta-memfs-backend");
    }
  });

  test("git env disables terminal and Git Credential Manager prompts", () => {
    const env = buildNonInteractiveGitEnv({ PATH: "/usr/bin" });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GCM_INTERACTIVE).toBe("never");
    expect(env.GIT_ASKPASS).toBe("");
    expect(env.SSH_ASKPASS).toBe("");
  });

  test("redacts MemFS Authorization headers from git failure text", () => {
    const secret = "sk-let-test-secret-123";
    const encoded = Buffer.from(`letta:${secret}`).toString("base64");
    const message = `Command failed: git -c credential.helper= -c core.askPass= -c http.extraHeader=Authorization: Basic ${encoded} clone https://api.letta.com/v1/git/agent-123/state.git .\nfatal: destination path '.' already exists and is not an empty directory.`;

    const redacted = redactGitAuthInText(message);

    expect(redacted).toContain(
      "http.extraHeader=Authorization: Basic <redacted>",
    );
    expect(redacted).not.toContain(encoded);
    expect(redacted).not.toContain(secret);
  });

  test("redacts bearer headers and credential helper passwords", () => {
    const secret = "sk-let-test-secret-456";
    const message = `Error: Authorization: Bearer ${secret}\ngit config credential.https://api.letta.com.helper !f() { echo "username=letta"; echo "password=${secret}"; }; f\n    at runGit (memoryGit.ts:1:1)`;

    const redacted = redactGitAuthInText(message);

    expect(redacted).toContain("Authorization: Bearer <redacted>");
    expect(redacted).toContain("password=<redacted>");
    expect(redacted).not.toContain(secret);
  });
});

describe("maybeUpdateMemoryRemoteOrigin", () => {
  test("updates stale memfs origin URL and clears stale origin pushurl", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";
    const staleOrigin = getGitRemoteUrl(agentId, "http://localhost:50864");
    const expectedOrigin = getGitRemoteUrl(agentId, "https://api.letta.com");

    process.env.LETTA_BASE_URL = "https://api.letta.com";
    git(repo, `remote add origin ${staleOrigin}`);
    git(repo, `config --local remote.origin.pushurl ${staleOrigin}`);

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      expectedOrigin,
    );
    expect(
      gitOrEmpty(repo, "config --local --get-all remote.origin.pushurl"),
    ).toBe("");
  });

  test("repairs stale desktop proxy origin back to canonical cloud while proxy transport is active", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";
    const staleOrigin = getGitRemoteUrl(agentId, "http://localhost:50864");

    process.env.LETTA_BASE_URL = "http://localhost:54085";
    process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:54085";
    delete process.env.LETTA_MEMFS_BASE_URL;
    git(repo, `remote add origin ${staleOrigin}`);

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      "https://api.letta.com/v1/git/agent-123/state.git",
    );
  });

  test("repairs malformed memfs origin missing agent and repo path", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";

    process.env.LETTA_BASE_URL = "http://localhost:54085";
    process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:54085";
    delete process.env.LETTA_MEMFS_BASE_URL;
    git(repo, "remote add origin http://localhost:54085/v1/git");

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      "https://api.letta.com/v1/git/agent-123/state.git",
    );
  });

  test("repairs legacy memfs origin missing state.git suffix", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";

    process.env.LETTA_BASE_URL = "https://api.letta.com";
    git(repo, "remote add origin https://api.letta.com/v1/git/agent-123");

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      "https://api.letta.com/v1/git/agent-123/state.git",
    );
  });

  test("clears origin pushurl even when origin URL is already current", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";
    const expectedOrigin = getGitRemoteUrl(agentId, "https://api.letta.com");
    const stalePushUrl = getGitRemoteUrl(agentId, "http://localhost:50864");

    process.env.LETTA_BASE_URL = "https://api.letta.com";
    git(repo, `remote add origin ${expectedOrigin}`);
    git(repo, `config --local remote.origin.pushurl ${stalePushUrl}`);

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      expectedOrigin,
    );
    expect(
      gitOrEmpty(repo, "config --local --get-all remote.origin.pushurl"),
    ).toBe("");
  });

  test("clears non-memfs pushurl when origin is this agent's memfs remote", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";
    const expectedOrigin = getGitRemoteUrl(agentId, "https://api.letta.com");

    process.env.LETTA_BASE_URL = "https://api.letta.com";
    git(repo, `remote add origin ${expectedOrigin}`);
    git(
      repo,
      "config --local remote.origin.pushurl git@github.com:example/not-origin.git",
    );

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      expectedOrigin,
    );
    expect(
      gitOrEmpty(repo, "config --local --get-all remote.origin.pushurl"),
    ).toBe("");
  });

  test("leaves non-memfs origins and pushurls untouched", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";
    const origin = "git@github.com:example/memory.git";
    const pushUrl = "git@github.com:example/memory-push.git";

    process.env.LETTA_BASE_URL = "https://api.letta.com";
    git(repo, `remote add origin ${origin}`);
    git(repo, `config --local remote.origin.pushurl ${pushUrl}`);

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(origin);
    expect(
      git(repo, "config --local --get-all remote.origin.pushurl").trim(),
    ).toBe(pushUrl);
  });

  test("updates stale memfs origin to LETTA_MEMFS_BASE_URL when proxy LETTA_BASE_URL differs", async () => {
    const repo = makeGitRepo();
    const agentId = "agent-123";
    const staleOrigin = getGitRemoteUrl(agentId, "http://localhost:50864");
    const expectedOrigin = getGitRemoteUrl(
      agentId,
      "https://selfhost.example.com",
    );

    process.env.LETTA_BASE_URL = "http://localhost:54085";
    process.env.LETTA_MEMFS_BASE_URL = "https://selfhost.example.com";
    git(repo, `remote add origin ${staleOrigin}`);
    git(repo, `config --local remote.origin.pushurl ${staleOrigin}`);

    await maybeUpdateMemoryRemoteOrigin(repo, agentId);

    expect(git(repo, "config --get remote.origin.url").trim()).toBe(
      expectedOrigin,
    );
    expect(
      gitOrEmpty(repo, "config --local --get-all remote.origin.pushurl"),
    ).toBe("");
  });
});

describe("pullMemory recovery", () => {
  test("repairs multiple upstream branches before pulling", async () => {
    const remote = makeBareGitRepo();
    const source = cloneRepo(remote);
    commitFile(source, "remote.md", "remote memory");
    git(source, "push -u origin main");

    const agentId = `agent-test-${Date.now()}`;
    const agentRoot = getAgentRootDir(agentId);
    tempDirs.push(agentRoot);
    mkdirSync(agentRoot, { recursive: true });
    const memoryDir = getMemoryRepoDir(agentId);
    execFileSync("git", ["clone", remote, memoryDir], { stdio: "ignore" });
    git(memoryDir, "config --add branch.main.merge refs/heads/other");

    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({
      apiKey: "test-token",
    }));

    const result = await pullMemory(agentId);

    expect(result.updated).toBe(false);
    expect(result.summary).toBe("Already up to date");
    expect(git(memoryDir, "config --get-all branch.main.merge").trim()).toBe(
      "refs/heads/main",
    );
    expect(git(memoryDir, "config --get-all branch.main.remote").trim()).toBe(
      "origin",
    );
  });

  test("recovers clean unrelated local memory history by resetting to origin/main", async () => {
    const remote = makeBareGitRepo();
    const source = cloneRepo(remote);
    commitFile(source, "remote.md", "remote memory");
    git(source, "push -u origin main");

    const agentId = `agent-test-${Date.now()}`;
    const agentRoot = getAgentRootDir(agentId);
    tempDirs.push(agentRoot);
    const memoryDir = getMemoryRepoDir(agentId);
    mkdirSync(memoryDir, { recursive: true });
    execSync("git init -b main", { cwd: memoryDir, stdio: "ignore" });
    git(memoryDir, "config user.name Test");
    git(memoryDir, "config user.email test@example.com");
    git(memoryDir, `remote add origin ${remote}`);
    commitFile(memoryDir, "local.md", "local placeholder");
    git(memoryDir, "fetch origin main");
    git(memoryDir, "branch --set-upstream-to origin/main main");

    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({
      apiKey: "test-token",
    }));

    const result = await pullMemory(agentId);

    expect(result.updated).toBe(true);
    expect(result.summary).toContain("Recovered memory repo by resetting");
    expect(existsSync(join(memoryDir, "remote.md"))).toBe(true);
    expect(existsSync(join(memoryDir, "local.md"))).toBe(false);
  });
});

describe("credential helper reset", () => {
  async function refreshCredentialConfig(
    repo: string,
    options: { proxy?: boolean } = {},
  ): Promise<void> {
    process.env.LETTA_BASE_URL = "https://api.letta.com";
    delete process.env.LETTA_MEMFS_BASE_URL;
    delete process.env.LETTA_DESKTOP_MODE;
    if (options.proxy) {
      process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL = "http://localhost:51338";
    } else {
      delete process.env.LETTA_MEMFS_GIT_PROXY_BASE_URL;
    }
    process.env.LETTA_API_KEY = "fresh-token";
    __testOverrideGetClient(async () => ({
      apiKey: "fresh-token",
    }));

    await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });
  }

  test("resets inherited helpers before the repo-local Letta helper", async () => {
    const { repo } = makeSyncedRepo();

    await refreshCredentialConfig(repo);
    await refreshCredentialConfig(repo);

    const key = "credential.https://api.letta.com.helper";
    const helpers = git(repo, `config --local --get-all ${key}`)
      .replaceAll("\r\n", "\n")
      .replace(/\n$/, "")
      .split("\n");
    expect(helpers).toHaveLength(2);
    expect(helpers[0]).toBe("");

    const globalConfig = join(repo, "global.gitconfig");
    const systemConfig = join(repo, "system.gitconfig");
    writeFileSync(
      globalConfig,
      '[credential]\n\thelper = "!f() { echo username=stale; echo password=stale-keychain-token; }; f"\n',
      "utf-8",
    );
    writeFileSync(systemConfig, "", "utf-8");

    const filled = execSync("git credential fill", {
      cwd: repo,
      encoding: "utf-8",
      input: "protocol=https\nhost=api.letta.com\n\n",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_TERMINAL_PROMPT: "0",
      },
    });

    expect(filled).toContain("username=letta");
    expect(filled).toContain("password=fresh-token");
    expect(filled).not.toContain("stale-keychain-token");
  });

  test("desktop proxy mode clears both reset and helper entries", async () => {
    const { repo } = makeSyncedRepo();
    const key = "credential.https://api.letta.com.helper";
    git(repo, `config --local --add ${key} ""`);
    execFileSync(
      "git",
      [
        "config",
        "--local",
        "--add",
        key,
        "!f() { echo username=stale; echo password=stale; }; f",
      ],
      { cwd: repo },
    );

    await refreshCredentialConfig(repo, { proxy: true });

    expect(gitOrEmpty(repo, `config --local --get-all ${key}`)).toBe("");
  });

  test("org credential session suppresses persistent helpers and clears stale entries", async () => {
    const { repo } = makeSyncedRepo();
    const key = "credential.https://api.letta.com.helper";
    git(repo, `config --local --add ${key} ""`);
    execFileSync(
      "git",
      [
        "config",
        "--local",
        "--add",
        key,
        "!f() { echo username=stale; echo password=stale; }; f",
      ],
      { cwd: repo, windowsHide: true },
    );

    activateOrgCredentials("org-123", "device-123", {
      apiKey: "org-session-token",
    });
    expect(shouldConfigurePersistentMemfsCredentialHelper()).toBe(false);

    await refreshCredentialConfig(repo);

    expect(gitOrEmpty(repo, `config --local --get-all ${key}`)).toBe("");
  });
});

describe("syncMemoryRepo", () => {
  test("pushes clean pending memory commits after a turn", async () => {
    const { repo, remote } = makeSyncedRepo();
    const localSha = commitFile(repo, "local.md", "local");
    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({
      apiKey: "test-token",
    }));

    const result = await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("pushed");
    expect(git(repo, "rev-list --count @{u}..HEAD").trim()).toBe("0");
    expect(
      execSync(`git --git-dir ${remote} rev-parse main`, {
        encoding: "utf-8",
      }).trim(),
    ).toBe(localSha);
  });

  test("validates the combined memory tree in a worktree without touching live checkout", async () => {
    const remote = makeBareGitRepo();
    const repo = makeGitRepo();
    git(repo, "config user.name Test");
    git(repo, "config user.email test@example.com");
    git(repo, `remote add origin ${remote}`);
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, ".memfs.config.json"),
      `${JSON.stringify({ version: 1, maxCoreMemoryCharacters: 12 })}\n`,
    );
    git(repo, "add MEMORY.md .memfs.config.json");
    git(repo, "commit -m initial-memory");
    git(repo, "push -u origin main");

    const localSha = commitFile(repo, "local.md", "l\n");
    const other = cloneRepo(remote);
    const remoteSha = commitFile(other, "remote.md", "r\n");
    git(other, "push origin main");
    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({ apiKey: "test-token" }));

    const result = await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("push_failed");
    expect(result.summary).toContain(
      "core memory: 13 characters exceeds 12 from maxCoreMemoryCharacters",
    );
    expect(git(repo, "rev-parse HEAD").trim()).toBe(localSha);
    expect(
      execSync(`git --git-dir ${remote} rev-parse main`, {
        encoding: "utf-8",
      }).trim(),
    ).toBe(remoteSha);
  });

  test("does not push an invalid committed memory tree", async () => {
    const remote = makeBareGitRepo();
    const repo = makeGitRepo();
    git(repo, "config user.name Test");
    git(repo, "config user.email test@example.com");
    git(repo, `remote add origin ${remote}`);
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, ".memfs.config.json"),
      `${JSON.stringify({ version: 1, maxCoreMemoryCharacters: 10 })}\n`,
    );
    git(repo, "add MEMORY.md .memfs.config.json");
    git(repo, "commit -m initial-memory");
    git(repo, "push -u origin main");
    const remoteSha = git(repo, "rev-parse origin/main").trim();
    commitFile(repo, "local.md", "l\n");
    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({ apiKey: "test-token" }));

    const result = await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("push_failed");
    expect(result.summary).toContain(
      "core memory: 11 characters exceeds 10 from maxCoreMemoryCharacters",
    );
    expect(
      execSync(`git --git-dir ${remote} rev-parse main`, {
        encoding: "utf-8",
      }).trim(),
    ).toBe(remoteSha);
  });

  test("pushes a valid HEAD even when an unpublished intermediate commit is invalid", async () => {
    const remote = makeBareGitRepo();
    const repo = makeGitRepo();
    git(repo, "config user.name Test");
    git(repo, "config user.email test@example.com");
    git(repo, `remote add origin ${remote}`);
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, ".memfs.config.json"),
      `${JSON.stringify({ version: 1, maxCoreMemoryCharacters: 10 })}\n`,
    );
    git(repo, "add MEMORY.md .memfs.config.json");
    git(repo, "commit -m initial-memory");
    git(repo, "push -u origin main");
    const invalidSha = commitFile(repo, "local.md", "l\n");
    const headSha = commitFile(repo, "MEMORY.md", "# M\n");
    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({ apiKey: "test-token" }));

    const result = await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("pushed");
    expect(
      execSync(`git --git-dir ${remote} rev-parse main`, {
        encoding: "utf-8",
      }).trim(),
    ).toBe(headSha);
    expect(
      execSync(`git --git-dir ${remote} rev-parse main~1`, {
        encoding: "utf-8",
      }).trim(),
    ).toBe(invalidSha);
  });

  test("pushes committed work even when an untracked file is present", async () => {
    const { repo, remote } = makeSyncedRepo();
    const localSha = commitFile(repo, "committed.md", "saved");
    writeFileSync(join(repo, "stray.md"), "untracked", "utf-8");
    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({
      apiKey: "test-token",
    }));

    const result = await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("pushed");
    expect(
      execSync(`git --git-dir ${remote} rev-parse main`, {
        encoding: "utf-8",
      }).trim(),
    ).toBe(localSha);
    expect(readFileSync(join(repo, "stray.md"), "utf-8")).toBe("untracked");
  });

  test("aborts an unfinished merge in the live directory and returns clean when synced", async () => {
    const { repo } = makeSyncedRepo();
    const head = git(repo, "rev-parse HEAD").trim();
    writeFileSync(join(repo, ".git", "MERGE_HEAD"), `${head}\n`, "utf-8");
    process.env.LETTA_API_KEY = "test-token";
    __testOverrideGetClient(async () => ({
      apiKey: "test-token",
    }));

    const result = await syncMemoryRepo({
      agentId: "agent-123",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("clean");
    expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(false);
  });

  test("skips remote push for local backend memory repos", async () => {
    const { repo } = makeSyncedRepo();
    commitFile(repo, "local-only.md", "local");
    __testSetBackend({
      capabilities: { localMemfs: true, remoteMemfs: false },
    } as unknown as Backend);

    const result = await syncMemoryRepo({
      agentId: "agent-local",
      repoDir: repo,
      allowRepair: false,
    });

    expect(result.status).toBe("skipped");
    expect(git(repo, "rev-list --count @{u}..HEAD").trim()).toBe("1");
  });
});
