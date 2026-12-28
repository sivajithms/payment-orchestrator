export type ProviderErrorKind = "declined" | "timeout" | "server_error" | "rate_limited";

export class ProviderError extends Error {
  constructor(
    public kind: ProviderErrorKind,
    message?: string,
  ) {
    super(message ?? kind);
  }
}

export interface ChargeRequest {
  paymentId: string; // doubles as the provider's idempotency key
  amountMinor: number;
  currency: string;
}

export type ProviderStatus = "succeeded" | "declined" | "not_found";

export interface Provider {
  name: string;
  charge(req: ChargeRequest): Promise<void>;
  getStatus(paymentId: string): Promise<ProviderStatus>;
}