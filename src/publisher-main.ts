import amqp from "amqplib";
import { publishBatch } from "./outbox.js";
import { setupTopology } from "./rabbit.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const conn = await amqp.connect(process.env.RABBITMQ_URL ?? "amqp://guest:  @localhost:5672");
const ch = await conn.createConfirmChannel();
await setupTopology(ch);

let running = true;
process.on("SIGINT", () => (running = false));
process.on("SIGTERM", () => (running = false));

console.log("outbox publisher running");
while (running) {
  try {
    const n = await publishBatch(ch);
    if (n === 0) await sleep(500);
  } catch (err) {
    console.error("publish failed, retrying", err);
    await sleep(2000);
  }
}
await ch.close();
await conn.close();