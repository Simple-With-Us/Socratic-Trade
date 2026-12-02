# ST-4703: reject unusable Tradier capital amounts

An external-capital event with an unreadable amount must not become evidence of zero deposits or withdrawals. The Tradier read path now reports its ledger incomplete when a recorded ACH, wire, check, or transfer has a nonnumeric or missing amount. It preserves valid signed decimals, genuine zero as a no-op, and existing pagination behavior. It does not change account records, orders, the Alpaca Paper fix, or how an empty first page is classified.

## Verification and remaining work

Offline adapter fixtures cover invalid amounts on a later page and valid signed and zero amounts. The Tradier fixture suites, ESLint and TypeScript pass. No live broker calls were made. Require normal owner review for the protected Tradier adapter before merge. Terminal pagination shapes and the account-specific display remain unverified; see [Tradier history documentation](https://docs.tradier.com/brokerage-api/accounts/get-account-history).
