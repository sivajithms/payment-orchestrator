import type { PoolClient } from "pg";
import { pool } from "./db.js";
import { enqueue } from "./outbox.js";

export type PaymentStatus =
  | "created"
  | "processing"
  | "succeeded"
  | "failed"
  | "unknown"
  | "refunded";

// The only legal moves. Anything not listed here is rejected.
export const ALLOWED: Record<PaymentStatus, readonly PaymentStatus[]> = {
  created: ["processing"],
  processing: ["succeeded", "failed", "unknown"],
  unknown: ["processing", "succeeded", "failed"], // after checking the provider
  succeeded: ["refunded"],
  failed: [],
  refunded: [],
};

export class IllegalTransitionError extends Error {
  constructor(from: PaymentStatus, to: PaymentStatus) {
    super(`illegal transition ${from} -> ${to}`);
  }
}

// Someone else already moved the payment: the expected `from` state no longer holds.
export class StateConflictError extends Error {
  constructor(id: string, from: PaymentStatus) {
    super(`payment ${id} is no longer in state '${from}'`);
  }
}

export async function recordEvent(
  client: PoolClient,
  paymentId: string,
  from: PaymentStatus | null,
  to: PaymentStatus,
  reason?: string,
) {
  await client.query(
    `INSERT INTO payment_events (payment_id, from_status, to_status, reason)
     VALUES ($1, $2, $3, $4)`,
    [paymentId, from, to, reason ?? null],
  );
}

export async function transition(
  id: string,
  from: PaymentStatus,
  to: PaymentStatus,
  reason?: string,
) {
  if (!ALLOWED[from].includes(to)) throw new IllegalTransitionError(from, to);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Compare-and-set: only one concurrent caller can match `status = from`.
    const { rows } = await client.query(
      `UPDATE payments SET status = $3, updated_at = now()
       WHERE id = $1 AND status = $2
       RETURNING *`,
      [id, from, to],
    );
    if (rows.length === 0) throw new StateConflictError(id, from);

    await recordEvent(client, id, from, to, reason);
    await enqueue(client, id, `payment.${to}`, { paymentId: id, from, to });
    await client.query("COMMIT");
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
