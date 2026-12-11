import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { activationPath, ApiError, continuation, loginPath, planPath, portalPath, mutate, periodDate, periodMillis, request, type Application, type Billing, type BillingProfile, type Plan, type Session, type Subscription } from './api';
import { applicationMessages, messages, persist, preference, resolveLocale, type Locale } from './i18n';
import { activeProductSubscription, ApplicationHistory, ApplicationNavigation, ApplicationReview, reconcileApplicationSubmissions } from './Applications';
import { clearBillingDraft, keepBillingDraft, takeBillingDraft } from './billingDraft';
import './styles.css';

export { periodDate } from './api';

/** A profile never borrows an unverified email from OIDC claims. */
const emptyProfile: BillingProfile = { display_name: '', email: '', country: '', address_line1: '', address_line2: '', city: '', postal_code: '', tax_id: '' };

/** A 401 invalidates the local view; a CSRF 403 or network failure does not. */
export function authenticationStateAfterFailure(error: unknown, state: { session?: Session; billing?: Billing }): { session?: Session; billing?: Billing } {
  return error instanceof ApiError && error.status === 401
    ? { session: { authenticated: false }, billing: undefined }
    : state;
}

/** Only stable, allowlisted callback outcomes may select recovery copy. */
export function authRecoveryCode(search: string): 'login_denied' | 'login_failed' | undefined {
  const code = new URLSearchParams(search).get('auth_error');
  return code === 'login_denied' || code === 'login_failed' ? code : undefined;
}

/** Recovery is explicit user navigation, never an automatic sign-in redirect loop. */
export function AuthRecovery({ search, locale, authenticated, embedded, signIn }: { search: string; locale: Locale; authenticated: boolean; embedded: boolean; signIn?: string }) {
  const code = authRecoveryCode(search);
  if (!code) return null;
  const t = messages[locale];
  return <div className="notice notice-error" role="alert">
    <p>{code === 'login_denied' ? t.loginDenied : t.loginFailed}</p>
    {authenticated && <p>{t.previousSession}</p>}
    <a href={signIn ?? loginPath(search)} target={embedded ? '_top' : undefined}>{t.loginRetry}</a>
  </div>;
}

/** A non-sensitive, tab-local marker bounds SSO even if a callback returns as a guest. */
export function claimAutomaticLogin(search: string, embedded: boolean): boolean {
  if (embedded || new URLSearchParams(search).has('auth_error')) return false;
  try {
    if (sessionStorage.getItem('subscribe-sso-attempted')) return false;
    sessionStorage.setItem('subscribe-sso-attempted', '1');
    return true;
  } catch { return false; }
}

export function suppressAutomaticLogin(): void {
  try { sessionStorage.setItem('subscribe-sso-attempted', '1'); } catch { /* Explicit login remains available. */ }
}

export function resetAutomaticLogin(): void {
  try { sessionStorage.removeItem('subscribe-sso-attempted'); } catch { /* No credentials are kept in browser storage. */ }
}

/** Localize actionable failure classes, not arbitrary server or vendor messages. */
export function errorMessage(error: unknown, locale: Locale): string {
  const t = messages[locale];
  if (!(error instanceof ApiError)) return t.networkError;
  if (error.status === 401) return t.sessionError;
  if (error.status === 403) return error.code.includes('csrf') ? t.csrfError : t.genericError;
  if (error.code === 'plan_conflict') return t.planConflict;
  if (error.status === 409) return t.conflictError;
  if (error.code.includes('code') || error.code.includes('activation')) return t.codeError;
  if (error.code.includes('profile') || error.status === 422) return t.invalidProfile;
  return t.genericError;
}

/** Status messages are exposed to assistive technology without raw service internals. */
function Notice({ error, success, locale }: { error?: unknown; success?: string; locale: Locale }) {
  if (!error && !success) return null;
  const search = new URLSearchParams(location.search);
  if (location.hash === '#activate') search.set('view', 'activate');
  return <div className={`notice ${error ? 'notice-error' : 'notice-success'}`} role={error ? 'alert' : 'status'}>
    <p>{error ? errorMessage(error, locale) : success}</p>
    {error instanceof ApiError && error.status === 401 && <a href={loginPath(search.toString(), location.pathname)} target={search.get('embedded') === '1' ? '_top' : undefined}>{messages[locale].signIn}</a>}
    {error instanceof ApiError && error.correlationId && <small>{messages[locale].reference}: <code>{error.correlationId}</code></small>}
  </div>;
}

export function productName(id: string, locale: Locale): string {
  if (id === 'amail') return 'amail';
  if (id === 'agents') return 'Agents';
  if (id === 'moesegfault-platform') return messages[locale].platform;
  return id.replace(/[-_]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
}

export function groupPlans(plans: Plan[]): { id: string; plans: Plan[] }[] {
  const products = new Map<string, Plan[]>();
  for (const plan of plans) {
    if (!plan.active) continue;
    const group = products.get(plan.product_id) ?? [];
    group.push(plan);
    products.set(plan.product_id, group);
  }
  return Array.from(products, ([id, items]) => ({ id, plans: items }));
}

export function SubscriptionList({ subscriptions, plans, locale, embedded = false, applicationEnabled = false }: { subscriptions: Subscription[]; plans: Plan[]; locale: Locale; embedded?: boolean; applicationEnabled?: boolean }) {
  const t = messages[locale];
  const emptyHref = applicationEnabled ? portalPath('/', location.search) : embedded ? '/account?view=activate' : '#activate';
  if (!subscriptions.length) return <div className="empty-state"><span className="empty-icon" aria-hidden="true">◇</span><h3>{t.noSubscriptions}</h3><a href={emptyHref} target={embedded ? "_top" : undefined}>{applicationEnabled ? applicationMessages[locale].title : t.activate} <span aria-hidden="true">↗</span></a></div>;
  const catalog = new Map(plans.map(plan => [plan.id, plan]));
  return <div className="subscription-list">{subscriptions.map(subscription => {
    const plan = catalog.get(subscription.plan_id);
    const status = subscription.status === 'active' && periodMillis(subscription.current_period_end) <= Date.now() ? 'expired' : subscription.status;
    const label = ['active', 'expired', 'canceled', 'pending'].includes(status) ? t[status as 'active' | 'expired' | 'canceled' | 'pending'] : t.unknown;
    return <article key={subscription.id} className="subscription-row">
      <span className="product-icon" aria-hidden="true">{productName(subscription.product_id, locale).slice(0, 1)}</span>
      <div className="subscription-copy"><h3>{productName(subscription.product_id, locale)}</h3><p>{plan?.name[locale] || plan?.name.en || t.unavailablePlan}</p></div>
      <div className="subscription-period"><span className={"status-pill " + (status === 'active' ? 'status-active' : '')}>{label}</span><p className="muted">{t.until} {periodDate(subscription.current_period_end, locale)}</p></div>
    </article>;
  })}</div>;
}

type ProductCatalogProps = {
  plans: Plan[]; locale: Locale; authenticated: boolean; requestedPlan?: string | null; showHeading?: boolean;
  requestedProduct?: string | null; requestable?: ReadonlySet<string>; onSelect?: (plan: Plan) => void;
};

export function ProductCatalog({ plans, locale, authenticated, requestedPlan, showHeading = true, requestedProduct, requestable, onSelect }: ProductCatalogProps) {
  const t = messages[locale];
  const application = applicationMessages[locale];
  const products = groupPlans(plans);
  if (requestedProduct) products.sort((left, right) => Number(right.id === requestedProduct) - Number(left.id === requestedProduct));
  const codeHref = requestable ? activationPath(location.search) : authenticated ? `${portalPath('/', location.search)}#activate` : loginPath(location.search);
  function action(plan: Plan) {
    if (requestable?.has(plan.id)) {
      const label = application.apply;
      if (onSelect) return <button type="button" className="text-button plan-action" onClick={() => onSelect(plan)}>{label} <span aria-hidden="true">↗</span></button>;
      return <a className="plan-action" href={planPath(location.search, plan.id)}>{label} <span aria-hidden="true">↗</span></a>;
    }
    if (requestable && plan.id === 'amail-free') {
      const origin = location.hostname === 'subscribe-staging.moesegfault.dev' ? 'https://amail-staging.moesegfault.dev' : 'https://amail.moesegfault.dev';
      return <a href={origin}>{application.openAmail} <span aria-hidden="true">↗</span></a>;
    }
    return <a href={codeHref}>{t.useCode} <span aria-hidden="true">↗</span></a>;
  }
  return <section className="catalog" id="products" aria-labelledby={showHeading ? "catalog-title" : undefined} aria-label={showHeading ? undefined : t.catalog}>
    {showHeading && <div className="section-heading"><h2 id="catalog-title">{t.catalog}</h2></div>}
    {!products.length && <p className="muted">{t.noPlans}</p>}
    <div className="product-grid">{products.map(product => <article className="product-card" key={product.id}>
      <div className="product-heading"><span className="product-icon" aria-hidden="true">{productName(product.id, locale).slice(0, 1)}</span><h3>{productName(product.id, locale)}</h3></div>
      <div className="product-plans">{product.plans.map(plan => <details key={plan.id} className={"plan-option " + (requestedPlan === plan.id ? 'plan-requested' : '')} open={requestedPlan === plan.id || undefined}>
        <summary><span className="plan-name">{plan.name[locale] || plan.name.en}{requestedPlan === plan.id && <span className="requested-dot" aria-label={t.selected} />}</span><span className="plan-duration">{plan.duration_days} {t.days}</span><span className="disclosure" aria-hidden="true">⌄</span></summary>
        <div className="plan-details"><p className="muted">{plan.description[locale] || plan.description.en}</p>{action(plan)}</div>
      </details>)}</div>
    </article>)}</div>
  </section>;
}

/** Keep failed retries on the same idempotency key until code input changes.
 * An accepted return link is durable navigation, not evidence of a completed activation.
 */
export function ActivationForm({ session, locale, onActivated, onAuthenticationFailure }: { session: Session; locale: Locale; onActivated: () => Promise<void>; onAuthenticationFailure: (error: unknown) => void }) {
  const t = messages[locale];
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [success, setSuccess] = useState(false);
  const attempt = useRef<{ code: string; key: string } | undefined>(undefined);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalized = code.trim();
    if (busy || !normalized) return;
    if (!attempt.current || attempt.current.code !== normalized) attempt.current = { code: normalized, key: crypto.randomUUID() };
    setBusy(true); setError(undefined); setSuccess(false);
    try {
      await mutate('/api/activate', 'POST', session.csrfToken ?? '', { code: normalized }, attempt.current.key);
      setSuccess(true); setCode(''); attempt.current = undefined;
      await onActivated();
    } catch (failure) {
      setError(failure);
      onAuthenticationFailure(failure);
      if (failure instanceof ApiError && failure.status < 500) attempt.current = undefined;
    } finally { setBusy(false); }
  }
  return <section className="panel activation-panel" id="activate" aria-labelledby="activate-title">
    <div className="section-heading"><h2 id="activate-title">{t.activationCode}</h2></div>
    <form onSubmit={submit}>
      <label className="sr-only" htmlFor="activation-code">{t.activationCode}</label>
      <div className="code-controls"><input id="activation-code" name="activation-code" value={code} onChange={event => { setCode(event.target.value); setSuccess(false); }} placeholder={t.codePlaceholder} required maxLength={256} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy} /><button className="moe-button" disabled={busy || !code.trim()}>{busy ? t.activating : t.redeem}</button></div>
    </form>
    <Notice error={error} success={success ? t.activated : undefined} locale={locale} />
    {continuation(session) && <a className="return-link" href={continuation(session)}>{t.continue} <span aria-hidden="true">↗</span></a>}
  </section>;
}

function normalizeProfile(profile: BillingProfile): BillingProfile {
  return Object.fromEntries(Object.keys(emptyProfile).map(key => [key, profile[key as keyof BillingProfile] ?? ''])) as unknown as BillingProfile;
}

export function ProfileForm({ initial, session, locale, onAuthenticationFailure }: { initial: BillingProfile; session: Session; locale: Locale; onAuthenticationFailure: (error: unknown) => void }) {
  const t = messages[locale];
  const [draft] = useState(() => takeBillingDraft(session.user?.sub));
  const [stored, setStored] = useState(() => normalizeProfile(initial));
  const [profile, setProfile] = useState(draft ?? stored);
  const [editing, setEditing] = useState(Boolean(draft));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(undefined); setSaved(false);
    try {
      await mutate('/api/profile', 'PUT', session.csrfToken ?? '', profile);
      clearBillingDraft(); setStored(profile); setSaved(true); setEditing(false);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) keepBillingDraft(session.user?.sub, profile);
      setError(failure); onAuthenticationFailure(failure);
    } finally { setBusy(false); }
  }
  useEffect(() => { if (!editing) { const next = normalizeProfile(initial); setStored(next); setProfile(next); } }, [initial]);
  const autocomplete: Partial<Record<keyof BillingProfile, string>> = { display_name: 'name', email: 'email', country: 'country', address_line1: 'address-line1', address_line2: 'address-line2', city: 'address-level2', postal_code: 'postal-code' };
  const address = [stored.address_line1, stored.address_line2, [stored.city, stored.postal_code].filter(Boolean).join(' '), stored.country].filter(Boolean);
  return <section className="panel billing-panel" id="profile" aria-labelledby="profile-title">
    <div className="section-heading"><h2 id="profile-title">{t.profile}</h2>{!editing && <button type="button" className="text-button" onClick={() => { setProfile(stored); setEditing(true); setSaved(false); }}>{address.length || stored.display_name || stored.email ? t.edit : t.add}</button>}</div>
    {!editing ? <div className="address-summary"><address>{stored.display_name && <strong>{stored.display_name}</strong>}{address.map((line, index) => <span key={index}>{line}</span>)}{!address.length && <span className="muted">{t.noAddress}</span>}{stored.email && <span>{stored.email}</span>}{stored.tax_id && <span>{t.tax_id}: {stored.tax_id}</span>}</address></div> : <form onSubmit={submit} className="profile-form">
      <fieldset disabled={busy}><legend className="sr-only">{t.profile}</legend><div className="form-grid">
        {(Object.keys(emptyProfile) as (keyof BillingProfile)[]).map(key => <div className={"field " + (key.startsWith('address') || key === 'display_name' || key === 'email' ? 'field-wide' : '')} key={key}>
          <label htmlFor={"profile-" + key}>{t[key]}</label>
          <input id={"profile-" + key} name={key} value={profile[key] ?? ''} onChange={event => setProfile({ ...profile, [key]: key === 'country' ? event.target.value.toUpperCase() : event.target.value })} type={key === 'email' ? 'email' : 'text'} autoComplete={autocomplete[key] ?? 'off'} maxLength={key === 'country' ? 2 : key === 'email' ? 254 : 256} pattern={key === 'country' ? '[A-Z]{2}' : undefined} aria-describedby={key === 'country' ? 'country-hint' : undefined} />
          {key === 'country' && <small id="country-hint" className="muted">{t.countryHint}</small>}
        </div>)}
      </div></fieldset>
      <div className="form-footer"><button className="moe-button" disabled={busy}>{busy ? t.saving : t.save}</button><button type="button" className="text-button" disabled={busy} onClick={() => { clearBillingDraft(); setEditing(false); setError(undefined); }}>{t.cancel}</button></div>
    </form>}
    <Notice error={error} success={saved ? t.saved : draft && editing ? t.draftRestored : undefined} locale={locale} />
  </section>;
}

function SubscriptionPanel({ billing, plans, locale, session, embedded = false, applicationEnabled = false, onRefresh }: { billing?: Billing; plans: Plan[]; locale: Locale; session: Session; embedded?: boolean; applicationEnabled?: boolean; onRefresh: () => Promise<void> }) {
  const t = messages[locale];
  return <section className="panel subscriptions-panel" id="subscriptions" aria-labelledby="subscriptions-title">
    <div className="section-heading"><h2 id="subscriptions-title" className={embedded ? '' : 'sr-only'}>{t.subscriptions}</h2><button className="text-button refresh-button" onClick={() => void onRefresh()}>{t.refresh}</button></div>
    {embedded && <p className="viewer muted">{t.signedInAs}: <strong>{session?.user?.name || session?.user?.sub}</strong></p>}
    {billing && <SubscriptionList subscriptions={billing.subscriptions} plans={plans} locale={locale} embedded={embedded} applicationEnabled={applicationEnabled} />}
    {embedded && <div className="embed-actions"><a className="moe-button" href="/account" target="_top">{t.manage} <span aria-hidden="true">↗</span></a><a href="/auth/login?path=%2Faccount&prompt=select_account" target="_top">{t.reconnect}</a></div>}
  </section>;
}

export function AccountDashboard({ billing, plans, locale, session, onRefresh, onAuthenticationFailure, applicationEnabled = false, history }: { billing: Billing; plans: Plan[]; locale: Locale; session: Session; onRefresh: () => Promise<void>; onAuthenticationFailure: (error: unknown) => void; applicationEnabled?: boolean; history?: ReactNode }) {
  return <div className={`dashboard${history ? ' dashboard-with-applications' : ''}`}>
    <SubscriptionPanel billing={billing} plans={plans} locale={locale} session={session} onRefresh={onRefresh} applicationEnabled={applicationEnabled} />
    {history}
    <ActivationForm session={session} locale={locale} onActivated={onRefresh} onAuthenticationFailure={onAuthenticationFailure} />
    <ProfileForm key={billing.account.id} initial={billing.account.profile} session={session} locale={locale} onAuthenticationFailure={onAuthenticationFailure} />
  </div>;
}

/** A same-origin BFF is the sole trust boundary for this browser application. */
export default function App() {
  const query = new URLSearchParams(location.search);
  const browsing = location.pathname === '/products';
  const embedded = location.pathname === '/account' && query.get('embedded') === '1';
  const legacyActivation = location.pathname === '/' && location.hash === '#activate';
  const accountLocation = location.pathname === '/account' || legacyActivation;
  const activation = accountLocation && (query.get('view') === 'activate' || location.hash === '#activate');
  const [locale, setLocale] = useState<Locale>(() => resolveLocale(query.get('locale') ?? preference('subscribe-locale') ?? navigator.language));
  const [theme, setTheme] = useState(() => ['light', 'dark', 'auto'].includes(query.get('theme') ?? '') ? query.get('theme')! : preference('moe-theme') ?? 'auto');
  const [session, setSession] = useState<Session>();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [requestable, setRequestable] = useState<string[]>([]);
  const [registryError, setRegistryError] = useState<unknown>();
  const [billing, setBilling] = useState<Billing>();
  const [applications, setApplications] = useState<Application[]>();
  const [historyError, setHistoryError] = useState<unknown>();
  const [selectedId, setSelectedId] = useState(query.get('plan'));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>();
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>();
  const initialLoginChecked = useRef(false);
  const appliedFocus = useRef(false);
  const historyVersion = useRef(0);
  const sessionVersion = useRef(0);
  const t = messages[locale];
  const application = applicationMessages[locale];
  const applicationEnabled = requestable.length > 0;
  const applying = applicationEnabled && !browsing && !accountLocation;
  const accountView = !browsing && !applying;
  const heading = browsing ? t.catalog : applying ? application.title : t.accountTitle;
  const loginQuery = new URLSearchParams(location.search);
  if (activation) loginQuery.set('view', 'activate');
  const signIn = loginPath(loginQuery.toString(), accountLocation || embedded ? '/account' : '/');
  useEffect(() => { document.documentElement.lang = locale; document.title = `${heading} · moeSegFault`; persist('subscribe-locale', locale); }, [locale, heading]);
  useEffect(() => { document.documentElement.dataset.moeTheme = theme; persist('moe-theme', theme); }, [theme]);
  function clearPrivateState() {
    ++historyVersion.current;
    ++sessionVersion.current;
    setBilling(undefined);
    setApplications(undefined);
    setHistoryError(undefined);
  }
  function onAuthenticationFailure(error: unknown) {
    const current = { session, billing };
    const next = authenticationStateAfterFailure(error, current);
    if (next === current) return;
    clearPrivateState(); setSession(next.session);
    setLoadError(undefined); setActionError(error);
  }
  async function refreshApplications(subject = session?.user?.sub) {
    const version = ++historyVersion.current;
    setHistoryError(undefined);
    try {
      const { applications } = await request<{ applications: Application[] }>('/api/applications');
      if (version === historyVersion.current) {
        reconcileApplicationSubmissions(subject, applications);
        setApplications(applications);
      }
    } catch (error) {
      if (version !== historyVersion.current) return;
      setHistoryError(error); onAuthenticationFailure(error);
    }
  }
  function onApplicationChange(value: Application) {
    ++historyVersion.current;
    setHistoryError(undefined);
    setApplications(existing => [value, ...(existing ?? []).filter(item => item.id !== value.id)]);
  }
  async function refreshBilling() {
    const version = sessionVersion.current;
    try {
      const current = await request<Billing>('/api/billing');
      if (version === sessionVersion.current) { setBilling(current); setLoadError(undefined); }
    } catch (error) {
      if (version === sessionVersion.current) { setLoadError(error); onAuthenticationFailure(error); }
    }
  }
  async function loadRequestable(): Promise<string[]> {
    if (embedded) return [];
    setRegistryError(undefined);
    try {
      const { plan_ids } = await request<{ plan_ids: string[] }>('/api/applications/plans');
      if (!Array.isArray(plan_ids) || plan_ids.some(id => typeof id !== 'string')) throw new ApiError(502, 'invalid_application_catalog');
      return plan_ids;
    }
    catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) setRegistryError(error);
      return [];
    }
  }
  async function load() {
    const version = sessionVersion.current;
    setLoading(true); setLoadError(undefined);
    try {
      const account = request<Session>(`/api/session${location.search}`);
      const billing = account.then(next => next.authenticated && !browsing ? request<Billing>('/api/billing') : undefined)
        .then(value => ({ value }), (error: unknown) => ({ error }));
      const [next, owned, catalog, available] = await Promise.all([account, billing, request<{ plans: Plan[] }>('/api/catalog'), loadRequestable()]);
      setPlans(catalog.plans); setRequestable(available);
      if (version !== sessionVersion.current) return;
      setSession(next);
      if ('error' in owned) throw owned.error;
      setBilling(owned.value);
      if (next.authenticated && !browsing && !embedded && (available.length || accountLocation)) void refreshApplications(next.user?.sub);
    } catch (error) {
      if (version === sessionVersion.current) { setLoadError(error); onAuthenticationFailure(error); }
    }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (loading || !session || initialLoginChecked.current) return;
    initialLoginChecked.current = true;
    if (session.authenticated) resetAutomaticLogin();
    else if (!browsing && !loadError && (accountView || query.get('app') === 'agents' && query.has('return_to')) && claimAutomaticLogin(location.search, embedded)) location.assign(signIn);
  }, [loading, session, loadError, embedded, browsing, accountView, signIn]);
  useEffect(() => {
    if (legacyActivation && applicationEnabled) history.replaceState(null, '', activationPath(location.search));
    if (activation && !embedded && billing && !loading && !appliedFocus.current) {
      document.getElementById('activate')?.scrollIntoView();
      document.getElementById('activation-code')?.focus({ preventScroll: true });
      appliedFocus.current = true;
    }
  }, [legacyActivation, applicationEnabled, activation, embedded, billing, loading]);
  useEffect(() => {
    if (!loading && applying && selectedId && location.hash === '#apply') {
      document.getElementById('apply')?.scrollIntoView();
      document.getElementById('apply-title')?.focus({ preventScroll: true });
    }
  }, [loading, applying, selectedId]);
  useEffect(() => {
    if (!loading && accountLocation && location.hash === '#applications') document.getElementById('applications')?.scrollIntoView();
  }, [loading, accountLocation]);
  async function logout() {
    setLogoutBusy(true); setActionError(undefined);
    try { await mutate('/auth/logout', 'POST', session?.csrfToken ?? ''); suppressAutomaticLogin(); clearPrivateState(); setSession({ authenticated: false }); }
    catch (error) { setActionError(error); onAuthenticationFailure(error); }
    finally { setLogoutBusy(false); }
  }
  function selectPlan(plan: Plan) {
    history.replaceState(null, '', planPath(location.search, plan.id));
    setSelectedId(plan.id);
    document.getElementById('apply')?.scrollIntoView();
    document.getElementById('apply-title')?.focus({ preventScroll: true });
  }
  const eligible = new Set(requestable);
  const selected = applying && eligible.has(selectedId ?? '') ? plans.find(plan => plan.id === selectedId && plan.active) : undefined;
  const selectedApplication = selected && (applications?.find(item => item.product_id === selected.product_id && item.status === 'pending') ?? applications?.find(item => item.plan_id === selected.id));
  const signupHint = query.get('app') === 'agents' ? 'agents' : plans.find(item => item.id === selectedId)?.product_id;
  const viewerName = session?.authenticated ? session.user?.name || billing?.account.profile.display_name : undefined;
  const serviceError = loadError ?? registryError;
  const feedback = <><AuthRecovery search={location.search} locale={locale} authenticated={session?.authenticated ?? false} embedded={embedded} signIn={signIn} /><Notice error={actionError} locale={locale} />{loading && <div className="panel loading" role="status"><span className="loading-dot" aria-hidden="true" />{t.loading}</div>}{!loading && serviceError && <div className="panel"><Notice error={serviceError} locale={locale} /><button className="moe-button" onClick={() => void load()}>{t.retry}</button></div>}</>;
  const login = !loading && session && !session.authenticated && <section className="panel login-panel"><span className="login-emblem" aria-hidden="true">◇</span><h2>{t.loginTitle}</h2><a className="moe-button" href={signIn} target={embedded ? '_top' : undefined}>{t.signIn} <span aria-hidden="true">↗</span></a></section>;
  if (embedded) return <main className="embed-shell"><h1 className="sr-only">{t.accountTitle}</h1>{feedback}{login}{!loading && session?.authenticated && <SubscriptionPanel billing={billing} plans={plans} locale={locale} session={session} embedded onRefresh={refreshBilling} />}</main>;
  const showHistory = applicationEnabled || Boolean(applications?.length);
  async function refreshAccount() {
    const version = sessionVersion.current;
    if (showHistory) await refreshApplications();
    if (version === sessionVersion.current) await refreshBilling();
  }
  const applicationHistory = showHistory && session?.authenticated ? <ApplicationHistory applications={applications} plans={plans} locale={locale} session={session} search={location.search} error={historyError} onRefresh={() => void refreshAccount()} onChange={onApplicationChange} onAuthError={onAuthenticationFailure} /> : undefined;
  const returnTo = session && continuation(session);
  return <div className="app-shell">
    <a className="skip-link" href="#main">{heading}</a>
    <header className="site-header"><a className="brand" href={portalPath('/', location.search)} aria-label="moeSegFault Subscribe"><span className="brand-mark" aria-hidden="true"><img src="/style/v0.1.2/icons/brand.svg" alt="" /></span><span>moeSegFault<span className="brand-product">Subscribe</span></span></a>
      <div className="header-controls"><label className="sr-only" htmlFor="language">{t.language}</label><select id="language" value={locale} onChange={event => setLocale(event.target.value as Locale)}><option value="zh-CN">简体中文</option><option value="ja">日本語</option><option value="en">English</option></select><label className="sr-only" htmlFor="theme">{t.theme}</label><select id="theme" value={theme} onChange={event => setTheme(event.target.value)}><option value="auto">◐ {t.auto}</option><option value="light">☀ {t.light}</option><option value="dark">☾ {t.dark}</option></select>{session?.authenticated && <button className="text-button" disabled={logoutBusy} onClick={() => void logout()}>{t.signOut}</button>}</div>
    </header>
    <main id="main"><div className="page-heading"><div><h1>{heading}</h1>{applying ? <p className="account-name">{application.intro}</p> : !browsing && viewerName && <p className="account-name">{viewerName}</p>}</div>{applicationEnabled ? <ApplicationNavigation search={location.search} locale={locale} mode={browsing ? 'products' : accountView ? 'account' : 'apply'} /> : <a className="browse-link" href={portalPath(browsing ? '/' : '/products', location.search)}>{browsing ? t.accountTitle : t.browseProducts} <span aria-hidden="true">{browsing ? "←" : "↗"}</span></a>}</div>
      {feedback}
      {!loading && (browsing || applying) && <>
        {selected && <ApplicationReview key={`${session?.user?.sub ?? 'guest'}:${selected.id}`} plan={selected} session={session} subscription={activeProductSubscription(billing?.subscriptions ?? [], selected)} application={selectedApplication} pendingPlan={plans.find(plan => plan.id === selectedApplication?.plan_id)} locale={locale} search={location.search} onChange={onApplicationChange} onAuthError={onAuthenticationFailure} />}
        {applying && returnTo && !selected && <a className="return-link portal-return" href={returnTo}>{t.continue} <span aria-hidden="true">↗</span></a>}
        <ProductCatalog plans={plans} locale={locale} authenticated={session?.authenticated ?? false} requestedPlan={selectedId} requestedProduct={applicationEnabled ? signupHint : undefined} showHeading={applying} requestable={applicationEnabled ? eligible : undefined} onSelect={applying ? selectPlan : undefined} />
      </>}
      {!loading && accountView && <>{login}{session?.authenticated && billing && <AccountDashboard billing={billing} plans={plans} locale={locale} session={session} applicationEnabled={applicationEnabled} history={applicationHistory} onRefresh={refreshAccount} onAuthenticationFailure={onAuthenticationFailure} />}</>}
    </main>
    <footer className="site-footer"><span>© {new Date().getFullYear()} moeSegFault</span><a href="mailto:subscribe@moesegfault.dev">{t.support} <span aria-hidden="true">↗</span></a></footer>
  </div>;
}
