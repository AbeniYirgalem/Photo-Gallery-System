'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { AlbumUsageDto, PaymentDto, PremiumPlanDto } from '@gallery/contracts';
import { StatusBadge } from '@/components/StatusBadge';
import { useAuth } from '@/components/AuthProvider';
import { ApiError, api } from '@/lib/api';
import { formatDate, formatDateTime, formatMoney } from '@/lib/format';

function usagesPercent(used: number, limit: number): number {
  if (limit <= 0) return 100;
  return Math.min(100, Math.round((used / limit) * 100));
}

export default function AccountPage() {
  const router = useRouter();
  const { user, loading, refresh, logout } = useAuth();
  const [usage, setUsage] = useState<AlbumUsageDto | null>(null);
  const [plan, setPlan] = useState<PremiumPlanDto | null>(null);
  const [payments, setPayments] = useState<PaymentDto[] | null>(null);
  const [emailEnabled, setEmailEnabled] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [prefBusy, setPrefBusy] = useState(false);
  const [prefError, setPrefError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  useEffect(() => {
    if (!loading && !user) router.replace('/login?next=/account');
  }, [loading, user, router]);

  const load = useCallback(async () => {
    if (!user) return;
    try {
      const [usageData, planData, paymentData, preferenceData] = await Promise.all([
        api<AlbumUsageDto>('album', '/albums/usage'),
        api<PremiumPlanDto>('payment', '/payments/plan', { auth: false }),
        api<PaymentDto[]>('payment', '/payments'),
        api<{ emailEnabled: boolean }>('notification', '/notification-preferences'),
      ]);
      setUsage(usageData);
      setPlan(planData);
      setPayments(paymentData);
      setEmailEnabled(preferenceData.emailEnabled);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load your account details');
    }
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  // If a payment was reconciled to SUCCEEDED, update the nav chip and gate
  // state without requiring a full page reload.
  useEffect(() => {
    if (user?.tier !== 'PREMIUM' && payments?.some((payment) => payment.status === 'SUCCEEDED')) {
      void refresh();
    }
  }, [payments, user?.tier, refresh]);

  const hasPendingChapaPayment =
    payments?.some((payment) => payment.provider === 'chapa' && payment.status === 'PENDING') ?? false;

  // Local Chapa checkout cannot redirect or call a webhook over http://localhost,
  // so keep checking pending Chapa payments while this page is open, and check
  // immediately when the user returns from the Chapa tab/window.
  useEffect(() => {
    if (!hasPendingChapaPayment) return;
    const check = () => {
      if (document.visibilityState === 'visible') void load();
    };
    const timer = window.setInterval(check, 5000);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [hasPendingChapaPayment, load]);

  async function upgrade() {
    if (busy) return;
    setError(null);

    // Open the tab synchronously inside the click so the browser does not treat
    // it as a pop-up. Chapa checkout stays in this new tab; mock checkout (used
    // by integration tests) still uses the current tab.
    const checkoutTab = window.open('about:blank', '_blank');
    if (!checkoutTab) {
      setError('Your browser blocked the checkout tab. Please allow pop-ups for this site and try again.');
      return;
    }
    checkoutTab.opener = null;

    setBusy(true);
    try {
      const payment = await api<PaymentDto>('payment', '/payments', {
        method: 'POST',
        body: { plan: plan?.plan ?? 'PREMIUM' },
      });
      if (!payment.checkoutUrl) {
        checkoutTab.close();
        setError('The payment component did not return a checkout URL.');
        setBusy(false);
        return;
      }
      if (payment.provider === 'chapa') {
        checkoutTab.location.href = payment.checkoutUrl;
        setBusy(false);
        return;
      }
      checkoutTab.close();
      window.location.href = payment.checkoutUrl;
    } catch (err) {
      checkoutTab.close();
      if (err instanceof ApiError && err.status === 409) {
        // The account was upgraded elsewhere (for example in another tab).
        await refresh();
        await load();
        setBusy(false);
        return;
      }
      setError(err instanceof Error ? err.message : 'Could not start the Premium upgrade');
      setBusy(false);
    }
  }

  async function setEmailNotifications(next: boolean) {
    if (prefBusy) return;
    setPrefBusy(true);
    setPrefError(null);
    try {
      const result = await api<{ emailEnabled: boolean }>('notification', '/notification-preferences', {
        method: 'PATCH',
        body: { emailEnabled: next },
      });
      setEmailEnabled(result.emailEnabled);
    } catch (err) {
      setPrefError(err instanceof Error ? err.message : 'Could not update your e-mail preference');
    } finally {
      setPrefBusy(false);
    }
  }

  useEffect(() => {
    if (!deleteOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deleting) closeDeleteDialog();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteOpen, deleting]);

  function openDeleteDialog() {
    setDeleteConfirm('');
    setDeletePassword('');
    setDeleteError(null);
    setDeleteOpen(true);
  }

  function closeDeleteDialog() {
    if (deleting) return;
    setDeleteOpen(false);
    setDeleteConfirm('');
    setDeletePassword('');
    setDeleteError(null);
  }

  async function deleteAccount() {
    if (deleting) return;
    if (deleteConfirm.trim() !== 'DELETE') {
      setDeleteError('Type DELETE to confirm account deletion.');
      return;
    }
    if (!deletePassword) {
      setDeleteError('Enter your password to confirm account deletion.');
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      await api('auth', '/auth/me', {
        method: 'DELETE',
        body: { password: deletePassword },
      });
      logout();
      router.replace('/');
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Could not delete your account');
      setDeleting(false);
    }
  }

  if (loading || !user) {
    return (
      <div className="shell page">
        <div className="skeleton" style={{ height: 260 }} />
      </div>
    );
  }

  const premium = user.tier === 'PREMIUM';
  const limits = plan?.limits;
  const albumsLimit = limits?.freeAlbums ?? 10;
  const photosLimit = limits?.freePhotosPerAlbum ?? 500;
  const tierBadge = (
    <span className={premium ? 'badge badge-ok' : 'badge'}>
      {premium ? 'Premium' : 'Free'} tier
    </span>
  );

  return (
    <div className="shell page" style={{ maxWidth: 980 }}>
      <div className="row-between" style={{ alignItems: 'flex-start' }}>
        <div>
          <div className="eyebrow">Account details</div>
          <div className="row" style={{ gap: '0.7rem', marginBottom: '0.3rem' }}>
            <h1 style={{ margin: 0 }}>{user.name}</h1>
            {tierBadge}
          </div>
          <p className="muted" style={{ margin: 0 }}>
            {premium
              ? 'Premium is active — your account has unlimited albums and photos per album.'
              : `You are on the Free tier: up to ${albumsLimit} albums and up to ${photosLimit} photos per album.`}
          </p>
        </div>
        <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
          <Link href="/following" className="btn btn-ghost btn-sm">
            Following
          </Link>
          <Link href="/dashboard" className="btn btn-ghost btn-sm">
            My albums
          </Link>
          <button type="button" className="btn btn-danger btn-sm" onClick={openDeleteDialog}>
            Delete account
          </button>
        </div>
      </div>

      {error ? (
        <div className="alert alert-error" style={{ marginTop: '1rem' }}>
          {error}
        </div>
      ) : null}

      <div className="grid-2" style={{ marginTop: '1.6rem', alignItems: 'start' }}>
        <section className="card stack-sm">
          <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Profile</h2>
          <table className="table">
            <tbody>
              <tr>
                <td className="muted">Name</td>
                <td>{user.name}</td>
              </tr>
              <tr>
                <td className="muted">E-mail</td>
                <td>{user.email}</td>
              </tr>
              <tr>
                <td className="muted">Subscription tier</td>
                <td>
                  {premium
                    ? `Premium${user.premiumSince ? ` since ${formatDate(user.premiumSince)}` : ''}`
                    : 'Free (10 albums, 500 photos per album)'}
                </td>
              </tr>
              <tr>
                <td className="muted">Member since</td>
                <td>{formatDate(user.createdAt)}</td>
              </tr>
              <tr>
                <td className="muted">Account id</td>
                <td className="mono">{user.id}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section className="card stack">
          <div>
            <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Usage and plan</h2>
            <p className="small muted" style={{ margin: '0.25rem 0 0' }}>
              {premium
                ? 'No free-tier caps apply on Premium.'
                : `Free-tier limits: ${albumsLimit} albums and ${photosLimit} photos in any one album.`}
            </p>
          </div>

          {premium ? (
            <div className="alert alert-ok small" style={{ margin: 0 }}>
              Premium tier is on{user.premiumSince ? ` since ${formatDate(user.premiumSince)}` : ''}. Both the album
              cap and the per-album photo cap are removed.
            </div>
          ) : null}

          {usage && limits ? (
            <div className="bars">
              <div className="bar-row">
                <span className="bar-label">Albums owned</span>
                <div className="bar-track">
                  <div
                    className="bar-fill"
                    style={{ width: premium ? '0%' : `${usagesPercent(usage.albums, limits.freeAlbums)}%` }}
                  />
                </div>
                <span className="bar-value">
                  {usage.albums} / {premium ? '∞' : limits.freeAlbums}
                </span>
              </div>
              <div className="bar-row">
                <span className="bar-label" title={usage.largestAlbumTitle ?? undefined}>
                  Largest album
                </span>
                <div className="bar-track">
                  <div
                    className="bar-fill alt"
                    style={{ width: premium ? '0%' : `${usagesPercent(usage.largestAlbumPhotos, limits.freePhotosPerAlbum)}%` }}
                  />
                </div>
                <span className="bar-value">
                  {usage.largestAlbumPhotos} / {premium ? '∞' : limits.freePhotosPerAlbum}
                </span>
              </div>
              <p className="small muted" style={{ margin: 0 }}>
                {usage.photoTotal} photo{usage.photoTotal === 1 ? '' : 's'} across {usage.albums} album
                {usage.albums === 1 ? '' : 's'}
                {usage.largestAlbumTitle ? ` · largest album: "${usage.largestAlbumTitle}"` : ''}
              </p>
            </div>
          ) : (
            <div className="skeleton" style={{ height: 90 }} />
          )}

          {!premium ? (
            <div className="panel stack-sm upgrade-panel">
              <div>
                <span className="badge badge-ok">Premium</span>
                <h3 style={{ margin: '0.5rem 0 0' }}>Unlock unlimited space</h3>
                <p className="small" style={{ margin: '0.3rem 0 0' }}>
                  {plan
                    ? `${formatMoney(plan.priceCents, plan.currency)} unlocks unlimited albums and unlimited photos per album — for example uploading more than ${plan.limits.freePhotosPerAlbum} photos in one album or keeping more than ${plan.limits.freeAlbums} albums.`
                    : 'Unlock unlimited albums and unlimited photos per album.'}
                </p>
              </div>
              <div className="row">
                <button type="button" className="btn btn-accent" onClick={() => void upgrade()} disabled={busy}>
                  {busy ? 'Opening checkout…' : plan ? `Upgrade for ${formatMoney(plan.priceCents, plan.currency)}` : 'Upgrade to Premium'}
                </button>
                <span className="small muted">Sandbox checkout only — no real money is charged.</span>
              </div>
            </div>
          ) : null}
        </section>
      </div>

      <section className="card" style={{ marginTop: '1.5rem' }}>
        <div className="row-between" style={{ marginBottom: '0.8rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Subscription payments</h2>
          <button type="button" className="btn btn-quiet btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>

        {payments === null ? (
          <div className="skeleton" style={{ height: 80 }} />
        ) : payments.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            No subscription payments yet. The Free tier stays active until you upgrade.
          </p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Plan</th>
                  <th>Amount</th>
                  <th>Provider</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {payments.map((payment) => (
                  <tr key={payment.id}>
                    <td>{formatDateTime(payment.createdAt)}</td>
                    <td>{payment.plan === 'PREMIUM' ? 'Premium' : payment.plan}</td>
                    <td>{formatMoney(payment.amountCents, payment.currency)}</td>
                    <td>{payment.provider}</td>
                    <td>
                      <StatusBadge status={payment.status} />
                    </td>
                    <td className="num">
                      {payment.status === 'PENDING' && payment.checkoutUrl ? (
                        <a href={payment.checkoutUrl} className="btn btn-primary btn-sm">
                          Continue checkout
                        </a>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card stack-sm" style={{ marginTop: '1.5rem' }} id="notifications">
        <div>
          <div className="eyebrow">E-mail preferences</div>
          <h2 style={{ margin: 0, fontSize: '1.2rem' }}>Notifications</h2>
          <p className="small muted" style={{ margin: '0.25rem 0 0' }}>
            In-app notifications always stay available. Unsubscribing stops notification e-mails to {user.email}.
          </p>
        </div>
        {emailEnabled === null ? (
          <div className="skeleton" style={{ height: 42 }} />
        ) : (
          <div className="row-between" style={{ gap: '0.75rem', flexWrap: 'wrap' }}>
            <span className={emailEnabled ? 'badge badge-ok' : 'badge'}>
              {emailEnabled ? 'E-mails subscribed' : 'Unsubscribed from e-mails'}
            </span>
            <button
              type="button"
              className={emailEnabled ? 'btn btn-ghost btn-sm' : 'btn btn-primary btn-sm'}
              onClick={() => void setEmailNotifications(!emailEnabled)}
              disabled={prefBusy}
            >
              {prefBusy
                ? 'Saving…'
                : emailEnabled
                  ? 'Unsubscribe from e-mails'
                  : 'Resubscribe to e-mails'}
            </button>
          </div>
        )}
        {prefError ? (
          <div className="alert alert-error" style={{ margin: 0 }}>
            {prefError}
          </div>
        ) : null}
      </section>

      {deleteOpen ? (
        <div className="modal-backdrop" onClick={closeDeleteDialog} role="presentation">
          <div
            className="modal stack"
            onClick={(event) => event.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-account-title"
          >
            <div>
              <div className="eyebrow" style={{ color: 'var(--brand-error)' }}>
                Danger zone
              </div>
              <h2 id="delete-account-title" style={{ margin: 0, fontSize: '1.2rem' }}>
                Delete account
              </h2>
              <p className="small muted" style={{ margin: '0.35rem 0 0' }}>
                Permanently deletes your account, albums, photos, notifications, reports and payment history. This
                cannot be undone.
              </p>
            </div>
            <div className="field">
              <label className="label" htmlFor="delete-confirm">
                Type DELETE to confirm
              </label>
              <input
                id="delete-confirm"
                className="input"
                value={deleteConfirm}
                onChange={(event) => setDeleteConfirm(event.target.value)}
                autoComplete="off"
                placeholder="DELETE"
                autoFocus
                disabled={deleting}
              />
            </div>
            <div className="field">
              <label className="label" htmlFor="delete-password">
                Current password
              </label>
              <input
                id="delete-password"
                type="password"
                className="input"
                value={deletePassword}
                onChange={(event) => setDeletePassword(event.target.value)}
                autoComplete="current-password"
                disabled={deleting}
              />
            </div>
            {deleteError ? (
              <div className="alert alert-error" style={{ margin: 0 }}>
                {deleteError}
              </div>
            ) : null}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-ghost" onClick={closeDeleteDialog} disabled={deleting}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void deleteAccount()}
                disabled={deleting || deleteConfirm.trim() !== 'DELETE' || !deletePassword}
              >
                {deleting ? 'Deleting account…' : 'Delete my account'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
