// Stands in for lib/settings.js in the hosted copy. Source: hosted/settings.js in the Learning Loop repository.
__llDefine("/app/lib/settings.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// What a learner sets for themselves. Replaces lib/settings.js.
//
// On the server this was the learner's own Anthropic API key. A hosted copy
// has no key to set: the tutor runs on the Claude plan of whoever has the page
// open (hosted/llm.js). The functions stay so the routes that call them answer.

const view = () => ({ apiKey: { set: false }, sharedKey: true, hosted: true });
const noKey = () => { throw new Error('There is no key to set here: the tutor runs on your Claude plan.'); };

module.exports = { apiKey: () => null, view, setApiKey: async () => noKey(), clearApiKey: () => view() };

});
