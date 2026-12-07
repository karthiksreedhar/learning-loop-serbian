// lib/languages/sr.js of Learning Loop, as it is on the server, wrapped so the page can load it (hosted/modules.js).
__llDefine("/app/lib/languages/sr.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {

const grammar = require('./sr-grammar');
const heuristics = require('../heuristics');
const detector = require('../serbian');

// Who tells a story, read off its own grammar: the past tense of an "I" shows the
// speaker's gender (išao sam / išla sam, ne bih mogao / mogla). Whatever stands in
// quotation marks is somebody else talking and is left out. 'male' | 'female', or
// null when no "I" shows a gender.
const NOT_HIM = new Set(['kao', 'posao', 'deo', 'ceo', 'misao', 'smisao', 'ugao', 'orao', 'pepeo', 'studio']);
const NOT_HER = new Set(['hvala', 'škola', 'kola', 'stola', 'sela', 'posla', 'dela', 'tela', 'pola', 'cela', 'mala', 'bela', 'vila', 'sala', 'obala', 'pčela', 'stakla']);
function narrator(text) {
  const told = String(text || '').normalize('NFC').replace(/[„“"«»][^„“”"«»]*[“”"»«]/g, ' . ');
  let him = 0, her = 0;
  // Clause by clause: a participle across a comma belongs to somebody else's verb.
  for (const clause of told.split(/[.!?…,;:–—]+/)) {
    const words = clause.toLowerCase().match(/\p{L}+/gu) || [];
    words.forEach((w, i) => {
      if (w !== 'sam' && w !== 'nisam' && w !== 'bih') return;
      // The participle stands next to "sam", give or take a short word or two: the nearest one counts.
      for (const j of [i - 1, i + 1, i + 2, i - 2, i + 3]) {
        const p = words[j];
        if (!p) continue;
        if (p.length > 2 && /[aeiu]o$/.test(p) && !NOT_HIM.has(p)) { him += 1; return; }
        if (p.length > 3 && /la$/.test(p) && !NOT_HER.has(p)) { her += 1; return; }
      }
    });
  }
  return him > her ? 'male' : her > him ? 'female' : null;
}

module.exports = {
  code: 'sr',
  name: 'Serbian',
  bcp47: 'sr-Latn',
  // How the language is written, as the prompts say it.
  script: 'Latin script',
  // One clause, after "They are": who the learner is, for the tutor's register.
  learner: 'intermediate: they know common words but not the words underneath words, and they do not know grammar terminology unless it is on their cards',
  // What the explanation writer checks before it cites anything.
  accuracy: 'every ending, gender, aspect pair and translation you are about to cite against standard Serbian (ekavian, Latin script)',
  // How the story writer describes the variety it writes in.
  variety: 'Latin script, ekavian',
  songVariety: 'standard ekavian, Latin script',
  // How a built exercise compares what the learner typed.
  typedMatch: 'Accept both "č/ć/š/ž/đ" and their plain-letter spellings (c, s, z, dj) as correct when comparing typed Serbian, and ignore case and surrounding spaces.',
  // Example lines for the "what this card checks" sentence.
  testsExamples: 'Examples: "Verbs ending in -nuti make their done-to form with -ut, so turned (feminine) is okrenuta, not okrenjena." "A short dative pronoun (ti, mu, joj) says whose body or clothes it is, so it is ti, not te." "After u, going somewhere takes the accusative, so it is u kuhinju (into the kitchen), not u kuhinji."',
  // A gloss the chat prompt shows as the shape to aim for.
  wordGlossExample: '"kade = out of the bathtub (kada = bathtub, genitive after iz)"',
  hintNotationExamples: '"(kada → kade)" or "spavao (m) / spavala (f)" or "oprati → operi!"',
  bareWordAdvice: 'say its gender and give it in one short sentence instead',
  respectNote: ' and who they speak Serbian with',
  storyLevel: 'Sentence length and grammar an intermediate learner can follow: mostly short sentences, one clause or two. Words outside the vocabulary list should be common ones they are likely to know; when the plot needs a rare word, use it once and make the context carry it.',
  glossExample: 'Write "kada → kade (bathtub → out of the bathtub)", never "kada → kade".',
  buildUpExample: '"raspoložen (in a mood) → raspoloženje (mood) → oraspoložiti (put someone in a good mood)"',
  oneCardExample: '"add a card for kuća", "make a card: Idem kući = I\'m going home", "can you add that one?"',
  exerciseExamples: '"make me conjugation exercises", "I want to practice cases by typing the endings", "quiz me on prefixes"',
  flashcardExamples: '"make me cards for this", "give me 5 flashcards on the locative", "turn these into cards"',
  setTitleExample: '"cases of kuća" or "cheer-up words"',
  contrastExample: '"kući vs kuću"',
  followUpExample: '"You\'ve missed this card twice and asked about the same -ću ending on hoću last week."',
  noteExample: '"u + locative: location, not movement"',
  hintExample: 'u + accusative',
  tagRules: 'A bare noun is "noun-gender" plus "vocabulary". A sentence with u/na and a case contrast is "u-na-direction-vs-location" plus the specific case.',
  chatExample: `Example of the shape you are aiming for, to the question "break down this word for me" on the card oraspoložiti = to cheer up:

**oraspoložiti = to cheer someone up, to put someone in a good mood.**
The useful split is o- + raspoložiti, and the word hiding inside it is one you have: raspoložen = in a mood.
- raspoložen = in a mood
- dobro raspoložen = in a good mood
- raspoloženje = mood
- oraspoložiti nekoga = cheer someone up
- oraspoložiti se = cheer up (yourself)
o- here means "bring into that state". Don't try to build it from položiti (to lay down) every time; learn the chunk raspoložen → raspoloženje → oraspoložiti.
Examples: Ona me je oraspoložila = She cheered me up. Hajde, oraspoloži se! = Come on, cheer up! Nisam raspoložena = I'm not in the mood.
NEXT: is there a difference between oraspoložiti se and razveseliti se?`,
  storyMarkExamples: 'item 3 is "kuća = house" → "Idem u [kuću](3|accusative: direction after u)"; item 4 is "oraspoložiti = to cheer up" → "Pokušaj da je [oraspoložiš](4|you-form of the present, after da)"; item 9 is "učiti = to study" → "Ona [uči](9|she-form of the present) svaki dan"',
  storyMarkFirst: 'item 7 is "sviđati se = to like" → "[Sviđa mi se](7) ovaj grad."',
  storyMarkAlt: '[kuću](3|accusative: direction after u) or [Idem u grad](7)',
  storyForms: 'a case ending, a tense, a plural',
  storyAccuracy: 'Every ending, agreement, aspect and word order must be standard Serbian.',
  songNoteExample: '"kući = home(wards): dative of direction"',
  songNoteExampleEn: '"na tebe = of you: na + accusative"',
  songLoose: 'elision (al\' = ali), slang, dialect and ijekavian forms are read as they stand',
  // The context sheet: what the learner tells the tutor about themselves.
  contextHint: 'who you speak Serbian with, how formal, what for',
  contextPlaceholder: 'I speak Serbian with friends and their families.\nInformal ti with people my age, vi with their parents.\nI mostly need everyday conversation.',
  contextPrompt: 'addressee gender, formality, age of listeners',

  grammar: grammar.GRAMMAR_POINTS,
  grammarById: grammar.byId,
  grammarIds: grammar.ids,
  heuristics: heuristics.tag,

  // Which side of a card is in the language and what of it is said aloud:
  // lib/serbian.js, shared with the page (served as /language.js).
  // The server's copy can also say who tells a story, for stories written before the
  // writer was asked (lib/story.js). A language without it keeps the usual voice for those.
  detector: { ...detector, narrator },
  detectorFile: 'serbian.js',

  // Azure neural voices. Sophie, a woman, reads the cards and most stories; Nicholas, a man, reads a story a man tells.
  voice: (gender) => (gender === 'male' ? process.env.AZURE_SPEECH_VOICE_MALE || 'sr-Latn-RS-NicholasNeural' : process.env.AZURE_SPEECH_VOICE || 'sr-Latn-RS-SophieNeural'),
  // The deck is Latin-script, but a stray Cyrillic front gets the same voice's
  // Cyrillic variant (sr-RS-…), which the Latin one answers with no audio at all.
  voiceFor(text, gender) { const v = this.voice(gender); return /[Ѐ-ӿ]/.test(text) ? v.replace('sr-Latn-RS-', 'sr-RS-') : v; },
  xmlLang: 'sr-RS',
  // How the page finds a browser voice when there is no server one, and the toast when it can't.
  browserVoiceHint: { match: '^sr\\b|serbian|srpski', fallback: '^hr\\b|^bs\\b|croatian|bosnian|hrvatski', install: 'No Serbian voice on this device. Install one under Accessibility → Spoken Content → Voices (Serbian or Croatian both work), then reload.' },
  // Spoken text is said as written.
  speakable: (text) => text,
};

});
