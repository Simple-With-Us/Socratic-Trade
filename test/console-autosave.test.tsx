/** ST-4725 WC-02 — a failed auto-save must not cost the user what they typed, and the
 *  failure must be retryable.
 *
 *  The bug: `useAutoSave` dropped the failed call, so nothing could run it again, and the
 *  strategy brief's `onError` put the field back on EVERY failure.  A transient one (a
 *  deploy restart, a 524 edge timeout, a flaky phone network) erased a long typed brief.
 *
 *  The contract now:
 *   - `saveErrorRejectsValue` tells a rejected value (the payload-rejection statuses
 *     [400, 413, 422]) from any other failure; only the first is the owner-directed
 *     "OPTIMISTIC with revert" case.  A 401 or 429 never reverts the field.
 *   - the hook keeps the last failed run, and `retry()` sends it through the same queue with
 *     its own options, so the toast and any revert repeat exactly.
 *   - `SaveStatus` offers that retry as a button beside "Couldn't save".
 *
 *  This repo's vitest setup is node-only (no jsdom, no testing-library), so the tests follow
 *  test/console-web-p0-fixes.test.tsx: a hook is rendered once with `renderToStaticMarkup` to
 *  capture its controller, then the controller is driven outside React.  React drops the
 *  state updates made outside a render, so `status` itself cannot be re-read here; the queue is
 *  asserted through what it does (which runs, how often, and with what error). */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleApiError } from "../app/console/lib/api";
import { saveErrorRejectsValue, useAutoSave, type AutoSaveController } from "../app/console/lib/useAutoSave";
import { sonnerToast } from "../app/console/lib/sonner-toast";
import { SaveStatus } from "../app/console/ui/save-status";

vi.mock("../app/console/lib/sonner-toast", () => ({ sonnerToast: vi.fn() }));

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");
const toast = vi.mocked(sonnerToast);

function capturedController(): AutoSaveController {
  let captured: AutoSaveController | null = null;
  function Probe({ onCapture }: { onCapture: (controller: AutoSaveController) => void }) {
    onCapture(useAutoSave());
    return null;
  }
  renderToStaticMarkup(<Probe onCapture={(controller) => { captured = controller; }} />);
  if (!captured) throw new Error("useAutoSave did not run");
  return captured;
}

/** A `run` that rejects with `error` for its first `failures` calls, then resolves. */
function flakyRun(error: unknown, failures: number) {
  const run = vi.fn(async () => {
    if (run.mock.calls.length <= failures) throw error;
  });
  return run;
}

const flush = () => new Promise((resolveTick) => setTimeout(resolveTick, 0));

describe("saveErrorRejectsValue", () => {
  it("is true for the statuses /api/policy refuses the write with", () => {
    // 400 invalid payload, 413 too large, 422 schema — plus the target refusals 404
    // (target connected account not found) and 409 (it changed before the save landed),
    // which the route really returns and a revert answers honestly (Kody round 2).
    for (const status of [400, 404, 409, 413, 422]) {
      expect(saveErrorRejectsValue(new ConsoleApiError("rejected", status)), `status ${status}`).toBe(true);
    }
  });

  it("is false for a 401 or 429, which say nothing about the value", () => {
    // A 401 means the session is gone (the browser is on its way to /login) and a 429
    // means the rate limit, not the text: neither may revert what the user typed.
    expect(saveErrorRejectsValue(new ConsoleApiError("Unauthorized", 401))).toBe(false);
    expect(saveErrorRejectsValue(new ConsoleApiError("Too Many Requests", 429))).toBe(false);
  });

  it("is false for other 4xx answers, an unreachable network, a server failure, or any other error", () => {
    for (const status of [403, 408, 410]) {
      expect(saveErrorRejectsValue(new ConsoleApiError("rejected", status)), `status ${status}`).toBe(false);
    }
    // `request` reports a rejected fetch as ConsoleApiError status 0: that is a network
    // failure, not a validation error, so the typed value must survive it.
    expect(saveErrorRejectsValue(new ConsoleApiError("Network error — the server could not be reached.", 0))).toBe(false);
    for (const status of [500, 502, 503, 504, 524]) {
      expect(saveErrorRejectsValue(new ConsoleApiError("upstream", status)), `status ${status}`).toBe(false);
    }
    expect(saveErrorRejectsValue(new Error("refresh failed after the write landed"))).toBe(false);
    expect(saveErrorRejectsValue("boom")).toBe(false);
    expect(saveErrorRejectsValue(undefined)).toBe(false);
  });
});

describe("useAutoSave retry", () => {
  afterEach(() => {
    toast.mockClear();
  });

  it("hands onError the error, so a caller can tell a rejected value from a server failure", async () => {
    const controller = capturedController();
    const onError = vi.fn();
    const error = new ConsoleApiError("Internal Server Error", 500);
    controller.save(flakyRun(error, 1), { onError, errorTitle: "Prompt not saved" });
    await controller.retry();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it("keeps the failed save so retry() runs it again, and clears it once a save succeeds", async () => {
    const controller = capturedController();
    const onError = vi.fn();
    const run = flakyRun(new ConsoleApiError("Bad Request", 400), 1);

    controller.save(run, { onError, errorTitle: "Prompt not saved" });
    await controller.retry();
    expect(run).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    await controller.retry();
    expect(run).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenLastCalledWith("neg", "Prompt not saved", "Bad Request");

    // The retried save succeeded, so there is nothing left to retry.
    await controller.retry();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("repeats the revert and the notice when the retry is rejected too", async () => {
    const controller = capturedController();
    const onError = vi.fn();
    const error = new ConsoleApiError("strategyPrompt is too long", 413);
    const run = flakyRun(error, 2);

    controller.save(run, { onError, errorTitle: "Prompt not saved" });
    await controller.retry();
    await controller.retry();
    expect(run).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenLastCalledWith(error);
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("forgets the failed save once a later save succeeds, so Retry cannot replay stale text", async () => {
    const controller = capturedController();
    const failed = flakyRun(new ConsoleApiError("Bad Gateway", 502), 1);
    const later = vi.fn(async () => {});

    controller.save(failed, { errorTitle: "Prompt not saved" });
    // Nothing had failed when this retry was called: it only waits for the write to settle.
    await controller.retry();
    expect(failed).toHaveBeenCalledTimes(1);

    controller.save(later);
    await flush();
    await controller.retry();
    expect(later).toHaveBeenCalledTimes(1);

    await controller.retry();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("clears the entry the moment its own retry succeeds mid-burst (4810250084)", async () => {
    const controller = capturedController();
    const failed = flakyRun(new ConsoleApiError("Service Unavailable", 503), 1);
    let release: () => void = () => {};
    const slow = vi.fn(() => new Promise<void>((resolveSlow) => { release = resolveSlow; }));
    controller.save(failed, { errorTitle: "Prompt not saved" });
    controller.save(slow);
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);

    // The retry of the failed run itself succeeds while the sibling is still in flight.
    const retried = controller.retry();
    await flush();
    release();
    await retried;
    expect(failed).toHaveBeenCalledTimes(2);

    // The failure it stood for is resolved: another Retry must not re-run it.
    await controller.retry();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("keeps the retry entry while the burst is errored, even after a sibling save succeeds", async () => {
    // The visible "Couldn't save" survives a later sibling success; dropping the failed
    // run then would leave the Retry a silent no-op (Kody).
    const controller = capturedController();
    const failed = flakyRun(new ConsoleApiError("Bad Request", 400), 1);
    const sibling = vi.fn(async () => {});
    controller.save(failed, { errorTitle: "Prompt not saved" });
    controller.save(sibling);
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(sibling).toHaveBeenCalledTimes(1);

    await controller.retry();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(sibling).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when nothing has failed", async () => {
    const controller = capturedController();
    await expect(controller.retry()).resolves.toBeUndefined();
    expect(toast).not.toHaveBeenCalled();
  });

  it("retries a failed save even while a later save is still queued behind it", async () => {
    const controller = capturedController();
    const failed = flakyRun(new ConsoleApiError("Service Unavailable", 503), 1);
    let release: () => void = () => {};
    const slow = vi.fn(() => new Promise<void>((resolveSlow) => { release = resolveSlow; }));

    controller.save(failed, { errorTitle: "Prompt not saved" });
    controller.save(slow);
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(slow).toHaveBeenCalledTimes(1);

    const retried = controller.retry();
    await flush();
    // Serialized: the retry waits for the slow write that is already in flight.
    expect(failed).toHaveBeenCalledTimes(1);
    release();
    await retried;
    expect(failed).toHaveBeenCalledTimes(2);
  });
});

describe("SaveStatus Retry", () => {
  const errorTitle = "The last change could not be saved.\u00A0 See the error notice; Retry sends it again.";

  it("renders no Retry while idle, saving or saved", () => {
    for (const status of ["idle", "saving", "saved"] as const) {
      const html = renderToStaticMarkup(<SaveStatus status={status} onRetry={() => {}} />);
      expect(html, status).not.toContain("Retry");
    }
  });

  it("renders no Retry in the error state for a card that reverts its fields", () => {
    const html = renderToStaticMarkup(<SaveStatus status="error" />);
    expect(html).toContain("Couldn&#x27;t save");
    expect(html).not.toContain("Retry");
    // The original explanation, unchanged: those fields are put back.
    expect(html).toContain("it was put back.");
  });

  it("renders a small ghost Retry button beside Couldn't save, wired to onRetry", () => {
    const onRetry = vi.fn();
    const tree = SaveStatus({ status: "error", onRetry });
    if (!tree) throw new Error("the error state renders a status element");
    const button = tree.props.children.at(-1);
    expect(button.props.onClick).toBe(onRetry);
    expect(renderToStaticMarkup(tree)).toContain('<button type="button" class="con-btn con-btn-ghost con-btn-sm">Retry</button>');
    expect(tree.props.title).toBe(errorTitle);
  });
});

describe("strategy brief keeps what was typed through a server or network failure", () => {
  it("a retry submits the value frozen at the failed commit, never later keystrokes", () => {
    // The Kody round-2 regression: a live-draft retry persisted edits the user had not
    // blurred.  The commit freezes the value (lastCommittedPromptRef.current = next) and
    // the saved run reads only that frozen value — no live draft, no live ref.
    const source = commitPrompt();
    expect(source).toContain("lastCommittedPromptRef.current = next;");
    expect(source).toContain("lastCommittedPromptRef.current ?? promptDraft");
    expect(source).not.toContain("promptDraftRef");
  });

  const commitPrompt = () => {
    const page = read("app/console/strategy/page.tsx");
    const start = page.indexOf("const commitPrompt = () => {");
    const end = page.indexOf("\n  };", start);
    if (start < 0 || end < 0) throw new Error("could not slice commitPrompt");
    return page.slice(start, end);
  };

  it("puts the brief back only when the server rejected the value itself", () => {
    const source = commitPrompt();
    expect(source).toMatch(/onError: \(error\) => \{\s*if \(saveErrorRejectsValue\(error\)\) setPromptDraft\(prev\);\s*\}/);
    // The old unconditional revert is what erased a typed brief on a 500 or a dropped network.
    expect(source).not.toMatch(/onError: \(\) => setPromptDraft\(prev\)/);
  });

  it("hands the prompt's SaveStatus the retry of its own auto-save", () => {
    expect(read("app/console/strategy/page.tsx")).toContain(
      "<SaveStatus status={autoSavePrompt.status} onRetry={() => void autoSavePrompt.retry()} />"
    );
  });
});
