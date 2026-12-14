import { Navigate, useParams } from 'react-router-dom';

/**
 * The Phase 0 product addresses open the catalog's full product form (MENU-CLEANUP-2026-12-14): one Products, on every plan.
 * Both write the same product through api.products, so an old link or bookmark lands on the same product, with nothing lost.
 */
export default function ToCatalog({ to = '/catalog' }) {
  const { id } = useParams();
  return <Navigate to={id === undefined ? to : `/catalog/${encodeURIComponent(id)}`} replace />;
}
