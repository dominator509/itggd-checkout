// Shared hardening for the checkout and opt-in POST endpoints: reject cross-site form posts.
// Legit buyers post from pages on SITE_URL. Missing headers (rare, privacy tools) are allowed
// through so real checkouts are never broken. A foreign, opaque ("null") or malformed origin is refused.
export function foreignOrigin(request, env) {
  let site;
  try { site = new URL(env.SITE_URL).origin; } catch { return false; }
  const source = request.headers.get('origin') || request.headers.get('referer');
  if (!source) return false;
  try { return new URL(source).origin !== site; } catch { return true; }
}
