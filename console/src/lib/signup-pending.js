/**
 * A person whose sign-up is held (auth-2, PRD 5.20) may use only sign-in and sign-up: the API refuses every business
 * route with 403 `signup.pending`. The console never shows that as an error card: it opens the sign-up screen with a
 * full page load, so the server decides between the sign-up screen and the waiting page (signup/held-page.js).
 * Returns the address to open, or null when the error is something else or the person is already there.
 */
const SIGNUP = '/admin/signup';
const HELD_PAGES = new Set([SIGNUP, '/admin/waiting']);

export function signupPendingTarget(error, pathname) {
  if (error?.reason !== 'signup.pending') return null;
  const here = String(pathname ?? '').replace(/\/+$/, '') || '/';
  return HELD_PAGES.has(here) ? null : SIGNUP;
}
