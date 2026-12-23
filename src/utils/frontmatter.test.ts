import { describe, expect, test } from "bun:test";
import { parseFrontmatter } from "@/utils/frontmatter";

describe("parseFrontmatter", () => {
  test("an empty header does not consume body text up to a later horizontal rule", () => {
    const body = "Title: keep this line\n\n---\n\nNext section";
    expect(parseFrontmatter(`---\n---\n${body}`)).toEqual({
      frontmatter: {},
      body,
    });
    expect(parseFrontmatter("---\r\n---\r\nBody").body).toBe("Body");
  });

  test("parses BOM + CRLF frontmatter", () => {
    const content =
      "\uFEFF---\r\nname: reflection\r\ndescription: custom reflection\r\n---\r\nPrompt body";

    const { frontmatter, body } = parseFrontmatter(content);

    expect(frontmatter.name).toBe("reflection");
    expect(frontmatter.description).toBe("custom reflection");
    expect(body).toBe("Prompt body");
  });

  test("does not flatten nested YAML fields over top-level fields", () => {
    const { frontmatter } = parseFrontmatter(`---
name: cua-driver
description: Drive native GUI applications.
metadata:
  openclaw:
    envVars:
      - name: CUA_DRIVER_TOKEN
        description: Required host-generated bearer token.
---
Instructions`);

    expect(frontmatter.name).toBe("cua-driver");
    expect(frontmatter.description).toBe("Drive native GUI applications.");
  });

  test("parses literal block scalar fields", () => {
    const { frontmatter } = parseFrontmatter(`---
name: web-scraping
description: |
  Scrape websites with Firecrawl.
  Use this skill for structured web data.
allowed-tools:
  - Bash(firecrawl *)
---
Instructions`);

    expect(frontmatter.description).toBe(
      "Scrape websites with Firecrawl.\nUse this skill for structured web data.\n",
    );
    expect(frontmatter["allowed-tools"]).toEqual(["Bash(firecrawl *)"]);
  });

  test("parses folded block scalar fields and chomping indicators", () => {
    const { frontmatter } = parseFrontmatter(`---
name: web-scraping
description: >-
  Scrape websites with Firecrawl.
  Use this skill for structured web data.

  Returns structured results.
---
Instructions`);

    expect(frontmatter.description).toBe(
      "Scrape websites with Firecrawl. Use this skill for structured web data.\nReturns structured results.",
    );
  });
});
