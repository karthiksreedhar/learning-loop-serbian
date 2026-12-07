// Stands in for lib/profiles.js in the hosted copy. Source: hosted/profiles.js in the Learning Loop repository.
__llDefine("/app/lib/profiles.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// Who can sign in. Replaces lib/profiles.js.
//
// The server had profiles with passwords, one per learner. A hosted copy has
// none: whoever opens the page is the learner, and Claude says who that is
// (hosted/store.js keeps each viewer's cards under their own id).

module.exports = { PROFILES: [], SECRET: 'hosted', DEFAULT_ID: 'default', enabled: false, cookieFor: () => '', verify: () => null, check: () => null, list: () => [] };

});
