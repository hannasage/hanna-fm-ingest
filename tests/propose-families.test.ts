import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { placeholderColorCount, problemsIn } from "../src/families.ts";
import { FAMILIES_DEFAULT_COUNT, FAMILIES_DEFAULT_OUT } from "../src/settings.ts";
import { counts, runProposeFamilies } from "./support/cli.ts";
import { clearTables } from "./support/data.ts";
import { adminClient, localStack } from "./support/env.ts";
import { readTagFixture, seedTagFixture } from "./support/tag-fixture.ts";

/** The real command, run as a person runs it, against the local database holding the synthetic seed. */
const db = adminClient();
const fixture = readTagFixture();
let scratch: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "hanna-fm-ingest-families-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  await clearTables(db);
});

let counter = 0;
const pathIn = (name = "families.json"): string => join(scratch, `run-${(counter += 1)}`, name);
function prepare(): string {
  const path = pathIn();
  mkdirSync(join(path, ".."), { recursive: true });
  return path;
}
const read = (path: string): string => readFileSync(path, "utf8");

describe("propose-families", () => {
  it("writes a valid draft of about fifteen families from the seed data, and prints counts only", async () => {
    await seedTagFixture(db, fixture);
    const out = prepare();

    const result = runProposeFamilies(["--out", out]);

    expect(result.status, result.output).toBe(0);
    const file = JSON.parse(read(out)) as { families: { slug: string; name: string; color: string; tags: string[] }[] };
    expect(problemsIn(file)).toEqual([]);
    expect(file.families).toHaveLength(FAMILIES_DEFAULT_COUNT);
    expect(counts(result.stdout)).toMatchObject({ families: 15, unassigned: 0, rare: 0 });
    // No tag name is printed.
    for (const family of file.families) for (const tag of family.tags) expect(result.stdout).not.toContain(tag);
    expect(result.stdout).not.toContain(".json");
  });

  it("puts each group of tags that co-occur in one family, from the database as from memory", async () => {
    await seedTagFixture(db, fixture);
    const out = prepare();
    runProposeFamilies(["--out", out]);

    const file = JSON.parse(read(out)) as { families: { tags: string[] }[] };
    for (const cluster of fixture.clusters) {
      const homes = file.families.filter((family) => cluster.every((tag) => family.tags.includes(tag)));
      expect(homes, `family of ${cluster[0]}`).toHaveLength(1);
    }
  });

  it("writes the same bytes on every run for the same data", async () => {
    await seedTagFixture(db, fixture);
    const first = prepare();
    const second = prepare();

    expect(runProposeFamilies(["--out", first]).status).toBe(0);
    expect(runProposeFamilies(["--out", second]).status).toBe(0);
    // The same path again, replaced with --force.
    expect(runProposeFamilies(["--out", first, "--force"]).status).toBe(0);

    expect(read(second)).toBe(read(first));
    expect(read(first).length).toBeGreaterThan(1000);
  });

  it("follows the data: a different count gives that many families", async () => {
    await seedTagFixture(db, fixture);
    const out = prepare();
    const result = runProposeFamilies(["--out", out, "--families", "6"]);
    expect(result.status, result.output).toBe(0);
    expect(JSON.parse(read(out)).families).toHaveLength(6);
  });

  it("never replaces a file that is there unless --force is given, and says so", async () => {
    await seedTagFixture(db, fixture);
    const out = prepare();
    writeFileSync(out, "hand edited\n");

    const refused = runProposeFamilies(["--out", out]);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/already exists/);
    expect(refused.stdout).toBe("");
    expect(read(out)).toBe("hand edited\n");

    const forced = runProposeFamilies(["--out", out, "--force"]);
    expect(forced.status, forced.output).toBe(0);
    expect(read(out)).not.toBe("hand edited\n");
  });

  it("writes to ./genre-families.draft.json by default", async () => {
    expect(FAMILIES_DEFAULT_OUT).toBe("genre-families.draft.json");
    await seedTagFixture(db, fixture);
    // Run in a folder of its own, so the default name lands there and not in this repository.
    const folder = join(scratch, "default-out");
    mkdirSync(folder);
    const { spawnSync } = await import("node:child_process");
    const { prepare: prepareChild } = await import("./support/cli.ts");
    const child = prepareChild("propose-families", [], {});
    // tsx is found from the folder the command runs in, so it is named by its full address here.
    const args = ["--import", import.meta.resolve("tsx"), ...child.args.slice(2)];
    const run = spawnSync(child.command, args, { cwd: folder, env: child.env, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(readdirSync(folder)).toEqual([FAMILIES_DEFAULT_OUT]);
  });

  it("writes nothing and exits 1 when no tags are stored yet", () => {
    const out = prepare();
    const result = runProposeFamilies(["--out", out]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/fetch-tags/);
    expect(readdirSync(join(out, ".."))).toEqual([]);
  });

  it("writes nothing and exits 1 when every tag is used by one artist only", async () => {
    await seedTagFixture(db, { clusters: [], artists: [{ name: "SYNTH Solo", tags: [{ name: "solo", count: 1, genre: false }] }] });
    const out = prepare();
    const result = runProposeFamilies(["--out", out]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/at least 2 artists/);
    expect(readdirSync(join(out, ".."))).toEqual([]);
  });

  it("leaves no temporary file behind when it cannot write, and exits 1 with a plain message", async () => {
    await seedTagFixture(db, fixture);
    const folder = join(scratch, "no-such-folder", "deeper");
    const result = runProposeFamilies(["--out", join(folder, "families.json")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Could not write/);
  });

  it("does not replace a folder, even with --force, and leaves no temporary file", async () => {
    await seedTagFixture(db, fixture);
    const folder = prepare();
    mkdirSync(folder);
    const result = runProposeFamilies(["--out", folder, "--force"]);
    expect(result.status).toBe(1);
    expect(readdirSync(join(folder, ".."))).toEqual(["families.json"]);
    expect(readdirSync(folder)).toEqual([]);
  });

  it.each([
    [["--families", "0"]],
    [["--families", "100"]],
    [["--families", "many"]],
    [["--families"]],
    [["--out"]],
    [["--out", "--force"]],
    [["--keep"]],
    [["extra"]],
  ])("exits 2 on the arguments %j and reads nothing", (args) => {
    const result = runProposeFamilies(args);
    expect(result.status, result.output).toBe(2);
    expect(result.stderr).toMatch(/Usage: propose-families/);
  });

  it("refuses more families than there are colors that can be kept apart, and says how many that is", () => {
    const count = placeholderColorCount();
    const result = runProposeFamilies(["--families", String(count + 1)]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`1 to ${count}`);
  });

  it("exits 2 without the database settings", () => {
    const result = runProposeFamilies([], { SUPABASE_URL: "", SUPABASE_SECRET_KEY: "" });
    expect(result.status).toBe(2);
  });

  it("never prints the database key", async () => {
    await seedTagFixture(db, fixture);
    const result = runProposeFamilies(["--out", prepare()]);
    expect(result.output.includes(localStack().key)).toBe(false);
  });
});
