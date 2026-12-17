/**
 * web-ios-contract-drift (docs/reviews/2026-08-18-work-items.json): GET /api/policy nests
 * stopLossPct/trailingStopPct/shortStopLossPct under `riskRules` (src/lib/types.ts's RiskRules
 * interface), but the hand-mirrored Swift decoder (ios/SocraticTrade/DeskModels.swift's
 * FullPolicy) used to read them from a flat top-level container that doesn't exist in the real
 * payload — every iPhone Guardrails row rendered "—" for a configured stop.  Nothing pinned the
 * two sides together, so a future rename would silently blank the same fields again.
 *
 * This test is the SERVER half of that pin: it drives the real route handlers (not a hand-typed
 * literal) with known riskRules values, asserts the wire shape is what the Swift decoder must
 * match, and pins the checked-in fixture that
 * ios/SocraticTradeTests/DeskModelsTests.swift decodes with the REAL FullPolicy type.  A
 * normal run asserts the fixture and never rewrites it (ST-3900); refresh it deliberately
 * with `UPDATE_POLICY_FIXTURE=1 npm test -- policy-ios-contract-fixture` after any change
 * to RiskRules/TradingPolicy/the policy route, commit the regenerated fixture with that
 * change, then re-run the iOS test to confirm the Swift decoder still matches.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const __dirname = dirname(fileURLToPath(import.meta.url));

// Checked-in fixture consumed by ios/SocraticTradeTests/DeskModelsTests.swift as a bundled
// test resource (XcodeGen picks up non-Swift files under a folder `sources:` path as target
// resources automatically — see ios/project.yml's SocraticTradeTests target).
const FIXTURE_PATH = resolve(__dirname, "../ios/SocraticTradeTests/Fixtures/policy-contract.json");

// Deliberately distinct, non-default values so a decoder that reads the wrong key (or reads a
// default instead of the wire value) is caught rather than accidentally matching by coincidence.
const CONTRACT_RISK_RULES = {
  stopLossPct: 8,
  trailingStopPct: 3,
  shortStopLossPct: 5
};

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-policy-ios-contract-${randomUUID()}.db`)}`;
});

function putRiskRules() {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ riskRules: CONTRACT_RISK_RULES })
  });
}

describe("GET /api/policy <-> ios FullPolicy contract fixture", () => {
  it("nests stopLossPct/trailingStopPct/shortStopLossPct under riskRules, not at the top level", async () => {
    const { PUT, GET } = await import("../app/api/policy/route");

    const putResponse = await PUT(putRiskRules());
    expect(putResponse.status).toBe(200);

    const getResponse = await GET(new Request("http://localhost/api/policy"));
    expect(getResponse.status).toBe(200);
    const policy = await getResponse.json();

    // The contract the Swift FullPolicy decoder must match.
    expect(policy.riskRules).toBeDefined();
    expect(policy.riskRules.stopLossPct).toBe(CONTRACT_RISK_RULES.stopLossPct);
    expect(policy.riskRules.trailingStopPct).toBe(CONTRACT_RISK_RULES.trailingStopPct);
    expect(policy.riskRules.shortStopLossPct).toBe(CONTRACT_RISK_RULES.shortStopLossPct);

    // Guards against the exact bug this cluster fixes: these must NOT also (or instead) appear
    // flattened at the top level, which is what the old Swift decoder assumed.
    expect(policy.stopLossPct).toBeUndefined();
    expect(policy.trailingStopPct).toBeUndefined();
    expect(policy.shortStopLossPct).toBeUndefined();

    // Pin the checked-in iOS fixture to the real route output (not a hand-typed literal)
    // so a future rename fails this test before it ever reaches Xcode.
    // ios/SocraticTradeTests/DeskModelsTests.swift decodes this exact file with
    // FullPolicy and asserts the same values.
    //
    // ST-3900: a normal run must NOT rewrite the fixture in place.  The old unconditional
    // writeFileSync regenerated the file inside whichever worktree happened to run the
    // test, so a lane whose policy shape had moved ahead of the committed fixture (as
    // when exitsReleaseAppStops landed on the route before the fixture was committed)
    // got a dirty fixture written into its own tree, blocking scripts/land.sh in
    // unrelated worktrees.  Assert equality instead, and regenerate only on an explicit
    // opt-in: UPDATE_POLICY_FIXTURE=1 npm test -- policy-ios-contract-fixture, then
    // commit the regenerated fixture with the change that moved the shape.
    const serialized = `${JSON.stringify(policy, null, 2)}\n`;
    if (process.env.UPDATE_POLICY_FIXTURE === "1") {
      mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
      writeFileSync(FIXTURE_PATH, serialized, "utf8");
    } else {
      expect(
        readFileSync(FIXTURE_PATH, "utf8"),
        "checked-in iOS policy fixture is stale: regenerate it with UPDATE_POLICY_FIXTURE=1 npm test -- policy-ios-contract-fixture and commit the result with your change"
      ).toBe(serialized);
    }
  });
});

/**
 * ST-4692 + ST-4704: the shared web and iOS model settings contract (agreed with JET in Zulip,
 * Dec 2, 2026; owner rulings in the ST-4692 chat).  Both clients edit each team's models through
 * one validator (src/lib/strategy-model-settings.ts), so this block drives the REAL helper and
 * BOTH routes (PUT /api/policy for the website, PUT /api/mobile/strategy-models for the phone) and
 * pins what the two sides must agree on:
 *   a) the stored method values are exactly "random" and "thin-history", and both routes refuse
 *      anything else;
 *   b) no saved method runs, and is displayed, as "Favor less-used models";
 *   c) the four labels;
 *   d) hand-typed ids: stored as "custom:<id>", at most 40 entries, the id itself (without the
 *      marker) at most 64 characters, shown without the marker and written back with it; bare
 *      entries keep their meaning;
 *   e) the phone contract carries no ordering fields (the attempt order is runner-only);
 *   f) a save that leaves out a legacy entry or a duplicate says so in `droppedEntries` on both
 *      routes and writes one `policy_model_entries_dropped` audit row.  As agreed with JET
 *      (OWNER-RULINGS-2026-12-02 items 6-7; ST-4692 repair S3/C1/C2/C3): the field is present only
 *      when something was dropped; `reason` is the code `legacy_entry` or `duplicate`; `entry` is a
 *      model reference in model-id characters (the id after a kept `custom:` marker at most 64);
 *      at most 40 real items, the rest counted in `droppedEntriesTotal` (an addition, reported to
 *      JET) and the audit's `total`;
 *   g) a stored method that is neither value runs as "Favor less-used models", comes back
 *      unchanged, and never blocks an unrelated save on either route (item 9).
 * Nothing here writes the iOS fixture file (item 8's receipt fixtures belong under ios/**, which
 * this lane does not touch; the receipt shapes are pinned here instead); the GET /api/policy shape
 * is unchanged.
 */
const MOBILE_SETTINGS_FIELDS = [
  "llmFallbackModels",
  "llmModel",
  "llmReasoningEffort",
  "llmRotationMode",
  "llmRotationModels",
  "redTeamFallbackModels",
  "redTeamLlmModel",
  "redTeamReasoningEffort",
  "redTeamRotationMode",
  "redTeamRotationModels"
];

function webPut(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

function mobileRequest(email: string, accountId?: string, body?: unknown): Request {
  const url = new URL("http://localhost/api/mobile/strategy-models");
  if (accountId) url.searchParams.set("accountId", accountId);
  return new Request(url, {
    method: body === undefined ? "GET" : "PUT",
    headers: { "x-authenticated-user-email": email, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

/** One phone user with one connected account, both teams drawing from a set. */
async function mobileSetup() {
  const db = await import("../src/lib/db");
  const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
  const route = await import("../app/api/mobile/strategy-models/route");
  const email = `contract-${randomUUID()}@example.com`;
  const userId = resolveRequestUserFromEmail(email).userId;
  const accountId = randomUUID();
  db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: accountId, label: "Contract", isActive: true });
  db.setPolicy({ ...db.getPolicy(userId, accountId), llmModel: "__rotate__", redTeamLlmModel: "__rotate__" }, userId, accountId);
  /** PUT one patch against the current revision. */
  const save = async (patch: Record<string, unknown>) => {
    const { revision } = await route.GET(mobileRequest(email, accountId)).json();
    return route.PUT(mobileRequest(email, undefined, { accountId, expectedRevision: revision, patch }));
  };
  return { db, userId, route, email, accountId, save };
}

async function droppedAudits(userId: string): Promise<Array<{ accountId: string | null; payload: Record<string, unknown> }>> {
  const { getDb } = await import("../src/lib/db");
  const rows = getDb()
    .prepare("SELECT payload, connected_account_id FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC")
    .all("policy_model_entries_dropped", userId) as Array<{ payload: string; connected_account_id: string | null }>;
  return rows.map((row) => ({ accountId: row.connected_account_id, payload: JSON.parse(row.payload) as Record<string, unknown> }));
}

/** Every key at any depth of a JSON value. */
function allKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) allKeys(item, out);
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      out.push(key);
      allKeys(inner, out);
    }
  }
  return out;
}

describe("shared web and iOS model settings contract (ST-4692, ST-4704)", () => {
  it("a) stores the method as exactly random or thin-history, and both routes refuse anything else", async () => {
    const { MODEL_SET_ROTATION_MODES } = await import("../src/lib/model-rotation-selection");
    const { MODEL_SET_METHOD_LABELS } = await import("../src/lib/model-set-labels");
    expect(MODEL_SET_ROTATION_MODES).toEqual(["random", "thin-history"]);
    expect(Object.keys(MODEL_SET_METHOD_LABELS).sort()).toEqual(["random", "thin-history"]);

    const web = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const phone = await mobileSetup();
    for (const bad of ["weighted", "Random", "thin history", "thin_history", "", "equal-odds"]) {
      const webReply = await web.PUT(webPut({ llmRotationMode: bad }));
      expect(webReply.status, `web ${JSON.stringify(bad)}`).toBe(400);
      expect(await webReply.text()).toBe("llmRotationMode must be random or thin-history.");
      const phoneReply = await phone.save({ redTeamRotationMode: bad });
      expect(phoneReply.status, `phone ${JSON.stringify(bad)}`).toBe(400);
    }
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationMode).toBeUndefined();
    expect(phone.db.getPolicy(phone.userId, phone.accountId).redTeamRotationMode).toBeUndefined();

    for (const mode of MODEL_SET_ROTATION_MODES) {
      expect((await web.PUT(webPut({ redTeamRotationMode: mode }))).status).toBe(200);
      expect(getPolicy(DEFAULT_REQUEST_USER_ID).redTeamRotationMode).toBe(mode);
      const phoneReply = await phone.save({ llmRotationMode: mode });
      expect(phoneReply.status).toBe(200);
      expect((await phoneReply.json()).settings.llmRotationMode).toBe(mode);
    }
  });

  it("b) a team with no saved method runs, and is displayed, as Favor less-used models on both clients", async () => {
    const { effectiveModelSetMethod, modelSetMethodLabel } = await import("../src/lib/model-set-labels");
    const { resolveModelSetRotationMode } = await import("../src/lib/model-rotation-selection");
    // Unset (web: absent; phone: null), cleared, and anything unknown in stored data.
    for (const stored of [undefined, null, "", "nonsense", "Random"]) {
      expect(effectiveModelSetMethod(stored)).toBe("thin-history");
      expect(effectiveModelSetMethod(stored)).toBe(resolveModelSetRotationMode(stored));
      expect(modelSetMethodLabel(stored)).toBe("Favor less-used models");
    }
    expect(modelSetMethodLabel("random")).toBe("Equal odds");
    expect(modelSetMethodLabel("thin-history")).toBe("Favor less-used models");

    // Through the routes: the web GET leaves the field out; the phone GET sends null.
    const web = await import("../app/api/policy/route");
    const webPolicy = await (await web.GET(new Request("http://localhost/api/policy"))).json();
    expect(webPolicy.llmRotationMode).toBeUndefined();
    expect(modelSetMethodLabel(webPolicy.llmRotationMode)).toBe("Favor less-used models");
    const phone = await mobileSetup();
    const read = await phone.route.GET(mobileRequest(phone.email, phone.accountId)).json();
    expect(read.settings.llmRotationMode).toBeNull();
    expect(read.settings.redTeamRotationMode).toBeNull();
    expect(modelSetMethodLabel(read.settings.redTeamRotationMode)).toBe("Favor less-used models");
    // Clearing a saved method goes back to the same default on both routes.
    expect((await phone.save({ llmRotationMode: "random" })).status).toBe(200);
    const cleared = await (await phone.save({ llmRotationMode: null })).json();
    expect(cleared.settings.llmRotationMode).toBeNull();
    expect(effectiveModelSetMethod(cleared.settings.llmRotationMode)).toBe("thin-history");
  });

  it("c) shows the four labels, word for word", async () => {
    const { MODEL_SET_METHOD_LABELS, MODEL_SET_TEAM_LABELS } = await import("../src/lib/model-set-labels");
    expect(MODEL_SET_TEAM_LABELS).toEqual({ green: "Green Model(s)", red: "Red Model(s)" });
    expect(MODEL_SET_METHOD_LABELS).toEqual({ random: "Equal odds", "thin-history": "Favor less-used models" });
  });

  it("d) stores hand-typed ids as custom:<id>, caps the id (not the marker) at 64 characters and a list at 40, and keeps bare entries' meaning", async () => {
    const { HAND_TYPED_SET_MEMBER_PREFIX, handTypedSetMember, setMemberModelId } = await import("../src/lib/model-rotation-selection");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    expect(HAND_TYPED_SET_MEMBER_PREFIX).toBe("custom:");
    const id64 = `older-lab/${"m".repeat(54)}`;
    expect(id64).toHaveLength(64);
    const marked64 = `custom:${id64}`;
    expect(marked64).toHaveLength(71);
    const tooLong = `custom:${id64}x`;
    const forty = Array.from({ length: 40 }, (_, i) => `custom:older-${i}`);

    const web = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const phone = await mobileSetup();

    // The marker does not count toward the 64 characters; a 65-character id is refused.
    expect((await web.PUT(webPut({ llmRotationModels: [marked64] }))).status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationModels).toEqual([marked64]);
    expect((await web.PUT(webPut({ llmRotationModels: [tooLong] }))).status).toBe(400);
    const phoneLong = await phone.save({ redTeamRotationModels: [marked64] });
    expect(phoneLong.status).toBe(200);
    expect((await phoneLong.json()).settings.redTeamRotationModels).toEqual([marked64]);
    expect((await phone.save({ redTeamRotationModels: [tooLong] })).status).toBe(400);
    // 40 entries are allowed, 41 are refused.
    expect((await web.PUT(webPut({ redTeamRotationModels: forty }))).status).toBe(200);
    expect((await web.PUT(webPut({ redTeamRotationModels: [...forty, "custom:older-40"] }))).status).toBe(400);
    expect((await phone.save({ llmRotationModels: forty })).status).toBe(200);
    expect((await phone.save({ llmRotationModels: [...forty, "custom:older-40"] })).status).toBe(400);

    // A client shows the id without the marker and writes it back with the marker: the round trip
    // stores the same entry and reports nothing left out.
    const shown = setMemberModelId(marked64);
    expect(shown).toBe(id64);
    expect(handTypedSetMember(shown)).toBe(marked64);
    expect(handTypedSetMember(marked64)).toBe(marked64);
    const resent = await phone.save({ redTeamRotationModels: [handTypedSetMember(shown)] });
    expect(resent.status).toBe(200);
    const resentBody = await resent.json();
    expect(resentBody.settings.redTeamRotationModels).toEqual([marked64]);
    // CHANGED (ST-4692 repair S3/C1): nothing was left out, so there is no droppedEntries field.
    expect(resentBody.droppedEntries).toBeUndefined();
    // A doubled marker is stored once.
    expect((await web.PUT(webPut({ llmRotationModels: ["custom:custom:older-x"] }))).status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationModels).toEqual(["custom:older-x"]);

    // Bare entries keep their meaning: a catalog spelling is that catalog row, a bare custom id is
    // kept as typed, and a bare id is a different entry from the same id typed by hand.
    const bare = ["gpt-6-luna", "my-lab/model-a", "custom:my-lab/model-a"];
    const alias = openRouterSlugFor("gpt-6-luna");
    expect(alias).not.toBe("gpt-6-luna");
    const webBare = await web.PUT(webPut({ llmRotationModels: [alias, ...bare.slice(1)] }));
    expect(webBare.status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationModels).toEqual(bare);
    const phoneBare = await phone.save({ llmRotationModels: [alias, ...bare.slice(1)] });
    expect((await phoneBare.json()).settings.llmRotationModels).toEqual(bare);
  });

  it("e) the phone contract carries no ordering field: the attempt order is runner-only", async () => {
    const { MODEL_SET_ORDER_SENTENCE } = await import("../src/lib/model-set-labels");
    const phone = await mobileSetup();
    const read = await phone.route.GET(mobileRequest(phone.email, phone.accountId)).json();
    expect(Object.keys(read).sort()).toEqual(["accountId", "catalog", "revision", "settings"]);
    expect(Object.keys(read.settings).sort()).toEqual(MOBILE_SETTINGS_FIELDS);
    // ST-4723: `capability` ("available" | "unverified" | "unknown") joined the entry additively;
    // the legacy `available` enablement boolean stays for older builds.
    for (const entry of read.catalog) expect(Object.keys(entry).sort()).toEqual(["available", "capability", "id", "label", "provider"]);
    const reply = await phone.save({ llmRotationModels: ["gpt-6-luna", "my-lab/model-a"], llmFallbackModels: ["mistral-small-latest"] });
    expect(reply.status).toBe(200);
    const receipt = await reply.json();
    // CHANGED (ST-4692 repair S3/C1; OWNER-RULINGS-2026-12-02 item 6, agreed with JET):
    // `droppedEntries` is present only on a save that dropped something, so a clean receipt has
    // exactly the old-server keys (an old-server receipt and a clean one decode alike).
    expect(Object.keys(receipt).sort()).toEqual(["accountId", "revision", "settings"]);
    expect(Object.keys(receipt.settings).sort()).toEqual(MOBILE_SETTINGS_FIELDS);
    const ordering = /order|attempt|priority|sequence|rank|chain/i;
    expect(allKeys(read).filter((key) => ordering.test(key))).toEqual([]);
    expect(allKeys(receipt).filter((key) => ordering.test(key))).toEqual([]);
    // The order is only ever shown as one sentence.
    expect(MODEL_SET_ORDER_SENTENCE).toBe(
      "If a call fails, the team's other chosen models are tried first, then its fallback models in the order listed, and nothing else is used."
    );
  });

  it("f) a web save that leaves out a legacy entry or a duplicate says so in droppedEntries and writes one audit row", async () => {
    const web = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const userId = DEFAULT_REQUEST_USER_ID;
    // Lists saved before the ST-4692 review's rules (written straight to storage).
    setPolicy(
      { ...getPolicy(userId), llmRotationModels: ["gpt-6-luna", "__rotate__"], redTeamFallbackModels: ["gpt-6-luna", "__rotate__"] },
      userId
    );
    const alias = openRouterSlugFor("gpt-6-luna");
    const reply = await web.PUT(
      webPut({
        llmRotationModels: ["gpt-6-luna", "__rotate__", alias, "my-lab/model-a", "MY-LAB/MODEL-A"],
        redTeamFallbackModels: ["gpt-6-luna", "__rotate__", "mistral-small-latest"]
      })
    );
    expect(reply.status).toBe(200);
    const body = await reply.json();
    // CHANGED (ST-4692 repair S3/C1): the agreed stable reason codes.
    const expected = [
      { field: "llmRotationModels", entry: "__rotate__", reason: "legacy_entry" },
      { field: "llmRotationModels", entry: alias, reason: "duplicate" },
      { field: "llmRotationModels", entry: "MY-LAB/MODEL-A", reason: "duplicate" },
      { field: "redTeamFallbackModels", entry: "__rotate__", reason: "legacy_entry" }
    ];
    expect(body.droppedEntries).toEqual(expected);
    // The saved policy is still the rest of the response.
    expect(body.llmRotationModels).toEqual(["gpt-6-luna", "my-lab/model-a"]);
    expect(body.redTeamFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    const audits = await droppedAudits(userId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.payload).toEqual({ fields: ["llmRotationModels", "redTeamFallbackModels"], dropped: expected, total: 4 });

    // Nothing left out: no field (agreed contract item 6) and no audit row.
    const clean = await web.PUT(webPut({ llmRotationModels: ["gpt-6-luna"] }));
    expect("droppedEntries" in (await clean.json())).toBe(false);
    expect(await droppedAudits(userId)).toHaveLength(1);
    // A refused save records nothing, even when it held a repeat.
    expect((await web.PUT(webPut({ llmRotationModels: ["gpt-6-luna", "gpt-6-luna", "bad entry"] }))).status).toBe(400);
    expect(await droppedAudits(userId)).toHaveLength(1);
    // GET never carries the field.
    expect((await (await web.GET(new Request("http://localhost/api/policy"))).json()).droppedEntries).toBeUndefined();
  });

  it("f) a phone save that leaves out a legacy entry or a duplicate says so in the receipt and writes one audit row with the account", async () => {
    const phone = await mobileSetup();
    phone.db.setPolicy({ ...phone.db.getPolicy(phone.userId, phone.accountId), llmFallbackModels: ["gpt-6-luna", "foo bar"] }, phone.userId, phone.accountId);
    const reply = await phone.save({
      llmFallbackModels: ["gpt-6-luna", "foo bar", "mistral-small-latest"],
      redTeamRotationModels: ["custom:older-a", "custom:OLDER-A", "gpt-6-luna"]
    });
    expect(reply.status).toBe(200);
    const receipt = await reply.json();
    // CHANGED (ST-4692 repair S3/C1/C2): the agreed codes, and model-id characters only in
    // `entry` ("foo bar" is reported as "foo_bar"; the custom: marker is kept).
    const expected = [
      { field: "redTeamRotationModels", entry: "custom:OLDER-A", reason: "duplicate" },
      { field: "llmFallbackModels", entry: "foo_bar", reason: "legacy_entry" }
    ];
    expect(receipt.droppedEntries).toEqual(expected);
    expect(receipt.settings.llmFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    expect(receipt.settings.redTeamRotationModels).toEqual(["custom:older-a", "gpt-6-luna"]);
    // `droppedEntries` sits beside `settings`, outside the revision: the next GET matches.
    const read = await phone.route.GET(mobileRequest(phone.email, phone.accountId)).json();
    expect(read.revision).toBe(receipt.revision);
    expect(read.droppedEntries).toBeUndefined();
    const audits = await droppedAudits(phone.userId);
    expect(audits).toEqual([
      { accountId: phone.accountId, payload: { fields: ["redTeamRotationModels", "llmFallbackModels"], dropped: expected, total: 2 } }
    ]);

    // A resend whose only difference is a repeat changes nothing stored, but is still reported.
    const repeat = await phone.save({ redTeamRotationModels: ["custom:older-a", "gpt-6-luna", "gpt-6-luna"] });
    const repeatBody = await repeat.json();
    expect(repeatBody.revision).toBe(receipt.revision);
    expect(repeatBody.droppedEntries).toEqual([{ field: "redTeamRotationModels", entry: "gpt-6-luna", reason: "duplicate" }]);
    expect(await droppedAudits(phone.userId)).toHaveLength(2);
    // A clean save: no field, no new row.  A refused save: no row.
    expect("droppedEntries" in (await (await phone.save({ llmRotationMode: "random" })).json())).toBe(false);
    expect((await phone.save({ llmRotationModels: ["gpt-6-luna", "gpt-6-luna", ""] })).status).toBe(400);
    expect(await droppedAudits(phone.userId)).toHaveLength(2);
  });

  // CHANGED (ST-4692 repair S3/C1/C2/C3; OWNER-RULINGS-2026-12-02 item 7, agreed with JET): at
  // most 40 REAL items, each a model reference in model-id characters; the count of the rest is
  // `droppedEntriesTotal` beside the list (and `total` in the audit), never a fake "N more" item.
  it("f) the reported list is bounded (40 real entries, model-id characters) and says when it was cut", async () => {
    const web = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const userId = DEFAULT_REQUEST_USER_ID;
    // 50 copies of one id: 49 repeats, so 40 are listed and the total says 49.
    const reply = await web.PUT(webPut({ llmRotationModels: Array.from({ length: 50 }, () => "my-lab/model-a") }));
    expect(reply.status).toBe(200);
    const body = await reply.json();
    const dropped = body.droppedEntries as Array<{ field: string; entry: string; reason: string }>;
    expect(dropped).toHaveLength(40);
    expect(dropped.every((item) => item.entry === "my-lab/model-a" && item.reason === "duplicate")).toBe(true);
    expect(body.droppedEntriesTotal).toBe(49);
    const audits = await droppedAudits(userId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.payload.total).toBe(49);
    expect(audits[0]!.payload.dropped).toEqual(dropped);

    // A stored legacy entry longer than 64 characters is reported cut, in model-id characters
    // ("_" for the space, "..." for the cut), never as the text that was stored.
    const long = `a b${"c".repeat(80)}`;
    setPolicy({ ...getPolicy(userId), llmFallbackModels: ["gpt-6-luna", long] }, userId);
    const cut = await (await web.PUT(webPut({ llmFallbackModels: ["gpt-6-luna", long] }))).json();
    expect(cut.droppedEntries).toHaveLength(1);
    expect(cut.droppedEntries[0].entry).toHaveLength(64);
    expect(cut.droppedEntries[0].entry).toBe(`a_b${"c".repeat(58)}...`);
    expect(cut.droppedEntries[0].entry).toMatch(/^[A-Za-z0-9._:/~-]+$/);
    expect(cut.droppedEntriesTotal).toBeUndefined();
    expect(cut.llmFallbackModels).toEqual(["gpt-6-luna"]);

    // C3: a valid hand-typed id of 58 to 64 characters dropped as a repeat comes back whole, its
    // custom: marker kept (the 64-character bound measures the id, not the marker).
    // 71 characters with the marker: the id itself is exactly 64 ("older-lab/" plus 54).
    const customId = `custom:older-lab/${"m".repeat(54)}`;
    expect(customId).toHaveLength(71);
    const twin = await (await web.PUT(webPut({ llmRotationModels: [customId, customId.toUpperCase().replace("CUSTOM:", "custom:")] }))).json();
    expect(twin.droppedEntries).toEqual([{ field: "llmRotationModels", entry: customId.toUpperCase().replace("CUSTOM:", "custom:"), reason: "duplicate" }]);
  });

  it("g) a stored method that is neither value runs and shows as Favor less-used models, comes back unchanged, and never blocks an unrelated save (item 9)", async () => {
    const web = await import("../app/api/policy/route");
    const { effectiveModelSetMethod, modelSetMethodLabel } = await import("../src/lib/model-set-labels");
    const phone = await mobileSetup();
    phone.db.setPolicy({ ...phone.db.getPolicy(phone.userId, phone.accountId), llmRotationMode: "weighted" as never }, phone.userId, phone.accountId);
    expect(effectiveModelSetMethod("weighted")).toBe("thin-history");
    expect(modelSetMethodLabel("weighted")).toBe("Favor less-used models");
    // Phone GET and an unrelated phone PUT return the stored value unchanged, and keep it stored.
    const read = await phone.route.GET(mobileRequest(phone.email, phone.accountId)).json();
    expect(read.settings.llmRotationMode).toBe("weighted");
    const phoneReply = await phone.save({ redTeamRotationModels: ["gpt-6-luna", "mistral-small-latest"] });
    expect(phoneReply.status).toBe(200);
    expect((await phoneReply.json()).settings.llmRotationMode).toBe("weighted");
    expect(phone.db.getPolicy(phone.userId, phone.accountId).llmRotationMode).toBe("weighted");
    // An unrelated web save keeps it too (the default user's own policy).
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    setPolicy({ ...getPolicy(DEFAULT_REQUEST_USER_ID), redTeamRotationMode: "weighted" as never }, DEFAULT_REQUEST_USER_ID);
    const webReply = await web.PUT(webPut({ requireTypedConfirmation: true }));
    expect(webReply.status).toBe(200);
    expect((await webReply.json()).redTeamRotationMode).toBe("weighted");
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).redTeamRotationMode).toBe("weighted");
  });
});
