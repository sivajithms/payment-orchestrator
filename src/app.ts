import { createHash } from "node:crypto";
import express from "express";
import { z } from "zod";
import { prisma } from "./db.js";
import { Prisma, type Payment } from "./generated/prisma/client.js";

const createPaymentSchema = z.object({
  amount_minor: z.number().int().positive(),
  currency: z.string().length(3).toUpperCase(),
});

function serializePayment(payment: Payment) {
  return {
    ...payment,
    amount_minor: payment.amount_minor.toString(),
  };
}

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
    try {
      const created = await prisma.payment.create({
        data: {
          idempotency_key: key,
          request_hash: requestHash,
          amount_minor: BigInt(amount_minor),
          currency,
        },
      });
      return res.status(201).json(serializePayment(created));
    } catch (err) {
      if (
        !(
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === "P2002"
        )
      ) {
        throw err;
      }
    }

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { idempotency_key: key },
    });

    if (payment.request_hash !== requestHash) {
      return res.status(422).json({
        error: "Idempotency-Key was already used with a different request body",
      });
    }

    res.setHeader("Idempotent-Replayed", "true");
    return res.status(200).json(serializePayment(payment));
  });

  app.get("/payments/:id", async (req, res) => {
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id },
    });
    if (!payment) return res.status(404).json({ error: "not found" });
    res.json(serializePayment(payment));
  });

  return app;
}
