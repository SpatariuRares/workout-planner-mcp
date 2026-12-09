import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import { fakeVaultNotes } from "./fakeVaultNotes";
import { connect, type Connection } from "./mcpClient";

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const LOG_REVIEW = "skill://log-review/SKILL.md";
const MAX_TEXT_FILE_BYTES = 100 * 1024;

/**
 * The tools a skill names: its code spans in snake_case (`last_time`).
 * The skill writes nothing else in snake_case code, so a typo or a tool
 * the server doesn't have is caught here.
 */
function toolNamesIn(markdown: string): string[] {
  const names = [...markdown.matchAll(/`([a-z]+(?:_[a-z0-9]+)+)(?:\([^`]*\))?`/g)].map(
    (match) => match[1],
  );
  return [...new Set(names)].sort();
}

describe("skills", () => {
  let connection: Connection | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function serve() {
    const vault = new FakeVault({});
    connection = await connect(async () => ({
      storage: new InMemoryLogStorage(null),
      library: vault.app,
      notes: fakeVaultNotes(vault),
      settings: { ...DEFAULT_SETTINGS },
    }));
    return connection.client;
  }

  it("advertises the skills extension in server/discover", async () => {
    const client = await serve();

    const discovered = await client.discover();

    expect(discovered.capabilities.extensions?.[SKILLS_EXTENSION]).toBeDefined();
  });

  it("lists log-review with its name and description", async () => {
    const skills = new SkillsClient(await serve());

    const { skills: listed } = await skills.list();

    expect(listed.map((s) => s.uri)).toEqual([LOG_REVIEW]);
    expect(listed[0].frontmatter.name).toBe("log-review");
    expect(listed[0].frontmatter.description.length).toBeGreaterThan(40);
  });

  it("gets log-review and serves its SKILL.md through resources/read", async () => {
    const client = await serve();
    const skills = new SkillsClient(client);

    const { skill } = await skills.get(LOG_REVIEW);
    const manifest = await skills.read(skill);
    const resource = await client.readResource({ uri: LOG_REVIEW });

    expect(manifest.verified).toBe(true);
    expect(manifest.frontmatter).toEqual(skill.frontmatter);
    expect(manifest.text).toMatch(/^---\nname: log-review\ndescription: /);
    const [contents] = resource.contents;
    expect(contents.uri).toBe(LOG_REVIEW);
    expect("text" in contents ? contents.text : undefined).toBe(manifest.text);
  });

  it.each([
    "skill://constructor/name",
    "skill://__proto__/constructor",
    "skill://log-review/constructor",
    "skill://toString/x",
  ])("serves nothing for %s, a URI naming an object's built-in", async (uri) => {
    const client = await serve();

    await expect(client.readResource({ uri })).rejects.toThrow();
  });

  it("keeps every text file of the skill under 100 KB", async () => {
    const client = await serve();
    const skills = new SkillsClient(client);
    const { skill } = await skills.get(LOG_REVIEW);
    if (skill.resources === "dynamic") throw new Error("log-review lists its files");

    expect(skill.resources.length).toBeGreaterThan(0);
    for (const file of skill.resources) {
      const read = await skills.read(skill, file.uri);
      expect(read.text).toBeDefined();
      expect(read.bytes.byteLength).toBe(file.size);
      expect(file.size).toBeLessThan(MAX_TEXT_FILE_BYTES);
    }
  });

  it("names only tools the server lists", async () => {
    const client = await serve();
    const skills = new SkillsClient(client);
    const { skill } = await skills.get(LOG_REVIEW);
    const { text = "" } = await skills.read(skill);
    const { tools } = await client.listTools();

    const named = toolNamesIn(text);

    expect(named.length).toBeGreaterThanOrEqual(5);
    expect(named.filter((name) => !tools.some((t) => t.name === name))).toEqual([]);
  });

  it("uses the domain terms of CONTEXT.md", async () => {
    const skills = new SkillsClient(await serve());
    const { skill } = await skills.get(LOG_REVIEW);
    const { text = "" } = await skills.read(skill);

    for (const term of ["training day", "session", "Last time", "PR", "trend", "set order"]) {
      expect(text.toLowerCase()).toContain(term.toLowerCase());
    }
  });
});
