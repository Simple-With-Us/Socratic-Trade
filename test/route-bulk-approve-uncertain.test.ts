// ST-4727 BA-01: a post-submit uncertain result inside a bulk approval must reach the caller
// with outcome "uncertain" — never folded into "rejected", which would deny a possibly-live order.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTesting } from "../src/lib/db";

// Put back the environment this file changes once it finishes (restore-mutated-config rule).
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-bulk-approve-uncertain-${randomUUID()}.db`)}`;
});

const executeProposal = vi.fn();

vi.mock("../src/lib/strategy-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/strategy-execution")>();
  return {
    ...actual,
    executeProposal: (...args: unknown[]) => executeProposal(...args)
  };
});

describe("POST /api/proposals/bulk-approve with an uncertain result", () => {
  beforeEach(() => {
    resetDbForTesting();
    executeProposal.mockReset();
  });

  it("reports the uncertain placement truthfully and never as rejected", async () => {
    const { getDb, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    setPolicy({ ...DEFAULT_POLICY, accountNumber: "TEST_ACCOUNT", systemState: "active" }, "local");
    const proposalId = `prop-${randomUUID()}`;
    getDb()
      .prepare(
        `INSERT INTO trade_proposals (id, run_id, account_number, created_at, proposal, decision, status, user_id)
         VALUES (?, ?, 'TEST_ACCOUNT', ?, ?, '{}', 'proposed', 'local')`
      )
      .run(proposalId, `run-${randomUUID()}`, new Date().toISOString(), JSON.stringify({ symbol: "AAPL", side: "buy" }));

    executeProposal.mockResolvedValue({
      status: "uncertain",
      orderId: "ord-9",
      brokerState: "filled",
      fillStatus: "filled",
      reasons: ["Broker confirmed order ord-9, but its local fill receipt could not be committed: boom"]
    });

    const { POST } = await import("../app/api/proposals/bulk-approve/route");
    const response = await POST(
      new Request("http://localhost/api/proposals/bulk-approve", {
        method: "POST",
        body: JSON.stringify({ proposalIds: [proposalId] })
      })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: Array<{ proposalId: string; status: string; outcome: string; orderId?: string }> };
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ proposalId, status: "uncertain", outcome: "uncertain", orderId: "ord-9" });
    expect(body.results[0].outcome).not.toBe("rejected");
  });
});
