/** The one scrub for every string stored in an inventory record. */

import { redact } from '../redact.js';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/** scheme://[userinfo@]rest[?query][#fragment] */
const URL_PARTS = /\b([a-z][a-z0-9+.\-]{0,20}:\/\/)(?:[^/\s?#]*@)?([^\s?#]*)(?:\?[^\s#]*)?(#\S*)?/gi;
const REDACTED = /\[redacted: [a-z-]+\]/g;

/**
 * Removes control characters, URL userinfo, queries and fragments (a git commit
 * fragment stays) and secrets in known formats, then cuts at 256 characters.
 */
export function scrubInventoryString(s: string): string {
  const stripped = s
    .replace(CONTROL, '')
    .replace(URL_PARTS, (_m, scheme: string, rest: string, fragment?: string) =>
      scheme + rest + (fragment && /^#[0-9a-f]{7,40}$/i.test(fragment) ? fragment : ''));
  return redact(stripped).text.replace(REDACTED, '[redacted]').slice(0, 256);
}
