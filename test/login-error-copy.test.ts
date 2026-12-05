import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AccessDeniedBody } from "../app/access-denied/access-denied-body";
import { accessDeniedView } from "../app/access-denied/access-denied-view";
import { AccessDeniedReasonSchema, ACCESS_DENIED_REASONS, accessDeniedPath } from "../app/access-denied/reasons";
import { loginErrorSentences } from "../src/lib/auth/login-error";

describe("loginErrorSentences (Auth.js ?error= on /login)", () => {
  it("explains AccessDenied like the access-denied page does", () => {
    const s = loginErrorSentences("AccessDenied");
    expect(s).not.toBeNull();
    expect(s!.join(" ")).toMatch(/isn't permitted/);
    expect(s!.join(" ")).toMatch(/allowlist/);
  });

  it("has distinct copy for Configuration and Verification", () => {
    expect(loginErrorSentences("Configuration")!.join(" ")).toMatch(/configured/);
    expect(loginErrorSentences("Verification")!.join(" ")).toMatch(/no longer valid/);
  });

  it("returns a generic retry line for unknown codes and never echoes the raw code", () => {
    const s = loginErrorSentences("<script>alert(1)</script>");
    expect(s).toEqual(["Sign-in didn't complete.", "Try again, or use a different sign-in method."]);
    expect(s!.join(" ")).not.toContain("script");
  });

  it("takes the first value of a repeated parameter and ignores absent or blank values", () => {
    expect(loginErrorSentences(["AccessDenied", "Configuration"])).toEqual(loginErrorSentences("AccessDenied"));
    expect(loginErrorSentences(undefined)).toBeNull();
    expect(loginErrorSentences("   ")).toBeNull();
    expect(loginErrorSentences(42)).toBeNull();
  });

  it("keeps every message as separate sentences so the page can join them with SENTENCE_GAP", () => {
    for (const code of ["AccessDenied", "Configuration", "Verification", "Other"]) {
      const s = loginErrorSentences(code)!;
      expect(s.length).toBeGreaterThanOrEqual(2);
      for (const sentence of s) expect(sentence).not.toMatch(/\.\s{2,}\S/);
    }
  });
});

describe("login page wiring (PR #3396 review findings)", () => {
  const page = readFileSync(resolve("app/login/page.tsx"), "utf8");

  it("renders the Auth.js error and joins sentences with SENTENCE_GAP", () => {
    expect(page).toContain("loginErrorSentences(searchParams?.error)");
    expect(page).toContain("errorSentences.join(SENTENCE_GAP)");
    expect(page).toContain('role="alert"');
  });

  it("does not gate on x-authenticated-user-email (stripped on the public /login path)", () => {
    expect(page).not.toContain("AUTHENTICATED_EMAIL_HEADER");
    expect(page).not.toMatch(/headers\(\)/);
  });
});

describe("access-denied page (ST-4724)", () => {
  const notAllowlisted = accessDeniedView("not-allowlisted");

  it("tells an allowlisted non-admin that the admin area is off limits, not that the address is missing", () => {
    const view = accessDeniedView("not-admin");
    expect(view.paragraph).toContain("limited to operators");
    expect(view.paragraph).not.toContain("allowlist");
    // The reason is unverified query data, so the copy must not state what the
    // visitor's account can do.
    expect(view.paragraph).toContain("If your account has console access");
    expect(view.paragraph).not.toContain("Your account can use the console");
    expect(view.actions).toEqual([
      { label: "Back to Console", href: "/console" },
      { label: "Switch Account", href: "/logout" }
    ]);
  });

  it("keeps the allowlist sentences for a not-allowlisted address and links a way out", () => {
    expect(notAllowlisted.paragraph).toBe(loginErrorSentences("AccessDenied")!.join("\u00A0 "));
    // /console sends this visitor straight back here, so it is not offered.
    expect(notAllowlisted.actions).toEqual([
      { label: "Switch Account", href: "/logout" },
      { label: "Request Access", href: expect.stringMatching(/^mailto:/) }
    ]);
  });

  it.each([undefined, "", "not-admin ", ["not-admin"], "<script>alert(1)</script>"])(
    "falls back to the allowlist copy for reason %j and never echoes it",
    (reason) => {
      const view = accessDeniedView(reason);
      expect(view).toEqual(notAllowlisted);
      expect(JSON.stringify(view)).not.toContain("script");
    }
  );

  it("writes and reads the reasons through one shared module, so they cannot drift", () => {
    // Middleware builds both redirects through the shared helper with the
    // shared constants; the raw query form appears nowhere in its source.
    const middleware = readFileSync(resolve("middleware.ts"), "utf8");
    expect(middleware).toContain("accessDeniedPath(ACCESS_DENIED_REASONS.notAllowlisted)");
    expect(middleware).toContain("accessDeniedPath(ACCESS_DENIED_REASONS.notAdmin)");
    expect(middleware).not.toContain("/access-denied?reason=");
    // The enum is exactly the two reasons the middleware can issue, and the
    // helper renders each into the query form the page parses.
    expect(AccessDeniedReasonSchema.options).toEqual(["not-admin", "not-allowlisted"]);
    for (const reason of Object.values(ACCESS_DENIED_REASONS)) {
      expect(accessDeniedPath(reason)).toBe(`/access-denied?reason=${reason}`);
      expect(AccessDeniedReasonSchema.safeParse(reason).success).toBe(true);
    }
  });

  it("narrows only the reasons the middleware issues, so junk renders the default view", () => {
    expect(AccessDeniedReasonSchema.safeParse("not-admin").success).toBe(true);
    expect(AccessDeniedReasonSchema.safeParse("not-allowlisted").success).toBe(true);
    // Junk of every shape the query string can produce misses the enum.
    expect(AccessDeniedReasonSchema.safeParse("not-admin ").success).toBe(false);
    expect(AccessDeniedReasonSchema.safeParse(["not-admin"]).success).toBe(false);
    expect(AccessDeniedReasonSchema.safeParse(undefined).success).toBe(false);
    expect(accessDeniedView("not-admin")).not.toEqual(accessDeniedView(undefined));
  });

  it("renders one Title Case heading, the sentence gap and a named link per action", () => {
    const html = renderToStaticMarkup(createElement(AccessDeniedBody, accessDeniedView("not-admin")));
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain(">Access Denied</h1>");
    expect(html).toContain("limited to operators.\u00A0 If your account has console access");
    expect(html).toContain('href="/console"');
    expect(html).toMatch(/>Back to Console<\/a>/);
    expect(html).toContain('href="/logout"');
    expect(html).toMatch(/>Switch Account<\/a>/);
  });
});
