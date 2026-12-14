import { Component, Suspense } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { Link, Outlet, RouterProvider, createBrowserRouter, useLocation } from 'react-router-dom';
import { OWNER_ONLY, SELLER_ROLES, isAllowed } from '@contracts/access.js';
import { Button, EmptyState, Spinner } from './design/index.jsx';
import { FeedbackProvider } from './components/feedback.jsx';
import { FreshProvider } from './features/account/fresh.jsx';
import { PLAN_REFUSAL_TITLE, UPGRADE_PATH } from './features/billing/contract.js';
import { features } from './features/index.js';
import { queryClient } from './lib/api/index.js';
import { isChunkLoadError } from './lib/screen-error.js';
import { switchesOf, usePlanFeatures } from './lib/usePlan.js';
import { SessionProvider, useSession } from './lib/session.jsx';
import { AppShell } from './shell/AppShell.jsx';
import { LoginPage } from './shell/LoginPage.jsx';
import { pageGate } from './shell/menu.js';

/**
 * A screen that can't render, or a page that won't download after a new deploy, costs that screen and not the whole console.
 * Only a page that didn't download is a connection problem (HOME-FREE-PLAN-2026-12-14: a screen that threw while rendering said
 * "check your connection", which sent the seller and us the wrong way).
 */
class ScreenBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error: error ?? new Error('screen.render_failed') };
  }

  render() {
    if (!this.state.error) return this.props.children;
    const reload = <Button onClick={() => window.location.reload()}>Reload</Button>;
    if (isChunkLoadError(this.state.error)) {
      return <EmptyState title="This page didn’t load" action={reload}>Check your connection and reload the page.</EmptyState>;
    }
    return <EmptyState title="Something went wrong on this page" action={reload}>Reload the page. If it happens again, use the menu to carry on and tell us.</EmptyState>;
  }
}

/** Moving to another page starts a fresh boundary, so one broken screen doesn't follow the seller around. */
function Screen() {
  const { pathname } = useLocation();
  return (
    <ScreenBoundary key={pathname}>
      <Suspense fallback={<Spinner label="Opening this page" />}>
        <Outlet />
      </Suspense>
    </ScreenBoundary>
  );
}

function CenteredPage({ children }) {
  return <div className="shell-centered">{children}</div>;
}

/** The session decides what shows: sign-in, a refusal, or the app. The address stays put, so a deep link survives signing in. */
function SignedIn() {
  const { status, session, retry, signOut } = useSession();
  if (status === 'loading') return <CenteredPage><Spinner label="Opening your console" /></CenteredPage>;
  if (status === 'error') {
    return (
      <CenteredPage>
        <EmptyState title="We couldn’t open your console" action={<Button onClick={retry}>Try again</Button>}>
          Check your connection and try again.
        </EmptyState>
      </CenteredPage>
    );
  }
  if (!session) return <LoginPage />;
  if (!SELLER_ROLES.includes(session.user.role)) {
    return (
      <CenteredPage>
        <EmptyState title="This account can’t open the console" action={<Button variant="soft" onClick={signOut}>Sign out</Button>}>
          It’s for the people who run this business. Ask the owner to add you.
        </EmptyState>
      </CenteredPage>
    );
  }
  return <FreshProvider><AppShell><Screen /></AppShell></FreshProvider>;
}

function Allowed({ access, children }) {
  const { session } = useSession();
  if (isAllowed(session.user, access)) return children;
  return <EmptyState title="You don’t have access to this">Ask the owner of this business if you need it.</EmptyState>;
}

/**
 * A page the menu leaves out, opened by its address (MENU-CLEANUP-2026-12-14): a page of a part switched off for every
 * business says it is not available yet, and a page the plan doesn't include says so and links to Plan and billing. Never the
 * page itself, so it can't fail with errors from an API that refuses it. shell/menu.js pageGate() decides.
 */
function PlanGate({ feature, children }) {
  const { session } = useSession();
  const planFeatures = usePlanFeatures();
  const gate = pageGate(feature, { planFeatures, switches: switchesOf(planFeatures) });
  if (gate === 'open') return children;
  if (gate === 'loading') return <Spinner label="Opening this page" />;
  if (gate === 'unavailable') {
    return <EmptyState title="This isn’t available yet">We’re still getting it ready. Use the menu to carry on.</EmptyState>;
  }
  const owner = isAllowed(session.user, OWNER_ONLY);
  return (
    <EmptyState title={PLAN_REFUSAL_TITLE} action={owner ? <Button as={Link} to={UPGRADE_PATH}>See plans</Button> : undefined}>
      {owner ? 'Upgrade your plan to use this. Everything you already have stays as it is.' : 'Ask the owner of this business to upgrade the plan if you need it.'}
    </EmptyState>
  );
}

function NotFound() {
  return <EmptyState title="We couldn’t find that page">It may have moved. Use the menu to carry on.</EmptyState>;
}

const featureRoutes = features.flatMap((feature) =>
  feature.routes.map((route) => ({ ...route, element: <Allowed access={feature.access}><PlanGate feature={feature.name}>{route.element}</PlanGate></Allowed> })));

const router = createBrowserRouter(
  [{ path: '/', element: <SignedIn />, children: [...featureRoutes, { path: '*', element: <NotFound /> }] }],
  { basename: import.meta.env.BASE_URL.replace(/\/$/, '') },
);

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <FeedbackProvider>
          <RouterProvider router={router} />
        </FeedbackProvider>
      </SessionProvider>
    </QueryClientProvider>
  );
}
