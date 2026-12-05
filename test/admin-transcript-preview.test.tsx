import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TranscriptClient } from "../app/admin/transcript/transcript-client";
import { Markdown } from "../app/admin/transcript/markdown";
import {
  DEFAULT_TURN_WINDOW,
  MAX_TURN_WINDOW,
  TURN_TEXT_CAP_CHARS,
  describeLongTurn,
  LONG_TURN_CHARS,
  transcriptLimitNotice,
  turnTextTruncated
} from "../app/admin/transcript/long-turn";

describe("admin transcript preview markdown", () => {
  it("renders the turn's markdown instead of leaking its source", () => {
    // The /admin dashboard preview card used to interpolate the raw turn text as a
    // text node, so `**bold**` and `## Heading` showed up literally.
    const html = renderToStaticMarkup(<Markdown>{"## Heading\n\n**bold** reply"}</Markdown>);

    expect(html).toContain("<strong");
    expect(html).toContain("<h2");
    expect(html).not.toContain("**");
    expect(html).not.toContain("## ");
  });

  it("escapes embedded HTML in model output (no rehype-raw)", () => {
    const html = renderToStaticMarkup(<Markdown>{'<img src=x onerror="alert(1)">'}</Markdown>);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("keeps the caller's clamp classes so the preview cannot blow out the card", () => {
    const html = renderToStaticMarkup(
      <Markdown className="max-h-[3.3em] overflow-hidden">{"line"}</Markdown>
    );
    expect(html).toContain("max-h-[3.3em]");
    expect(html).toContain("overflow-hidden");
  });
});

describe("admin transcript long-turn collapse", () => {
  it("leaves ordinary replies expanded and only collapses near-ceiling walls of text", () => {
    // Stored turns are truncated at 4000 chars, so the threshold sits near that
    // ceiling on purpose: this is an audit view, and a click per turn would be
    // worse than the scroll it replaces.
    expect(describeLongTurn("short answer").collapse).toBe(false);
    expect(describeLongTurn("x".repeat(LONG_TURN_CHARS)).collapse).toBe(false);
    expect(describeLongTurn("x".repeat(LONG_TURN_CHARS + 1)).collapse).toBe(true);
    expect(describeLongTurn("x".repeat(4000)).collapse).toBe(true);
  });

  it("labels the disclosure with a length, never a markdown excerpt", () => {
    const label = describeLongTurn(`**bold** ${"x".repeat(2500)}`).label;
    expect(label).toBe("Long reply · 2,509 characters");
    expect(label).not.toContain("**");
  });
});

describe("admin transcript window (ST-4724)", () => {
  it("admits the limit only when the response fills it", () => {
    expect(transcriptLimitNotice(DEFAULT_TURN_WINDOW - 1, DEFAULT_TURN_WINDOW)).toBeNull();
    expect(transcriptLimitNotice(DEFAULT_TURN_WINDOW, DEFAULT_TURN_WINDOW)).toMatch(/^Older turns are not shown\.\u00A0 /);
    expect(transcriptLimitNotice(DEFAULT_TURN_WINDOW, DEFAULT_TURN_WINDOW)).toContain(`Load ${MAX_TURN_WINDOW} to widen the window.`);
    expect(transcriptLimitNotice(MAX_TURN_WINDOW, MAX_TURN_WINDOW)).toContain(`${MAX_TURN_WINDOW} turns is the widest window.`);
  });

  it("flags a turn only at the storage cap, not just any long reply", () => {
    expect(turnTextTruncated("x".repeat(TURN_TEXT_CAP_CHARS - 1))).toBe(false);
    expect(turnTextTruncated("x".repeat(TURN_TEXT_CAP_CHARS))).toBe(true);
    expect(turnTextTruncated(`prefix ${"x".repeat(TURN_TEXT_CAP_CHARS)}`)).toBe(true);
  });

  it("states the window instead of promising every turn", () => {
    // renderToStaticMarkup runs no effects, so this is the idle first paint.
    const html = renderToStaticMarkup(createElement(TranscriptClient));
    expect(html).toContain("The newest");
    expect(html).toContain(`${DEFAULT_TURN_WINDOW}`);
    expect(html).toContain("with the model that produced each assistant reply.");
    expect(html).not.toContain("Every chat turn");
  });

  it("wires the wider window, the notice and the truncation chip", () => {
    const client = readFileSync(resolve("app/admin/transcript/transcript-client.tsx"), "utf8");
    const shell = readFileSync(resolve("app/admin/admin-shell.tsx"), "utf8");
    // The fetch takes the window from state; the shell and the page agree on the scope.
    expect(client).toContain("const res = await fetch(`/api/admin/transcript?limit=${nextLimit}`);");
    expect(client).toContain("load(MAX_TURN_WINDOW)");
    expect(client).toContain("<StatusNotice tone=\"info\" title=\"Transcript Window\">");
    expect(client).toContain("turnTextTruncated(t.text)");
    expect(shell).toContain('desc: "The newest 200 turns (500 max), with the model that produced each assistant reply."');
    expect(shell).not.toContain('desc: "Every chat turn');
  });
});
