/**
 * Parts of the product switched off for every business, whatever the plan (owner console cleanup, 2026-12-14). One switch per
 * part, so each can come back by turning its switch to true here. Plain data with no imports, so the console (its menu and its
 * pages, through @contracts/switches.js) and the server (the buyer pages) read the same switches.
 *
 *   whatsapp         the WhatsApp page in the console, and the "Order on WhatsApp" button: its fields in the console and the
 *                    button on the buyer pages
 *   aiReplies        FAQ and AI replies
 *   myApp            My app (the owner's own app, tiers 4 and 5)
 *   devices          Devices, under Settings
 *   doneByBhavaTeam  Done by Bhava team
 */
export const SWITCHES = Object.freeze({
  whatsapp: false,
  aiReplies: false,
  myApp: false,
  devices: false,
  doneByBhavaTeam: false,
});

export const SWITCH_NAMES = Object.freeze(Object.keys(SWITCHES));

/**
 * Is this part switched on? `switches` changes some of SWITCHES for one caller (the server's config.switches, which only tests
 * set); what it leaves out stays as SWITCHES has it. An unknown name is off.
 */
export function switchedOn(name, switches = null) {
  const set = { ...SWITCHES, ...(switches ?? {}) };
  return Object.hasOwn(SWITCHES, name) && set[name] === true;
}

/**
 * Every switch, on or off, as switchedOn() reads it with `switches`: what billing.features tells the console, so the console's
 * menu, its page guard and its WhatsApp fields follow the server's config.switches as the buyer pages do (CI-FIX-PIECE-C-2026-12-14).
 * Unknown names are left out.
 */
export function switchSet(switches = null) {
  return Object.fromEntries(SWITCH_NAMES.map((name) => [name, switchedOn(name, switches)]));
}
