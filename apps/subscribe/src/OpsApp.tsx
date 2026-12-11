import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, mutate, request, type Session, type Subscription } from './api';
import { messages, persist, preference, resolveLocale, type Locale } from './i18n';
import { opsMessages } from './opsMessages';
import { opsLoginPath, opsRoute } from './opsRoutes';
import './ops.css';

type Status = 'pending' | 'approved' | 'declined' | 'withdrawn';
type Decision = 'approve' | 'decline';
type ReviewConflict = 'plan_conflict' | 'plan_unavailable' | 'plan_terms_changed';

interface Review {
  expected_version: string;
  current_plan_id?: string | null;
  current_period_start?: number | null;
  current_period_end?: number | null;
  proposed_period_end?: number | null;
  conflict?: ReviewConflict | null;
}

interface Delivery {
  state: string;
  attempt_count: number;
  message_id?: string | null;
  last_error_code?: string | null;
}

export interface ReviewApplication {
  id: string;
  product_id: string;
  plan_id: string;
  plan_label?: string;
  status: Status;
  created_at: number;
  updated_at: number;
  duration_days: number;
  account_id?: string;
  review?: Review;
  notification?: Delivery;
  grant?: Subscription;
  reason?: string;
}

interface OpsSession extends Session {
  ops?: boolean;
  environment?: string;
}

type Queue = { kind: 'queue'; applications: ReviewApplication[] };
type Detail = { kind: 'detail'; application: ReviewApplication };
type Workspace = Queue | Detail;
type View = { kind: 'loading' | 'wrongHost' } |
  { kind: 'guest'; environment?: string } |
  { kind: 'failed'; session?: OpsSession; error: unknown } |
  { kind: 'ready'; session: OpsSession; workspace: Workspace };

const opsApi = '/api/ops/applications';
const statuses: Status[] = ['pending', 'approved', 'declined', 'withdrawn'];

function applicationUrl(id: string): string {
  return `/applications/${encodeURIComponent(id)}`;
}

function applicationEndpoint(id: string): string {
  return `${opsApi}/${encodeURIComponent(id)}`;
}

function timestamp(seconds: number | string, locale: Locale): string {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? '—' :
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function planLabel(id: string): string {
  return id.replace(/(^|-)([a-z])/g, (_, boundary: string, letter: string) => `${boundary ? ' ' : ''}${letter.toUpperCase()}`)
    .replace(/^Amail\b/, 'amail');
}

export function reviewMessage(error: unknown, locale: Locale): string {
  const t = opsMessages[locale];
  if (!(error instanceof ApiError)) return t.unavailable;
  if (error.status === 401 || error.code === 'operator_assurance_required') return t.signInAgain;
  if (error.code === 'operator_required') return t.denied;
  if (error.status === 403 && error.code.includes('csrf')) return messages[locale].csrfError;
  if (error.status === 403) return t.denied;
  if (error.status === 404) return t.missing;
  if (error.code === 'plan_conflict' || error.code === 'plan_unavailable' || error.code === 'plan_terms_changed') return t[error.code];
  if (error.status === 409) return t.changed;
  if (error.status === 400 || error.status === 422) return t.invalid;
  return t.unavailable;
}

function authenticationNeeded(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.code === 'operator_assurance_required');
}

async function workspace(id: string | null): Promise<Workspace> {
  if (id === null) {
    const result = await request<{ applications: ReviewApplication[] }>(opsApi);
    return { kind: 'queue', applications: result.applications };
  }
  const result = await request<{ application: ReviewApplication }>(applicationEndpoint(id));
  return { kind: 'detail', application: result.application };
}

function StatusPill({ status, locale }: { status: Status; locale: Locale }) {
  return <span className={`status-pill${status === 'approved' ? ' status-active' : ''}`}>{opsMessages[locale][status]}</span>;
}

function ReviewNotice({ error, locale }: { error: unknown; locale: Locale }) {
  return <div className="notice notice-error" role="alert">
    <p>{reviewMessage(error, locale)}</p>
    {error instanceof ApiError && error.correlationId &&
      <small>{messages[locale].reference}: <code>{error.correlationId}</code></small>}
  </div>;
}

function ReviewQueue({ applications, locale }: { applications: ReviewApplication[]; locale: Locale }) {
  const t = opsMessages[locale];
  const [status, setStatus] = useState<Status | ''>('pending');
  const [plan, setPlan] = useState('');
  const [reference, setReference] = useState('');
  const id = reference.trim();
  const lookup = applicationUrl(id);
  const lookupValid = Boolean(opsRoute(lookup));
  const plans = new Map(applications.map(application => [application.plan_id, application.plan_label]));
  const visible = applications
    .filter(application => id ? application.id === id :
      (!status || application.status === status) && (!plan || application.plan_id === plan))
    .sort((a, b) => status === 'pending' ? a.created_at - b.created_at : b.created_at - a.created_at);
  return <section className="panel" aria-label={t.queue}>
    <div className="ops-filters">
      <label>{t.filterStatus}<select value={status} onChange={event => setStatus(event.target.value as Status | '')}>
        <option value="">{t.allStatuses}</option>
        {statuses.map(value => <option key={value} value={value}>{t[value]}</option>)}
      </select></label>
      <label>{t.filterPlan}<select value={plan} onChange={event => setPlan(event.target.value)}>
        <option value="">{t.allPlans}</option>
        {[...plans.keys()].sort().map(value => <option key={value} value={value}>{plans.get(value) ?? planLabel(value)}</option>)}
      </select></label>
      <form className="ops-lookup" onSubmit={event => {
        event.preventDefault();
        if (lookupValid) location.assign(lookup);
      }}>
        <label>{t.filterId}<input maxLength={32} spellCheck={false} value={reference} onChange={event => setReference(event.target.value)} /></label>
        <button className="moe-button" data-variant="secondary" type="submit" disabled={!lookupValid}>{t.action}</button>
      </form>
    </div>
    {visible.length > 0 ? <ul className="ops-queue-list">
      {visible.map(application => <li key={application.id}>
        <a className="ops-queue-link" href={applicationUrl(application.id)}>
          <strong>{application.plan_label ?? planLabel(application.plan_id)}</strong>
          <code>{application.id}</code>
          <time dateTime={new Date(application.created_at * 1000).toISOString()}>{timestamp(application.created_at, locale)}</time>
          <StatusPill status={application.status} locale={locale} />
        </a>
      </li>)}
    </ul> : <p className="muted">{t.empty}</p>}
  </section>;
}

function ReviewFacts({ application, locale }: { application: ReviewApplication; locale: Locale }) {
  const t = opsMessages[locale];
  const review = application.review;
  const current = review?.current_period_end;
  const start = review?.current_period_start;
  const end = review?.proposed_period_end;
  return <dl className="ops-facts">
    <div><dt>{t.application}</dt><dd><code>{application.id}</code></dd></div>
    <div><dt>{t.account}</dt><dd><code>{application.account_id}</code></dd></div>
    <div><dt>{t.submitted}</dt><dd>{timestamp(application.created_at, locale)}</dd></div>
    <div><dt>{t.duration}</dt><dd>{application.duration_days} {messages[locale].days}</dd></div>
    {review && <div><dt>{t.currentPeriod}</dt><dd>{current ? <>
      {review.current_plan_id && <strong>{planLabel(review.current_plan_id)} · </strong>}
      {start && `${timestamp(start, locale)} – `}{timestamp(current, locale)}
    </> : t.noCurrent}</dd></div>}
    {end && !review?.conflict && <div><dt>{t.proposedEnd}</dt><dd>{timestamp(end, locale)}</dd></div>}
  </dl>;
}

function NotificationDetails({ delivery, locale }: { delivery: Delivery; locale: Locale }) {
  const t = opsMessages[locale];
  const label = delivery.state === 'accepted' ? t.deliverySubmitted :
    ['failed', 'blocked', 'exhausted'].includes(delivery.state) ? t.deliveryFailed : t.deliveryPending;
  return <details className="ops-delivery">
    <summary>{t.email}: {label}</summary>
    <dl className="ops-facts">
      <div><dt>{t.attempts}</dt><dd>{delivery.attempt_count}</dd></div>
      {delivery.message_id && <div><dt>{t.message}</dt><dd><code>{delivery.message_id}</code></dd></div>}
      {delivery.last_error_code && <div><dt>{t.lastError}</dt><dd><code>{delivery.last_error_code}</code></dd></div>}
    </dl>
  </details>;
}

function ReviewActions({ review, locale, busy, onDecision }: {
  review?: Review; locale: Locale; busy: boolean;
  onDecision: (decision: Decision, body: { expected_version: string } | { reason: string }) => void;
}) {
  const t = opsMessages[locale];
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const normalized = reason.trim();
  const reasonTooLong = new TextEncoder().encode(normalized).length > 800;

  function decline(event: FormEvent) {
    event.preventDefault();
    if (normalized && !reasonTooLong) onDecision('decline', { reason: normalized });
  }

  return <div className="ops-decision">
    {review?.conflict && <div className="notice" role="status"><p>{t[review.conflict] ?? t.invalid}</p></div>}
    {declining ? <form onSubmit={decline}>
      <label htmlFor="decline-reason">{t.declineReason}</label>
      <textarea id="decline-reason" required maxLength={800} rows={3} aria-invalid={reasonTooLong}
        aria-describedby={reasonTooLong ? 'decline-limit' : undefined}
        value={reason} onChange={event => setReason(event.target.value)} />
      {reasonTooLong && <p id="decline-limit" className="muted">{t.declineLimit}</p>}
      <div className="ops-actions">
        <button className="moe-button" type="submit" disabled={busy || !normalized || reasonTooLong}>{t.confirmDecline}</button>
        <button className="text-button" type="button" disabled={busy} onClick={() => setDeclining(false)}>{messages[locale].cancel}</button>
      </div>
    </form> : <div className="ops-actions">
      <button className="moe-button" type="button" disabled={busy || !review?.expected_version || Boolean(review.conflict)}
        onClick={() => { if (review?.expected_version) onDecision('approve', { expected_version: review.expected_version }); }}>{t.approve}</button>
      <button className="text-button" type="button" disabled={busy} onClick={() => setDeclining(true)}>{t.decline}</button>
    </div>}
  </div>;
}

function ReviewDetail({ application, locale, busy, onDecision }: {
  application: ReviewApplication; locale: Locale; busy: boolean;
  onDecision: Parameters<typeof ReviewActions>[0]['onDecision'];
}) {
  const t = opsMessages[locale];
  return <article className="panel" aria-labelledby="ops-plan">
    <div className="section-heading">
      <h2 id="ops-plan">{application.plan_label ?? planLabel(application.plan_id)}</h2>
      <StatusPill status={application.status} locale={locale} />
    </div>
    <ReviewFacts application={application} locale={locale} />
    {application.grant && <section className="notice" aria-label={t.grant}>
      <p>{t.activated}</p>
      <p>{t.validUntil}: {timestamp(application.grant.current_period_end, locale)}</p>
      <small>{t.grant}: <code>{application.grant.id}</code></small>
    </section>}
    {application.reason && <section className="notice" aria-label={t.reason}>
      <p>{application.reason}</p>
    </section>}
    {application.status === 'pending' && <ReviewActions review={application.review} locale={locale} busy={busy} onDecision={onDecision} />}
    {application.notification && <NotificationDetails delivery={application.notification} locale={locale} />}
  </article>;
}

function denied(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'operator_required';
}

export default function OpsApp() {
  const id = opsRoute(location.pathname) ?? null;
  const signIn = opsLoginPath(location.pathname);
  const loginFailed = new URLSearchParams(location.search).has('auth_error');
  const [locale, setLocale] = useState<Locale>(() => resolveLocale(preference('subscribe-locale') ?? navigator.language));
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>();
  const t = opsMessages[locale];
  const common = messages[locale];
  const session = view.kind === 'ready' || view.kind === 'failed' ? view.session : undefined;
  const environment = view.kind === 'guest' ? view.environment : session?.environment;

  async function load() {
    setView({ kind: 'loading' });
    setActionError(undefined);
    let active: OpsSession | undefined;
    try {
      active = await request<OpsSession>('/api/session');
      if (!active.ops) setView({ kind: 'wrongHost' });
      else if (!active.authenticated) setView({ kind: 'guest', environment: active.environment });
      else setView({ kind: 'ready', session: active, workspace: await workspace(id) });
    } catch (error) {
      if (authenticationNeeded(error)) {
        setView({ kind: 'guest', environment: active?.environment });
        setActionError(error);
      } else setView({ kind: 'failed', session: active, error });
    }
  }

  useEffect(() => { void load(); }, [id]);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dataset.moeTheme = preference('moe-theme') ?? 'auto';
    document.title = `${id ? t.review : t.queue} · Subscribe Ops`;
    persist('subscribe-locale', locale);
  }, [id, locale, t]);

  async function decide(decision: Decision, body: { expected_version: string } | { reason: string }) {
    if (view.kind !== 'ready' || view.workspace.kind !== 'detail' || busy) return;
    setBusy(true);
    setActionError(undefined);
    try {
      const { application } = await mutate<{ application: ReviewApplication }>(
        `${applicationEndpoint(view.workspace.application.id)}/${decision}`, 'POST', view.session.csrfToken ?? '', body,
      );
      setView({ ...view, workspace: { kind: 'detail', application } });
    } catch (error) {
      if (authenticationNeeded(error) || denied(error)) {
        setView(authenticationNeeded(error) ? { kind: 'guest', environment: view.session.environment } :
          { kind: 'failed', session: view.session, error });
        setActionError(error);
        return;
      }
      // Check the authoritative receipt before offering another decision after a lost response.
      try {
        const fresh = await workspace(id);
        setView({ ...view, workspace: fresh });
        const desired = decision === 'approve' ? 'approved' : 'declined';
        if (fresh.kind === 'detail' && fresh.application.status === desired) return;
      } catch (readError) {
        if (authenticationNeeded(readError)) setView({ kind: 'guest', environment: view.session.environment });
        else if (denied(readError)) setView({ kind: 'failed', session: view.session, error: readError });
      }
      setActionError(error);
    } finally { setBusy(false); }
  }

  async function signOut() {
    if (!session?.authenticated || busy) return;
    setBusy(true);
    setActionError(undefined);
    try {
      await mutate('/auth/logout', 'POST', session.csrfToken ?? '');
      setView({ kind: 'guest', environment: session.environment });
    } catch (error) {
      if (authenticationNeeded(error)) setView({ kind: 'guest', environment: session.environment });
      else setActionError(error);
    } finally { setBusy(false); }
  }

  return <div className="app-shell ops-shell">
    <a className="skip-link" href="#ops-main">{id ? t.review : t.queue}</a>
    <header className="site-header">
      <a className="brand" href="/ops"><span className="brand-mark" aria-hidden="true"><img src="/style/v0.1.2/icons/brand.svg" alt="" /></span>
        <span>moeSegFault <span className="brand-product">Subscribe Ops</span></span></a>
      <div className="header-controls">
        {environment && <span className="status-pill">{environment}</span>}
        <select aria-label={common.language} value={locale} onChange={event => setLocale(resolveLocale(event.target.value))}>
          <option value="en">English</option><option value="zh-CN">简体中文</option><option value="ja">日本語</option>
        </select>
        {session?.authenticated && <button className="text-button" disabled={busy} type="button" onClick={() => void signOut()}>{common.signOut}</button>}
      </div>
    </header>
    <main id="ops-main">
      <div className="page-heading">
        <div><h1>{id ? t.review : t.queue}</h1>{session?.user?.name && <p className="account-name">{session.user.name}</p>}</div>
        <div className="ops-actions">
          {id && <a href="/ops">{t.queue}</a>}
          {view.kind === 'ready' && <button className="text-button" disabled={busy} type="button" onClick={() => void load()}>{common.refresh}</button>}
        </div>
      </div>
      {actionError != null && view.kind !== 'failed' && <ReviewNotice error={actionError} locale={locale} />}
      {view.kind === 'loading' && <div className="panel loading" role="status"><span className="loading-dot" aria-hidden="true" />{t.loading}</div>}
      {view.kind === 'wrongHost' && <p className="panel">{t.wrongOrigin}</p>}
      {view.kind === 'guest' && <section className="panel">
        {loginFailed && <p role="alert">{t.loginFailed}</p>}
        <p>{t.signInNote}</p>
        <a className="moe-button" href={signIn}>{t.signIn}</a>
      </section>}
      {view.kind === 'failed' && <section className="panel">
        <ReviewNotice error={view.error} locale={locale} />
        {view.error instanceof ApiError && view.error.status === 403
          ? <a className="moe-button" href={signIn}>{t.signIn}</a>
          : <button className="moe-button" type="button" onClick={() => void load()}>{common.retry}</button>}
      </section>}
      {view.kind === 'ready' && (view.workspace.kind === 'queue'
        ? <ReviewQueue applications={view.workspace.applications} locale={locale} />
        : <ReviewDetail application={view.workspace.application} locale={locale} busy={busy}
          onDecision={(decision, body) => void decide(decision, body)} />)}
    </main>
  </div>;
}
