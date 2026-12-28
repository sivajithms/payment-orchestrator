import amqp from "amqplib";
import { names } from "../src/rabbit.js";

const n = names();
const conn = await amqp.connect(process.env.RABBITMQ_URL ?? "amqp://guest:guest@localhost:5672");
const ch = await conn.createChannel();

let moved = 0;
for (;;) {
  const msg = await ch.get(n.dlq, { noAck: false });
  if (!msg) break;
  ch.publish(n.exchange, n.retryKey, msg.content, {
    persistent: true,
    contentType: "application/json",
    headers: { "x-attempt": 0, "x-replayed": true },
  });
  ch.ack(msg);
  moved++;
}
console.log(`replayed ${moved} messages`);
await ch.close();
await conn.close();