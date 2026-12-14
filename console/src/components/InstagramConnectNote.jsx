import { Link } from 'react-router-dom';
import { Banner } from '../design/index.jsx';

/**
 * What a screen that lists the account's posts says when there are none to ask for (lookup 'connect' or 'reconnect', from
 * lib/useInstagramLookup.js): a calm note with the way to the Instagram connection page, never an error. `what` finishes the
 * sentence, e.g. "to pick a post for this page". Renders nothing for any other lookup.
 */
export function InstagramConnectNote({ lookup, what = 'to see your posts here' }) {
  if (lookup !== 'connect' && lookup !== 'reconnect') return null;
  return (
    <Banner tone="warn">
      {lookup === 'connect' ? `Connect your Instagram account ${what}.` : 'Instagram stopped accepting your connection, so we can’t show your posts.'}
      {' '}<Link to="/connect">{lookup === 'connect' ? 'Connect Instagram' : 'Reconnect Instagram'}</Link>
    </Banner>
  );
}
