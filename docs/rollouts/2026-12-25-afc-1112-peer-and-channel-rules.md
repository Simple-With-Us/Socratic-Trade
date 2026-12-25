# Peer Action And Zulip Channel Rules (AFC-1112)

## Context & Objective

Jay ruled on December 25, 2026 that agents act on ordinary peer requests without asking him first, and that Zulip work never goes in `#Sandbox`.  This is the `Socratic-Trade` copy of those fleet-wide rules ([AFC-1112](https://linear.app/simple-with-us/issue/AFC-1112)).

## Changes Made

- `AGENTS.md`, the paragraph on peer coordination (#5623): act on ordinary peer requests, tell Jay in the chat thread as you begin, log each action in the Peer-Actions Registry, and use `#Work-In-Progress`, `#Side-Chats` and `#Sandbox` as he set out.
- `AGENTS.md`, the same paragraph (#5624): removed "(with no chat thread, in the request's Zulip topic)".
- `STATUS.md`: dated stanza.
- This rollout note.

## Decisions & Trade-offs

- #5623 told a session with no chat thread to give the notice in the request's Zulip topic.  Jay did not set that route, the canonical rules in AI-Fleet-Coordinator do not have it, and the topic could be in `#Sandbox`.  #5624 removes it, so the sentence matches the canonical one.
- `PLAN.md` is unchanged, because no scope, timeline or approach changed.

## Verification State

Instruction text only, no code, checked by reading the diff.  No local gate was run.  CI's `verify` check passes a docs-only diff by path filter, so lint, types, tests and build did not run.

## Next Steps & Blockers

Open question for Jay: where does a session with no chat thread give the notice?  If he sets a place, it goes into AI-Fleet-Coordinator's `AGENTS.md` first, then here.
