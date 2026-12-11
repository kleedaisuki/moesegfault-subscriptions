const applicationPath = /^\/applications\/([A-Za-z0-9_-]{32})$/;

export function opsRoute(path: string): string | null | undefined {
  if (path === '/ops') return null;
  return applicationPath.exec(path)?.[1];
}

export function opsLoginPath(path: string): string {
  return `/auth/login?path=${encodeURIComponent(opsRoute(path) !== undefined ? path : '/ops')}`;
}
