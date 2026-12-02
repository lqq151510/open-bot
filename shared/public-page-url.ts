const SENSITIVE_PARAM = /^(?:(?:access|refresh|id|api|auth|session|private|reset|invite)?token|(?:client)?secret|password|(?:xamz|xgoog)?(?:signature|credential)|(?:session|auth)(?:id)?|apikey|key|sig|code)$/i;
const ACTION_SEGMENT = /(?:^|\/)(?:unsubscribe|signout|logout|activate|confirm|redeem|reset-password|magic-link|invite)(?:\/|$)/i;

/** Background page reads skip addresses bearing credentials or common single-use account actions. */
export function passivePageUrl(url: URL): boolean {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  try {
    return !ACTION_SEGMENT.test(decodeURIComponent(url.pathname)) && ![...url.searchParams.keys()].some((name) => SENSITIVE_PARAM.test(name.replace(/[-_]/g, "")));
  } catch { return false; }
}
