// Stands in for lib/llm.js in the hosted copy. Source: hosted/llm.js in the Learning Loop repository.
__llDefine("/app/lib/llm.js", function (require, module, exports, __dirname, __filename, process, Buffer, setImmediate) {
// The tutor's model calls, made through the page on the viewer's own Claude plan. Replaces lib/llm.js.
//
// On the server this file held an Anthropic API key and called the API. A
// published page has no key: it asks Claude through the `sample` capability,
// and what it spends is the usage of whoever has the page open. The first
// call in a visit asks the viewer to allow it.
//
// The rest of the app calls two things, and both keep their shape here:
//
//   structured({ system, user, schema })   → a JSON value that fits the schema
//   client().messages.create(params)       → an Anthropic-style response, for the
//                                            explanation (lib/explain.js) and the chat (lib/chat.js)
//
// `sample` differs from the API in three ways that this file papers over:
//   - no system prompt: the instructions go first in the text;
//   - no schema enforcement: the schema is written into the prompt, and the
//     answer is checked against it afterwards (conform);
//   - the chat's tools (draft cards, fix a card, keep a note) are not passed as
//     API tools. The chat code expects to get the tool calls back, run them
//     itself and then ask for the closing text, which is the API's two-step
//     shape and not sample's. So the tools are described in the prompt, the
//     model ends its reply with an <actions> block when it wants one, and that
//     block is turned back into the tool_use blocks lib/chat.js reads.

const P = () => window.llPlatform.state;

// What the page shows as "the model". Which Claude model answers is the viewer's plan's choice.
const MODEL = 'Claude, on your plan';

// The app asks for effort low / medium / high. Here that picks the tier: the everyday model
// for everything, the most capable one where the app asked for its most careful work
// (building an exercise, rewriting an explanation the learner flagged as wrong).
const tierFor = (effort) => (effort === 'high' ? 'complex' : 'default');

const MESSAGES = {
  not_granted: 'The tutor is off: this page was not allowed to use Claude. Reload the page and allow it to switch the tutor on.',
  sampling_disabled: 'Claude is not available to pages on this account, so the tutor cannot answer here.',
  not_declared: 'This copy is not set up to use Claude, so the tutor is off. Setting Learning Loop up again in Claude fixes it.',
  capability_disabled: 'The tutor is not available in this view. Open the page in Claude.',
  capability_removed: 'The tutor is not available in this view. Open the page in Claude.',
  rate_limited: 'Claude is busy. Try again in a moment.',
  session_expired: 'Your Claude session has expired. Sign in again, then reload this page.',
  refused: 'The model declined this request.',
  empty_completion: 'The tutor came back with nothing. Ask it another way.',
  invalid_json: 'The tutor\'s answer could not be read. Try again.',
  prompt_too_large: 'That was more text than the tutor can read at once.',
  cancelled: 'Stopped.',
};
function toError(e) {
  if (e instanceof Error) return e;
  const code = e?.code || 'upstream_error';
  const message = code === 'rate_limited' && e?.reason === 'usage_limit'
    ? 'You have reached your Claude usage limit. The tutor will answer again when it resets.'
    : MESSAGES[code] || 'The tutor could not be reached just now. Try again.';
  return Object.assign(new Error(message), { code });
}
const rejected = () => MESSAGES.not_granted;

function sampler() {
  const sample = P().sample;
  if (!sample) throw new Error('The tutor needs Claude, and this view has none. Open the page in Claude to use explanations, chat, stories and exercises.');
  return sample;
}

// A couple of calls run at once for a viewer and a flood is refused, so no more than two leave this page together.
let active = 0;
const waiting = [];
async function gate(fn) {
  if (active >= 2) await new Promise((go) => waiting.push(go));
  active += 1;
  try { return await fn(); } finally { active -= 1; waiting.shift()?.(); }
}

async function ask(verb, input, { effort, signal } = {}) {
  const sample = sampler();
  const options = { modelTier: tierFor(effort), cache: false };
  if (signal) options.signal = signal;
  try {
    const out = await gate(() => (verb === 'json' ? sample.json(input, options) : sample(input, options)));
    P().tutorOk = true;   // the viewer has allowed the page to use Claude (hosted/boot.js: llTutorReady)
    return out;
  } catch (e) { throw toError(e); }
}

// The model sometimes writes "\\u2192" inside its JSON, which parses to the
// six literal characters → instead of an arrow. Decode what JSON.parse left.
function unescapeDeep(v) {
  if (typeof v === 'string') return v.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (Array.isArray(v)) return v.map(unescapeDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unescapeDeep(x)]));
  return v;
}

// The explanation and every chat reply end with one line the learner never
// reads as text: "NEXT: <question>", the question they would most plausibly
// ask next. It is split off here and shown in the question box instead.
const NEXT_RE = /(?:^|\n)\s*(?:\*\*|__)?\s*NEXT\s*:?\s*(?:\*\*|__)?\s*:?\s*([^\n]*?)\s*$/i;
function splitNext(text) {
  const raw = String(text || '').trimEnd();
  const m = raw.match(NEXT_RE);
  if (!m) return { text: raw.trim(), next: null };
  const next = m[1].replace(/^["“”']+|["“”']+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
  return { text: raw.slice(0, m.index).trim(), next };
}

// ---------- structured: JSON that fits a schema ----------

// The API guaranteed the shape; here it is asked for and then made true: required fields that are missing get an empty
// value of their type, fields the schema does not name are dropped, and an enum value in the wrong case is matched.
function conform(value, schema) {
  if (!schema || typeof schema !== 'object') return value;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'object') {
    const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const props = schema.properties || {}, out = {};
    for (const [k, sub] of Object.entries(props)) {
      if (k in v) out[k] = conform(v[k], sub);
      else if ((schema.required || []).includes(k)) out[k] = conform(undefined, sub);
    }
    if (schema.additionalProperties !== false) for (const [k, x] of Object.entries(v)) if (!(k in props)) out[k] = x;
    return out;
  }
  if (type === 'array') return (Array.isArray(value) ? value : value == null ? [] : [value]).map((x) => conform(x, schema.items));
  if (type === 'string') {
    const s = value == null ? '' : String(value);
    if (Array.isArray(schema.enum) && !schema.enum.includes(s)) return schema.enum.find((e) => String(e).toLowerCase() === s.trim().toLowerCase()) ?? s;
    return s;
  }
  if (type === 'number' || type === 'integer') { const n = Number(value); return Number.isFinite(n) ? n : 0; }
  if (type === 'boolean') return value === true || value === 'true';
  return value;
}

// `signal` lets a caller with a deadline (an exercise build) stop the call.
async function structured({ system, user, schema, effort = 'medium', signal = undefined }) {
  const input = `${system}\n\n----------\n\n${user}\n\n----------\n\nReply with one JSON value and nothing else: no words before or after it, no code fence. It must fit this JSON Schema, with every required field present:\n${JSON.stringify(schema)}`;
  const value = await ask('json', input, { effort, signal });
  return unescapeDeep(conform(value, schema));
}

// ---------- client().messages.create: the Anthropic call the explanation and the chat make ----------

const actionsBlock = (calls) => `<actions>\n${JSON.stringify(calls)}\n</actions>`;

const toolGuide = (tools) => `

----------

ACTIONS. Besides what you write to the learner, you can do the following. Each action has a name, a description of when to use it, and the JSON input it takes.

${tools.map((t) => `### ${t.name}\n${t.description || ''}\nInput (JSON Schema): ${JSON.stringify(t.input_schema || { type: 'object' })}`).join('\n\n')}

To take actions, put one block at the very end of your reply, after everything you say to the learner (and after the NEXT line, if your instructions ask for one), in exactly this form:

<actions>
[{"name": "<action name>", "input": { ... }}]
</actions>

The block holds one JSON array and nothing else; list every action you are taking in it. The app reads the block and removes it: the learner never sees it, so never mention it. Leave the block out entirely when you take no action.`;

// One turn of the transcript as text. Tool calls and their results are the app's own blocks; here they become
// the <actions> block the model wrote and a note from the app saying what each action did.
function render(content, names) {
  if (typeof content === 'string') return content;
  const text = [], calls = [], results = [];
  for (const b of content || []) {
    if (b.type === 'text') text.push(b.text);
    else if (b.type === 'tool_use') { names.set(b.id, b.name); calls.push({ name: b.name, input: b.input }); }
    else if (b.type === 'tool_result') results.push(`- ${names.get(b.tool_use_id) || 'action'}: ${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}`);
  }
  if (calls.length) text.push(actionsBlock(calls));
  if (results.length) text.push(`[From the app, not the learner] What your actions did:\n${results.join('\n')}\n\nNow write what you say to the learner. Take no further actions and write no <actions> block.`);
  return text.join('\n\n').trim() || '(nothing)';
}

// The model's reply, split into what the learner reads and the actions it asked for.
function parseReply(raw, tools) {
  const known = new Set(tools.map((t) => t.name));
  const calls = [];
  const text = String(raw || '').replace(/<actions>\s*([\s\S]*?)\s*<\/actions>/gi, (_, body) => {
    try {
      const parsed = JSON.parse(body.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      for (const c of Array.isArray(parsed) ? parsed : [parsed]) {
        if (c && known.has(c.name)) calls.push({ type: 'tool_use', id: `act_${calls.length}_${Math.random().toString(36).slice(2, 8)}`, name: c.name, input: c.input && typeof c.input === 'object' ? c.input : {} });
      }
    } catch (e) { console.error('Learning Loop: the tutor wrote an actions block that could not be read.', e); }
    return '';
  }).trim();
  return { content: [...(text ? [{ type: 'text', text }] : []), ...calls], stop_reason: calls.length ? 'tool_use' : 'end_turn', usage: {} };
}

async function create(params, { signal } = {}) {
  const system = Array.isArray(params.system) ? params.system.map((b) => b.text).join('\n\n') : String(params.system || '');
  const tools = params.tool_choice?.type === 'none' ? [] : params.tools || [];
  const names = new Map();
  const turns = [{ role: 'user', content: system + (tools.length ? toolGuide(tools) : '') }];
  for (const m of params.messages || []) turns.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: render(m.content, names) });
  // No system prompt of its own and one user turn: plain text reads better than a one-turn transcript.
  const input = turns.length === 2 ? `${turns[0].content}\n\n----------\n\n${turns[1].content}` : turns;
  const { text } = await ask('text', input, { effort: params.output_config?.effort, signal });
  return parseReply(text, tools);
}

const client = () => { sampler(); return { messages: { create } }; };

module.exports = { structured, unescapeDeep, client, rejected, MODEL, splitNext };

});
