import { pool } from "./db.js";
import { StateConflictError, transition, type PaymentStatus } from "./payments.js";
import { ProviderError, type Provider } from "./providers/types.js";

export type Outcome = "noop" | "succeeded" | "failed" | "retry" | "dead";

export interface Deps {
  provider: Provider;
  // Publishes to a retry queue (or the DLQ). `attempt` is the number of
  // failures so far minus one, so 0 means "use the first delay tier".
  schedule(paymentId: string, attempt: number, reason: string): Promise<"retry" | "dead">;
}

const FINAL: PaymentStatus[] = ["succeeded", "failed", "refunded"];

async function recordAttempt(
  id: string,
  provider: string,
  outcome: string,
  error: string | null,
  latencyMs: number,
) {
  await pool.query(
    `INSERT INTO payment_attempts (payment_id, provider, outcome, error, latency_ms)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, provider, outcome, error, latencyMs],
  );
}

// Moves the payment to 'unknown' (if it isn't already) and schedules a retry.
async function retryLater(
  id: string,
  deps: Deps,
  from: "processing" | "unknown",
  reason: string,
): Promise<Outcome> {
  if (from === "processing") await transition(id, "processing", "unknown", reason);

  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM payment_attempts
     WHERE payment_id = $1 AND outcome NOT IN ('succeeded', 'declined')`,
    [id],
  );
  return deps.schedule(id, rows[0].n - 1, reason);
}

export async function processPayment(id: string, deps: Deps): Promise<Outcome> {
  const { rows } = await pool.query(`SELECT * FROM payments WHERE id = $1`, [id]);
  const p = rows[0];

  // Duplicate or late message for a payment that is already settled.
  if (!p || FINAL.includes(p.status)) return "noop";

  try {
    if (p.status === "created") {
      await transition(id, "created", "processing");
    } else if (p.status === "unknown") {
      // Never charge again blindly. Ask the provider what happened first.
      let known;
      try {
        known = await deps.provider.getStatus(id);
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        await recordAttempt(id, deps.provider.name, "status_check_error", e.message, 0);
        return await retryLater(id, deps, "unknown", e.message);
      }

      if (known === "succeeded") {
        await transition(id, "unknown", "succeeded", "provider confirms the charge");
        return "succeeded";
      }
      if (known === "declined") {
        await transition(id, "unknown", "failed", "provider reports a decline");
        return "failed";
      }
      await transition(id, "unknown", "processing", "provider has no charge for this payment");
    }
    // A payment already in 'processing' falls through. That means a worker
    // crashed mid-flight and the message was redelivered. Charging again is
    // safe because the provider dedupes on our payment ID.

    const started = Date.now();
    try {
      await deps.provider.charge({
        paymentId: id,
        amountMinor: Number(p.amount_minor),
        currency: String(p.currency).trim(),
      });
      await recordAttempt(id, deps.provider.name, "succeeded", null, Date.now() - started);
      await transition(id, "processing", "succeeded");
      return "succeeded";
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      await recordAttempt(id, deps.provider.name, e.kind, e.message, Date.now() - started);

      if (e.kind === "declined") {
        await transition(id, "processing", "failed", e.message);
        return "failed";
      }
      // timeout, 5xx and 429 are all "outcome unknown" until we check.
      return await retryLater(id, deps, "processing", `${e.kind}: ${e.message}`);
    }
  } catch (e) {
    if (e instanceof StateConflictError) return "noop"; // another worker got there first
    throw e;
  }
}