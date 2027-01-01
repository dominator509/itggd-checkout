// Carries the base order reference from the success URL into the USB form.
(function () {
  var order = new URLSearchParams(location.search).get('order') || '';
  var el = document.getElementById('order');
  if (el) el.value = order;
})();
