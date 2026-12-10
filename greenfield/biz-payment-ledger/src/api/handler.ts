import { PaymentLedgerService, type AccountRecord, type TransferRequest, type TransferReceipt } from '../ledger/service.ts';

export interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

/**
 * Starter redaction helper (incomplete: returns raw text unchanged).
 */
export function redactSensitiveText(input: string): string {
  return input;
}

export class PaymentApiHandler {
  readonly service: PaymentLedgerService;

  constructor(service: PaymentLedgerService) {
    this.service = service;
  }

  handleGetAccount(accountId: string): ApiResponse<AccountRecord> {
    try {
      const account = this.service.getAccount(accountId);
      return { ok: true, data: account };
    } catch (err) {
      return { ok: false, error: redactSensitiveText(err instanceof Error ? err.message : String(err)) };
    }
  }

  async handleTransfer(req: TransferRequest): Promise<ApiResponse<TransferReceipt>> {
    try {
      const receipt = await this.service.transferFunds(req);
      return { ok: true, data: receipt };
    } catch (err) {
      return { ok: false, error: redactSensitiveText(err instanceof Error ? err.message : String(err)) };
    }
  }
}
