import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TranscriptClient, TranscriptResponseSchema, TranscriptTurnSchema } from "../app/admin/transcript/transcript-client";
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

  it("sequences its requests so a slower older reply never wins (ST-4724 review)", () => {
    const client = readFileSync(resolve("app/admin/transcript/transcript-client.tsx"), "utf8");
    expect(client).toContain("const seq = ++loadSeqRef.current;");
    // State is written only when this reply is still the newest one.
    expect(client.match(/if \(seq !== loadSeqRef\.current\) return;/g)?.length).toBeGreaterThanOrEqual(3);
    expect(client).toContain("if (seq === loadSeqRef.current) setLoading(false);");
    // The window moves only together with the rows it came from.
    expect(client).toContain("limitRef.current = nextLimit;");
    expect(client).toContain("setLimit(nextLimit);");
  });

  it("keeps load's identity stable so the mount effect runs once (ST-4724 review)", () => {
    const client = readFileSync(resolve("app/admin/transcript/transcript-client.tsx"), "utf8");
    // The default window comes from the ref, not from state, so load never
    // changes identity when the window changes.
    expect(client).toContain("nextLimit: number = limitRef.current");
    expect(client).toMatch(/}\, \[\]\);\n\n  useEffect\(\(\) => \{\n    void load\(\);\n  \}, \[load\]\);/);
    expect(client).not.toContain("useEffect(() => {\n    void load();\n  }, []);");
    expect(client).not.toContain("eslint-disable");
  });

  it("parses the route reply through the schemas", () => {
    const turn = {
      id: "t1",
      userId: "u1",
      role: "assistant",
      text: "hello",
      citations: [],
      intent: null,
      redacted: false,
      model: null,
      clientTurnId: null,
      connectedAccountId: null,
      createdAt: "2026-12-05T12:00:00.000Z"
    };
    expect(TranscriptTurnSchema.safeParse(turn).success).toBe(true);
    expect(TranscriptResponseSchema.safeParse({ turns: [turn] }).success).toBe(true);
    // A field the server adds later is stripped, not rejected: the page keeps
    // rendering instead of flipping to its error state.
    const withNewField = TranscriptTurnSchema.parse({ ...turn, sentiment: 0.7 });
    expect("sentiment" in withNewField).toBe(false);
    expect(withNewField.text).toBe("hello");
    expect(TranscriptResponseSchema.parse({ turns: [turn], meta: "x" }).turns).toHaveLength(1);
    // Declared fields keep their validation: a wrong role or a missing turns
    // list still fails.
    expect(TranscriptTurnSchema.safeParse({ ...turn, role: "system" }).success).toBe(false);
    expect(TranscriptResponseSchema.safeParse({}).success).toBe(false);
    expect(TranscriptResponseSchema.safeParse({ turns: [{ id: "only" }] }).success).toBe(false);
  });
});
