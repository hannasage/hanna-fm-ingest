import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrations = join(process.cwd(), "supabase", "migrations");
const manifestPath = join(process.cwd(), "supabase", "vendored-migrations.manifest.json");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("vendored migrations", () => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    migrations: Record<string, string>;
  };

  it("match the checksum manifest that schema:sync wrote", () => {
    for (const [name, checksum] of Object.entries(manifest.migrations)) {
      expect(sha256(join(migrations, name)), `${name} changed since schema:sync`).toBe(checksum);
    }
  });

  it("are all listed in the manifest, so none was added by hand", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
    expect(Object.keys(manifest.migrations).sort()).toEqual(files);
  });

  it("are named <14-digit version>_<name>.sql", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql"));
    for (const name of files) expect(name, name).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
  });

  it("each carry a version no other vendored migration uses, because Supabase rejects a repeat", () => {
    const versions = readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => name.split("_")[0]);
    expect(new Set(versions).size, `versions: ${versions.join(", ")}`).toBe(versions.length);
  });

  it("run the items migration after plays", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
    expect(files.indexOf("20261123010000_plays.sql")).toBeGreaterThanOrEqual(0);
    expect(files.indexOf("20261123040000_items.sql")).toBeGreaterThan(files.indexOf("20261123010000_plays.sql"));
  });

  it("hold the plays table from the frozen contract, with its ended_at index", () => {
    const plays = readFileSync(join(migrations, "20261123010000_plays.sql"), "utf8");
    expect(plays.startsWith("create table public.plays (")).toBe(true);
    expect(plays).toContain("create index plays_ended_at_idx on public.plays (ended_at);");
  });

  it("hold the poller status tables from the frozen contract, after items", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
    expect(files.indexOf("20261123050000_poller_status.sql")).toBeGreaterThan(files.indexOf("20261123040000_items.sql"));
    const status = readFileSync(join(migrations, "20261123050000_poller_status.sql"), "utf8");
    expect(status.startsWith("create table public.poller_runs (")).toBe(true);
    expect(status).toContain("create table public.poller_state (");
  });

  it("hold the tags tables, after every earlier migration, with forced row-level security and no browser grant", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
    expect(files.indexOf("20261124000000_tags.sql")).toBeGreaterThan(files.indexOf("20261123060000_chart_artist_and_bounds.sql"));
    const tags = readFileSync(join(migrations, "20261124000000_tags.sql"), "utf8");
    for (const table of ["tags", "artist_tags", "artist_tag_fetches"]) {
      expect(tags).toContain(`create table public.${table} (`);
      expect(tags).toContain(`alter table public.${table} force row level security;`);
      expect(tags).toContain(`revoke all on public.${table} from anon, authenticated, public;`);
    }
    expect(tags).not.toMatch(/\bgrant\b/i);
  });

  it("hold the tags hardening migration after the tags migration, with no grant and no drop of a table", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
    expect(files.indexOf("20261124010000_tags_hardening.sql")).toBeGreaterThan(files.indexOf("20261124000000_tags.sql"));
    const hardening = readFileSync(join(migrations, "20261124010000_tags_hardening.sql"), "utf8");
    expect(hardening).not.toMatch(/\bgrant\b/i);
    expect(hardening).not.toMatch(/drop table/i);
  });

  it("hold the tags check escapes migration last, with no invisible or non-ASCII character", () => {
    const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
    expect(files.indexOf("20261124020000_tags_check_escapes.sql")).toBeGreaterThan(files.indexOf("20261124010000_tags_hardening.sql"));
    const escapes = readFileSync(join(migrations, "20261124020000_tags_check_escapes.sql"), "utf8");
    expect([...escapes].filter((char) => char !== "\n" && (char.codePointAt(0)! < 0x20 || char.codePointAt(0)! > 0x7e))).toEqual([]);
    expect(escapes).toContain("\\u00a0");
    expect(escapes).toContain("drop constraint if exists tags_name_check");
  });
});
