/* Wraps the Tesseract worker so language data can come from lang/<code>.js (base64) instead of
   a .traineddata.gz file, which the host does not serve. */
(function () {
  var realFetch = self.fetch.bind(self);
  var here = self.location.href.replace(/[^\/]*$/, '');
  self.RL_LANG = {};
  self.fetch = function (url, opts) {
    var m = /\/([A-Za-z_]+)\.traineddata(\.gz)?$/.exec(String(url));
    if (!m) return realFetch(url, opts);
    var code = m[1];
    if (!self.RL_LANG[code]) importScripts(here + '../lang/' + code + '.js');
    var b = atob(self.RL_LANG[code]), u = new Uint8Array(b.length);
    for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return Promise.resolve(new Response(u, { status: 200 }));
  };
  importScripts(here + 'worker.min.js');
})();
