import { env } from './env.js';
import { createLogger } from './logger.js';
import { upstream } from './errors.js';

const log = createLogger('payment-adapter');

export interface CheckoutRequest {
  paymentId: string;
  amountCents: number;
  currency: string;
  description: string;
  /** URL the customer's browser is redirected to after paying. */
  returnUrl: string;
  /** Public server-to-server notification URL, when the provider supports one. */
  callbackUrl?: string;
  customer: { email: string; name: string };
}

export interface CheckoutSession {
  providerRef: string;
  /** Where the browser is sent to complete the payment. */
  checkoutUrl: string;
}

export type ProviderStatus = 'SUCCEEDED' | 'FAILED' | 'PENDING';

/**
 * Payment adapter port.
 *
 * The payment component depends on this interface only, so a real provider
 * (Chapa, telebirr, CBE, Stripe) can be dropped in without touching the
 * checkout flow, the database or the events published on success.
 */
export interface PaymentVerificationContext {
  /** Expected amount in minor units (cents). */
  amountCents: number;
  currency: string;
  /** Merchant reference sent at checkout (the payment id). */
  reference: string;
}

export interface PaymentPort {
  readonly provider: string;
  createCheckout(request: CheckoutRequest): Promise<CheckoutSession>;
  confirm(providerRef: string, context: PaymentVerificationContext): Promise<ProviderStatus>;
}

/**
 * Default adapter. It performs no network call and charges no money: the
 * "checkout page" is a local screen that calls back into the payment component.
 * This is what the live demo uses.
 */
class MockPaymentAdapter implements PaymentPort {
  readonly provider = 'mock';

  async createCheckout(request: CheckoutRequest): Promise<CheckoutSession> {
    const providerRef = `mock_${request.paymentId}`;
    return {
      providerRef,
      checkoutUrl: `${env.publicWebUrl}/checkout/${request.paymentId}`,
    };
  }

  async confirm(_providerRef: string, _context: PaymentVerificationContext): Promise<ProviderStatus> {
    return _providerRef.startsWith('mock_') ? 'SUCCEEDED' : 'FAILED';
  }
}

/**
 * Chapa adapter. Only used when PAYMENT_PROVIDER=chapa and an API key is
 * configured. It supports both Chapa key generations:
 *   - v1: key `CHASECK_TEST-...` against `https://api.chapa.co/v1`
 *   - v2: key `CHAPA_TEST_PRIV_...` against `https://api.chapa.global/v2`
 * The correct API version is chosen automatically from the key / base URL.
 */
const CHAPA_TIMEOUT_MS = 15_000;
const CHAPA_V1_BASE_URL = 'https://api.chapa.co/v1';
const CHAPA_V2_BASE_URL = 'https://api.chapa.global/v2';

export type ChapaApiVersion = 'v1' | 'v2';

export function detectChapaApiVersion(key: string, configuredBaseUrl = ''): ChapaApiVersion {
  const normalizedKey = key.trim();
  const normalizedBase = configuredBaseUrl.trim().replace(/\/+$/, '');
  // Newer Chapa keys are issued as CHAPA_TEST_... / CHAPA_LIVE_....
  if (/^CHAPA_(TEST|LIVE)_/i.test(normalizedKey)) return 'v2';
  // Legacy keys are CHASECK_TEST-... / CHASECK-....
  if (/^CHASECK/i.test(normalizedKey)) return 'v1';
  if (normalizedBase.includes('api.chapa.global') || /\/v2$/i.test(normalizedBase)) return 'v2';
  return 'v1';
}

export function resolveChapaBaseUrl(version: ChapaApiVersion, configuredBaseUrl: string): string {
  const configured = configuredBaseUrl.trim().replace(/\/+$/, '');
  if (version === 'v2') {
    if (!configured) return CHAPA_V2_BASE_URL;
    if (configured.includes('api.chapa.co')) return CHAPA_V2_BASE_URL;
    if (configured.includes('api.chapa.global')) {
      return /\/v2$/i.test(configured) ? configured : `${configured}/v2`;
    }
    if (/\/v2$/i.test(configured)) return configured;
    return CHAPA_V2_BASE_URL;
  }
  if (!configured) return CHAPA_V1_BASE_URL;
  if (configured.includes('api.chapa.global') || /\/v2$/i.test(configured)) {
    return CHAPA_V1_BASE_URL;
  }
  return configured;
}

interface ChapaResponse {
  status?: string;
  message?: string;
  data?: {
    checkout_url?: string;
    status?: string;
    amount?: number;
    currency?: string;
    merchant_reference?: string | null;
    service_fee?: number;
  } | null;
}

async function readChapaResponse(response: Response): Promise<ChapaResponse | null> {
  return (await response.json().catch(() => null)) as ChapaResponse | null;
}

class ChapaPaymentAdapter implements PaymentPort {
  readonly provider = 'chapa';

  private get key(): string {
    const key = env.payment.chapaSecretKey.trim();
    if (!key) {
      throw upstream('payment', 'CHAPA_SECRET_KEY is not configured');
    }
    return key;
  }

  private get version(): ChapaApiVersion {
    return detectChapaApiVersion(this.key, env.payment.chapaBaseUrl);
  }

  private get baseUrl(): string {
    return resolveChapaBaseUrl(this.version, env.payment.chapaBaseUrl);
  }

  async createCheckout(request: CheckoutRequest): Promise<CheckoutSession> {
    return this.version === 'v2' ? this.createV2Checkout(request) : this.createV1Checkout(request);
  }

  async confirm(
    providerRef: string,
    context: PaymentVerificationContext,
  ): Promise<ProviderStatus> {
    return this.version === 'v2'
      ? this.verifyV2(providerRef, context)
      : this.verifyV1(providerRef);
  }

  private async createV1Checkout(request: CheckoutRequest): Promise<CheckoutSession> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/transaction/initialize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: (request.amountCents / 100).toFixed(2),
          currency: request.currency,
          email: request.customer.email,
          first_name: request.customer.name.split(' ')[0] ?? request.customer.name,
          last_name: request.customer.name.split(' ').slice(1).join(' ') || 'Customer',
          tx_ref: request.paymentId,
          callback_url: request.callbackUrl ?? request.returnUrl,
          return_url: request.returnUrl,
          customization: { title: 'Gallery Premium subscription', description: request.description },
        }),
        signal: AbortSignal.timeout(CHAPA_TIMEOUT_MS),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw upstream('payment', `Could not reach Chapa to start checkout: ${reason}`);
    }

    const body = await readChapaResponse(response);
    if (!response.ok || !body?.data?.checkout_url) {
      const providerMessage = body?.message ?? `HTTP ${response.status}`;
      log.warn('chapa_checkout_failed', {
        apiVersion: 'v1',
        paymentId: request.paymentId,
        status: response.status,
        message: providerMessage,
      });
      throw upstream('payment', `Chapa checkout failed: ${providerMessage}`, {
        provider: 'chapa',
        status: response.status,
        message: body?.message ?? null,
      });
    }
    log.info('chapa_checkout_created', { apiVersion: 'v1', paymentId: request.paymentId });
    return { providerRef: request.paymentId, checkoutUrl: body.data.checkout_url };
  }

  private async createV2Checkout(request: CheckoutRequest): Promise<CheckoutSession> {
    const [firstName, ...rest] = request.customer.name.trim().split(/\s+/);
    const payload: Record<string, unknown> = {
      // Chapa v2 takes integer minor units (cents), not a decimal string.
      amount: request.amountCents,
      currency: request.currency,
      merchant_reference: request.paymentId,
      customer: {
        email: request.customer.email,
        first_name: firstName || request.customer.name,
        last_name: rest.join(' ') || 'Customer',
      },
    };
    // Chapa v2 rejects non-HTTPS callbacks/return URLs. In local development the
    // app is served over http://localhost, so those are omitted and the payment
    // is verified from the checkout page instead.
    if (request.returnUrl.startsWith('https://')) payload.return_url = request.returnUrl;
    if (request.callbackUrl?.startsWith('https://')) payload.callback_url = request.callbackUrl;

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/payments/hosted`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.key}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': request.paymentId,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(CHAPA_TIMEOUT_MS),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw upstream('payment', `Could not reach Chapa to start checkout: ${reason}`);
    }

    const body = await readChapaResponse(response);
    if (!response.ok || !body?.data?.checkout_url) {
      const providerMessage = body?.message ?? `HTTP ${response.status}`;
      log.warn('chapa_checkout_failed', {
        apiVersion: 'v2',
        paymentId: request.paymentId,
        status: response.status,
        message: providerMessage,
      });
      throw upstream('payment', `Chapa checkout failed: ${providerMessage}`, {
        provider: 'chapa',
        status: response.status,
        message: body?.message ?? null,
      });
    }
    log.info('chapa_checkout_created', { apiVersion: 'v2', paymentId: request.paymentId });
    return { providerRef: request.paymentId, checkoutUrl: body.data.checkout_url };
  }

  private async verifyV1(providerRef: string): Promise<ProviderStatus> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/transaction/verify/${encodeURIComponent(providerRef)}`,
        {
          headers: { Authorization: `Bearer ${this.key}` },
          signal: AbortSignal.timeout(CHAPA_TIMEOUT_MS),
        },
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw upstream('payment', `Could not reach Chapa to verify payment: ${reason}`);
    }

    const body = await readChapaResponse(response);
    if (!response.ok || !body) {
      const providerMessage = body?.message ?? `HTTP ${response.status}`;
      log.warn('chapa_verify_failed', {
        apiVersion: 'v1',
        reference: providerRef,
        status: response.status,
        message: providerMessage,
      });
      throw upstream('payment', `Chapa verification failed: ${providerMessage}`, {
        provider: 'chapa',
        status: response.status,
        message: body?.message ?? null,
      });
    }
    const state = body.data?.status?.toLowerCase();
    if (state === 'success') return 'SUCCEEDED';
    if (state === 'failed' || state === 'cancelled' || state === 'reversed') return 'FAILED';
    return 'PENDING';
  }

  private async verifyV2(
    providerRef: string,
    context: PaymentVerificationContext,
  ): Promise<ProviderStatus> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/payments/${encodeURIComponent(providerRef)}/verify`,
        {
          headers: { Authorization: `Bearer ${this.key}` },
          signal: AbortSignal.timeout(CHAPA_TIMEOUT_MS),
        },
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw upstream('payment', `Could not reach Chapa to verify payment: ${reason}`);
    }

    const body = await readChapaResponse(response);
    const data = body?.data;
    if (!response.ok || !body || !data) {
      const providerMessage = body?.message ?? `HTTP ${response.status}`;
      log.warn('chapa_verify_failed', {
        apiVersion: 'v2',
        reference: providerRef,
        status: response.status,
        message: providerMessage,
      });
      throw upstream('payment', `Chapa verification failed: ${providerMessage}`, {
        provider: 'chapa',
        status: response.status,
        message: body?.message ?? null,
      });
    }

    const state = data.status?.toUpperCase();
    if (state === 'SUCCESS') {
      const expectedCurrency = context.currency.toUpperCase();
      const receivedCurrency = data.currency?.toUpperCase();
      const fee = typeof data.service_fee === 'number' ? data.service_fee : 0;
      // Chapa may report either the requested amount or the gross amount with
      // the service fee included in `amount` (and the fee reused separately).
      const amountMatches =
        data.amount === context.amountCents || data.amount === context.amountCents + fee;
      const referenceMatches = data.merchant_reference === context.reference;
      const currencyMatches = receivedCurrency === expectedCurrency;
      if (!amountMatches || !referenceMatches || !currencyMatches) {
        log.warn('chapa_verification_mismatch', {
          reference: providerRef,
          expectedReference: context.reference,
          receivedReference: data.merchant_reference,
          expectedAmount: context.amountCents,
          receivedAmount: data.amount,
          fee,
          expectedCurrency,
          receivedCurrency,
        });
        return 'FAILED';
      }
      return 'SUCCEEDED';
    }
    if (state === 'FAILED' || state === 'CANCELLED' || state === 'REVERSED' || state === 'EXPIRED') {
      return 'FAILED';
    }
    return 'PENDING';
  }
}

let singleton: PaymentPort | null = null;

export function getPaymentAdapter(): PaymentPort {
  if (singleton) return singleton;
  const provider = env.payment.provider;
  if (provider === 'chapa') {
    singleton = new ChapaPaymentAdapter();
  } else if (provider === 'mock') {
    singleton = new MockPaymentAdapter();
  } else {
    throw new Error(`Unsupported PAYMENT_PROVIDER "${provider}" (expected "mock" or "chapa")`);
  }
  log.info('payment_adapter_ready', { provider: singleton.provider });
  return singleton;
}
