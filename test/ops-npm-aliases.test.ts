/**
 * ST-4692 (R8): the three production read scripts have npm aliases side by side, and each alias
 * runs a script that exists.  `npm run ops:runs -- run <runId>` is the agent's way in.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

// A file read at run time: parsed against the shape this test reads, never cast.
const pkg = z
  .looseObject({ scripts: z.record(z.string(), z.string()) })
  .parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));

describe("ops npm aliases", () => {
  it("names ops:snapshot, ops:performance and ops:runs, each running an existing bash script", () => {
    expect(pkg.scripts["ops:runs"]).toBe("bash scripts/fetch-prod-ops-runs.sh");
    for (const name of ["ops:snapshot", "ops:performance", "ops:runs"]) {
      const command = pkg.scripts[name];
      expect(command, name).toMatch(/^bash scripts\/fetch-prod-ops-[a-z]+\.sh$/);
      const script = command.replace(/^bash /, "");
      expect(existsSync(new URL(`../${script}`, import.meta.url)), script).toBe(true);
    }
  });
});
