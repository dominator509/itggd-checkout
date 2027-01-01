// One source of truth for test vs live, env-driven (never event-, request- or key-driven).
// Real side effects (mail to real addresses, TrepStar mode=prod) require the EXPLICIT
// ITGGD_TEST_MODE=0. A live-looking Stripe key, a missing flag, or any misconfiguration all
// fail closed toward sandbox. A Stripe event whose livemode does not match the mode set here
// is ignored by the webhook before any side effect, so a miswired endpoint stays inert.
// At go-live: set ITGGD_TEST_MODE=0 and the live key together, and verify the bindings
// (RESEND_API_KEY, MAIL_FROM, LIBRARY_BUCKET, TREPSTAR_*) belong to the live environment.
export function isTestEnv(env) {
  if (env.ITGGD_TEST_MODE === '0' || env.ITGGD_TEST_MODE === 'false') return false;
  return true; // fail closed toward sandbox side effects
}
