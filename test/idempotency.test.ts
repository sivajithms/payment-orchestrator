import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.close();
  await pool.end();
});

const post = (key: string, body: object) =>
  fetch(`${base}/payments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  });

describe("idempotency", () => {
  it("creates exactly one payment for 50 concurrent identical requests", async () => {
    const key = randomUUID();
    const body = { amount_minor: 4999, currency: "INR" };

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => post(key, body)),
    );
    const payments = await Promise.all(responses.map((r) => r.json()));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);
    expect(new Set(payments.map((p) => p.id)).size).toBe(1);

    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM payments WHERE idempotency_key = $1`,
      [key],
    );
    expect(rows[0].n).toBe(1);
  });

  it("rejects the same key with a different body", async () => {
    const key = randomUUID();
    await post(key, { amount_minor: 1000, currency: "INR" });
    const res = await post(key, { amount_minor: 2000, currency: "INR" });
    expect(res.status).toBe(422);
  });

  it("requires an Idempotency-Key", async () => {
    const res = await fetch(`${base}/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount_minor: 1000, currency: "INR" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("audit trail", () => {
  it("records a created event exactly once, even for duplicate requests", async () => {
    const key = randomUUID();
    const body = { amount_minor: 750, currency: "INR" };
    const responses = await Promise.all(Array.from({ length: 20 }, () => post(key, body)));
    const created = await responses.find((r) => r.status === 201)!.json();

    const { rows } = await pool.query(
      `SELECT from_status, to_status FROM payment_events WHERE payment_id = $1`,
      [created.id],
    );
    expect(rows).toEqual([{ from_status: null, to_status: "created" }]);
  });
});
