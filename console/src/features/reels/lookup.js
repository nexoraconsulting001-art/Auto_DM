/**
 * Whether the Reels page asks Instagram for the business's posts (HOME-FREE-PLAN-2026-12-14). A business with no Instagram
 * connected, or one whose connection Instagram stopped accepting, has no posts to list: the server refuses the call (409), and
 * the page used to show that refusal as a failure. Now the page says how to connect instead and never makes the call. Pure.
 *
 * `connection` is instagram.connection's answer: undefined while it loads, null when it couldn't be read (then the posts are
 * asked for and their answer speaks), else { status, ... }.
 *   'wait'       still finding out
 *   'connect'    nothing connected yet
 *   'reconnect'  Instagram stopped accepting the connection
 *   'load'       ask for the posts
 */
const LOST = new Set(['reconnect_needed', 'deauthorized']);

export function postsLookup(connection) {
  if (connection === undefined) return 'wait';
  if (connection === null) return 'load';
  if (connection.status === 'not_connected') return 'connect';
  if (LOST.has(connection.status)) return 'reconnect';
  return 'load';
}
