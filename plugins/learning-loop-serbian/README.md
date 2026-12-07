# Learning Loop for Serbian (plugin)

Serbian flashcards with a tutor, as a private page in the learner's own Claude account: their own database, the tutor on their own plan, and a copy of the app they can have Claude change.

## Install
- **claude.ai (also shows up in Cowork):** at claude.ai/plugins choose Add marketplace and enter `karthiksreedhar/learning-loop-serbian`, or Upload plugin with a zip of this folder.
- **Claude Code:** `/plugin marketplace add karthiksreedhar/learning-loop-serbian`, then `/plugin install learning-loop-serbian@learning-loop-serbian`.

Then type `/learning-loop-serbian:setup` in a task in your Learning Loop project. It asks your level and where your first cards come from, publishes your page and gives you the link.

## How it works
The app is a small Node server and a browser page. Here both run inside one published page:

| What the app needed | On a server | In the learner's page |
|---|---|---|
| A database | MongoDB | The page's own document database, readable and writable by its owner only (`page/hosted/store.js`) |
| The model | An Anthropic API key | Claude, on the learner's plan, asked through the page (`page/hosted/llm.js`) |
| A voice | Azure speech | Claude's voice (`page/hosted/tts.js`) |
| Sign-in | Profiles and passwords | None: the page's owner is the learner |

The server's routes and modules are the originals, unchanged, loaded by `page/hosted/modules.js`; `fetch('/api/...')` in the page is answered by them directly (`page/hosted/boot.js`).

Claude and the page talk through two places in the page's database, so Claude never edits the learner's cards in place:
- `loop/summary`: written by the page after every change. What Claude reads to answer "how am I doing?".
- `inbox/*`: written by Claude, `{cards: [{front, back, note}]}`. The page adds the cards through its own import the next time it is open, and deletes the document.

A learner who used Learning Loop before brings everything across with one backup file: `node scripts/export-backup.js --learner <id>` in the Learning Loop repository writes it (cards with explanations, review history, the tutor's notes, practice sets, chats, stories, songs, exercises, the recent event log; never the learner's API key). The page's Cards tab reads the file and replaces the copy's state with it (`restore()` in `page/hosted/store.js`). `loop/restore` exists only while that is being saved, so a page closed half way is noticed on the next visit. Nothing passes through Claude.

## What costs the learner's usage
| Step | Who does it | How often |
|---|---|---|
| Reviewing, scheduling, saving, the summary | The page (no model) | every card |
| The explanation under a card | Claude, everyday tier | once per card, then stored |
| Chat about a card, notes, practice sets | Claude, everyday tier | when the learner asks or grades after a chat |
| A story, a song's cards | Claude, everyday tier | when the learner asks |
| Building an exercise; rewriting a flagged explanation | Claude, most capable tier | when the learner asks |

Nothing calls the model on a timer or in the background.

## Parts
| Path | What it is |
|---|---|
| `skills/setup` | First run: the learner's folder, their level, the page, their first cards |
| `skills/change` | Reshaping the learner's copy of the app: edit, build, republish to the same link |
| `skills/cards` | Chat: progress questions, "add these cards", "make me cards for…", "show my Learning Loop" |
| `scripts/loop.py` | The learner's folder (`init`, `set`, `state`), the one-file page (`page`), an inbox document from a card list (`cards`), the plugin's newer page files in place of the learner's (`update`). No model |
| `page/` | The app, as many small files so it is pleasant to read and change. `loop.py init` copies it into the learner's folder once; `loop.py page` puts it together into `learning-loop.html`, the one file that is published. Setup publishes it as an artifact declaring `{"db":{"rules":[{"path":"","read":"owner","write":"owner"}]},"user":{},"sample":{},"tts":{},"downloads":true}` |
| `tests/` | Tests for `scripts/loop.py` |

Tests: `python3 -m unittest discover -s tests`

`page/` is generated from the Learning Loop source by `scripts/build-hosted.js` in that repository. Change the source and build again; don't edit `page/` here.

## Changes
**0.2.0**
- Bring a whole backup from another Learning Loop: Cards tab, **Bring everything from a Learning Loop backup**.
- `loop.py update` brings a copy that was set up with an older version up to the plugin's current page files, keeping the old ones.
- The state's meta document lists every document of the state, so a large collection that is read short is completed by name instead of being saved over.

**0.1.0**
- First version. Serbian only. Every part of Learning Loop is here (review, explanations, chat, Focus, stories, songs, exercises, import and export) except the library of exercises shared between learners and the click-by-click interaction log, which need a shared server.

Not yet checked in a live page, only against a stand-in for Claude: the tutor's real answers, Claude's voice on Serbian, file export, and bringing in a backup of several megabytes (about 480 documents for 2,700 cards).
