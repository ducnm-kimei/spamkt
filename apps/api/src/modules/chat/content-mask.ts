// S3-09b: the masking of message content shared by the message page (inbox.service.ts) and the
// recalled content route (recalled/recalled.service.ts); moved verbatim from inbox.service.ts.
// Phones in names, text, links and file names are masked unless phoneFull.
import { maskPhonesInText } from '@spamkt/shared';

export const nameOf = (name: string | null, phoneFull: boolean) =>
  name === null || phoneFull ? name : maskPhonesInText(name);
// A mask can be longer than the digits it hides: cut back to the code points of the schema
// (message text 20000, attachment file name 2000).
export const cutOf =
  (max: number) =>
  (text: string | null, phoneFull: boolean): string | null => {
    const shown = nameOf(text, phoneFull);
    return shown === null || shown === text ? shown : [...shown].slice(0, max).join('');
  };
export const textOf = cutOf(20000);
/** A link with a phone in it is left out unless phoneFull (a masked address is no address). */
export const linkOf = (url: string | null, phoneFull: boolean) =>
  url !== null && nameOf(url, phoneFull) === url ? { linkUrl: url } : {};
export const fileNameOf = cutOf(2000);
