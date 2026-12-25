# Payment Orchestrator

## Run
```bash
cp .env.example .env
docker compose up -d      # PostgreSQL, schema applied on first start
npm install
npm test                  # idempotency + concurrency tests
npm run dev               # API on :3000
```

## Try it
```bash
curl -X POST localhost:3000/payments \
  -H "Content-Type: application/json" -H "Idempotency-Key: order-123" \
  -d '{"amount_minor": 4999, "currency": "INR"}'
```
Run it twice: the second response is 200 with `Idempotent-Replayed: true`.
