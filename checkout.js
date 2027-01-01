// Fills every checkout form's client_ref with one stable id per browser session, so a
// double-click or a retry reuses the same Stripe session (Idempotency-Key server-side).
(function () {
  var id = null;
  try { id = sessionStorage.getItem('itggd_client_ref'); } catch (e) {}
  if (!id) {
    if (crypto.randomUUID) {
      id = crypto.randomUUID();
    } else {
      id = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 14);
    }
    try { sessionStorage.setItem('itggd_client_ref', id); } catch (e) {}
  }
  var fields = document.querySelectorAll('input[name="client_ref"]');
  for (var i = 0; i < fields.length; i++) fields[i].value = id;
})();
