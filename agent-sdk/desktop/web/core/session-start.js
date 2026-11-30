(function (root) {
  "use strict";

  function createSessionStartGate() {
    var pending = new Map();
    function run(create, key) {
      if (typeof create !== "function") {
        return Promise.reject(new TypeError("create must be a function"));
      }
      if (pending.has(key)) return pending.get(key);
      var task = Promise.resolve().then(create).finally(function () {
        pending.delete(key);
      });
      pending.set(key, task);
      return task;
    }
    return Object.freeze({ run: run });
  }

  var api = { createSessionStartGate: createSessionStartGate };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.OwoSessionStart = api;
})(typeof window !== "undefined" ? window : globalThis);
