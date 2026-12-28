import { randomUUID } from "node:crypto";
import amqp, { type Channel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { names, setupTopology, type Tier } from "../src/rabbit.js";
import { getAttempt, scheduleRetry } from "../src/retry.js";

const prefix = `test-${randomUUID().slice(0, 8)}`;
const tiers: Tier[] = [
  { name: "a", ttlMs: 300 },
  { name: "b", ttlMs: 300 },
];
const n = names(prefix);

let conn: ChannelModel;
let ch: Channel;

beforeAll(async () => {
  conn = await amqp.connect(process.env.RABBITMQ_URL ?? "amqp://guest:guest@localhost:5672");
  ch = await conn.createChannel();
  await setupTopology(ch, prefix, tiers);
});

afterAll(async () => {
  for (const q of [n.processQueue, n.dlq, ...tiers.map((t) => n.retryQueue(t.name))]) {
    await ch.deleteQueue(q);
  }
  for (const e of [n.exchange, n.retryExchange, n.dlx]) await ch.deleteExchange(e);
  await conn.close();
});

async function waitFor(queue: string, timeoutMs = 3000): Promise<ConsumeMessage> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msg = await ch.get(queue, { noAck: true });
    if (msg) return msg;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no message on ${queue} within ${timeoutMs}ms`);
}

const body = (id: string) => Buffer.from(JSON.stringify({ paymentId: id }));

describe("rabbitmq topology", () => {
  it("routes payment.created to the process queue", async () => {
    ch.publish(n.exchange, "payment.created", body("p1"), { persistent: true });
    const msg = await waitFor(n.processQueue);
    expect(JSON.parse(msg.content.toString()).paymentId).toBe("p1");
  });

  it("brings a retried message back to the process queue after the delay", async () => {
    const start = Date.now();
    expect(scheduleRetry(ch, body("p2"), 0, "timeout", prefix, tiers)).toBe("retry");

    const msg = await waitFor(n.processQueue);
    expect(Date.now() - start).toBeGreaterThanOrEqual(250);
    expect(getAttempt(msg)).toBe(1);
    expect(msg.properties.headers?.["x-last-error"]).toBe("timeout");
  });

  it("does not deliver a retry before its delay has passed", async () => {
    scheduleRetry(ch, body("p3"), 0, "timeout", prefix, tiers);
    const early = await ch.get(n.processQueue, { noAck: true });
    expect(early).toBe(false);
    await waitFor(n.processQueue); // drain it
  });

  it("sends the message to the DLQ once the tiers are exhausted", async () => {
    expect(scheduleRetry(ch, body("p4"), tiers.length, "timeout", prefix, tiers)).toBe("dead");
    const msg = await waitFor(n.dlq);
    expect(JSON.parse(msg.content.toString()).paymentId).toBe("p4");
    expect(getAttempt(msg)).toBe(tiers.length + 1);
  });
});