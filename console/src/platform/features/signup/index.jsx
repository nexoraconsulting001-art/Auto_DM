import { UserPlus } from 'lucide-react';
import { screen } from '../../lazy.js';

const load = () => import('./pages.jsx');
const SignupPage = screen(load, 'SignupPage');
// The Instagram beta (BETA-STEP): the setting and the requests to add as Meta app testers, opened from the Sign-up screen.
const BetaRequestsPage = screen(() => import('./beta.jsx'), 'BetaRequestsPage');

export default {
  name: 'signup',
  roles: ['super_admin', 'support'],
  nav: { to: '/signup', label: 'Sign-up', icon: UserPlus, order: 90 },
  routes: [
    { path: 'signup', element: <SignupPage /> },
    { path: 'signup/beta', element: <BetaRequestsPage /> },
  ],
};
