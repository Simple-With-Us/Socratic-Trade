#!/usr/bin/env node
// Pre-`npm run dev` warning: if SECRETS_SOURCE is unset AND no explicit INFISICAL_* identity
// is present, tell the operator how to use the Infisical
// runner. Never fail the dev boot (we still want `npm run dev` to work for tests / UI-only work
// where no credentials are needed). Added 2026-09-18 with the "no .env files anywhere" cutover.
//
// ST-4736: the macOS login Keychain machine-identity pair this check used to probe
// (INFISICAL_ST_CLIENT_ID / INFISICAL_ST_CLIENT_SECRET under service
// `socratic-trade-bootstrap`) is retired — the shared machine identity was deleted on
// 2026-12-11. The terminal credential is a scoped Infisical service token
// (INFISICAL_TOKEN); this check no longer reads the Keychain at all.
//
// This is `predev` in package.json. npm only invokes it before `npm run dev`, not before
// `npm run dev:secrets` (which sets SECRETS_SOURCE=infisical before reaching here).

const source = (process.env.SECRETS_SOURCE ?? "").trim().toLowerCase();
const hasInfisicalIdentity =
  !!process.env.INFISICAL_CLIENT_ID ||
  !!process.env.INFISICAL_TOKEN ||
  !!process.env.INFISICAL_ST_CLIENT_ID ||
  !!process.env.INFIISICAL_ST_CLIENT_ID;

if (source === "infisical") {
  // The runner is in charge. No warning.
  process.exit(0);
}

if (hasInfisicalIdentity) {
  // The operator has SOME path to Infisical configured but chose `npm run dev` plain. They
  // probably want dev:secrets but might just be running tests. Tell them once.
  console.warn(
    "\n[predev] SECRETS_SOURCE is not 'infisical'.\n" +
    "  You're running `npm run dev` plain. The Infisical runner is the canonical start path:\n" +
    "    npm run dev:secrets\n" +
    "  Plain `npm run dev` works for UI-only work and tests; if you need API keys to load,\n" +
    "  switch to dev:secrets (see docs/secrets.md).\n"
  );
  process.exit(0);
}

// No Infisical identity in the env. Loud one-time notice — but don't fail, because
// tests and pure-UI development must still boot.
console.warn(
  "\n[predev] No Infisical identity configured.\n" +
  "  Plain `npm run dev` will boot without credentials. To load keys via the Infisical runner:\n" +
  "    1. Set INFISICAL_TOKEN in the env to the scoped Socratic-Trade service token\n" +
  "       (read-only, prod, path /), OR\n" +
  "    2. Set INFISICAL_CLIENT_ID + INFISICAL_CLIENT_SECRET in the env, OR\n" +
  "    3. Use `npm run dev:secrets` which launches scripts/infisical-run.mjs.\n" +
  "  See docs/secrets.md.\n"
);
process.exit(0);