// scan:allow(fake fixture tokens throughout this test file; no real credential is present)
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error - plain ESM operator helper, intentionally dependency-free (single-line so the directive covers the specifier)
import { DEFAULT_APP_PROJECT_ID, DEFAULT_SHARED_PROJECT_ID, INFISICAL_FINAL_APP_MASK_KEYS, resolveInfisicalBootstrap } from "../scripts/infisical-bootstrap-env.mjs";

// Service-token (tier 1) coverage for the boot runner: token-only, pair-only,
// and mixed configurations, plus the fail-closed partial-pair behavior. The
// pair-or-token resolver and the runner integration in
// test/infisical-bootstrap.test.ts cover the machine-identity paths; this file
// pins the scoped service-token end state documented in INFISICAL.md.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoots: string[] = [];

function tempRoot() {
  const path = mkdtempSync(join(tmpdir(), "socratic-infisical-service-token-"));
  tempRoots.push(path);
  return path;
}

function isolatedProcessEnv(extra: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("INFISICAL") || key.startsWith("INFIISICAL")) delete env[key];
  }
  delete env.GLOBAL_API_KEYS_FILE;
  env.SOCRATIC_BOOTSTRAP_KEYCHAIN = "off";
  Object.assign(env, extra);
  return env;
}

afterEach(() => {
  for (const path of tempRoots.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("Infisical service-token bootstrap resolver", () => {
  it("accepts token-only configuration for both projects (the Coolify service-token end state)", () => {
    const result = resolveInfisicalBootstrap({
      explicitEnv: {
        INFISICAL_TOKEN: "app-service-token",
        INFISICAL_SHARED_TOKEN: "shared-service-token",
      },
    });

    expect(result.appAuthConfigured).toBe(true);
    expect(result.sharedAuthConfigured).toBe(true);
    expect(result.appAuthSource).toBe("process environment:INFISICAL_TOKEN");
    expect(result.sharedAuthSource).toBe("process environment:INFISICAL_SHARED_TOKEN");
    expect(result.updates).toMatchObject({
      INFISICAL_TOKEN: "app-service-token",
      INFISICAL_SHARED_TOKEN: "shared-service-token",
      INFISICAL_PROJECT_ID: DEFAULT_APP_PROJECT_ID,
      INFISICAL_SHARED_PROJECT_ID: DEFAULT_SHARED_PROJECT_ID,
    });
    expect(result.updates.INFISICAL_CLIENT_ID).toBeUndefined();
    expect(result.updates.INFISICAL_CLIENT_SECRET).toBeUndefined();
    expect(result.updates.INFISICAL_SHARED_CLIENT_ID).toBeUndefined();
    expect(result.updates.INFISICAL_SHARED_CLIENT_SECRET).toBeUndefined();
  });

  it("keeps the shared overlay off for an app-token-only configuration", () => {
    const result = resolveInfisicalBootstrap({
      explicitEnv: { INFISICAL_TOKEN: "app-service-token" },
    });

    expect(result.appAuthConfigured).toBe(true);
    expect(result.sharedAuthConfigured).toBe(false);
    expect(result.sharedProjectId).toBeUndefined();
    expect(result.updates.INFISICAL_SHARED_TOKEN).toBeUndefined();
    expect(result.updates.INFISICAL_SHARED_PROJECT_ID).toBeUndefined();
  });

  it("fails closed on a partial pair even when a token for the other project is present", () => {
    expect(() => resolveInfisicalBootstrap({
      explicitEnv: {
        INFISICAL_TOKEN: "app-service-token",
        INFISICAL_SHARED_CLIENT_ID: "shared-id-only",
      },
    })).toThrow("Partial shared credential pair");

    expect(() => resolveInfisicalBootstrap({
      explicitEnv: {
        INFISICAL_CLIENT_SECRET: "app-secret-only",
        INFISICAL_SHARED_TOKEN: "shared-service-token",
      },
    })).toThrow("Partial app credential pair");
  });
});

describe("infisical-run service-token integration", () => {
  it("exports both projects from service tokens alone, with no universal-auth login", () => {
    const root = tempRoot();
    const bin = join(root, "bin");
    const fakeInfisical = join(bin, "infisical");
    const callsFile = join(root, "calls.jsonl");
    mkdirSync(bin, { recursive: true });
    writeFileSync(fakeInfisical, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ op: "probe" }) + "\\n"); process.exit(0); }
if (args[0] === "login") {
  appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ op: "login", id: process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID || "" }) + "\\n"); // scan:allow(fake fixture in test fake-CLI script) // scan:allow(fake CLI/export fixture, not a credential)
  console.log("minted-for-" + (process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID || ""));
  process.exit(0);
}
if (args[0] === "export") {
  const projectId = args[args.indexOf("--projectId") + 1];
  appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ op: "export", project: projectId, token: process.env.INFISICAL_TOKEN || "" }) + "\\n"); // scan:allow(fake fixture in test fake-CLI script) // scan:allow(fake CLI/export fixture, not a credential)
  console.log(JSON.stringify(projectId === ${JSON.stringify(DEFAULT_APP_PROJECT_ID)}
    ? [{ key: "APP_ONLY", value: "app-value" }, { key: "OVERLAP", value: "app-wins" }] // scan:allow(fake fixture in test fake-CLI script) // scan:allow(fake CLI/export fixture, not a credential)
    : [{ key: "SHARED_ONLY", value: "shared-value" }, { key: "OVERLAP", value: "shared-loses" }])); // scan:allow(fake fixture in test fake-CLI script) // scan:allow(fake CLI/export fixture, not a credential)
  process.exit(0);
}
process.exit(3);
`);
    chmodSync(fakeInfisical, 0o755);

    const childProbe = `console.log("TOKEN_RESULT=" + JSON.stringify({
      app: process.env.APP_ONLY || "",
      shared: process.env.SHARED_ONLY || "",
      overlap: process.env.OVERLAP || "",
      source: process.env.SECRETS_SOURCE || "",
      nonEmptyBootstrap: ${JSON.stringify([...INFISICAL_FINAL_APP_MASK_KEYS])}.filter((key) => Boolean(process.env[key])),
    }));`;
    const runWith = (extra: Record<string, string>) => spawnSync(
      process.execPath,
      [resolve(repoRoot, "scripts/infisical-run.mjs"), "--", process.execPath, "-e", childProbe],
      {
        cwd: root,
        encoding: "utf8",
        env: isolatedProcessEnv({ PATH: `${bin}:${process.env.PATH || ""}`, HOME: root, ...extra }),
      }
    );
    const readCalls = () => existsSync(callsFile)
      ? readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    const childOf = (result: ReturnType<typeof spawnSync>) => {
      const line = String(result.stdout).split("\n").find((item) => item.startsWith("TOKEN_RESULT="));
      expect(line).toBeDefined();
      return JSON.parse(line!.slice("TOKEN_RESULT=".length));
    };

    // Token-only (the service-token end state): no login at all, each export
    // presents its own project's token verbatim, and the tokens are scrubbed
    // from the final app environment exactly like pair credentials.
    const tokenOnly = runWith({
      INFISICAL_TOKEN: "app-svc-token",
      INFISICAL_SHARED_TOKEN: "shared-svc-token",
    });
    expect(tokenOnly.status, String(tokenOnly.stderr)).toBe(0);
    expect(String(tokenOnly.stdout)).not.toContain("app-svc-token");
    expect(String(tokenOnly.stderr)).not.toContain("shared-svc-token");
    const tokenCalls = readCalls();
    expect(tokenCalls.filter((call) => call.op === "login")).toEqual([]);
    expect(tokenCalls.filter((call) => call.op === "probe").length).toBeGreaterThanOrEqual(1);
    expect(Object.fromEntries(tokenCalls.filter((call) => call.op === "export").map((call) => [call.project, call.token]))).toEqual({
      [DEFAULT_APP_PROJECT_ID]: "app-svc-token",
      [DEFAULT_SHARED_PROJECT_ID]: "shared-svc-token",
    });
    expect(childOf(tokenOnly)).toEqual({
      app: "app-value",
      shared: "shared-value",
      overlap: "app-wins",
      source: "infisical",
      nonEmptyBootstrap: [],
    });

    // Mixed: an app token beside a shared pair mints only for the shared side.
    rmSync(callsFile, { force: true });
    const mixed = runWith({
      INFISICAL_TOKEN: "app-svc-token",
      INFISICAL_SHARED_CLIENT_ID: "shared-mixed-id",
      INFISICAL_SHARED_CLIENT_SECRET: "shared-mixed-secret",
    });
    expect(mixed.status, String(mixed.stderr)).toBe(0);
    const mixedCalls = readCalls();
    expect(mixedCalls.filter((call) => call.op === "login").map((call) => call.id)).toEqual(["shared-mixed-id"]);
    expect(Object.fromEntries(mixedCalls.filter((call) => call.op === "export").map((call) => [call.project, call.token]))).toEqual({
      [DEFAULT_APP_PROJECT_ID]: "app-svc-token",
      [DEFAULT_SHARED_PROJECT_ID]: "minted-for-shared-mixed-id",
    });
    expect(childOf(mixed).overlap).toBe("app-wins");

    // Partial: a token never rescues a half pair — the runner aborts before
    // any CLI call (not even the version probe runs first).
    rmSync(callsFile, { force: true });
    const partial = runWith({
      INFISICAL_TOKEN: "app-svc-token",
      INFISICAL_SHARED_CLIENT_ID: "shared-id-only",
    });
    expect(partial.status).toBe(2);
    expect(String(partial.stderr)).toContain("INFISICAL_SHARED_CLIENT_SECRET");
    expect(readCalls()).toEqual([]);
  });

  it("exports both projects from pair credentials alone, with no tokens supplied (unchanged behavior)", () => {
    const root = tempRoot();
    const bin = join(root, "bin");
    const fakeInfisical = join(bin, "infisical");
    const callsFile = join(root, "calls.jsonl");
    mkdirSync(bin, { recursive: true });
    writeFileSync(fakeInfisical, `#!/usr/bin/env node
import { appendFileSync } from "node:fs"; // scan:allow(fake fixture in test fake-CLI script)
const args = process.argv.slice(2);
if (args[0] === "--version") { appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ op: "probe" }) + "\\n"); process.exit(0); } // scan:allow(fake fixture in test fake-CLI script)
if (args[0] === "login") {
  appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ op: "login", id: process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID || "" }) + "\\n"); // scan:allow(fake fixture in test fake-CLI script)
  console.log("minted-for-" + (process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID || ""));
  process.exit(0);
}
if (args[0] === "export") {
  const projectId = args[args.indexOf("--projectId") + 1];
  appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ op: "export", project: projectId, token: process.env.INFISICAL_TOKEN || "" }) + "\\n"); // scan:allow(fake fixture in test fake-CLI script)
  console.log(JSON.stringify(projectId === ${JSON.stringify(DEFAULT_APP_PROJECT_ID)}
    ? [{ key: "APP_ONLY", value: "app-value" }, { key: "OVERLAP", value: "app-wins" }] // scan:allow(fake fixture in test fake-CLI script)
    : [{ key: "SHARED_ONLY", value: "shared-value" }, { key: "OVERLAP", value: "shared-loses" }])); // scan:allow(fake fixture in test fake-CLI script)
  process.exit(0);
}
process.exit(3);
`);
    chmodSync(fakeInfisical, 0o755);

    const result = spawnSync(
      process.execPath,
      [resolve(repoRoot, "scripts/infisical-run.mjs"), "--", process.execPath, "-e", `console.log("PAIR_RESULT=" + JSON.stringify({ overlap: process.env.OVERLAP || "", source: process.env.SECRETS_SOURCE || "", pair: Boolean(process.env.INFISICAL_CLIENT_ID || process.env.INFISICAL_SHARED_CLIENT_ID), token: Boolean(process.env.INFISICAL_TOKEN || process.env.INFISICAL_SHARED_TOKEN) }));`],
      {
        cwd: root,
        encoding: "utf8",
        env: isolatedProcessEnv({
          PATH: `${bin}:${process.env.PATH || ""}`,
          HOME: root,
          INFISICAL_CLIENT_ID: "pair-app-id", // scan:allow(fake pair fixture, not a credential)
          INFISICAL_CLIENT_SECRET: "pair-app-secret", // scan:allow(fake pair fixture, not a credential)
          INFISICAL_SHARED_CLIENT_ID: "pair-shared-id", // scan:allow(fake pair fixture, not a credential)
          INFISICAL_SHARED_CLIENT_SECRET: "pair-shared-secret", // scan:allow(fake pair fixture, not a credential)
        }),
      }
    );
    expect(result.status, String(result.stderr)).toBe(0);
    const calls = readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(calls.filter((call) => call.op === "login").map((call) => call.id).sort()).toEqual(["pair-app-id", "pair-shared-id"]);
    expect(Object.fromEntries(calls.filter((call) => call.op === "export").map((call) => [call.project, call.token]))).toEqual({
      [DEFAULT_APP_PROJECT_ID]: "minted-for-pair-app-id",
      [DEFAULT_SHARED_PROJECT_ID]: "minted-for-pair-shared-id",
    });
    const line = String(result.stdout).split("\n").find((item) => item.startsWith("PAIR_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("PAIR_RESULT=".length))).toEqual({
      overlap: "app-wins",
      source: "infisical",
      pair: false,
      token: false,
    });
  });
});
