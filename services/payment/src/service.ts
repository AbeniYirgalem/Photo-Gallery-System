import type { Express } from 'express';
import { z } from 'zod';
import { prisma, type Payment } from '@gallery/db';
import {
  asyncHandler,
  badRequest,
  callService,
  canAccess,
  conflict,
  createLogger,
  createService,
  env,
  forbidden,
  getPaymentAdapter,
  notFound,
  PORTS,
  publishEvent,
  requireAuth,
  requireService,
  type CheckoutSession,
  type ServiceDefinition,
} from '@gallery/common';
import {
  EVENT_CHANNELS,
  type PaymentDto,
  type PremiumPlan,
  type PublicUser,
} from '@gallery/contracts';
import { PREMIUM_PLAN, planInfo, subscriptionDescription } from './pricing.js';

const log = createLogger('payment');

/**
 * Subscription payment adapter component (sandbox only).
 *
 * Owns the Premium subscription purchase and its checkout flow; the provider
 * sits behind the PaymentPort adapter, so `mock` (default) and `chapa`
 * (sandbox) are interchangeable through configuration. A successful Premium
 * payment upgrades the account tier through the auth internal interface and
 * publishes `gallery.payment.succeeded` for the notification component.
 *
 * Plan rules: the Free tier includes up to 10 albums and up to 500 photos per
 * album (enforced by the album and upload components). Premium removes both
 * limits.
 *
 * Provided interface:  GET /payments/plan, POST /payments,
 *                      POST /payments/:id/confirm, GET /payments,
 *                      GET /payments/:id
 * Required interfaces: auth component (/internal/users, PATCH tier),
 *                      payment provider adapter,
 *                      event bus (gallery.payment.succeeded)
 */
export const definition: ServiceDefinition = {
  name: 'payment',
  port: PORTS.payment,
  health: async () => {
    await prisma.$queryRaw`SELECT 1`;
    return { database: 'up', provider: getPaymentAdapter().provider };
  },
  register(app: Express) {
    /** Premium price and free-tier limits, served to the account page. */
    app.get('/payments/plan', (_req, res) => {
      res.json(
        planInfo(env.plans.premiumPriceCents, env.plans.currency, {
          freeAlbums: env.plans.freeAlbums,
          freePhotosPerAlbum: env.plans.freePhotosPerAlbum,
        }),
      );
    });

    app.post(
      '/payments',
      requireAuth(),
      asyncHandler(async (req, res) => {
        const body = createPaymentSchema.parse(req.body ?? {});
        const user = await callService<PublicUser>('auth', `/internal/users/${req.user!.sub}`, {
          internal: true,
        });
        if (user.tier === 'PREMIUM') {
          throw conflict('Your account is already on the Premium plan');
        }

        const plan = planInfo(env.plans.premiumPriceCents, env.plans.currency, {
          freeAlbums: env.plans.freeAlbums,
          freePhotosPerAlbum: env.plans.freePhotosPerAlbum,
        });
        const payment = await prisma.payment.create({
          data: {
            userId: req.user!.sub,
            plan: body.plan,
            amountCents: plan.priceCents,
            currency: plan.currency,
            provider: getPaymentAdapter().provider,
            status: 'PENDING',
          },
        });

        let session: CheckoutSession;
        try {
          session = await getPaymentAdapter().createCheckout({
            paymentId: payment.id,
            amountCents: payment.amountCents,
            currency: payment.currency,
            description: subscriptionDescription(payment.plan),
            returnUrl: `${env.publicWebUrl}/checkout/${payment.id}`,
            callbackUrl: `${env.publicUrls.payment}/payments/chapa/webhook`,
            customer: { email: req.user!.email, name: req.user!.name },
          });
        } catch (error) {
          // Do not leave an unusable PENDING payment behind when the provider
          // rejects checkout initialization (for example a bad API key).
          await prisma.payment.delete({ where: { id: payment.id } }).catch(() => undefined);
          log.warn('subscription_checkout_failed', {
            paymentId: payment.id,
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }

        const updated = await prisma.payment.update({
          where: { id: payment.id },
          data: { providerRef: session.providerRef },
        });

        log.info('subscription_checkout_created', {
          paymentId: updated.id,
          plan: updated.plan,
          amountCents: updated.amountCents,
          provider: updated.provider,
        });

        res.status(201).json({ ...toPaymentDto(updated), checkoutUrl: session.checkoutUrl });
      }),
    );

    /**
     * Confirmation/verification endpoint. The mock checkout page calls this to
     * finish a mock payment; for Chapa it queries the provider's verify API, so
     * returning to the checkout page after paying activates Premium safely.
     * On success the tier is upgraded in auth before the payment is stored as
     * SUCCEEDED, so a failed upgrade can be retried safely.
     */
    app.post(
      '/payments/:id/confirm',
      requireAuth(),
      asyncHandler(async (req, res) => {
        const payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
        if (!payment) throw notFound('Payment not found');
        if (payment.userId !== req.user!.sub) throw forbidden('This payment belongs to another account');
        if (payment.status === 'SUCCEEDED' || payment.status === 'FAILED') {
          return res.json(toPaymentDto(payment));
        }

        const settled = await settlePendingPayment(payment);
        if (settled.status === 'PENDING') {
          return res.status(202).json(toPaymentDto(settled));
        }
        res.json(toPaymentDto(settled));
      }),
    );

    /**
     * Chapa server-to-server callback. The payload is only used to locate the
     * payment (tx_ref is our payment id); the final status always comes from
     * Chapa's verify endpoint, so a forged webhook cannot upgrade an account.
     */
    app.post(
      '/payments/chapa/webhook',
      asyncHandler(async (req, res) => {
        const reference = webhookReference(req.body, req.query as Record<string, unknown>);
        if (!reference) return res.json({ received: true });
        const payment = await prisma.payment.findUnique({ where: { id: reference } });
        if (!payment || payment.provider !== 'chapa' || payment.status !== 'PENDING') {
          return res.json({ received: true });
        }
        try {
          await settlePendingPayment(payment);
          return res.json({ received: true });
        } catch (error) {
          log.warn('chapa_webhook_failed', {
            paymentId: payment.id,
            message: error instanceof Error ? error.message : String(error),
          });
          return res.status(502).json({ received: false });
        }
      }),
    );

    app.get(
      '/payments',
      requireAuth(),
      asyncHandler(async (req, res) => {
        const payments = await prisma.payment.findMany({
          where: { userId: req.user!.sub },
          orderBy: { createdAt: 'desc' },
          take: 50,
        });
        // Local development cannot receive Chapa redirects/webhooks over
        // http://localhost, so reconcile pending Chapa payments whenever the
        // list is loaded. Verification still happens against Chapa itself.
        for (const payment of payments) {
          await reconcilePendingChapaPayment(payment);
        }
        const refreshed = await prisma.payment.findMany({
          where: { userId: req.user!.sub },
          orderBy: { createdAt: 'desc' },
          take: 50,
        });
        res.json(refreshed.map(toPaymentDto));
      }),
    );

    app.get(
      '/payments/:id',
      requireAuth(),
      asyncHandler(async (req, res) => {
        let payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
        if (!payment) throw notFound('Payment not found');
        if (!canAccess({ userId: req.user!.sub, role: req.user!.role }, payment.userId)) {
          throw forbidden('This payment belongs to another account');
        }
        payment = await reconcilePendingChapaPayment(payment);
        res.json(toPaymentDto(payment));
      }),
    );

    /** Account-deletion hook: remove the account's payment history. */
    app.delete(
      '/internal/users/:userId/payments',
      requireService(),
      asyncHandler(async (req, res) => {
        const deleted = await prisma.payment.deleteMany({ where: { userId: req.params.userId } });
        res.json({ deleted: deleted.count });
      }),
    );
  },
};

/**
 * Best-effort reconciliation used by read endpoints. A pending Chapa payment
 * may have been completed while the user was away and no redirect/webhook
 * reached this local app; querying Chapa turns it into SUCCEEDED. Provider or
 * network errors leave the record PENDING so the next attempt can retry.
 */
async function reconcilePendingChapaPayment(payment: Payment): Promise<Payment> {
  if (payment.status !== 'PENDING' || payment.provider !== 'chapa') return payment;
  if (getPaymentAdapter().provider !== 'chapa') return payment;
  try {
    return await settlePendingPayment(payment);
  } catch (error) {
    log.warn('payment_reconcile_failed', {
      paymentId: payment.id,
      message: error instanceof Error ? error.message : String(error),
    });
    return payment;
  }
}

async function settlePendingPayment(payment: Payment): Promise<Payment> {
  if (payment.status !== 'PENDING') return payment;
  if (!payment.providerRef) throw badRequest('Payment has no provider reference yet');

  const adapter = getPaymentAdapter();
  if (adapter.provider !== payment.provider) {
    throw badRequest(
      `This payment was created with the ${payment.provider} provider, but the active provider is ${adapter.provider}`,
    );
  }

  const result = await adapter.confirm(payment.providerRef, {
    amountCents: payment.amountCents,
    currency: payment.currency,
    reference: payment.id,
  });
  if (result === 'PENDING') return payment;

  if (result === 'FAILED') {
    return prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'FAILED', paidAt: null },
    });
  }

  if (payment.plan === PREMIUM_PLAN) {
    await callService<PublicUser>('auth', `/internal/users/${payment.userId}/tier`, {
      method: 'PATCH',
      internal: true,
      body: { tier: 'PREMIUM' },
    });
  }

  const updated = await prisma.payment.update({
    where: { id: payment.id },
    data: { status: 'SUCCEEDED', paidAt: new Date() },
  });

  await publishEvent(
    {
      type: EVENT_CHANNELS.paymentSucceeded,
      source: 'payment',
      payload: {
        paymentId: updated.id,
        userId: updated.userId,
        plan: updated.plan as PremiumPlan,
        amountCents: updated.amountCents,
        currency: updated.currency,
      },
    },
    'payment',
  );

  return updated;
}

function webhookReference(body: unknown, query: Record<string, unknown>): string | null {
  const candidates: unknown[] = [];
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    candidates.push(record.tx_ref, record.trx_ref, record.reference);
    if (record.data && typeof record.data === 'object') {
      const data = record.data as Record<string, unknown>;
      candidates.push(data.tx_ref, data.trx_ref, data.reference);
    }
  }
  candidates.push(query.tx_ref, query.trx_ref, query.reference);
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

const createPaymentSchema = z.object({
  plan: z.literal('PREMIUM').default('PREMIUM'),
});

function toPaymentDto(payment: Payment): PaymentDto {
  return {
    id: payment.id,
    userId: payment.userId,
    plan: payment.plan as PremiumPlan,
    amountCents: payment.amountCents,
    currency: payment.currency,
    status: payment.status,
    provider: payment.provider,
    providerRef: payment.providerRef,
    checkoutUrl: `${env.publicWebUrl}/checkout/${payment.id}`,
    createdAt: payment.createdAt.toISOString(),
    paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
  };
}

export function buildApp() {
  return createService(definition).app;
}
