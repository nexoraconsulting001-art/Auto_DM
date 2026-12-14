/** Pure: the Instagram beta step's words and checks (BETA-STEP). The owner app keeps the same words in its strings. */

export const BETA_COPY = Object.freeze({
  intro: 'Bhava is in beta. Join the beta and we’ll add your Instagram account as a tester, usually within a day.',
  consent: 'Send me early access and offers from Bhava',
  /** Meta's tester invite is accepted in Instagram's own settings. */
  accept: 'In Instagram, open Settings, then Apps and websites, then Tester invites, and accept Bhava.',
  explore: 'Meanwhile, you can add your products and look around. Nothing here needs Instagram yet.',
});

/** The steps after joining, by the request's status. */
export function betaSteps(request) {
  const added = request?.status === 'tester_added';
  return [
    { done: true, text: `We have your request for @${request?.igUsername ?? ''}.` },
    { done: added, text: added ? 'We added your account as a tester. Meta has sent you a tester invite.' : 'We add your account as a tester, usually within a day. Meta then sends you a tester invite.' },
    { done: false, text: BETA_COPY.accept },
    { done: false, text: 'Come back here and tap Connect Instagram.' },
  ];
}

/**
 * Whether to show the beta step: the setting is on and no Instagram account was ever connected. An account that needs
 * reconnecting was connected before, so Meta already lets it in: it reconnects as usual. A server that can't say means no.
 */
export const showBeta = (beta, connection) => Boolean(beta?.on) && connection?.status === 'not_connected';

/** The checks the form makes before it sends. The server checks again. */
export function checkBeta({ igUsername, phone }) {
  const found = {};
  const name = String(igUsername ?? '').trim().replace(/^@/, '');
  if (!name) found.igUsername = 'Enter your Instagram username.';
  else if (!/^[A-Za-z0-9._]{1,30}$/.test(name)) found.igUsername = 'Use your Instagram username: letters, numbers, dots and underscores, up to 30.';
  const digits = String(phone ?? '').replace(/[\s().+-]/g, '');
  if (digits && !/^\d{8,15}$/.test(digits)) found.phone = 'Enter a mobile number, with the country code if it is not Indian.';
  return found;
}
