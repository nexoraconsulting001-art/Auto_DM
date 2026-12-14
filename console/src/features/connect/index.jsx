import { lazy } from 'react';
import { staffWith } from '@contracts/access.js';

const ConnectPage = lazy(() => import('./ConnectPage.jsx'));

export default {
  name: 'connect',
  access: staffWith('automations'),
  routes: [{ path: 'connect', element: <ConnectPage /> }],
};
