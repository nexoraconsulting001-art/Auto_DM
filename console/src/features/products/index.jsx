import { lazy } from 'react';
import { staffWith } from '@contracts/access.js';

// The menu's Products is the catalog's (features/catalog). These addresses stay, and open the same product there.
const ToCatalog = lazy(() => import('./ToCatalog.jsx'));

export default {
  name: 'products',
  access: staffWith('catalog'),
  routes: [
    { path: 'products', element: <ToCatalog /> },
    { path: 'products/new', element: <ToCatalog to="/catalog/new" /> },
    { path: 'products/:id', element: <ToCatalog /> },
  ],
};
