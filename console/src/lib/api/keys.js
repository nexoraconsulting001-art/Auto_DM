/**
 * Query keys that more than one screen reads, named once so one key always means one endpoint (HOME-FREE-PLAN-2026-12-14: Home
 * and Settings cached settings.setup under ['setup'], the key the Setup checklist used for setup.get, so the page opened second
 * read the other's answer and failed to render). test/final/console/home-free-plan.test.js checks no literal key names two.
 */
/** settings.setup: { testMode, instagram, checklist } for Home's setup card and Settings' connection panel. */
export const SETTINGS_SETUP_KEY = Object.freeze(['settings', 'setup']);
/** setup.get: the Setup checklist page ({ steps, done, checkoutOpen, kyc }). The menu's own read is ['setup', 'menu']. */
export const SETUP_KEY = Object.freeze(['setup']);
