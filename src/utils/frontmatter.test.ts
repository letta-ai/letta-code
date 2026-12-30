import { describe, expect, test } from "bun:test";
import { generateFrontmatter, parseFrontmatter } from "@/utils/frontmatter";

describe("parseFrontmatter", () => {
  test("empty frontmatter ends before body text and horizontal rules", () => {
    const header = generateFrontmatter({});
    for (const body of ["", "Body", "Title: body text\n\n---\nMore text"]) {
      expect(parseFrontmatter(body ? `${header}\n${body}` : header)).toEqual({
        frontmatter: {},
        body,
      });
    }
  });

  test("parses BOM + CRLF frontmatter", () => {
    const content =
      "\uFEFF---\r\nname: reflection\r\ndescription: custom reflection\r\n---\r\nPrompt body";

    const { frontmatter, body } = parseFrontmatter(content);

    expect(frontmatter.name).toBe("reflection");
    expect(frontmatter.description).toBe("custom reflection");
    expect(body).toBe("Prompt body");
  });

  test("parses unindented and indented lists before subsequent top-level keys", () => {
    const { frontmatter } = parseFrontmatter(`---
allowed-tools:
- Read
- Grep
-priority: high
tags:
  - search
  - files
name: finder
---`);

    expect(frontmatter).toEqual({
      "allowed-tools": ["Read", "Grep"],
      "-priority": "high",
      tags: ["search", "files"],
      name: "finder",
    });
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
