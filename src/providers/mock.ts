import {
  ProviderError,
  type ChargeRequest,
  type Provider,
  type ProviderStatus,
} from "./types.js";

export type Behavior =
  | "succeed"
  | "decline"
  | "timeout_after_charge" // money moved, but the response was lost
  | "timeout_before_charge" // nothing happened
  | "server_error"
  | "rate_limited";

export function randomBehavior(): Behavior {
  const r = Math.random();
  if (r < 0.7) return "succeed";
  if (r < 0.8) return "decline";
  if (r < 0.88) return "timeout_after_charge";
  if (r < 0.93) return "timeout_before_charge";
  if (r < 0.98) return "server_error";
  return "rate_limited";
}

export class MockProvider implements Provider {
  private outcomes = new Map<string, "succeeded" | "declined">();
  private calls = new Map<string, number>();
  moneyMoved = 0; // how many real charges happened. Should never exceed 1 per payment.
  chargeCalls = 0;

  constructor(
    public name = "mock-a",
    private behavior: (paymentId: string, call: number) => Behavior = () => randomBehavior(),
  ) {}

  async charge(req: ChargeRequest): Promise<void> {
    this.chargeCalls++;

    // Real providers dedupe on the idempotency key. This one does too.
    const prior = this.outcomes.get(req.paymentId);
    if (prior === "succeeded") return;
    if (prior === "declined") throw new ProviderError("declined", "card declined");

    const call = (this.calls.get(req.paymentId) ?? 0) + 1;
    this.calls.set(req.paymentId, call);

    switch (this.behavior(req.paymentId, call)) {
      case "succeed":
        this.succeed(req.paymentId);
        return;
      case "decline":
        this.outcomes.set(req.paymentId, "declined");
        throw new ProviderError("declined", "card declined");
      case "timeout_after_charge":
        this.succeed(req.paymentId);
        throw new ProviderError("timeout", "provider timed out");
      case "timeout_before_charge":
        throw new ProviderError("timeout", "provider timed out");
      case "server_error":
        throw new ProviderError("server_error", "provider returned 500");
      case "rate_limited":
        throw new ProviderError("rate_limited", "provider returned 429");
    }
  }

  async getStatus(paymentId: string): Promise<ProviderStatus> {
    return this.outcomes.get(paymentId) ?? "not_found";
  }

  private succeed(paymentId: string) {
    this.outcomes.set(paymentId, "succeeded");
    this.moneyMoved++;
  }
}