import amqp from "amqplib";
import { MockProvider } from "./providers/mock.js";
import { names, setupTopology } from "./rabbit.js";
import { scheduleRetry } from "./retry.js";
import { processPayment } from "./process.js";

const n = names();
const conn = await amqp.connect(process.env.RABBITMQ_URL ?? "amqp://guest:guest@localhost:5672");
const ch = await conn.createConfirmChannel();
await setupTopology(ch);
await ch.prefetch(10);

const provider = new MockProvider("mock-a");

const deps = {
  provider,
  schedule: async (paymentId: string, attempt: number, reason: string) => {
    const decision = scheduleRetry(ch, Buffer.from(JSON.stringify({ paymentId })), attempt, reason);
    await ch.waitForConfirms(); // the broker must confirm before we ack the original
    return decision;
  },
};

await ch.consume(n.processQueue, async (msg) => {
  if (!msg) return;

  let paymentId: string;
  try {
    paymentId = JSON.parse(msg.content.toString()).paymentId;
    if (!paymentId) throw new Error("missing paymentId");
  } catch {
    ch.publish(n.dlx, n.dlqKey, msg.content, { persistent: true });
    ch.ack(msg); // a malformed message can never succeed, so park it
    return;
  }

  try {
    const outcome = await processPayment(paymentId, deps);
    console.log(`${paymentId} -> ${outcome}`);
    ch.ack(msg); // only after the database and the retry publish are done
  } catch (err) {
    console.error(`${paymentId} failed unexpectedly`, err);
    setTimeout(() => ch.nack(msg, false, true), 2000); // requeue, with a pause
  }
});

console.log("worker running");