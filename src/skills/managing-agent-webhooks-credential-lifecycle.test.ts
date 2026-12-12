import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgentWebhookBasicAuthorization,
  preserveCredentialFile,
  reserveCredentialFile,
  runAgentWebhookCli,
} from "@/skills/builtin/letta/managing-agent-webhooks/scripts/manage-agent-webhooks.mjs";

async function withWebhookEnvironment<T>(
  values: Record<string, string | undefined>,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("managing-agent-webhooks credential lifecycle", () => {
  test("rejects plaintext non-loopback runtime origins", async () => {
    await withWebhookEnvironment(
      {
        AGENT_ID: "agent-current",
        LETTA_API_KEY: "dummy-secret",
        LETTA_BASE_URL: "http://example.test",
      },
      async () => {
        await expect(runAgentWebhookCli(["list"])).rejects.toThrow(
          "Plaintext LETTA_BASE_URL is allowed only on loopback",
        );
      },
    );
  });

  test("refuses to overwrite a generated credential file", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-webhook-credential-"));
    const credentialOutput = join(root, "credential.json");
    await writeFile(credentialOutput, "keep me", "utf8");
    try {
      await withWebhookEnvironment(
        {
          AGENT_ID: "agent-current",
          LETTA_API_KEY: "dummy-secret",
          LETTA_BASE_URL: "http://127.0.0.1:1",
        },
        async () => {
          await expect(
            runAgentWebhookCli([
              "create",
              "--name",
              "Secured events",
              "--secure",
              "--credential-output",
              credentialOutput,
            ]),
          ).rejects.toThrow();
        },
      );
      expect(await readFile(credentialOutput, "utf8")).toBe("keep me");
      if (process.platform !== "win32") {
        const symlinkTarget = join(root, "target.json");
        const symlinkOutput = join(root, "credential-link.json");
        await writeFile(symlinkTarget, "target stays unchanged", "utf8");
        await symlink(symlinkTarget, symlinkOutput);
        await withWebhookEnvironment(
          {
            AGENT_ID: "agent-current",
            LETTA_API_KEY: "dummy-secret",
            LETTA_BASE_URL: "http://127.0.0.1:1",
          },
          async () => {
            await expect(
              runAgentWebhookCli([
                "create",
                "--name",
                "Symlink events",
                "--secure",
                "--credential-output",
                symlinkOutput,
              ]),
            ).rejects.toThrow();
          },
        );
        expect(await readFile(symlinkTarget, "utf8")).toBe(
          "target stays unchanged",
        );
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  test("preserves credentials after an ambiguous server failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-webhook-credential-"));
    const credentialOutput = join(root, "credential.json");
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.writeHead(500);
      response.end('{"message":"failed"}');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected a TCP test server address");
      }
      await withWebhookEnvironment(
        {
          AGENT_ID: "agent-current",
          LETTA_API_KEY: "dummy-secret",
          LETTA_BASE_URL: `http://127.0.0.1:${address.port}`,
        },
        async () => {
          let receivedError: unknown;
          try {
            await runAgentWebhookCli([
              "create",
              "--name",
              "Secured events",
              "--secure",
              "--credential-output",
              credentialOutput,
            ]);
          } catch (error) {
            receivedError = error;
          }
          expect(receivedError).toBeInstanceOf(Error);
          expect((receivedError as Error).message).toContain(
            "Webhook creation status is unknown or may have succeeded",
          );
          expect((receivedError as Error).message).toContain(credentialOutput);
          expect((receivedError as Error).message).toContain(
            "Run list and reconcile the webhook name before retrying",
          );
        },
      );
      expect(await Bun.file(credentialOutput).exists()).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await rm(root, { force: true, recursive: true });
    }
  });

  test("preserves credentials across reset and truncated-2xx ambiguity", async () => {
    for (const failureMode of ["reset", "truncated-2xx"] as const) {
      const root = await mkdtemp(join(tmpdir(), "agent-webhook-credential-"));
      const credentialOutput = join(root, "credential.json");
      let receivedSecurityKey = "";
      const server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        receivedSecurityKey = (JSON.parse(body) as { security_key: string })
          .security_key;
        if (failureMode === "reset") {
          request.socket.destroy();
          return;
        }
        response.writeHead(201, { "Content-Type": "application/json" });
        response.flushHeaders();
        response.write('{"webhook":');
        await new Promise((resolve) => setTimeout(resolve, 10));
        response.socket?.destroy();
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP test server address");
        }
        await withWebhookEnvironment(
          {
            AGENT_ID: "agent-current",
            LETTA_API_KEY: "dummy-secret",
            LETTA_BASE_URL: `http://127.0.0.1:${address.port}`,
          },
          async () => {
            let receivedError: unknown;
            try {
              await runAgentWebhookCli([
                "create",
                "--name",
                `Secured events ${failureMode}`,
                "--secure",
                "--credential-output",
                credentialOutput,
              ]);
            } catch (error) {
              receivedError = error;
            }
            expect(receivedError).toBeInstanceOf(Error);
            expect((receivedError as Error).message).toContain(
              "Webhook creation status is unknown or may have succeeded",
            );
            expect((receivedError as Error).message).toContain(
              credentialOutput,
            );
            expect((receivedError as Error).message).not.toContain(
              receivedSecurityKey,
            );
          },
        );
        expect(receivedSecurityKey).toHaveLength(32);
        expect(await Bun.file(credentialOutput).exists()).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { force: true, recursive: true });
      }
    }
  });

  test("removes credentials after a definitive rejection", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-webhook-credential-"));
    const credentialOutput = join(root, "credential.json");
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.writeHead(400);
      response.end('{"message":"invalid request"}');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected a TCP test server address");
      }
      await withWebhookEnvironment(
        {
          AGENT_ID: "agent-current",
          LETTA_API_KEY: "dummy-secret",
          LETTA_BASE_URL: `http://127.0.0.1:${address.port}`,
        },
        async () => {
          await expect(
            runAgentWebhookCli([
              "create",
              "--name",
              "Secured events",
              "--secure",
              "--credential-output",
              credentialOutput,
            ]),
          ).rejects.toThrow(
            'HTTP 400 Bad Request: {"message":"invalid request"}',
          );
        },
      );
      expect(await Bun.file(credentialOutput).exists()).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await rm(root, { force: true, recursive: true });
    }
  });

  test("redacts reflected credentials from management errors", async () => {
    for (const responseMode of ["nested-json", "string"] as const) {
      const root = await mkdtemp(join(tmpdir(), "agent-webhook-credential-"));
      const credentialOutput = join(root, "credential.json");
      let receivedSecurityKey = "";
      let receivedAuthorizationHeader = "";
      const server = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        receivedSecurityKey = (JSON.parse(body) as { security_key: string })
          .security_key;
        receivedAuthorizationHeader =
          buildAgentWebhookBasicAuthorization(receivedSecurityKey);
        response.writeHead(400, {
          "Content-Type":
            responseMode === "nested-json" ? "application/json" : "text/plain",
        });
        response.end(
          responseMode === "nested-json"
            ? JSON.stringify({
                errors: [
                  {
                    authorization_header: receivedAuthorizationHeader,
                    nested: { security_key: receivedSecurityKey },
                  },
                ],
                message: `Rejected ${receivedSecurityKey}`,
                token: receivedAuthorizationHeader.slice("Basic ".length),
              })
            : `Rejected key=${receivedSecurityKey} header=${receivedAuthorizationHeader}`,
        );
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected a TCP test server address");
        }
        await withWebhookEnvironment(
          {
            AGENT_ID: "agent-current",
            LETTA_API_KEY: "dummy-secret",
            LETTA_BASE_URL: `http://127.0.0.1:${address.port}`,
          },
          async () => {
            let receivedError: unknown;
            try {
              await runAgentWebhookCli([
                "create",
                "--name",
                `Reflected ${responseMode}`,
                "--secure",
                "--credential-output",
                credentialOutput,
              ]);
            } catch (error) {
              receivedError = error;
            }
            expect(receivedError).toBeInstanceOf(Error);
            const message = (receivedError as Error).message;
            expect(message).not.toContain(receivedSecurityKey);
            expect(message).not.toContain(receivedAuthorizationHeader);
            expect(message).not.toContain(
              receivedAuthorizationHeader.slice("Basic ".length),
            );
            expect(message).toContain("[REDACTED]");
          },
        );
        expect(receivedSecurityKey).toHaveLength(32);
        expect(await Bun.file(credentialOutput).exists()).toBe(false);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
        await rm(root, { force: true, recursive: true });
      }
    }
  });

  test("redacts management authorization from generic API errors", async () => {
    const apiKey = "management-api-key-secret";
    const authorization = `Bearer ${apiKey}`;
    const server = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.writeHead(400);
      response.end(
        JSON.stringify({
          errors: [{ authorization, token: apiKey }],
          message: `Reflected ${authorization}`,
        }),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected a TCP test server address");
      }
      await withWebhookEnvironment(
        {
          AGENT_ID: "agent-current",
          LETTA_API_KEY: apiKey,
          LETTA_BASE_URL: `http://127.0.0.1:${address.port}`,
        },
        async () => {
          let receivedError: unknown;
          try {
            await runAgentWebhookCli(["list"]);
          } catch (error) {
            receivedError = error;
          }
          expect(receivedError).toBeInstanceOf(Error);
          const message = (receivedError as Error).message;
          expect(message).toContain("[REDACTED]");
          expect(message).not.toContain(apiKey);
          expect(message).not.toContain(authorization);
        },
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  test("owns cleanup immediately after credential-file reservation", async () => {
    const calls: string[] = [];
    const handle = {
      close: async () => {
        calls.push("close");
      },
      sync: async () => {
        calls.push("sync");
      },
      writeFile: async () => {
        calls.push("write");
      },
    };
    await expect(
      reserveCredentialFile("/tmp/fault-injected-credential.json", {
        openFile: async () => {
          calls.push("open");
          return handle;
        },
        randomBytes: () => {
          calls.push("random");
          throw new Error("rng failed");
        },
        unlinkFile: async () => {
          calls.push("unlink");
        },
      }),
    ).rejects.toThrow("rng failed");
    expect(calls).toEqual(["open", "random", "close", "unlink"]);
  });

  test("drops secret-bearing nested error causes", async () => {
    const nestedSecret = "nested-cause-secret";
    const originalError = new Error("safe outer", {
      cause: new Error(nestedSecret),
    });
    const result = await preserveCredentialFile(
      {
        handle: { close: async () => {} },
        path: "/tmp/preserved-credential.json",
      },
      originalError,
      [nestedSecret],
    );
    const cause = (result as Error & { cause?: unknown }).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe("safe outer");
    expect((cause as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(JSON.stringify(cause)).not.toContain(nestedSecret);
  });
});
