# 2026-12-04 — ST-4730: iOS correctness and parity fixes from the app-wide audit

Lane: `zc/4730-ios-correctness-parity` (branch `zc/4730-ios-correctness-parity`, based on `origin/main` `7d23d30d6`).  Worker seat ZC; the coordinator reviews, squashes, pushes and opens the PR.

## Context & Objective

The Dec 4 app-wide audit (its iOS report lives in the coordinator's workspace scratch, outside the repository) listed fourteen iOS findings.  This lane implements the thirteen this Linux seat can make compile-safe blind, one commit each, with an XCTest per behavior change, and holds IOS-12 (per-team model notes, a coordinator hold) plus every item the report lists under "Controversial / needs an owner decision" and "Deliberately not reported".  ST-4730 also advances ST-4708 (Red Team reviewer parity leads 1, 3, 4 and 5).

## Changes Made

Every change below landed as its own commit (hashes from `git log --oneline origin/main..HEAD`):

- **IOS-01** (`5615c33e2`) — `ios/SocraticTrade/MobileModels.swift`: the eight display-only snapshot sections (scheduler, portfolio, dailyStats, watchlist, alerts, notifications, latestScan, weeklyMarketDigest) decode leniently via `try?`; a wrong-shaped section lands on its empty default instead of failing the whole snapshot.  Readiness, policy, connectedAccounts and recentCommands stay strict because they steer commands.
- **IOS-02** (`eb523b0e0`) — `ios/SocraticTrade/MobileModels.swift`, `ios/SocraticTrade/AppComponents.swift`: `decodeEach` counts a money-path list that is present but unreadable as one dropped list.  The partial-data banner names "dropped or could not be read" and Approve stays paused.
- **IOS-10** (`1884ace11`) — `ios/SocraticTrade/MobileModels.swift` (`AccountMetrics.homeWinRate` / `homeAverageReturn`), `ios/SocraticTrade/HomeView.swift`: Home's Win Rate and Avg. Return tiles go through the same closed-lot gate Results uses and show a dash before any lot has closed.
- **IOS-04** (`f2fdb9dd1`) — `ios/SocraticTrade/MobileModels.swift` (`ProposalSeatReceipt`, `ProposalSeatUnavailable`, `ProposalModelSelection`, `Proposal.modelSelection` in `FailableDecodable`, `redSeatUnavailable`, `redUsedSameModelFallback`, `redHoldTextForDisplay`), `ios/SocraticTrade/ProposalsView.swift`: the card titles a held review "Red Team failed (no independent reviewer)", a finished same-model review shows the console's last-resort sentence, and hold summaries are relabelled to "(no independent reviewer)" only for `initial_red_team` / `final_size_red_team` and only when the stored text quotes the receipt's own message.
- **IOS-05** (`5e04ec2b9`) — `ios/SocraticTrade/MobileModels.swift` (`RedTeamVerdict.retryOffered(redSeatUnavailable:)`), `ios/SocraticTrade/ProposalsView.swift`: the retry rule matches the console's `redTeamRetryOffered` branch for branch.
- **IOS-06** (`b14795625`) — `ios/SocraticTrade/StrategyModelSettingsView.swift`: `StrategyModelReceipt` decodes `droppedEntries` / `droppedEntriesTotal` leniently.  `StrategyModelSaveNotice` renders the console's sentences (src/lib/model-set-labels.ts), the message recomputes on every save, and the notice tints warning.
- **IOS-07** (`c05f2bf30`) — `ios/SocraticTrade/DeskModels.swift` (`modelSeatValue` reads its `fallbacks` parameter and joins "seat, then …"; `FullPolicy.redTeamFallbackModels`), `ios/SocraticTrade/GuardrailsView.swift`: the Red Team row passes Red's own list.
- **IOS-08** (`845221378`) — `ios/SocraticTrade/CoachView.swift`: a failed send takes the optimistic bubble back, returns the draft, and shows the error above the composer; `loadError` stays bootstrap's.
- **IOS-09** (`5c65cd4cc`) — `ios/SocraticTrade/ScanView.swift` (`ScanLoadOutcome.after(error:)`): cancellation is "not attempted" in both catch blocks, so `didAttemptLiveRefresh` stays false and the next visit loads again.
- **IOS-03** (`013ef1d79`) — `ios/SocraticTrade/SocraticTradeApp.swift`: `LegalConsentSheet` shows `store.error` on the cover via `onChange` and clears it on the next tap.
- **IOS-11** (`5d297b9e1`) — `ios/SocraticTrade/MobileModels.swift` (`fillsTruncated`), `ios/SocraticTrade/ResultsView.swift`: "newest N recorded" subtitle, the one-line caption, and the tax card's "the newest tax-relevant receipts" wording swap.
- **IOS-13** (`2f927e0fd`) — `ios/SocraticTrade/AppComponents.swift` (`AppFormat.brokerStateLabel`), `ios/SocraticTrade/MarketsView.swift`: the working-order pill reads sentence case.
- **IOS-14** (`963098109`) — `ios/SocraticTrade/MarketsView.swift`, `ios/SocraticTrade/ActivityView.swift`, `ios/SocraticTrade/ScanView.swift`: position and fill labels speak quantity/value/price; the three `.combine` rows drop their overriding labels; the scan row swaps its label for a hint.

Tests added: `ios/SocraticTradeTests/StrategyModelSaveNoticeTests.swift`, `ios/SocraticTradeTests/ScanLoadOutcomeTests.swift`, `ios/SocraticTradeTests/ConsentSaveFailureTests.swift`, `ios/SocraticTradeTests/BrokerStateLabelTests.swift`, plus new cases in `MobileModelsTests.swift` (`ProposalSeatReceiptTests`, `testFillsTruncatedDecodesLeniently`, the partial-data cases), `DeskModelsTests.swift` (fallback-chain join, per-team decode), `UserFacingCopyTests.swift` and `AccountMetricsTests.swift`.

## Decisions & Trade-offs

The coordinator narrowed IOS-11: the website pointer sentence is NOT added anywhere.  The caption is the single "The newest N fills are shown here." sentence, and the tax card keeps its other sentences unchanged.

IOS-07's joined wording "seat, then first, second" is new copy the report flagged for the owner to adjust.  Two tests that pinned the old ignore-the-parameter behavior were updated deliberately and are named in the commits.

IOS-13 stays sentence case as the report gives it; ActivityView's existing Title Case pill is untouched (coordinator decision).

IOS-01's optional one-line log per unreadable field was skipped: it cannot fit the one-line `??` decode form without a new generic helper and a new Sentry event stream, so the commit says so in its body.

New Swift source comments are written without a sentence boundary (single sentence or joined with an em dash); the Swift tree carries no literal U+00A0 bytes, and a two-sentence user-visible string uses the `\u{00A0} ` escape where a second sentence follows (none of this wave's new copy needed one after narrowing).

The partial-data banner sentence under IOS-02 lives in a private view with no test pin, so it is unpinned by construction.

## Verification State

This seat cannot compile Swift (Linux lane; the first compile happens in hosted CI).  Exact commands run in the lane:

- `npx vitest run test/policy-ios-contract-fixture.test.ts` — green (10 passed) after each `MobileModels.swift` / `DeskModels.swift` change; the generated `ios/SocraticTradeTests/Fixtures/policy-contract.json` stayed byte-identical (`git status` clean apart from intended files).
- `npx vitest run test/copy-rules-lint.test.ts` — green (17 passed) after the `UserFacingCopyTests.swift` change (the lint scans `.ts`/`.tsx` only; it never reads Swift).
- `git diff --check` after every edit — clean.
- No TypeScript source changed, so `npx tsc --noEmit` and `npx eslint` were not run.

## Next Steps & Blockers

Coordinator: review, squash, push, open the PR; `verify` gates the merge, and `ios-build` (hosted `macos-latest`) is the first Swift compile and the XCTest run for everything above.

If `ios-build` flags a compile error, the finding, file and line are in the commits above; the lane keeps every change isolated per finding for cheap bisecting.

Held for the owner (not implemented here): IOS-12 per-team model notes, and the report's "Controversial / needs an owner decision" and "Deliberately not reported" items.

## Review Fixes (Kody review of PR #5554)

The completed Kody review of the PR head posted nine findings on this lane's files; all nine are fixed, one commit each, on top of the squashed wave.

1. A repeated identical consent failure shows the cover's error: the button's task reads `store.error` after each attempt (onChange cannot fire on a repeated value) — `802688943`, with a store-contract test for two identical failures.
2. The notification row's spoken name no longer leads with the Mark as Read button's wording: the row carries an explicit label built from title, read state, body, channel, time and account — `ca9482aa0`.
3. The fills window caption and the tax card's "newest tax-relevant receipts" wording gate on truncated AND rows on screen, decided in `DeskCopy.fillReceiptsSubtitle` / `DeskCopy.taxReceiptsOpening` — `a1b0f01e4`, with a copy-gate test.
4. The fallback chain drops stored rotation sentinels (case-insensitive) and names hand-typed entries without their custom: marker, as the console's `setMemberModelId` shows them; everything else stays exactly as stored — `cf1b76a20`, with a filter test; the two pinned join tests hold unchanged.
5. The nested scan recovery catch applies the same cancellation rule as the outer load, returning before the did-attempt flag so the next visit still refreshes — `29c555ecc`.
6. The save notice tint keys on the current message being the drop notice (`StrategyModelSaveNotice.isDropNotice`), never on the stored receipt — `b5d9c25e9`, with a tint test.
7. Each droppedEntries element decodes independently through FailableDecodable: a malformed element drops itself, the entries that decode stay — `c7b3a4f9f`, with an element-level test.
8. A Coach send whose delivery is unknown (transport failure, no verdict) keeps its idempotency key and its optimistic turn in `PendingChatSend`, and resending the same question reuses the key so a timeout cannot ask (and bill) twice; a response-bearing failure or a cancellation resolves the attempt exactly as before, an edited draft is a new question, and success or Clear Conversation releases the key — `ab70db14a`, with `CoachSendRetryTests` on the key reuse and the delivery classification.  Money-adjacent: deliberately minimal, no retry UI, no automatic resend.
9. The position row's spoken unit derives from the quantity (`AppFormat.positionQuantityUnit`): whole numbers are shares, fractional quantities read units, so VoiceOver never says "0.5 shares"; the wire's Position slice carries no instrument field, so fractionality is the only derivable signal — `3d9e166f9`, with a unit test.

Finding 10 of the review (src/lib/rag/embed-rev-backfill.ts) is out of this lane's diff and needed no action.

Verification: `npx vitest run test/policy-ios-contract-fixture.test.ts` green (10 passed) after the DeskModels.swift changes, with the generated fixture byte-identical; `git diff --check` clean per edit; the first compile of all nine fixes is hosted `ios-build`.

### Second review round (Kody, PR #5554 head `07f9d76d2`)

Three findings, fixed in three commits (`0bf212a81`, `1e36af2fb`, `42f232791`):

1. The repeated-consent-failure test asserted only final values, which could pass on the old behavior — a stale first error never produces the nil→message transition the old onChange needed.  It now observes `store.consentError` across both attempts through `withObservationTracking` and asserts two emissions.
2. Coach send delivery gains a `neverSent` verdict for the client-side codes that fail before anything is written to the wire (`cannotConnectToHost`, `notConnectedToInternet`, `dataNotFound`): the optimistic turn comes back and the idempotency key is NOT retained, because a fresh send is safe.  Genuinely ambiguous failures (a timeout after connect, a dropped connection, a 5xx) keep the unknown-delivery retention unchanged.
3. The consent cover is scoped to consent failures only: the store keeps a `consentError` outlet — cleared at the start of every attempt, set only in the acceptAppConsent catch with the same wording `applyAuthAwareError` stores — so a failed post-consent reload and a stale cancellation leftover can never appear on the cover.  The cover reads the outlet after each attempt and dropped its `onChange(of: store.error)` watcher.

Verification: `npx vitest run test/policy-ios-contract-fixture.test.ts` green after the round; the first compile of all three fixes is hosted `ios-build`.

## Zero-Code Findings

Report-only, no code change (evidence at `MobileStore.swift` `proposalActionFeedback` / `MoneyActionResult.classify` / `approveResult` / `isRetryableSignal`, and `AppComponents.swift` `placementApproveMessage` / `placementStatusLabel`): the phone never reads a placement `outcome` string directly.  For a placement result whose `status` the phone does not know (for example `outcome: "uncertain"` with an unknown status), the card shows an accent-colored info strip titled by title-casing the raw status ("Uncertain"), and the blocking alert offers "Try Approve Again" when the reasons text matches a retryable needle, else "Approve Failed".  If the sibling server change instead sends a known `status` with only the `outcome` changed, the phone shows the known status's copy and ignores the outcome — a "Try Approve Again" prompt on a broker-accepted order is the case a native follow-up should schedule.
