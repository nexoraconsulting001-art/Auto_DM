import { lazy } from 'react';
import { MANAGERS } from '@contracts/access.js';

const BrandKitPage = lazy(() => import('./BrandKitPage.jsx'));

export default {
  name: 'brand-kit',
  access: MANAGERS,
  routes: [{ path: 'brand-kit', element: <BrandKitPage /> }],
};
