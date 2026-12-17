/**
 * Facts about the operator that the privacy policy, the terms and the DMCA
 * page state. Fill in every value before those pages go live: a production
 * build stops while any of them is still a [PLACEHOLDER], and so does
 * `npm test` (tests/legal.entry.ts).
 */
export const LEGAL = {
  operatorName: '[OPERATOR LEGAL NAME]',
  postalAddress: '[POSTAL ADDRESS]',
  governingLaw: '[GOVERNING LAW AND VENUE]',
  liabilityCap: '[LIABILITY CAP]',
  mailboxProvider: '[MAILBOX PROVIDER]',
  emailRetention: '[EMAIL RETENTION PERIOD]',
  dmcaAgentName: '[DESIGNATED AGENT NAME]',
};

/** Names of the values that are still a [PLACEHOLDER] or empty. */
export function unfilledLegalFields(values: Record<string, string> = LEGAL): string[] {
  return Object.entries(values)
    .filter(([, value]) => !value.trim() || /^\[.*\]$/.test(value.trim()))
    .map(([name]) => name);
}

/** Run by the legal pages: building them for production fails until LEGAL is filled in. */
export function assertLegalFilled(): void {
  const missing = unfilledLegalFields();
  if (import.meta.env?.PROD && missing.length) {
    throw new Error(`Fill in src/lib/legal.ts before the legal pages go live. Still placeholders: ${missing.join(', ')}`);
  }
}
