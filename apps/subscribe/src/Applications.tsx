import { useRef, useState, type FormEvent } from 'react';
import { activationPath, ApiError, continuation, loginPath, mutate, periodDate, periodMillis, portalPath, type Application, type Plan, type Session, type Subscription } from './api';
import { applicationMessages, messages, type Locale } from './i18n';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function submissionStorageKey(subject: string, plan: string): string {
  return `subscribe-application:${encodeURIComponent(subject)}:${encodeURIComponent(plan)}`;
}

/** Recover an ambiguous write across reload or reauthentication as the same account. */
export function applicationSubmissionKey(subject: string, plan: string): string {
  const storageKey = submissionStorageKey(subject, plan);
  const next = crypto.randomUUID();
  try {
    const stored = sessionStorage.getItem(storageKey);
    if (stored && uuid.test(stored)) return stored;
    sessionStorage.setItem(storageKey, next);
  } catch { /* The component still retains the key in memory. */ }
  return next;
}

export function clearApplicationSubmission(subject: string, plan: string, key: string): void {
  try {
    const storageKey = submissionStorageKey(subject, plan);
    if (sessionStorage.getItem(storageKey) === key) sessionStorage.removeItem(storageKey);
  } catch { /* Browser storage is optional. */ }
}

/** A known pending request is the authoritative acknowledgement for that plan. */
export function reconcileApplicationSubmissions(subject: string | undefined, applications: Application[]): void {
  if (!subject) return;
  try {
    for (const application of applications) {
      if (application.status === 'pending') sessionStorage.removeItem(submissionStorageKey(subject, application.plan_id));
    }
  } catch { /* Browser storage is optional. */ }
}

export function applicationErrorMessage(error: unknown, locale: Locale): string {
  const t = applicationMessages[locale];
  const general = messages[locale];
  if (!(error instanceof ApiError)) return general.networkError;
  if (error.status === 401) return general.sessionError;
  if (error.status === 403 && error.code.includes('csrf')) return general.csrfError;
  switch (error.code) {
    case 'application_pending': return t.pendingConflict;
    case 'plan_unavailable': return t.planUnavailable;
    case 'plan_conflict': return t.activeConflict;
    case 'application_resolved': return t.resolved;
    case 'idempotency_conflict': return t.idempotencyConflict;
    default: return general.genericError;
  }
}

function ApplicationError({ error, locale, signIn }: { error: unknown; locale: Locale; signIn?: string }) {
  if (!error) return null;
  const problem = error instanceof ApiError ? error : undefined;
  return <div className="notice notice-error" role="alert">
    <p>{applicationErrorMessage(error, locale)}</p>
    {problem?.status === 401 && signIn && <a href={signIn}>{messages[locale].signIn}</a>}
    {problem?.correlationId && <small>{messages[locale].reference}: <code>{problem.correlationId}</code></small>}
  </div>;
}

function Status({ application, locale }: { application: Application; locale: Locale }) {
  return <span className={`status-pill${application.status === 'approved' ? ' status-active' : ''}`}>{applicationMessages[locale][application.status]}</span>;
}

export function activeProductSubscription(subscriptions: Subscription[], plan: Plan, now = Date.now()): Subscription | undefined {
  return subscriptions.find(subscription => subscription.product_id === plan.product_id && subscription.status === 'active' && periodMillis(subscription.current_period_end) > now);
}

type ApplicationReviewProps = {
  plan: Plan; session: Session | undefined; subscription?: Subscription; application?: Application; pendingPlan?: Plan;
  locale: Locale; search: string; onChange: (application: Application) => void; onAuthError: (error: unknown) => void;
};

export function ApplicationReview({ plan, session, subscription, application, pendingPlan, locale, search, onChange, onAuthError }: ApplicationReviewProps) {
  const t = applicationMessages[locale];
  const general = messages[locale];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [receipt, setReceipt] = useState<Application>();
  const writing = useRef(false);
  const attempt = useRef<string>(undefined);
  const loginQuery = new URLSearchParams(search);
  loginQuery.set('plan', plan.id);
  const signIn = loginPath(loginQuery.toString());
  const account = session?.user?.sub;
  const samePlan = subscription?.plan_id === plan.id;
  const conflict = subscription && !samePlan;
  const pending = application?.status === 'pending' ? application : undefined;
  const result = pending ?? (receipt && application?.id === receipt.id ? application : receipt);
  const returnTo = session && continuation(session);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session?.authenticated || !account || writing.current || conflict || pending) return;
    writing.current = true;
    setBusy(true);
    setError(undefined);
    const key = attempt.current ??= applicationSubmissionKey(account, plan.id);
    try {
      const { application: next } = await mutate<{ application: Application }>('/api/applications', 'POST', session.csrfToken ?? '', { plan_id: plan.id }, key);
      clearApplicationSubmission(account, plan.id, key);
      attempt.current = undefined;
      setReceipt(next);
      onChange(next);
    } catch (failure) {
      setError(failure);
      onAuthError(failure);
      if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500 && ![401, 403, 408, 429].includes(failure.status)) {
        clearApplicationSubmission(account, plan.id, key);
        attempt.current = undefined;
      }
    } finally { writing.current = false; setBusy(false); }
  }

  return <section className="panel application-review" id="apply" aria-labelledby="apply-title">
    <div className="section-heading"><h2 id="apply-title" tabIndex={-1}>{t.selectedPlan}</h2></div>
    <h3>{plan.name[locale]} <small className="muted">{plan.duration_days} {general.days}</small></h3>
    <p className="muted">{plan.description[locale]}</p>
    {session?.user && <p className="muted">{t.account}: <strong>{session.user.name || session.user.sub}</strong></p>}
    {subscription && <p className="muted">{general.until} {periodDate(subscription.current_period_end, locale)} · {samePlan ? t.renewalHint : t.differentPlan}</p>}
    {result && <div className="notice" role="status"><p>{t.current}: <Status application={result} locale={locale} /> · <code>{result.id}</code></p>{result.status === 'pending' && <p>{result.plan_id !== plan.id && <strong>{pendingPlan?.name[locale] ?? result.plan_label ?? result.plan_id} · </strong>}{t.queued}</p>}</div>}
    <ApplicationError error={error} locale={locale} signIn={signIn} />
    {!session?.authenticated ? <a className="moe-button" href={signIn}>{t.signInToApply}</a> : <form onSubmit={submit}>
      {!pending && !conflict && <button className="moe-button" disabled={busy || !account}>{busy ? t.submitting : samePlan ? t.renewal : t.submit}</button>}
    </form>}
    {(result || error instanceof ApiError && error.code === 'application_pending') && <a className="return-link" href={`${portalPath('/account', search)}#applications`}>{t.statusLink} <span aria-hidden="true">↗</span></a>}
    {returnTo && <a className="return-link" href={returnTo}>{general.continue} <span aria-hidden="true">↗</span></a>}
  </section>;
}

type ApplicationHistoryProps = {
  applications?: Application[]; plans: Plan[]; locale: Locale; session: Session; search: string; error: unknown;
  onRefresh: () => void; onChange: (application: Application) => void; onAuthError: (error: unknown) => void;
};

export function ApplicationHistory({ applications, plans, locale, session, search, error, onRefresh, onChange, onAuthError }: ApplicationHistoryProps) {
  const t = applicationMessages[locale];
  const general = messages[locale];
  const [withdrawing, setWithdrawing] = useState<string>();
  const [actionError, setActionError] = useState<unknown>();
  const [updated, setUpdated] = useState(false);
  const inFlight = useRef(false);
  const catalog = new Map(plans.map(plan => [plan.id, plan]));

  async function withdraw(id: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setWithdrawing(id);
    setActionError(undefined);
    setUpdated(false);
    try {
      const { application } = await mutate<{ application: Application }>(`/api/applications/${encodeURIComponent(id)}/withdraw`, 'POST', session.csrfToken ?? '', {});
      onChange(application);
      setUpdated(true);
    } catch (failure) {
      setActionError(failure);
      onAuthError(failure);
      if (failure instanceof ApiError && failure.code === 'application_resolved') onRefresh();
    } finally { inFlight.current = false; setWithdrawing(undefined); }
  }

  return <section className="panel application-history" id="applications" aria-labelledby="applications-title">
    <div className="section-heading"><h2 id="applications-title">{t.history}</h2><button className="text-button" onClick={onRefresh}>{general.refresh}</button></div>
    <ApplicationError error={actionError ?? error} locale={locale} signIn={loginPath(search, '/account')} />
    {updated && <p role="status" className="muted">{t.updated}</p>}
    {!applications && !error && <p role="status" className="muted">{t.historyLoading}</p>}
    {applications?.length === 0 && <p className="muted">{t.empty}</p>}
    {applications?.map(application => <article className="application-row" key={application.id}>
      <div className="application-row-info"><h3>{catalog.get(application.plan_id)?.name[locale] ?? application.plan_label ?? application.plan_id}</h3>
        <p className="muted">{t.submittedOn} {periodDate(application.created_at, locale)} · <code>{application.id}</code></p>
        {application.grant && <p className="muted">{general.until} {periodDate(application.grant.current_period_end, locale)}</p>}
        {application.reason && <p className="application-reason">{application.reason}</p>}
      </div>
      <div className="application-row-actions"><Status application={application} locale={locale} />
        {application.status === 'pending' && <button type="button" className="text-button" disabled={Boolean(withdrawing)} onClick={() => void withdraw(application.id)}>{withdrawing === application.id ? t.withdrawing : t.withdraw}</button>}
      </div>
    </article>)}
  </section>;
}

export function ApplicationNavigation({ search, locale, mode }: { search: string; locale: Locale; mode: 'apply' | 'products' | 'account' }) {
  const t = applicationMessages[locale];
  return <nav className="application-navigation" aria-label={t.access}>
    {mode !== 'apply' && <a className="browse-link" href={portalPath('/', search)}>{t.title} <span aria-hidden="true">↗</span></a>}
    {mode !== 'account' && <a className="browse-link" href={portalPath('/account', search)}>{t.mySubscriptions} <span aria-hidden="true">↗</span></a>}
    {mode === 'account' && <a className="browse-link" href={portalPath('/products', search)}>{messages[locale].browseProducts} <span aria-hidden="true">↗</span></a>}
    {mode !== 'account' && <a className="browse-link" href={activationPath(search)}>{t.codeLink} <span aria-hidden="true">↗</span></a>}
  </nav>;
}
