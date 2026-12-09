/**
 * Rules for links, buttons and forms that CrashBuddy must never follow, click or submit while it
 * explores a site. Visiting these can change or destroy data, charge money or send messages, so
 * the crawl and the explorer both stay away from them. Being too careful costs a few untested
 * pages; being careless could hurt the user's data.
 */

/** Words in a path segment: `/logout`, `/account/delete`, `/cart/checkout`, `/api/reset-password`. */
const RISKY_PATH_RE =
  /(?:^|[/_-])(?:log-?out|sign-?out|delete|remove|destroy|unsubscribe|reset|clear|checkout|payments?|purchase|cancel|deactivate)(?:[/_.-]|$)/i;

/** Words a person would read on a button or link: "Log out", "Delete account", "Pay now". */
const RISKY_LABEL_RE =
  /\b(?:log\s?out|sign\s?out|log\s?off|delete|remove|destroy|erase|wipe|purge|revoke|unsubscribe|subscribe|newsletter|invite|reset|clear|cancel|deactivate|terminate|pay|payment|checkout|purchase|buy|order|donate|withdraw|transfer)\b/i;

const MAX_LABEL_LENGTH = 200;

/** True for a URL path (no host) that looks like it changes something just by being visited. */
export function isRiskyPath(path: string): boolean {
  return RISKY_PATH_RE.test(path);
}

/**
 * True when the visible text, accessible name or tooltip of a control suggests a destructive,
 * paid or message-sending action. Only the first part of very long text is read.
 */
export function isRiskyLabel(text: string): boolean {
  return RISKY_LABEL_RE.test(text.slice(0, MAX_LABEL_LENGTH));
}
