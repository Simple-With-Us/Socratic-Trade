import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SubmitButton } from "../app/login/submit-button";

const loginPage = readFileSync(resolve("app/login/page.tsx"), "utf8");
const globals = readFileSync(resolve("app/globals.css"), "utf8");

describe("website login provider buttons", () => {
  it("does not put the color Google G on the brand accent fill", () => {
    expect(loginPage).not.toMatch(/bg-accent[^"]*text-accent-fg/);
    expect(loginPage).toContain('className="login-provider-btn"');
  });

  it("uses one shared chrome class for Google, GitHub, and Apple", () => {
    const google = loginPage.match(/Sign in with Google[\s\S]{0,200}login-provider-btn|login-provider-btn[\s\S]{0,200}Sign in with Google/);
    const github = loginPage.match(/login-provider-btn[\s\S]{0,240}Sign in with GitHub/);
    const apple = loginPage.match(/login-provider-btn login-provider-btn--apple[\s\S]{0,240}Sign in with Apple/);
    expect(google).not.toBeNull();
    expect(github).not.toBeNull();
    expect(apple).not.toBeNull();
  });

  it("ships Google's Light/Dark colour table and the official Invertocat", () => {
    expect(globals).toContain("--login-provider-bg: #ffffff");
    expect(globals).toContain("--login-provider-stroke: #747775");
    expect(globals).toContain("--login-provider-ink: #1f1f1f");
    expect(globals).toContain("--login-provider-bg: #131314");
    expect(loginPage).toContain('viewBox="0 0 98 96"');
    expect(loginPage).toContain("M48.854 0C21.839 0 0 22 0 49.217");
  });
});

describe("login page accessibility (ST-4724)", () => {
  it("names the page with a visually hidden h1", () => {
    expect(loginPage).toContain('<h1 className="sr-only">Sign In</h1>');
  });

  it("renders the Apple-only warning in a contrast-passing amber", () => {
    expect(loginPage).toContain('className="text-xs text-amber-800 dark:text-amber-400"');
    expect(loginPage).not.toContain("text-amber-600");
  });

  it("submits each provider form through a pending-aware button", () => {
    const submitButton = readFileSync(resolve("app/login/submit-button.tsx"), "utf8");
    expect(submitButton).toContain("useFormStatus");
    expect(submitButton).toContain("disabled={pending}");
    expect(submitButton).toContain("aria-busy={pending}");
    // Every provider form uses it; no raw submit button is left on the page.
    expect(loginPage.match(/<SubmitButton className="login-provider-btn/g)?.length).toBe(4);
    expect(loginPage).toContain('<SubmitButton className="login-provider-btn login-provider-btn--apple">');
    expect(loginPage).not.toContain("<button");
  });

  it("renders idle as a plain submit button that announces it is not busy", () => {
    const html = renderToStaticMarkup(createElement(SubmitButton, { className: "login-provider-btn" }, "Sign in with Google"));
    expect(html).toContain('type="submit"');
    expect(html).toContain('aria-busy="false"');
    expect(html).not.toContain("disabled");
    expect(html).toContain("Sign in with Google");
  });
});
