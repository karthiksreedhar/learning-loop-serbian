// lib/grammar.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/grammar.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// The concept list of the learner the request runs as.
//
// Serbian learners get lib/languages/sr-grammar.js, Japanese learners
// lib/languages/ja-grammar.js (lib/language.js decides). Everything is a
// getter so that `grammar.byId[x]` and `grammar.ids` read the right list at
// the moment they are used; a schema that embeds grammar.ids must therefore
// be built per call, not at module load.

const language = require('./language');

module.exports = {
  get GRAMMAR_POINTS() { return language.current().grammar; },
  get byId() { return language.current().grammarById; },
  get ids() { return language.current().grammarIds; },
  promptList: () => language.current().grammar.map((g) => `- ${g.id}: ${g.name}. ${g.rule}`).join('\n'),
};

});
