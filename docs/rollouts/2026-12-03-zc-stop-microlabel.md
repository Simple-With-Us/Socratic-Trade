# ST-4720 — the phone web console's run-state control carries a word from 390px

## 1. Context & Objective

ST-4667 item 5, taken after the owner's Dec 2, 2026 ruling to act on my own recommendation for the decisions still open.  The residual: the console's run-state control (STOP / START / RESUME) is icon-only on the phone web, so what it does lives in its aria-label alone.  The audit's documented Option-1 mitigation (docs/audits/2026-11-21-zc-ios-ux.md, W2) is a one-frame micro-label from 390px up, and it has to cost height, not width: the account scope keeps a readable width in the phone bar, so the label may not take horizontal space.

## 2. Changes Made

- `app/console/components/chrome.tsx`: the run-state button carries a short word (Stop / Start / Resume) in a `con-run-state-microlabel` span, `aria-hidden` so the button's aria-label stays the accessible name.
- `app/console/console.css`: the word is hidden by default and shown from 390px to 639px, absolutely positioned above the icon, with the control's 44px touch target kept.
- `test/console-stop-microlabel.test.tsx`: the word in every run state, the hidden-from-assistive-technology treatment, the kept accessible name, and the breakpoint rules.
- `docs/rollouts/2026-12-03-zc-stop-microlabel.md`: this note.

## 3. Decisions & Trade-offs

- The band is 390px to 639px.  Below 390px the control stays icon-only, which the accessibility spec allows at the smallest breakpoint (docs/settings-navigation-redesign/spec/11-accessibility-responsive-mobile.md, 5.2 rule 2: an icon-only STOP keeps its aria-label and a 44x44 target).  From 640px the full "Stop Agent" label already shows, so a second word would double up.
- The word is absolutely positioned, so it is out of flow: the button's width shrinks slightly (its horizontal padding drops from 14px to 12px) and the account scope GAINS room instead of losing it.  The icon stays centred in the control row, so the bar's icons keep their alignment.
- The word inherits the button's color (the danger red on its soft red in the light theme, about 5.6:1), so it needs no new token and passes the small-text contrast rule.
- The visible word is decorative for a screen reader: the button's accessible name is still "Stop Agent", and the word is aria-hidden so it is not announced twice.

## 4. Verification State

- `npx vitest run test/console-stop-microlabel.test.tsx` — 4 tests passed.
- `npx tsc --noEmit` — clean.
- `npx eslint app/console/components/chrome.tsx test/console-stop-microlabel.test.tsx` — 0 errors.

## 5. Next Steps & Blockers

- PR (this one) goes through review and merge, then deploys.
- The console's Playwright baseline is a desktop screenshot and does not move (the band is 390px to 639px).  The mobile-chrome smoke test is a text assertion, and ST-4718 owns test/e2e/dashboard-smoke.spec.ts, so this change touches neither that spec nor any baseline.

## 6. Zero-Code Findings

- The accessibility spec already allowed the icon-only phone STOP (5.2 rule 2), so the micro-label is an improvement rather than the repair of a rule breach.  The audit's W2 residual was about the missing word, not about a broken target.
