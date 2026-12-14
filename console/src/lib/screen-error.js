/**
 * Why a screen could not show (HOME-FREE-PLAN-2026-12-14). Only a page whose code did not download (offline, or a new deploy
 * replaced the files) is a connection problem a reload fixes; anything else is the screen's own fault, and telling the seller to
 * check their connection then sends them the wrong way. Pure, so tests read it without a browser.
 */
const NOT_DOWNLOADED = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk [\w-]+ failed|Unable to preload CSS/i;

export function isChunkLoadError(error) {
  if (!error) return false;
  return error.name === 'ChunkLoadError' || NOT_DOWNLOADED.test(String(error.message ?? ''));
}
