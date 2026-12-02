import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// ST-4692 R8: the ops fetch scripts pass the token to curl on standard input (never on a command
// line), print the status and body of a non-2xx answer, and build their query from flags.  A fake
// curl on PATH records its argv and its stdin config, so nothing listens on a port and nothing
// reaches the network.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const runsScript = join(repoRoot, "scripts", "fetch-prod-ops-runs.sh");
const snapshotScript = join(repoRoot, "scripts", "fetch-prod-ops-snapshot.sh");
const performanceScript = join(repoRoot, "scripts", "fetch-prod-ops-performance.sh");

// Plain low-entropy test tokens, as the other ops tests use.
const READ_TOKEN = "read-token-abc";
const DIAG_TOKEN = "diag-token-xyz";

const FAKE_CURL = `#!/bin/bash
# Test double: records argv and the stdin config, writes FAKE_BODY to the -o file, prints FAKE_STATUS.
: > "$FAKE_DIR/argv"
for a in "$@"; do printf '%s\\n' "$a" >> "$FAKE_DIR/argv"; done
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
cat > "$FAKE_DIR/stdin"
if [ -n "$out" ]; then printf '%s' "\${FAKE_BODY:-}" > "$out"; fi
printf '%s' "\${FAKE_STATUS:-200}"
exit "\${FAKE_RC:-0}"
`;

type Run = { status: number | null; stdout: string; stderr: string; argv: string[]; stdin: string; curlCalled: boolean; dir: string };

// Formatter doubles, so the tests check the script's routing and never depend on the host's jq or
// python3 (a Mac's /usr/bin/python3 can be a shim that fails).  "pretty" prints a marker with its
// arguments, then the file it was given (its last argument); "fail" exits 1 with no output.
function fakeFormatter(marker: string): string {
  return `#!/bin/bash\nlast=""\nfor a in "$@"; do last="$a"; done\nprintf '${marker} %s\\n' "$*"\ncat "$last"\n`;
}
const FAILING_TOOL = "#!/bin/bash\nexit 1\n";

type Formatter = "pretty" | "fail";

// Test double for the approved secret source: answers `fleet-secrets get OPS_READ_TOKEN` with
// the FAKE_FLEET_TOKEN env value (empty when unset), and nothing else.
const FAKE_FLEET_SECRETS = `#!/bin/bash
if [ "$1" = "get" ] && [ "$2" = "OPS_READ_TOKEN" ]; then printf '%s' "\${FAKE_FLEET_TOKEN:-}"; exit 0; fi
exit 1
`;

function run(
  script: string,
  args: string[],
  env: Record<string, string> = {},
  opts: { jq?: Formatter; python3?: Formatter; fleetSecrets?: boolean } = {}
): Run {
  const dir = mkdtempSync(join(tmpdir(), "ops-fetch-test-"));
  const curl = join(dir, "curl");
  writeFileSync(curl, FAKE_CURL, "utf8");
  chmodSync(curl, 0o755);
  if (opts.fleetSecrets !== false) {
    const secrets = join(dir, "fleet-secrets");
    writeFileSync(secrets, FAKE_FLEET_SECRETS, "utf8");
    chmodSync(secrets, 0o755);
  }
  // The scripts no longer read the token from the environment: seed the fake secret store from
  // the token a case names (OPS_READ_TOKEN first, else OPS_DIAGNOSTIC_TOKEN), unless the case
  // sets FAKE_FLEET_TOKEN itself (including to "").
  if (!("FAKE_FLEET_TOKEN" in env)) {
    const seeded = env.OPS_READ_TOKEN ?? env.OPS_DIAGNOSTIC_TOKEN;
    if (seeded !== undefined) env = { ...env, FAKE_FLEET_TOKEN: seeded };
  }
  for (const [tool, mode, marker] of [
    ["jq", opts.jq, "JQ"],
    ["python3", opts.python3, "PY"]
  ] as const) {
    if (!mode) continue;
    const path = join(dir, tool);
    writeFileSync(path, mode === "pretty" ? fakeFormatter(marker) : FAILING_TOOL, "utf8");
    chmodSync(path, 0o755);
  }
  const result = spawnSync("bash", [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      TMPDIR: dir,
      FAKE_DIR: dir,
      // Next's ProcessEnv requires this literal.  CI tsc rejects the object without it.
      NODE_ENV: "test",
      ...env
    }
  });
  const argvFile = join(dir, "argv");
  const curlCalled = existsSync(argvFile);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    argv: curlCalled ? readFileSync(argvFile, "utf8").split("\n").filter((line) => line !== "") : [],
    stdin: existsSync(join(dir, "stdin")) ? readFileSync(join(dir, "stdin"), "utf8") : "",
    curlCalled,
    dir
  };
}

/** The --data-urlencode values curl was given, in order. */
function params(argv: string[]): string[] {
  const out: string[] = [];
  argv.forEach((arg, index) => {
    if (arg === "--data-urlencode") out.push(argv[index + 1]);
  });
  return out;
}

function expectTokenOnStdinOnly(result: Run, token: string): void {
  // -q must be curl's first argument, or ~/.curlrc ("verbose", "trace") can print or log the header.
  expect(result.argv[0]).toBe("-q");
  expect(result.stdin).toBe(`header = "x-ops-token: ${token}"\n`);
  expect(result.argv.join("\n")).not.toContain(token);
  expect(result.stderr).not.toContain(token);
  expect(result.argv).toContain("-K");
  expect(result.argv[result.argv.indexOf("-K") + 1]).toBe("-");
  expect(result.argv).toContain("-G");
}

describe("scripts/fetch-prod-ops-runs.sh", () => {
  const base = { OPS_READ_TOKEN: READ_TOKEN, OPS_BASE_URL: "https://ops.example.test/", FAKE_BODY: '{"ok":true,"runs":[]}' };

  it("runs: maps every flag to its query parameter and passes the token on stdin", () => {
    const result = run(
      runsScript,
      ["runs", "--account", "Roth IRA", "--status", "failed,completed", "--since", "2026-11-30T14:00:00Z", "--until", "2026-11-30T20:00:00Z", "--limit", "5", "--user", "local"],
      base,
      { jq: "pretty", python3: "pretty" }
    );
    expect(result.status).toBe(0);
    expect(result.argv[result.argv.length - 1]).toBe("https://ops.example.test/api/ops/runs");
    expect(params(result.argv)).toEqual([
      "account=Roth IRA",
      "status=failed,completed",
      "since=2026-11-30T14:00:00Z",
      "until=2026-11-30T20:00:00Z",
      "limit=5",
      "userId=local"
    ]);
    expectTokenOnStdinOnly(result, READ_TOKEN);
    expect(result.stderr).toContain("[token from OPS_READ_TOKEN]");
    // Pretty-printed with jq (`jq . BODY_FILE`) when jq works; python3 is not reached.
    expect(result.stdout).toMatch(/^JQ \. \S+\n\{"ok":true,"runs":\[\]\}$/);
  });

  it("run RUN_ID, errors, model-stats and llm-stats reach their routes with their parameters", () => {
    const one = run(runsScript, ["run", "0f4268e7-aaaa-bbbb-cccc-1234567890ab"], base);
    expect(one.status).toBe(0);
    expect(one.argv[one.argv.length - 1]).toBe("https://ops.example.test/api/ops/runs");
    expect(params(one.argv)).toEqual(["runId=0f4268e7-aaaa-bbbb-cccc-1234567890ab"]);

    const errors = run(runsScript, ["errors", "--since", "2026-11-29T00:00:00Z", "--until", "2026-11-30T00:00:00Z", "--context", "red-team", "--model", "openai/gpt-5.5", "--kind", "http", "--user", "local"], base);
    expect(errors.status).toBe(0);
    expect(errors.argv[errors.argv.length - 1]).toBe("https://ops.example.test/api/ops/llm-errors");
    expect(params(errors.argv)).toEqual([
      "since=2026-11-29T00:00:00Z",
      "until=2026-11-30T00:00:00Z",
      "context=red-team",
      "model=openai/gpt-5.5",
      "kind=http",
      "userId=local"
    ]);

    const stats = run(runsScript, ["model-stats", "--user", "local", "--days", "30"], base);
    expect(stats.status).toBe(0);
    expect(stats.argv[stats.argv.length - 1]).toBe("https://ops.example.test/api/ops/model-stats");
    expect(params(stats.argv)).toEqual(["userId=local", "sinceDays=30"]);

    const llm = run(runsScript, ["llm-stats", "--role", "red"], base);
    expect(llm.status).toBe(0);
    expect(llm.argv[llm.argv.length - 1]).toBe("https://ops.example.test/api/ops/llm-stats");
    expect(params(llm.argv)).toEqual(["role=red"]);

    const bare = run(runsScript, ["runs"], base);
    expect(params(bare.argv)).toEqual([]);
    expect(bare.argv[bare.argv.length - 1]).toBe("https://ops.example.test/api/ops/runs");
  });

  it("takes the token only from fleet-secrets and ignores OPS_READ_TOKEN / OPS_DIAGNOSTIC_TOKEN in the environment", () => {
    const fleet = run(runsScript, ["runs"], { ...base, FAKE_FLEET_TOKEN: DIAG_TOKEN, OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN });
    expect(fleet.status).toBe(0);
    expectTokenOnStdinOnly(fleet, DIAG_TOKEN);
    expect(fleet.stderr).toContain("[token from OPS_READ_TOKEN]");

    // Environment tokens alone are not an approved source: the script fails closed.
    const envOnly = run(runsScript, ["runs"], { OPS_READ_TOKEN: READ_TOKEN, OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN, FAKE_FLEET_TOKEN: "" });
    expect(envOnly.status).toBe(1);
    expect(envOnly.stderr).toContain("fleet-secrets returned no OPS_READ_TOKEN");
    expect(envOnly.curlCalled).toBe(false);

    const none = run(runsScript, ["runs"], {});
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("fleet-secrets returned no OPS_READ_TOKEN");
    expect(none.curlCalled).toBe(false);

    // No fleet-secrets helper at all: also fails closed, with the reason named.
    const noHelper = run(runsScript, ["runs"], { ...base }, { fleetSecrets: false });
    expect(noHelper.status).toBe(1);
    expect(noHelper.stderr).toContain("the approved fleet-secrets source is not installed");
    expect(noHelper.curlCalled).toBe(false);
  });

  it("prints the status and the body of a non-2xx answer and exits 1", () => {
    const result = run(runsScript, ["run", "abc"], { ...base, FAKE_STATUS: "401", FAKE_BODY: '{"ok":false,"error":"Unauthorized."}' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("error: HTTP 401 from GET https://ops.example.test/api/ops/runs");
    expect(result.stderr).toContain('{"ok":false,"error":"Unauthorized."}');
    expect(result.stdout).toBe("");
  });

  it("reports a curl transport failure and exits 1", () => {
    const result = run(runsScript, ["runs"], { ...base, FAKE_STATUS: "000", FAKE_RC: "7", FAKE_BODY: "" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("error: curl exit 7 reaching https://ops.example.test/api/ops/runs (HTTP 000)");
  });

  it("prints a body no formatter accepts as is, falls back to python3 when jq fails, and honours OPS_RAW and OPS_OUT", () => {
    const html = run(runsScript, ["runs"], { ...base, FAKE_BODY: "<html>502 Bad Gateway</html>" }, { jq: "fail", python3: "fail" });
    expect(html.status).toBe(0);
    expect(html.stdout).toBe("<html>502 Bad Gateway</html>");

    const python = run(runsScript, ["runs"], { ...base, FAKE_BODY: '{"ok":true}' }, { jq: "fail", python3: "pretty" });
    expect(python.status).toBe(0);
    expect(python.stdout).toMatch(/^PY -m json\.tool \S+\n\{"ok":true\}$/);

    const raw = run(runsScript, ["runs"], { ...base, OPS_RAW: "1", FAKE_BODY: '{"ok":true}' });
    expect(raw.stdout).toBe('{"ok":true}');

    const dir = mkdtempSync(join(tmpdir(), "ops-fetch-out-"));
    const outFile = join(dir, "runs.json");
    const out = run(runsScript, ["runs"], { ...base, OPS_OUT: outFile, FAKE_BODY: '{"ok":true}' });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("");
    expect(readFileSync(outFile, "utf8")).toBe('{"ok":true}');
  });

  it("rejects usage errors with exit 2 before calling curl", () => {
    const cases: string[][] = [
      [],
      ["nope"],
      ["runs", "--bogus", "1"],
      ["runs", "--account"],
      ["runs", "--limit", "0"],
      ["runs", "--limit", "101"],
      ["runs", "--limit", "abc"],
      ["run"],
      ["run", "a", "b"],
      ["run", "bad id"],
      ["errors", "--status", "failed"],
      ["model-stats", "--days", "7"],
      ["llm-stats", "--role", "blue"]
    ];
    for (const args of cases) {
      const result = run(runsScript, args, base);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.curlCalled, args.join(" ")).toBe(false);
    }
    const help = run(runsScript, ["--help"], base);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("fetch-prod-ops-runs.sh runs");
  });

  it("refuses plain http to a remote host and a token with unsafe characters, without echoing it", () => {
    const remote = run(runsScript, ["runs"], { ...base, OPS_BASE_URL: "http://ops.example.test" });
    expect(remote.status).toBe(1);
    expect(remote.stderr).toContain("must start with https://");
    expect(remote.curlCalled).toBe(false);

    const local = run(runsScript, ["runs"], { ...base, OPS_BASE_URL: "http://127.0.0.1:43123" });
    expect(local.status).toBe(0);
    expect(local.argv[local.argv.length - 1]).toBe("http://127.0.0.1:43123/api/ops/runs");

    const quoted = run(runsScript, ["runs"], { ...base, OPS_READ_TOKEN: 'abc"def' });
    expect(quoted.status).toBe(1);
    expect(quoted.stderr).toContain("OPS_READ_TOKEN contains characters");
    expect(quoted.stderr).not.toContain('abc"def');
    expect(quoted.curlCalled).toBe(false);
  });
});

describe("scripts/fetch-prod-ops-snapshot.sh", () => {
  it("keeps its knobs, adds the run filters, and passes the token on stdin", () => {
    const result = run(snapshotScript, [], {
      OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN,
      OPS_BASE_URL: "https://ignored.example.test",
      OPS_SNAPSHOT_HOST: "https://ops.example.test/",
      OPS_SNAPSHOT_RUNS: "50",
      OPS_SNAPSHOT_AUDIT: "100",
      OPS_SNAPSHOT_ORDERS: "1",
      OPS_SNAPSHOT_ORDERS_DETAIL: "true",
      OPS_SNAPSHOT_ACCOUNT: "Roth IRA",
      OPS_SNAPSHOT_STATUS: "failed",
      OPS_SNAPSHOT_SINCE: "2026-11-30T14:00:00Z",
      FAKE_BODY: '{"ok":true}'
    });
    expect(result.status).toBe(0);
    expect(result.argv[result.argv.length - 1]).toBe("https://ops.example.test/api/ops/snapshot");
    expect(params(result.argv)).toEqual([
      "runs=50",
      "audit=100",
      "orders=1",
      "ordersDetail=1",
      "account=Roth IRA",
      "status=failed",
      "since=2026-11-30T14:00:00Z"
    ]);
    expectTokenOnStdinOnly(result, DIAG_TOKEN);
    // The body prints as received, as before.
    expect(result.stdout).toBe('{"ok":true}');

    const defaults = run(snapshotScript, [], { OPS_READ_TOKEN: READ_TOKEN, FAKE_BODY: "{}" });
    expect(defaults.argv[defaults.argv.length - 1]).toBe("https://socratictrade.com/api/ops/snapshot");
    expect(params(defaults.argv)).toEqual(["runs=20", "audit=40"]);
    expectTokenOnStdinOnly(defaults, READ_TOKEN);
  });

  it("warns when a run filter was asked for but the snapshot's recentRunsFilters echo shows it was not applied", () => {
    const WARNING = "warning: the server did not apply OPS_SNAPSHOT_ACCOUNT, OPS_SNAPSHOT_STATUS or OPS_SNAPSHOT_SINCE";
    const env = { OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN, OPS_SNAPSHOT_STATUS: "failed" };

    // A server that ignores the filters: no echo at all, or an empty one.
    const missing = run(snapshotScript, [], { ...env, FAKE_BODY: '{"ok":true,"users":[]}' });
    expect(missing.status).toBe(0);
    expect(missing.stderr).toContain(WARNING);
    expect(missing.stdout).toBe('{"ok":true,"users":[]}');
    const empty = run(snapshotScript, [], { ...env, FAKE_BODY: '{"ok":true,"recentRunsFilters":{},"users":[]}' });
    expect(empty.stderr).toContain(WARNING);

    // A server that applied them echoes them (compact JSON, as NextResponse.json sends it).
    const applied = run(snapshotScript, [], { ...env, FAKE_BODY: '{"ok":true,"recentRunsFilters":{"statuses":["failed"]},"users":[]}' });
    expect(applied.status).toBe(0);
    expect(applied.stderr).not.toContain("warning:");
    const appliedOut = run(snapshotScript, [], {
      ...env,
      OPS_SNAPSHOT_ACCOUNT: "Roth IRA",
      OPS_SNAPSHOT_OUT: join(mkdtempSync(join(tmpdir(), "ops-snapshot-out-")), "snap.json"),
      FAKE_BODY: '{"ok":true,"recentRunsFilters": { "account":"Roth IRA","statuses":["failed"]},"users":[]}'
    });
    expect(appliedOut.stderr).not.toContain("warning:");

    // No filter asked for: no warning, whatever the echo says.
    const plain = run(snapshotScript, [], { OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN, FAKE_BODY: '{"ok":true,"recentRunsFilters":{}}' });
    expect(plain.stderr).not.toContain("warning:");
  });

  it("prints the status and body of a refusal instead of hiding it, writes OPS_SNAPSHOT_OUT, and needs a token", () => {
    const refused = run(snapshotScript, [], { OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN, FAKE_STATUS: "401", FAKE_BODY: '{"ok":false,"error":"Unauthorized."}' });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("error: HTTP 401 from GET https://socratictrade.com/api/ops/snapshot");
    expect(refused.stderr).toContain("Unauthorized.");

    const dir = mkdtempSync(join(tmpdir(), "ops-snapshot-out-"));
    const outFile = join(dir, "snap.json");
    const written = run(snapshotScript, [], { OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN, OPS_SNAPSHOT_OUT: outFile, FAKE_BODY: '{"ok":true}' });
    expect(written.status).toBe(0);
    expect(readFileSync(outFile, "utf8")).toBe('{"ok":true}');

    const none = run(snapshotScript, [], {});
    expect(none.status).toBe(1);
    expect(none.curlCalled).toBe(false);
  });
});

describe("scripts/fetch-prod-ops-performance.sh", () => {
  it("passes days and account as parameters and the token on stdin, and prints a refusal's body", () => {
    const result = run(performanceScript, [], {
      OPS_READ_TOKEN: READ_TOKEN,
      OPS_PERFORMANCE_ACCOUNT: "acct-1",
      OPS_PERFORMANCE_DAYS: "30",
      FAKE_BODY: '{"ok":true}'
    });
    expect(result.status).toBe(0);
    expect(result.argv[result.argv.length - 1]).toBe("https://socratictrade.com/api/ops/performance");
    expect(params(result.argv)).toEqual(["days=30", "account=acct-1"]);
    expectTokenOnStdinOnly(result, READ_TOKEN);
    expect(result.stdout).toBe('{"ok":true}');

    const refused = run(performanceScript, [], { OPS_DIAGNOSTIC_TOKEN: DIAG_TOKEN, FAKE_STATUS: "500", FAKE_BODY: "internal error" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("error: HTTP 500 from GET https://socratictrade.com/api/ops/performance");
    expect(refused.stderr).toContain("internal error");
    expect(params(refused.argv)).toEqual(["days=90"]);
  });
});

// The real curl, against a stub on 127.0.0.1 (ephemeral port), with a hostile curl config in every
// place curl looks for one by default.  Async spawn: a spawnSync child would block this process's
// event loop, so the stub could never answer.
const REAL_CURL = ["/usr/bin/curl", "/bin/curl", "/usr/local/bin/curl", "/opt/homebrew/bin/curl"].find((path) => existsSync(path));

function runAsync(command: string, args: string[], env: Record<string, string>, input = ""): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: repoRoot, env: { NODE_ENV: "test", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

describe.skipIf(!REAL_CURL)("ops fetch scripts: real curl with a hostile ~/.curlrc", () => {
  it("never print the token, although the user's curl config asks for verbose output", async () => {
    const seen: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      const header = request.headers["x-ops-token"];
      seen.push(Array.isArray(header) ? header.join(",") : header);
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true,"recentRunsFilters":{},"runs":[]}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const home = mkdtempSync(join(tmpdir(), "ops-curlrc-"));
      // ~/.curlrc, $CURL_HOME/.curlrc and $XDG_CONFIG_HOME/curlrc all point curl at verbose output.
      writeFileSync(join(home, ".curlrc"), "verbose\n", "utf8");
      writeFileSync(join(home, "curlrc"), "verbose\n", "utf8");
      const secretsDir = mkdtempSync(join(tmpdir(), "ops-secrets-"));
      writeFileSync(join(secretsDir, "fleet-secrets"), `#!/bin/bash\nprintf '%s' "${READ_TOKEN}"\n`, "utf8");
      chmodSync(join(secretsDir, "fleet-secrets"), 0o755);
      const env = { PATH: `${secretsDir}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, HOME: home, CURL_HOME: home, XDG_CONFIG_HOME: home, TMPDIR: home };
      const base = `http://127.0.0.1:${port}`;

      // Control: this config really is read here, so a curl without -q prints the header.
      const control = await runAsync(REAL_CURL!, ["-sS", "-K", "-", "-o", "/dev/null", `${base}/control`], env, `header = "x-ops-token: ${READ_TOKEN}"\n`);
      expect(control.status).toBe(0);
      expect(control.stderr).toContain(READ_TOKEN);

      const calls: Array<[string, string[], Record<string, string>]> = [
        [runsScript, ["runs", "--status", "failed"], { OPS_BASE_URL: base, OPS_RAW: "1" }],
        [snapshotScript, [], { OPS_SNAPSHOT_HOST: base }],
        [performanceScript, [], { OPS_BASE_URL: base }]
      ];
      for (const [script, args, extra] of calls) {
        seen.length = 0;
        const result = await runAsync("bash", [script, ...args], { ...env, OPS_READ_TOKEN: READ_TOKEN, ...extra });
        expect(result.status, `${script} ${result.stderr}`).toBe(0);
        expect(seen, script).toEqual([READ_TOKEN]);
        expect(result.stdout, script).toContain('"ok":true');
        expect(result.stderr, script).not.toContain(READ_TOKEN);
        expect(result.stdout, script).not.toContain(READ_TOKEN);
        // No verbose trace at all: the config was not read.
        expect(result.stderr, script).not.toMatch(/^[<>*] /m);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("ops fetch scripts: portability", () => {
  const scripts = [runsScript, snapshotScript, performanceScript];

  it("are ASCII only (Apple bash 3.2 mis-parses a non-ASCII byte next to a variable)", () => {
    for (const script of scripts) {
      const text = readFileSync(script, "utf8");
      expect(/[^\x00-\x7F]/.test(text), script).toBe(false);
    }
  });

  it("use no bash 4 syntax and parse cleanly", () => {
    const bash4 = [/\bdeclare\s+-A\b/, /\bmapfile\b/, /\breadarray\b/, /\$\{[A-Za-z_][A-Za-z0-9_]*(,,|\^\^)/, /&>>/, /\|&/, /\bcoproc\b/, /\blocal\s+-n\b/, /\[\[\s+-v\b/];
    for (const script of scripts) {
      const text = readFileSync(script, "utf8");
      for (const pattern of bash4) expect(pattern.test(text), `${script} ${pattern}`).toBe(false);
      const syntax = spawnSync("bash", ["-n", script], { encoding: "utf8" });
      expect(syntax.status, syntax.stderr).toBe(0);
    }
  });

  it("never put a token variable on a curl command line", () => {
    for (const script of scripts) {
      const text = readFileSync(script, "utf8");
      const curlLines = text.split("\n").filter((line) => /\bcurl\b/.test(line) && !line.trim().startsWith("#") && !line.includes("echo"));
      for (const line of curlLines) expect(line, script).not.toMatch(/TOKEN/);
    }
  });
});
