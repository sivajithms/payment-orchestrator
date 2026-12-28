import type { Channel } from "amqplib";

export interface Tier {
  name: string;
  ttlMs: number;
}

export const DEFAULT_TIERS: Tier[] = [
  { name: "5s", ttlMs: 5_000 },
  { name: "30s", ttlMs: 30_000 },
  { name: "5m", ttlMs: 300_000 },
];

export function names(prefix = "payments") {
  return {
    exchange: `${prefix}.exchange`,
    retryExchange: `${prefix}.retry`,
    dlx: `${prefix}.dlx`,
    processQueue: `${prefix}.process`,
    dlq: `${prefix}.dlq`,
    retryQueue: (tier: string) => `${prefix}.retry.${tier}`,
    retryKey: "payment.retry",
    dlqKey: "dead",
  };
}

export async function setupTopology(
  ch: Channel,
  prefix = "payments",
  tiers: Tier[] = DEFAULT_TIERS,
) {
  const n = names(prefix);

  await ch.assertExchange(n.exchange, "topic", { durable: true });
  await ch.assertExchange(n.retryExchange, "direct", { durable: true });
  await ch.assertExchange(n.dlx, "direct", { durable: true });

  await ch.assertQueue(n.processQueue, { durable: true });
  await ch.bindQueue(n.processQueue, n.exchange, "payment.created");
  await ch.bindQueue(n.processQueue, n.exchange, n.retryKey);

  // One queue per delay. Same TTL for every message in a queue, so expiry
  // order matches arrival order and a long delay never blocks a short one.
  for (const t of tiers) {
    const q = n.retryQueue(t.name);
    await ch.assertQueue(q, {
      durable: true,
      arguments: {
        "x-message-ttl": t.ttlMs,
        "x-dead-letter-exchange": n.exchange,
        "x-dead-letter-routing-key": n.retryKey,
      },
    });
    await ch.bindQueue(q, n.retryExchange, t.name);
  }

  await ch.assertQueue(n.dlq, { durable: true });
  await ch.bindQueue(n.dlq, n.dlx, n.dlqKey);
}