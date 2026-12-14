import path from 'node:path';

/** Where a held sign-up place is shown that it is waiting (B-AUTH-4). On the sign-in host only. */
export const WAITING_PATH = '/admin/waiting';
const SIGNUP_PATH = '/admin/signup';
const HEADERS = Object.freeze({ 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });

const waitingHtml = () => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Waiting for approval</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.25rem;line-height:1.5;color:#1f2933}h1{font-size:1.5rem}</style>
</head><body><main>
<h1>Your sign-up is waiting for approval</h1>
<p>Sign-up isn’t open right now, so your business hasn’t been made yet. Nothing is lost: once it opens, sign in again with the same number and you can finish setting up.</p>
</main></body></html>`;

/**
 * The sign-in host's root and console pages for a signed-in person (SIGNUP-ENTRY and SIGNUP-SAME-PERSON, 2026-12-14). Its
 * root has no page of its own: a visitor goes to sign-in and on to sign-up, a signed-in person to the console. On every
 * console page load the server, not `next`, decides: a person whose sign-up isn't finished (the empty first business sign-up
 * adopts, or a sign-up of theirs that made the business and hasn't finished) goes to the sign-up screen, which records the
 * run; a seller whose business is set up (a finished sign-up, or a real business) goes to their console, and the sign-up
 * screen sends them there instead of starting a second business by accident. An invite link (`invite`) or a run to resume
 * (`run`) still opens the sign-up screen. A held place is heldPages' (below). The console's files and the API pass.
 * `unfinished(req)` is signup/api.js signupUnfinished for the session's person and business.
 */
export function signInHostEntry({ held, unfinished }) {
  return async (req, res, next) => {
    try {
      if (!['GET', 'HEAD'].includes(req.method)) return next();
      if (req.path === '/') return res.redirect(303, req.user ? '/admin' : `/signin?next=${encodeURIComponent(SIGNUP_PATH)}`);
      const consolePage = req.path === '/admin' || (req.path.startsWith('/admin/') && !path.extname(req.path));
      if (!consolePage || !req.user || held()) return next();
      if (req.path === SIGNUP_PATH && (req.query.invite || req.query.run)) return next();
      const notFinished = await unfinished(req);
      if (req.path === SIGNUP_PATH) return notFinished ? next() : res.redirect(303, '/admin');
      return notFinished ? res.redirect(303, SIGNUP_PATH) : next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * A session in a held sign-up place (auth-2, PRD 5.20) never gets the console shell for a business page (user decision
 * 2026-11-26, B-AUTH-4). While sign-up is closed every page answers with a redirect to the "waiting for approval" page,
 * which holds no data; while it is open (public or by invite) every page goes to the console's sign-up screen, the one
 * page such a session may use, to finish. The console's own files (scripts, styles, icons) and the API are left to
 * the routes after this; the API refuses every business route with 403 signup.pending.
 * `held()` says whether this request's session is in a held place; `mode()` reads signup_settings.mode.
 */
export function heldPages({ held, mode }) {
  return async (req, res, next) => {
    try {
      if (!held() || !['GET', 'HEAD'].includes(req.method) || req.path.startsWith('/api/') || path.extname(req.path)) return next();
      const open = (await mode()) !== 'closed';
      if (open) return req.path === SIGNUP_PATH ? next() : res.redirect(303, SIGNUP_PATH);
      if (req.path !== WAITING_PATH) return res.redirect(303, WAITING_PATH);
      return res.status(200).set(HEADERS).type('html').send(waitingHtml());
    } catch (err) {
      return next(err);
    }
  };
}
