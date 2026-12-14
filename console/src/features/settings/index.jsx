import { lazy } from 'react';
import { Settings } from 'lucide-react';
import { SIGNED_IN } from '@contracts/access.js';

const SettingsPage = lazy(() => import('./SettingsPage.jsx'));

/**
 * The menu's one Settings (MENU-CLEANUP-2026-12-14): links to the settings pages this person may open, then the store's own
 * settings, which only the owner and managers see and change (the page asks settings.get, MANAGERS, only for them).
 */
export default {
  name: 'settings',
  access: SIGNED_IN,
  nav: { to: '/settings', label: 'Settings', icon: Settings, order: 70 },
  routes: [{ path: 'settings', element: <SettingsPage /> }],
};
