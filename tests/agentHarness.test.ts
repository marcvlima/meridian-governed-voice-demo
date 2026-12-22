import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Keeps the assistant-facing files consistent with each other and package.json. */

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");

const SKILL = ".agents/skills/meridian-setup/SKILL.md";
const CLAUDE_SKILL = ".claude/skills/meridian-setup/SKILL.md";

function frontmatter(key: string): string {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(read(SKILL))?.[1] ?? "";
  return new RegExp(`^${key}: (.*)$`, "m").exec(block)?.[1]?.trim() ?? "";
}

describe("agent harness", () => {
  it("ships byte-identical skill copies", () => {
    expect(read(CLAUDE_SKILL)).toBe(read(SKILL));
  });

  it("names the skill after its directory", () => {
    expect(frontmatter("name")).toBe(SKILL.split("/").at(-2));
  });

  it("has a description of 1-1024 characters", () => {
    const description = frontmatter("description");
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  it("imports AGENTS.md from CLAUDE.md", () => {
    expect(read("CLAUDE.md")).toMatch(/^@AGENTS\.md$/m);
  });

  it("points Gemini CLI at AGENTS.md", () => {
    const settings = JSON.parse(read(".gemini/settings.json")) as {
      context: { fileName: string[] };
    };
    expect(settings.context.fileName).toContain("AGENTS.md");
  });

  it.each(["AGENTS.md", "README.md", SKILL])("only mentions npm scripts that exist: %s", (file) => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const mentioned = [...read(file).matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]!);
    expect(mentioned.length).toBeGreaterThan(0);
    expect(mentioned.filter((name) => !(name in scripts))).toEqual([]);
  });
});
