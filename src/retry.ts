import type { ConsumeMessage } from "amqplib";
import { DEFAULT_TIERS, names, type Tier } from "./rabbit.js";

export interface Publisher {
  publish(exchange: string, key: string, content: Buffer, options: object): unknown;
}

// How many attempts have already failed. The database stays the source of
// truth (step 4); this header is just a cheap guard.
export function getAttempt(msg: ConsumeMessage): number {
  return Number(msg.properties.headers?.["x-attempt"] ?? 0);
}

export function scheduleRetry(
  ch: Publisher,
  body: Buffer,
  attempt: number,
  reason: string,
  prefix = "payments",
  tiers: Tier[] = DEFAULT_TIERS,
): "retry" | "dead" {
  const n = names(prefix);
  const headers = { "x-attempt": attempt + 1, "x-last-error": reason };
  const options = { persistent: true, contentType: "application/json", headers };

  if (attempt >= tiers.length) {
    ch.publish(n.dlx, n.dlqKey, body, options);
    return "dead";
  }
  ch.publish(n.retryExchange, tiers[attempt].name, body, options);
  return "retry";
}