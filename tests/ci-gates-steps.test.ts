import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const raw = readFileSync(join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");

type Step = { id?: string; uses?: string; run?: string; name?: string; if?: string; env?: Record<string, string> };
const steps = (parse(raw) as { jobs: { gates: { steps: Step[] } } }).jobs.gates.steps;
const at = (predicate: (step: Step) => boolean): number => steps.findIndex(predicate);

describe("the Stop local Supabase step", () => {
  const stop = steps.find((step) => /supabase stop/.test(step.run ?? ""));
  const start = steps.find((step) => /supabase start/.test(step.run ?? ""));

  it("exists, after the start step", () => {
    expect(stop).toBeDefined();
    expect(start).toBeDefined();
    expect(at((step) => step === stop)).toBeGreaterThan(at((step) => step === start));
  });

  it("runs even when a test failed, but not when the start step never ran", () => {
    // The Supabase CLI is installed by a step after the schema check. When the check fails, the install and the start are
    // skipped, and a stop step that runs anyway fails with `supabase: command not found` (exit 127) and hides the real error.
    expect(start?.id, "the start step needs an id for the stop step to read").toBeTruthy();
    const condition = (stop?.if ?? "").replace(/\s+/g, " ");
    expect(condition).toContain("always()");
    expect(condition).toContain(`steps.${start!.id}.outcome != 'skipped'`);
  });

  it("is not guarded by a condition that would skip it after a failed test", () => {
    expect(stop?.if).not.toMatch(/success\(\)/);
  });
});

describe("the Test step", () => {
  const test = steps.find((step) => step.run === "npm test");
  const clone = steps.find((step) => /git clone/.test(step.run ?? ""));

  it("is given the site clone, so the checks against the site's files run in CI and do not skip", () => {
    expect(test).toBeDefined();
    expect(test?.env?.HANNA_FM_PATH).toBe("${{ runner.temp }}/hanna-fm");
  });

  it("names the same folder the site is cloned into, after it is cloned", () => {
    expect(clone?.env?.SITE_DIR).toBe(test?.env?.HANNA_FM_PATH);
    expect(at((step) => step === test)).toBeGreaterThan(at((step) => step === clone));
  });
});
