import type { PoolClient } from "pg";
import { pool } from "./db.js";

export const EXCHANGE = "payments.exchange";

// Call this inside the same transaction as the state change.
export async function enqueue(
  client: PoolClient,
  paymentId: string,
  topic: string,
  payload: object,
) {
  await client.query(
    `INSERT INTO outbox (payment_id, topic, payload) VALUES ($1, $2, $3)`,
    [paymentId, topic, JSON.stringify(payload)],
  );
}

// Matches amqplib's ConfirmChannel, so tests can pass a fake.
export interface ConfirmPublisher {
  publish(exchange: string, key: string, content: Buffer, options: object): unknown;
  waitForConfirms(): Promise<void>;
}

export async function publishBatch(ch: ConfirmPublisher, limit = 50): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // SKIP LOCKED lets several publishers run without grabbing the same rows.
    const { rows } = await client.query(
      `SELECT id, topic, payload FROM outbox
       WHERE published_at IS NULL
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    if (rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }

    for (const r of rows) {
      ch.publish(EXCHANGE, r.topic, Buffer.from(JSON.stringify(r.payload)), {
        persistent: true,
        messageId: String(r.id),
        contentType: "application/json",
      });
    }
    await ch.waitForConfirms(); // throws if the broker doesn't confirm

    await client.query(
      `UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`,
      [rows.map((r) => r.id)],
    );
    await client.query("COMMIT");
    return rows.length;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}