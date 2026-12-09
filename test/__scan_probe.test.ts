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
