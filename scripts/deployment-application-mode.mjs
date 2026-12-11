/** Keep release overrides and the matching smoke checks on the same realm policy. */
export function applicationModeFor(target, env = process.env) {
  const key = target === 'production' ? 'PRODUCTION_APPLICATION_MODE' : 'STAGING_APPLICATION_MODE';
  const mode = env[key] ?? 'enabled';
  if (!['enabled', 'paused'].includes(mode)) throw new Error(`${key} must be enabled or paused.`);
  return mode;
}
