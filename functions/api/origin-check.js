// Shared hardening for the checkout POST endpoints: reject obvious cross-site form posts.
// Legit buyers post from pages on SITE_URL. Missing headers (rare, privacy tools) are allowed
// through so real checkouts are never broken; only a positively foreign origin is refused.
export function foreignOrigin(request, env) {
  const siteHost = (() => { try { return new URL(env.SITE_URL).host; } catch { return null; } })();
  if (!siteHost) return false;
  const source = request.headers.get('origin') || request.headers.get('referer');
  if (!source) return false;
  try { return new URL(source).host !== siteHost; } catch { return false; }
}
