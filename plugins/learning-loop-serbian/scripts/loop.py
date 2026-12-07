#!/usr/bin/env python3
"""The Learning Loop folder in a learner's project, and the one-file page built from it. No model, no network.

  loop.py init <dir>             make <dir>: the learner's own copy of the page's files (<dir>/page) and config.json
  loop.py page <dir>             build <dir>/learning-loop.html, the one file that is published, from <dir>/page
  loop.py set <dir> key=value    save values in <dir>/config.json (page_url=..., ...)
  loop.py state <dir>            print config.json plus whether the page is built and up to date
  loop.py cards <dir> <file>     turn lines of "Serbian,English[,note]" into <dir>/tmp/inbox.json for the page's inbox
  loop.py update <dir> [--check] replace <dir>/page with the plugin's current page files, keeping the old ones in
                                 <dir>/tmp; with --check, only list the files that differ

The page is written as many small files (page/app.js, page/server/lib/*.js, ...) because that is what is
pleasant to read and change. What gets published is one HTML file with all of them inside it, because one
file is what every way of publishing a page accepts. `page` does that and nothing else: it never changes
what the files say.
"""

import csv
import datetime
import io
import json
import os
import re
import shutil
import sys

PLUGIN_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = os.path.join(PLUGIN_ROOT, "page")
BUILT = "learning-loop.html"
MAX_CARDS = 500   # one inbox document; the page takes at most this many from each


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def die(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def plugin_version():
    try:
        return json.loads(read(os.path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"))).get("version", "")
    except (OSError, ValueError):
        return ""


def load_config(d):
    try:
        return json.loads(read(os.path.join(d, "config.json")))
    except (OSError, ValueError):
        return {}


def save_config(d, config):
    write(os.path.join(d, "config.json"), json.dumps(config, indent=2, ensure_ascii=False) + "\n")


# ---------- init ----------

def init(d):
    """The learner's folder. Their copy of the page is made once and never overwritten: after that it is theirs."""
    page = os.path.join(d, "page")
    if os.path.isdir(page):
        made = False
    else:
        if not os.path.isfile(os.path.join(SOURCE, "index.html")):
            die(f"The plugin's page is missing at {SOURCE}.")
        shutil.copytree(SOURCE, page)
        made = True
    config = load_config(d)
    config.setdefault("created_at", now())
    config.setdefault("page_url", "")
    config.setdefault("plugin_version", plugin_version())
    save_config(d, config)
    os.makedirs(os.path.join(d, "tmp"), exist_ok=True)
    print(json.dumps({"dir": d, "copied_page": made, "page_url": config["page_url"]}))


# ---------- page: many files in, one file out ----------

LOCAL = re.compile(r"^(?![a-zA-Z][a-zA-Z0-9+.-]*:|//|#)")          # not http:, data:, //host or #anchor
LINK = re.compile(r'<link\s+rel="stylesheet"\s+href="([^"]+)"\s*/?>')
SCRIPT = re.compile(r'<script\s+src="([^"]+)"\s*>\s*</script>')


def inline_script(text):
    # "</script" inside a script would end it. In JavaScript "<\/script" means the same thing.
    return re.sub(r"</(script)", r"<\\/\1", text, flags=re.IGNORECASE)


def json_for_html(value):
    return json.dumps(value, ensure_ascii=False).replace("<", "\\u003c")


def build(d):
    page = os.path.join(d, "page")
    index = os.path.join(page, "index.html")
    if not os.path.isfile(index):
        die(f"No page to build: {index} is missing. Run `loop.py init {d}` first.")
    html = read(index)

    def css(m):
        href = m.group(1)
        if not LOCAL.match(href):
            return m.group(0)
        return f"<style>\n/* {href} */\n{read(os.path.join(page, href))}\n</style>"

    def js(m):
        src = m.group(1)
        if not LOCAL.match(src):
            return m.group(0)
        return f"<script>\n/* {src} */\n{inline_script(read(os.path.join(page, src)))}\n</script>"

    try:
        html = LINK.sub(css, html)
        html, scripts = SCRIPT.subn(js, html)
    except OSError as e:
        die(f"The page names a file that is not there: {e.filename}")
    if not scripts:
        die("Nothing to put together: index.html names no scripts.")

    # Starter decks ride inside the page (hosted/platform.js reads them from #ll-decks).
    decks = {}
    try:
        for name in json.loads(read(os.path.join(page, "decks", "index.json"))):
            decks[name] = read(os.path.join(page, "decks", name))
    except (OSError, ValueError):
        decks = {}
    block = f'<script id="ll-decks" type="application/json">{json_for_html(decks)}</script>\n'
    first = html.find("<script>\n/* ")
    html = html[:first] + block + html[first:]

    # Anything still pointing at a file beside the page would be missing once published: say so.
    loose = [u for u in re.findall(r'<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"', html) if LOCAL.match(u)]

    out = os.path.join(d, BUILT)
    write(out, html)
    config = load_config(d)
    config["built_at"] = now()
    save_config(d, config)
    print(json.dumps({"file": out, "bytes": len(html.encode("utf-8")), "scripts": scripts, "decks": sorted(decks), "not_inlined": loose}))


def newest(path):
    latest = 0
    for root, _, files in os.walk(path):
        for f in files:
            latest = max(latest, os.path.getmtime(os.path.join(root, f)))
    return latest


# ---------- set / state ----------

def set_values(d, pairs):
    if not os.path.isdir(d):
        die(f"No Learning Loop folder at {d}. Run `loop.py init {d}` first.")
    config = load_config(d)
    for pair in pairs:
        if "=" not in pair:
            die(f'Expected key=value, got "{pair}".')
        key, value = pair.split("=", 1)
        config[key.strip()] = value.strip()
    save_config(d, config)
    print(json.dumps({k: config[k] for k in sorted(config)}))


def state(d):
    config = load_config(d)
    page = os.path.join(d, "page")
    built = os.path.join(d, BUILT)
    out = dict(config)
    out["exists"] = os.path.isdir(d) and bool(config)
    out["has_page_files"] = os.path.isfile(os.path.join(page, "index.html"))
    out["built"] = os.path.isfile(built)
    # True when a page file was changed after the last build: build and publish again before saying a change is live.
    out["needs_build"] = out["has_page_files"] and (not out["built"] or newest(page) > os.path.getmtime(built))
    # The plugin's own version now. If it is newer than plugin_version above, `update` would bring their copy up to it.
    out["plugin_version_now"] = plugin_version()
    print(json.dumps(out, indent=2, ensure_ascii=False))


# ---------- update: the plugin's current page files, in place of the learner's ----------

def differing(a, b):
    """Relative paths that are not the same file in both folders."""
    names = set()
    for base in (a, b):
        for root, _, files in os.walk(base):
            if "__pycache__" in root:
                continue
            for f in files:
                if f != ".DS_Store":
                    names.add(os.path.relpath(os.path.join(root, f), base))
    out = []
    for name in sorted(names):
        mine, theirs = os.path.join(a, name), os.path.join(b, name)
        if not (os.path.isfile(mine) and os.path.isfile(theirs)):
            out.append(name)
            continue
        with open(mine, "rb") as f, open(theirs, "rb") as g:
            if f.read() != g.read():
                out.append(name)
    return out


def update(d, check_only):
    """A newer plugin does not change a learner's copy by itself. This does, and sets their old files aside.

    The list of differing files holds the plugin's changes and the learner's own alike: nothing here can tell
    them apart. The learner's data is in the page's database and is not touched.
    """
    page = os.path.join(d, "page")
    if not os.path.isfile(os.path.join(page, "index.html")):
        die(f"No page files at {page}. Run `loop.py init {d}` first.")
    if not os.path.isfile(os.path.join(SOURCE, "index.html")):
        die(f"The plugin's page is missing at {SOURCE}.")
    config = load_config(d)
    changed = differing(page, SOURCE)
    result = {"from_version": config.get("plugin_version", ""), "to_version": plugin_version(), "differing_files": changed, "updated": False}
    if changed and not check_only:
        kept = os.path.join(d, "tmp", "page-before-update-" + re.sub(r"[^0-9TZ]", "", now()))
        os.makedirs(os.path.dirname(kept), exist_ok=True)
        shutil.move(page, kept)
        shutil.copytree(SOURCE, page)
        config["plugin_version"] = plugin_version()
        config["updated_at"] = now()
        save_config(d, config)
        result.update(updated=True, old_files_kept_in=kept)
    print(json.dumps(result))


# ---------- cards: a document for the page's inbox ----------

def cards(d, source):
    """Lines of Serbian,English[,note] in; <dir>/tmp/inbox.json out, ready to be written as one document in `inbox`."""
    try:
        text = read(source)
    except OSError:
        die(f"Can't read {source}.")
    rows = []
    for row in csv.reader(io.StringIO(text)):
        fields = [f.strip() for f in row]
        if len(fields) < 2 or not fields[0] or not fields[1]:
            continue
        rows.append({"front": fields[0][:200], "back": fields[1][:200], "note": (fields[2] if len(fields) > 2 else "")[:120]})
    if not rows:
        die('No cards found. Expected one per line: Serbian,English or Serbian,English,note (quote a field that has a comma in it).')
    left_out = max(0, len(rows) - MAX_CARDS)
    out = os.path.join(d, "tmp", "inbox.json")
    write(out, json.dumps({"cards": rows[:MAX_CARDS], "source": "claude", "at": now()}, ensure_ascii=False, indent=1) + "\n")
    print(json.dumps({"file": out, "cards": min(len(rows), MAX_CARDS), "left_out": left_out}))


def main(argv):
    if len(argv) < 3 or argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0 if len(argv) > 1 else 1
    command, d = argv[1], argv[2]
    if command == "init":
        init(d)
    elif command == "page":
        build(d)
    elif command == "set":
        set_values(d, argv[3:])
    elif command == "state":
        state(d)
    elif command == "cards" and len(argv) > 3:
        cards(d, argv[3])
    elif command == "update":
        update(d, "--check" in argv[3:])
    else:
        die(__doc__)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
