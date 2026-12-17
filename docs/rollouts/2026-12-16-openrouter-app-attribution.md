# OpenRouter app attribution and feature tags

Strategy/chat, embeddings, and rerank share one Socratic-Trade identity (`https://socratictrade.com`) using `HTTP-Referer` with the current and legacy title headers. A newly created listing stays hidden; OpenRouter leaves existing visibility unchanged. The existing `trace.feature` normalization also drives `trace.generation_name` without changing the request category taxonomy or individual user attribution.

OpenRouter documents app association in [App Attribution](https://openrouter.ai/docs/app-attribution) and deterministic call metadata in [Broadcast](https://openrouter.ai/docs/guides/features/broadcast#custom-metadata). Arbitrary trace fields are not documented as native Activity aggregation dimensions. This change does not create, enable, or change any paid workspace classifier or switch prompt logging on.

Touched: `src/lib/llm-call.ts`, `src/lib/chat/llm.ts`, `src/lib/vector-db.ts`, `test/llm-call.test.ts`, `STATUS.md`, this note.

Verification: `npm run test -- test/llm-call.test.ts test/chat-openrouter-routing.test.ts test/chat-llm.test.ts` (87 passed). After deployment, verify a sample of normal traffic in OpenRouter for the app entry and its configured trace destination. Do not spend credits on a dedicated test request when ordinary traffic can confirm it.
