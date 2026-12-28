import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { pool } from "../src/db.js";
import { publishBatch } from "../src/outbox.js";
import { StateConflictError, transition } from "../src/payments.js";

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

const outboxFor = async (id: string) =>
  (await pool.query(`SELECT * FROM outbox WHERE payment_id = $1 ORDER BY id`, [id])).rows;

function fakeChannel(failConfirm = false) {
  const sent: { key: string; body: any; opts: any }[] = [];
  return {
    sent,
    publish: (_e: string, key: string, content: Buffer, opts: object) => {
      sent.push({ key, body: JSON.parse(content.toString()), opts });
    },
    waitForConfirms: async () => {
      if (failConfirm) throw new Error("broker nack");
    },
  };
}

describe("outbox", () => {
  it("writes an outbox row in the same transaction as a state change", async () => {
    const id = await newPayment();
    await transition(id, "created", "processing");
    const rows = await outboxFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].topic).toBe("payment.processing");
    expect(rows[0].published_at).toBeNull();
  });

  it("writes nothing when the transition loses a race", async () => {
    const id = await newPayment();
    await transition(id, "created", "processing");
    await expect(transition(id, "created", "processing")).rejects.toBeInstanceOf(
      StateConflictError,
    );
    expect(await outboxFor(id)).toHaveLength(1); // still just the first one
  });

  it("publishes pending rows and marks them published", async () => {
    const id = await newPayment();
    await transition(id, "created", "processing");
    const ch = fakeChannel();
    await publishBatch(ch, 1000);

    const mine = ch.sent.filter((m) => m.body.paymentId === id);
    expect(mine).toHaveLength(1);
    expect(mine[0].key).toBe("payment.processing");
    expect(mine[0].opts).toMatchObject({ persistent: true });
    expect((await outboxFor(id))[0].published_at).not.toBeNull();
  });

  it("leaves rows unpublished when the broker does not confirm", async () => {
    const id = await newPayment();
    await transition(id, "created", "processing");
    await expect(publishBatch(fakeChannel(true), 1000)).rejects.toThrow("broker nack");
    expect((await outboxFor(id))[0].published_at).toBeNull();
  });
});