# ST-4704: Native Strategy Models in iOS Settings

## Scope and verification

Keep the Settings index. Trading now links to separate Green and Red team controls for fixed or custom models, Red inheritance, reasoning effort, ordered fallbacks, independent rotation pools and selection modes. The catalog is derived from the web's model catalog and server entitlement checks. Save returns acknowledged settings from the original selected account, not a queued command. A stale model revision is rejected, and reload never silently discards unsaved input. Saving is configuration only: it does not run the strategy, call a billing provider or broker, change the account pointer, or arm autonomy.

The endpoint reuses the web policy model validation and accepts only model fields. It refuses a missing or foreign account, writes under an account-scoped transaction, does not sync the profile library or global preferences, and responds without credentials. Verify hosted Swift compilation and XCTest, then test account switch, independent pool edits, stale revision, reload, error feedback and older server behavior in a non-live fixture. No live broker/model calls were made.

## Remaining web-to-iOS Settings inventory

| Area | Native status after this slice | Work remaining |
| --- | --- | --- |
| Account Strategy | Models, reasoning, fallback, pool and mode | Prompt, overlays, scoring, horizon and universe editing with explicit account scope |
| Trading/Guardrails | Existing overview and limited cap editor | Audit remaining limits, guard types, tax, rulebook and how changes are confirmed |
| Notifications and delivery | Push permission and registration | Event filters, channel preferences, digest and delivery tests |
| AI budget and Data Sources | Existing editors | Round-trip and failure testing, proxy controls, endpoint and feature parity |
| Account | Login, selection and basic profile | Broker/provider setup capabilities via correctly scoped, secure native flows |
| Global policy | Partial | Sharing, learning review, scan shape, confirmation and boot behavior |
| Local, legal and reference | App lock, terms/privacy and deletion | Platform equivalents for display/glossary and systematic verification of existing destinations |

Do not equate platform-specific browser preferences with account settings. No new authority to alter security settings, trade, or sign in to providers.
