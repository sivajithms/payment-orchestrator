import { createHash } from "node:crypto";
import express from "express";
import { z } from "zod";
import { pool } from "./db.js";

const createPaymentSchema = z.object({
  amount_minor: z.number().int().positive(),
  currency: z.string().length(3).toUpperCase(),
});

export function createApp() {
  const app = express();
  app.use(express.json());

  app.post("/payments", async (req, res) => {
    const key = req.header("Idempotency-Key");
    if (!key || key.length > 255) {
      return res.status(400).json({ error: "Idempotency-Key header is required" });
    }

    const parsed = createPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const { amount_minor, currency } = parsed.data;

    // Same key + same body => same payment. Same key + different body => error.
    const requestHash = createHash("sha256")
      .update(JSON.stringify({ amount_minor, currency }))
      .digest("hex");

    // The UNIQUE constraint makes the database the referee, not application code.
    // Concurrent duplicates cannot both insert.
    const inserted = await pool.query(
      `INSERT INTO payments (idempotency_key, request_hash, amount_minor, currency)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [key, requestHash, amount_minor, currency],
    );

    if (inserted.rowCount === 1) {
      return res.status(201).json(inserted.rows[0]);
    }

    const existing = await pool.query(
      `SELECT * FROM payments WHERE idempotency_key = $1`,
      [key],
    );
    const payment = existing.rows[0];

    if (payment.request_hash !== requestHash) {
      return res.status(422).json({
        error: "Idempotency-Key was already used with a different request body",
      });
    }

    res.setHeader("Idempotent-Replayed", "true");
    return res.status(200).json(payment);
  });

  app.get("/payments/:id", async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM payments WHERE id = $1`, [
      req.params.id,
    ]);
    if (rows.length === 0) return res.status(404).json({ error: "not found" });
    res.json(rows[0]);
  });

  return app;
}
