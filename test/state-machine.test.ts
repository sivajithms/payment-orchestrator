import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "../src/db.js";
import {
  ALLOWED,
  IllegalTransitionError,
  StateConflictError,
  transition,
  type PaymentStatus,
} from "../src/payments.js";

afterAll(async () => {
  await pool.end();
});

async function newPayment(status: PaymentStatus = "created") {
  const { rows } = await pool.query(
    `INSERT INTO payments (idempotency_key, request_hash, amount_minor, currency, status)
     VALUES ($1, 'h', 1000, 'INR', $2) RETURNING id`,
    [randomUUID(), status],
  );
  return rows[0].id as string;
}

const events = async (id: string) =>
  (
    await pool.query(
      `SELECT from_status, to_status FROM payment_events WHERE payment_id = $1 ORDER BY id`,
      [id],
    )
  ).rows;

describe("state machine", () => {
  it("follows the happy path and records every step", async () => {
    const id = await newPayment();
    await transition(id, "created", "processing");
    const p = await transition(id, "processing", "succeeded");
    expect(p.status).toBe("succeeded");
    expect(await events(id)).toEqual([
      { from_status: "created", to_status: "processing" },
      { from_status: "processing", to_status: "succeeded" },
    ]);
  });

  it("rejects illegal transitions and leaves the payment untouched", async () => {
    const id = await newPayment();
    await expect(transition(id, "created", "succeeded")).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );
    const { rows } = await pool.query(`SELECT status FROM payments WHERE id = $1`, [id]);
    expect(rows[0].status).toBe("created");
    expect(await events(id)).toEqual([]);
  });

  it("treats failed and refunded as final", () => {
    expect(ALLOWED.failed).toEqual([]);
    expect(ALLOWED.refunded).toEqual([]);
  });

  it("rejects a transition when the payment is not in the expected state", async () => {
    const id = await newPayment("succeeded");
    await expect(transition(id, "processing", "failed")).rejects.toBeInstanceOf(
      StateConflictError,
    );
  });

  it("lets exactly one of 20 racing workers claim a payment", async () => {
    const id = await newPayment();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => transition(id, "created", "processing")),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(19);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(StateConflictError);
    }
    expect(await events(id)).toEqual([
      { from_status: "created", to_status: "processing" },
    ]);
  });

  it("an unknown payment can be re-processed after checking the provider", async () => {
    const id = await newPayment("unknown");
    const p = await transition(id, "unknown", "processing", "provider confirmed no charge");
    expect(p.status).toBe("processing");
  });
});
