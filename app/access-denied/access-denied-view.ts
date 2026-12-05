import { z } from "zod";
import { loginErrorSentences } from "@/lib/auth/login-error";
import { SENTENCE_GAP } from "../console/lib/format";

// ST-4724: the middleware sends a signed-in visitor to /access-denied for two
// different reasons, and the page used to give both of them the allowlist
// sentence with no link off the page. The reason arrives in the query string,
// as the error code does on /login, so the page picks its copy at request time.
// This module is plain on purpose: a page file may only export the framework's
// keys, so the view logic lives here where tests can import it.

// The same address as the Request Access button on /welcome and /framework.
const REQUEST_ACCESS_HREF =
  "mailto:mail@jays.services?subject=Socratic%20Trade%20access";

const SWITCH_ACCOUNT = { label: "Switch Account", href: "/logout" };

/** ST-4724 review: only these reasons are ever in the query string, because
 *  only middleware.ts puts them there. Anything else (absent, unknown, junk)
 *  is not a reason the app issued and renders the generic default view. */
export const AccessDeniedReasonSchema = z.enum(["not-admin", "not-allowlisted"]);

export interface AccessDeniedAction {
  label: string;
  href: string;
}

export interface AccessDeniedView {
  paragraph: string;
  actions: AccessDeniedAction[];
}

/** What the page shows for the reason the middleware put in the query string.
 *  The reason is unverified query data, so the copy offers exits conditionally
 *  and asserts nothing about what the visitor's account can or cannot do. */
export function accessDeniedView(reason: unknown): AccessDeniedView {
  if (reason === "not-admin") {
    return {
      paragraph: [
        "This page is limited to operators.",
        "If your account has console access, you can head back there; otherwise switch to a different account."
      ].join(SENTENCE_GAP),
      actions: [{ label: "Back to Console", href: "/console" }, SWITCH_ACCOUNT]
    };
  }
  // Not allowlisted, no reason, or an unknown one: the allowlist copy this page has always
  // shown. /console would send this visitor straight back here, so the second action is the
  // way to ask for access instead.
  return {
    paragraph: (loginErrorSentences("AccessDenied") ?? []).join(SENTENCE_GAP),
    actions: [SWITCH_ACCOUNT, { label: "Request Access", href: REQUEST_ACCESS_HREF }]
  };
}
