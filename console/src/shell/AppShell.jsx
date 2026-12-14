import { useCallback, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { NavLink, useLocation } from 'react-router-dom';
import { ChevronDown, Circle, LogOut, Menu } from 'lucide-react';
import { MANAGERS, isAllowed, staffWith } from '@contracts/access.js';
import { SWITCHES } from '@contracts/switches.js';
import { Avatar, Sheet } from '../design/index.jsx';
import { features } from '../features/index.js';
import { progress } from '../features/setup/model.js';
import { api } from '../lib/api/index.js';
import { useSession } from '../lib/session.jsx';
import { planName } from '../lib/plan.js';
import { usePlanFeatures } from '../lib/usePlan.js';
import { buildMenu, entryOf } from './menu.js';
import { OperatorBanner } from './OperatorBanner.jsx';

const asset = (name) => `${import.meta.env.BASE_URL}${name}`;
const MAX_TABS = 4;
const byName = new Map(features.map((feature) => [feature.name, feature]));

/** The seller's logo appears only here, as the workspace identity. Everything else in the console is Bhava's. */
function Workspace({ business, plan = true }) {
  return (
    <div className="workspace">
      <Avatar name={business.name} src={business.logoUrl} />
      <span className="workspace-text">
        <span className="workspace-name">{business.name}</span>
        {plan && planName(business.plan) && <span className="workspace-plan">{planName(business.plan)}</span>}
      </span>
    </div>
  );
}

function SideLink({ item }) {
  const { to, label, end, Icon, count } = item;
  return (
    <li>
      <NavLink className="sidenav-link" to={to} end={end}>
        <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
        {label}
        {count > 0 && <span className="nav-count">{count}</span>}
      </NavLink>
    </li>
  );
}

/**
 * The menu in its groups (shell/menu.js). One group is open at a time, the one holding the page on screen unless the seller
 * opens another, so the whole menu fits a laptop screen (about 768px tall) without scrolling.
 */
function SideNav({ menu, business, onSignOut }) {
  const { pathname } = useLocation();
  const current = entryOf(pathname, menu)?.group ?? null;
  const [picked, setPicked] = useState(null);
  const open = picked ?? current;
  return (
    <nav className="sidenav sidenav-seller" aria-label="Main">
      <img className="sidenav-logo" src={asset('logo-white.svg')} alt="Bhava" width="104" height="26" />
      <Workspace business={business} />
      <ul className="sidenav-list">
        {menu.map(({ group, items }, index) => (group ? (
          <li key={group} className="sidenav-group">
            <button type="button" className="sidenav-heading" aria-expanded={open === group} onClick={() => setPicked(open === group ? '' : group)}>
              {group}
              <ChevronDown size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            {open === group && <ul className="sidenav-sublist">{items.map((item) => <SideLink key={item.to} item={item} />)}</ul>}
          </li>
        ) : items.map((item) => <SideLink key={`${index}-${item.to}`} item={item} />)))}
      </ul>
      <button type="button" className="sidenav-link sidenav-signout" onClick={onSignOut}>
        <LogOut size={18} strokeWidth={1.7} aria-hidden="true" />
        Sign out
      </button>
    </nav>
  );
}

function TabBar({ menu, onSignOut }) {
  const more = useRef(null);
  const all = menu.flatMap(({ items }) => items);
  const tabs = all.filter((item) => item.primary).slice(0, MAX_TABS);
  const closeMore = () => more.current?.close();

  return (
    <>
      <nav className="tabbar" aria-label="Main">
        {tabs.map(({ to, label, end, Icon, count }) => (
          <NavLink key={to} className="tabbar-link" to={to} end={end} aria-label={count > 0 ? `${label}, ${count} waiting` : label}>
            <Icon size={21} strokeWidth={1.7} aria-hidden="true" />
            <span className="tabbar-label">{label}</span>
            {count > 0 && <span className="tabbar-dot" aria-hidden="true" />}
          </NavLink>
        ))}
        <button type="button" className="tabbar-link" aria-label="More" onClick={() => more.current?.showModal()}>
          <Menu size={21} strokeWidth={1.7} aria-hidden="true" />
        </button>
      </nav>
      <Sheet ref={more} title="More">
        <ul className="sheet-list">
          {menu.map(({ group, items }, index) => {
            const rest = items.filter((item) => !tabs.includes(item));
            if (!rest.length) return null;
            return [
              group && <li key={`h-${group}`} className="sheet-heading">{group}</li>,
              ...rest.map(({ to, label, end, Icon }) => (
                <li key={`${index}-${to}`}>
                  <NavLink className="sheet-link" to={to} end={end} onClick={closeMore}>
                    <Icon size={20} strokeWidth={1.7} aria-hidden="true" />
                    {label}
                  </NavLink>
                </li>
              )),
            ];
          })}
          <li>
            <button type="button" className="sheet-link" onClick={() => { closeMore(); onSignOut(); }}>
              <LogOut size={20} strokeWidth={1.7} aria-hidden="true" />
              Sign out
            </button>
          </li>
        </ul>
      </Sheet>
    </>
  );
}

/** Is every required step of the setup checklist done? Unknown (loading, failed, not a manager) counts as not done. */
function useSetupDone(user) {
  const manager = isAllowed(user, MANAGERS);
  const setup = useQuery({ queryKey: ['setup', 'menu'], queryFn: () => api.setup.get(), enabled: manager, retry: false, staleTime: 60_000 });
  if (!setup.data) return false;
  return progress(setup.data).next === null;
}

export function AppShell({ children }) {
  const { session, signOut } = useSession();
  // A session Bhava's team opened (PRD 5.10, 5.17) ends by signing out here and going back to the Platform Console.
  const endOperatorSession = useCallback(async () => {
    const back = session.operator?.consoleUrl;
    await signOut();
    if (back) window.location.assign(back);
  }, [session.operator?.consoleUrl, signOut]);
  // The menu's counts come from the dashboard numbers. Without them, or without access to them, there are simply no counts.
  const stats = useQuery({ queryKey: ['stats'], queryFn: api.stats.dashboard, enabled: isAllowed(session.user, staffWith('analytics')) });
  // What shows is decided by shell/menu.js: the plan (billing.features), the switches, this person's access and the setup checklist.
  const planFeatures = usePlanFeatures();
  const setupDone = useSetupDone(session.user);
  const allowed = (name) => Boolean(byName.get(name)?.nav) && isAllowed(session.user, byName.get(name).access);
  const menu = buildMenu({ planFeatures, switches: SWITCHES, allowed, setupDone }).map(({ group, items }) => ({
    group,
    items: items.map(({ feature, label, to }) => {
      const { nav } = byName.get(feature);
      return { to, end: to === '/', label, Icon: nav.icon ?? Circle, primary: nav.primary, count: stats.data && nav.count ? nav.count(stats.data) : 0 };
    }),
  }));

  return (
    <div className="shell">
      <SideNav menu={menu} business={session.business} onSignOut={signOut} />
      <div className="shell-body">
        {/* The impersonation and managed-service banner: one slot, read from the session, so no feature has to add its own. */}
        <OperatorBanner operator={session.operator ?? null} business={session.business} onEnd={endOperatorSession} />
        <header className="shell-top">
          <Workspace business={session.business} plan={false} />
          <img className="shell-mark" src={asset('favicon.svg')} alt="Bhava" width="32" height="32" />
        </header>
        <main className="shell-content">{children}</main>
      </div>
      <TabBar menu={menu} onSignOut={signOut} />
    </div>
  );
}
