import { LlmUsageClient } from "./llm-usage-client";
import { OpenRouterReconcile } from "./openrouter-reconcile";

export const metadata = { title: "LLM Usage & Cost" };

export default function LlmUsagePage() {
  return (
    <div className="space-y-6">
      <LlmUsageClient />
      {/* ST-4692: OpenRouter's own records against this app's ledger.  Admin page only: the same
          client component is also mounted at /console/usage, which must not get this card. */}
      <OpenRouterReconcile />
    </div>
  );
}
