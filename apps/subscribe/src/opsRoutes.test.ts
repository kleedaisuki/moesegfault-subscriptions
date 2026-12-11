import { describe, expect, it } from 'vitest';
import { opsLoginPath, opsRoute } from './opsRoutes';

describe('operator login continuation', () => {
  const application = '/applications/abcdefghijklmnopqrstuvwx_ABC-123';

  it('resumes the exact review path or the review queue', () => {
    expect(opsRoute(application)).toBe('abcdefghijklmnopqrstuvwx_ABC-123');
    expect(opsRoute('/ops')).toBeNull();
    expect(new URL(opsLoginPath(application), 'https://ops.example.test').searchParams.get('path')).toBe(application);
  });

  it('falls back to the queue for extra path segments, foreign URLs and malformed IDs', () => {
    for (const path of [application + '/approve', application + '?next=/', '/applications/short', '//ops.example.test/ops']) {
      expect(opsRoute(path)).toBeUndefined();
      expect(opsLoginPath(path)).toBe('/auth/login?path=%2Fops');
    }
  });
});
