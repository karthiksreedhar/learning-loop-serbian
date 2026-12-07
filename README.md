# Learning Loop for Serbian

Serbian flashcards with a tutor. It explains each card the moment you reveal it, answers your questions about it, notices what you keep missing, keeps notes on that and writes practice for it. Your copy runs as a private page in your own Claude account, and because it is yours you can ask Claude to change how it works.

## Before you start

You need:
- A paid Claude plan: Pro, Max, Team or Enterprise. The free plan doesn't include Cowork. On a Team or Enterprise plan, your admin has to turn Cowork on.
- The Claude desktop app, on a Mac or Windows computer. Setup can't be done on a phone. Once it is set up, the page opens anywhere you use Claude.
- About five minutes.

| Step | Required? | What happens if you skip it |
|---|---|---|
| 1. Install the plugin | Required | Learning Loop can't be set up |
| 2. Start Learning Loop | Required | You have no page |
| 3. Allow the tutor, the first time it asks | Recommended | You can still review cards, but there are no explanations, chat, stories or exercises |

## Step 1. Install the plugin (required)

1. On your computer, go to [claude.ai/plugins](https://claude.ai/plugins) and sign in to Claude.
2. Choose **Add**, then **Add marketplace**.
3. Paste this and confirm:
   ```
   karthiksreedhar/learning-loop-serbian
   ```
4. Find **Learning Loop (Serbian)** in the list and choose **Install**.

## Step 2. Start Learning Loop (required)

1. Open the Claude desktop app and go to **Cowork**.
2. Go to **Plugins** and click the **+** icon on **Learning Loop (Serbian)** to add it to your plugins.
3. In the sidebar, open **Projects**, make a new project called **Learning Loop**, and choose **Start from scratch**. You don't need to make a folder.
4. Start a task in that project, paste this exactly (with the slash), and press Enter:
   ```
   /learning-loop-serbian:setup
   ```
   As you type the slash, Claude shows a menu; you can also pick **learning-loop-serbian:setup** from it.

Claude asks two things, one at a time:

5. **Your level.** "How much Serbian do you have: just starting, some, or comfortable?" The tutor pitches its explanations to your answer.
6. **Your first cards.** "Do you already have Serbian cards somewhere, or should I start you with 57 everyday phrases?" An Anki or DuoCards export, or a list you paste, both work. If you used Learning Loop before and have a backup file, say so: your page can take in everything from it (see below).

Then Claude makes your page and gives you the link. Pin it so it's one tap away. Always use the **Learning Loop** project: a task started somewhere else can't see your copy.

## Step 3. Allow the tutor (recommended)

The first time the tutor writes something on a visit, usually the explanation under your first card, Claude asks whether this page may use your plan. Say yes. Explanations, chat, stories and exercises count toward your Claude usage; reviewing cards doesn't.

## Using it

On your page: pick **Spaced repetition**, read the card, press **Show answer**, then **Got it** or **Missed it**. Ask the tutor anything in the box beside the card. **Focus** shows what the tutor has noticed about you, **Story** writes a short story from your cards, **Songs** turns lyrics into cards, and **Exercises** builds a kind of practice you describe in a sentence.

Or say these in the Learning Loop project:

| Say | What happens |
|---|---|
| how am I doing? | Your reviews, what you keep missing and what the tutor has noticed |
| add these cards | Sends a list you paste to your deck; they are there the next time you open the page |
| make me cards for ordering food | Claude writes a few, shows them, and adds them on your yes |
| show my Learning Loop | Gives you the link to your page |
| show the English first and make me type the Serbian | Changes your copy of the app |
| add a tab that drills verb endings | Changes your copy of the app |
| undo that | Puts back the last change |

## Changing it

Your copy is yours to reshape. Say what you want in plain words in the Learning Loop project, and Claude edits your copy and publishes it to the same link. Your cards stay where they are. Claude can read the code and build the page but usually can't press its buttons, so try a change yourself and say "undo that" if it isn't right.

## Bringing your old Learning Loop across

If you used Learning Loop before, ask whoever ran it for your backup file (its name ends in `.json`). On your page, open the **Cards** tab, open **Bring everything from a Learning Loop backup**, and choose the file. The page tells you what the file holds before anything changes. It brings your cards with their explanations, your review history, the tutor's notes, practice sets, chats, stories, songs and exercises, and it replaces whatever is in your copy. It takes a minute or two: keep the page open until it says it's done.

## Where your data lives

Your cards, reviews and the tutor's notes are kept with your page, which is private to your Claude account: only you can open its data, even if the link is shared by mistake. Your copy of the app's files is a folder in your Learning Loop project. The tutor runs on your own Claude plan. Nothing is shared with other learners or with the people who made the plugin.

## If something's off

| You see | Do this |
|---|---|
| "Nothing you do on this visit is kept" | Open the page from Claude while signed in. If it says the page is someone else's, you opened another person's link: set up your own |
| No explanation under a card | Say yes when Claude asks whether the page may use your plan. If you said no, reload the page to be asked again |
| "You have reached your Claude usage limit" | Reviewing still works. The tutor answers again when your limit resets |
| A card is read aloud oddly | The voice is Claude's own, not a Serbian one. Turn **Auto-play** off at the top, or tell Claude "use my device's voice instead" |
| Cards you sent from chat aren't there | Open the page, or switch back to it: it picks them up then |
| "Could not save just now" | Keep the page open; it tries again. If it stays, reload |
| "A backup was only partly brought in" | The page was closed while it was saving. Open the **Cards** tab and choose the same backup file again |
| A change you asked for looks wrong | Say **undo that** in the Learning Loop project |
| Claude says there is no Learning Loop | Make sure you're in the Learning Loop project, or type **/learning-loop-serbian:setup** there |

Use it on one device at a time. The page picks up what you did elsewhere when you come back to it, but two devices open at once can lose the changes of one.

## For developers

The plugin lives in [plugins/learning-loop-serbian](plugins/learning-loop-serbian) (how it works, parts, tests). In Claude Code: `/plugin marketplace add karthiksreedhar/learning-loop-serbian`, then `/plugin install learning-loop-serbian@learning-loop-serbian`.
