import { WorkerEntrypoint } from 'cloudflare:workers';
import billing from './build/worker/shim.mjs';

export default billing;

export class SubscriptionDecisions extends WorkerEntrypoint {
  fetch(request) {
    const env = Object.create(this.env);
    Object.defineProperty(env, '__SUBSCRIPTION_DECISIONS_CALLBACK', { value: '1' });
    return new billing(this.ctx, env).fetch(request);
  }
}
