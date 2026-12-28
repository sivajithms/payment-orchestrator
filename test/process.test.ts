import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "../src/db.js";
import { processPayment, type Deps } from "../src/process.js";
import { MockProvider, type Behavior } from "../src/providers/mock.js";

afterAll(async () => {
  await pool.end();
});

async function newPayment() {
  const { rows } = await pool.query(
    `INSERT INTO payments (idempotency_key, request_hash, amount_minor, currency)
     VALUES ($1, 'h', 1000, 'INR') RETURNING id`,
    [randomUUID()],
  );
  return rows[0].id as string;
}

const statusOf = async (id: string) =>
  (await pool.query(`SELECT status FROM payments WHERE id = $1`, [id])).rows[0].status;

// A scripted provider: behaviours are used in order, then it keeps succeeding.
function scripted(...script: Behavior[]) {
  return new MockProvider("mock-a", (_id, call) => script[call - 1] ?? "succeed");
}

function makeDeps(provider: MockProvider, maxTiers = 3) {
  const scheduled: { attempt: number; reason: string }[] = [];
  const deps: Deps = {
    provider,
    schedule: async (_id, attempt, reason) => {
      scheduled.push({ attempt, reason });
      return attempt >= maxTiers ? "dead" : "retry";
    },
  };
  return { deps, scheduled };
}

describe("processPayment", () => {
  it("charges once and marks the payment succeeded", async () => {
    const id = await newPayment();
    const provider = scripted("succeed");
    const { deps } = makeDeps(provider);

    expect(await processPayment(id, deps)).toBe("succeeded");
    expect(await statusOf(id)).toBe("succeeded");
    expect(provider.moneyMoved).toBe(1);
  });

  it("marks a decline as failed without retrying", async () => {
    const id = await newPayment();
    const { deps, scheduled } = makeDeps(scripted("decline"));

    expect(await processPayment(id, deps)).toBe("failed");
    expect(await statusOf(id)).toBe("failed");
    expect(scheduled).toHaveLength(0);
  });

  it("after a timeout where the charge DID go through, the retry confirms it instead of charging again", async () => {
    const id = await newPayment();
    const provider = scripted("timeout_after_charge");
    const { deps, scheduled } = makeDeps(provider);

    expect(await processPayment(id, deps)).toBe("retry");
    expect(await statusOf(id)).toBe("unknown");
    expect(scheduled).toHaveLength(1);

    expect(await processPayment(id, deps)).toBe("succeeded"); // the retry message arrives
    expect(await statusOf(id)).toBe("succeeded");
    expect(provider.moneyMoved).toBe(1);
    expect(provider.chargeCalls).toBe(1); // it never charged a second time
  });

  it("after a timeout where nothing was charged, the retry charges exactly once", async () => {
    const id = await newPayment();
    const provider = scripted("timeout_before_charge");
    const { deps } = makeDeps(provider);

    await processPayment(id, deps);
    expect(await statusOf(id)).toBe("unknown");

    expect(await processPayment(id, deps)).toBe("succeeded");
    expect(provider.moneyMoved).toBe(1);
    expect(provider.chargeCalls).toBe(2);
  });

  it("ignores a duplicate message for a settled payment", async () => {
    const id = await newPayment();
    const provider = scripted("succeed");
    const { deps } = makeDeps(provider);

    await processPayment(id, deps);
    expect(await processPayment(id, deps)).toBe("noop");
    expect(provider.moneyMoved).toBe(1);
    expect(provider.chargeCalls).toBe(1);
  });

  it("charges once when 10 workers get the same payment at the same time", async () => {
    const id = await newPayment();
    const provider = scripted("succeed");
    const { deps } = makeDeps(provider);

    await Promise.all(Array.from({ length: 10 }, () => processPayment(id, deps)));
    expect(await statusOf(id)).toBe("succeeded");
    expect(provider.moneyMoved).toBe(1);
  });

  it("gives up after the retries are exhausted and leaves the payment in 'unknown'", async () => {
    const id = await newPayment();
    const { deps, scheduled } = makeDeps(scripted("server_error", "server_error", "server_error", "server_error"));

    const outcomes = [];
    for (let i = 0; i < 4; i++) outcomes.push(await processPayment(id, deps));

    expect(outcomes).toEqual(["retry", "retry", "retry", "dead"]);
    expect(scheduled.map((s) => s.attempt)).toEqual([0, 1, 2, 3]);
    expect(await statusOf(id)).toBe("unknown"); // never 'failed': money might have moved
  });
});