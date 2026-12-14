import { lazy } from 'react';
import { OWNER_ONLY } from '@contracts/access.js';

const AuditLogPage = lazy(() => import('./AuditLogPage.jsx'));

export default {
  name: 'audit-log',
  access: OWNER_ONLY,
  routes: [{ path: 'audit-log', element: <AuditLogPage /> }],
};
