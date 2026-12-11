import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import AmailAuthorization from './AmailAuthorization';
import { opsRoute } from './opsRoutes';

/** Render without StrictMode's duplicate development requests to keep local usage lean. */
const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
const OpsApp = lazy(() => import('./OpsApp'));
const path = location.pathname;
createRoot(root).render(opsRoute(path) !== undefined
  ? <Suspense><OpsApp /></Suspense>
  : path.startsWith('/amail/authorize/') ? <AmailAuthorization /> : <App />);
