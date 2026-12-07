"""Tests for scripts/loop.py: the learner's folder and the one-file page built from it.

Run from the plugin folder:  python3 -m unittest discover -s tests
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOOP = os.path.join(ROOT, "scripts", "loop.py")


def run(*args, ok=True):
    p = subprocess.run([sys.executable, LOOP, *args], capture_output=True, text=True)
    if ok and p.returncode != 0:
        raise AssertionError(f"loop.py {' '.join(args)} failed: {p.stderr}")
    return p


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


class LoopFolder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = os.path.join(self.tmp.name, "learning-loop")

    def tearDown(self):
        self.tmp.cleanup()

    def test_init_copies_the_page_once(self):
        out = json.loads(run("init", self.d).stdout)
        self.assertTrue(out["copied_page"])
        self.assertTrue(os.path.isfile(os.path.join(self.d, "page", "index.html")))
        self.assertTrue(os.path.isfile(os.path.join(self.d, "page", "server", "lib", "cards.js")))
        config = json.loads(read(os.path.join(self.d, "config.json")))
        self.assertEqual(config["page_url"], "")

        # The copy is the learner's from then on: a second init leaves their changes alone.
        mine = os.path.join(self.d, "page", "style.css")
        with open(mine, "a", encoding="utf-8") as f:
            f.write("\n/* my change */\n")
        out = json.loads(run("init", self.d).stdout)
        self.assertFalse(out["copied_page"])
        self.assertIn("/* my change */", read(mine))

    def test_page_is_one_file_with_everything_inside(self):
        run("init", self.d)
        out = json.loads(run("page", self.d).stdout)
        html = read(out["file"])
        self.assertEqual(os.path.basename(out["file"]), "learning-loop.html")
        self.assertGreater(out["scripts"], 20)
        self.assertEqual(out["not_inlined"], [])
        # Nothing left that points at a file beside the page.
        for tag, attr, url in re.findall(r'<(script|link)\b[^>]*\b(src|href)="([^"]+)"', html):
            self.assertRegex(url, r"^https://", f"{tag} still loads {url}")
        # The pieces are there: the page's own script, a server module, the stylesheet, the starter deck.
        self.assertIn("/* app.js */", html)
        self.assertIn("/* server/lib/cards.js */", html)
        self.assertIn("/* style.css */", html)
        decks = json.loads(re.search(r'<script id="ll-decks" type="application/json">(.*?)</script>', html, re.S).group(1))
        self.assertIn("Dobar dan,Good day", decks["serbian-starter.csv"])
        # Each script that was a file is now exactly one script element.
        self.assertEqual(html.count("<script>\n/* "), out["scripts"])

    def test_a_script_cannot_end_the_page_early(self):
        run("init", self.d)
        with open(os.path.join(self.d, "page", "hosted", "ui.js"), "a", encoding="utf-8") as f:
            f.write('\nconst note = "</script><p>stray</p>";\n')
        html = read(json.loads(run("page", self.d).stdout)["file"])
        self.assertIn('const note = "<\\/script><p>stray</p>";', html)
        self.assertNotIn('"</script><p>stray</p>"', html)

    def test_state_says_when_a_change_is_not_built_yet(self):
        run("init", self.d)
        self.assertTrue(json.loads(run("state", self.d).stdout)["needs_build"])
        run("page", self.d)
        self.assertFalse(json.loads(run("state", self.d).stdout)["needs_build"])
        later = os.path.getmtime(os.path.join(self.d, "learning-loop.html")) + 5
        os.utime(os.path.join(self.d, "page", "app.js"), (later, later))
        self.assertTrue(json.loads(run("state", self.d).stdout)["needs_build"])

    def test_set_and_state(self):
        run("init", self.d)
        run("set", self.d, "page_url=https://claude.ai/artifact/abc", "page_id=123")
        s = json.loads(run("state", self.d).stdout)
        self.assertEqual(s["page_url"], "https://claude.ai/artifact/abc")
        self.assertEqual(s["page_id"], "123")
        self.assertTrue(s["exists"])
        self.assertFalse(json.loads(run("state", os.path.join(self.tmp.name, "nothing")).stdout)["exists"])

    def test_page_without_a_folder_says_what_to_do(self):
        p = run("page", self.d, ok=False)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("init", p.stderr)

    def test_cards_makes_an_inbox_document(self):
        run("init", self.d)
        src = os.path.join(self.tmp.name, "new.csv")
        with open(src, "w", encoding="utf-8") as f:
            f.write('Dobar dan,Good afternoon\n\n"Račun, molim","The bill, please",at a restaurant\nonly one field\n,missing front\n')
        out = json.loads(run("cards", self.d, src).stdout)
        self.assertEqual(out["cards"], 2)
        doc = json.loads(read(out["file"]))
        self.assertEqual(doc["cards"][0], {"front": "Dobar dan", "back": "Good afternoon", "note": ""})
        self.assertEqual(doc["cards"][1], {"front": "Račun, molim", "back": "The bill, please", "note": "at a restaurant"})
        self.assertEqual(doc["source"], "claude")

    def test_cards_with_nothing_usable_fails(self):
        run("init", self.d)
        src = os.path.join(self.tmp.name, "empty.csv")
        with open(src, "w", encoding="utf-8") as f:
            f.write("just some words\n")
        self.assertNotEqual(run("cards", self.d, src, ok=False).returncode, 0)

    def test_update_brings_in_the_plugins_files_and_keeps_the_old_ones(self):
        run("init", self.d)
        out = json.loads(run("update", self.d, "--check").stdout)
        self.assertEqual(out["differing_files"], [])

        mine = os.path.join(self.d, "page", "style.css")
        with open(mine, "a", encoding="utf-8") as f:
            f.write("\n/* my change */\n")
        os.remove(os.path.join(self.d, "page", "hosted", "ui.js"))   # as if the plugin had gained a file since

        # --check only looks.
        out = json.loads(run("update", self.d, "--check").stdout)
        self.assertEqual(out["differing_files"], [os.path.join("hosted", "ui.js"), "style.css"])
        self.assertFalse(out["updated"])
        self.assertIn("/* my change */", read(mine))

        out = json.loads(run("update", self.d).stdout)
        self.assertTrue(out["updated"])
        self.assertNotIn("/* my change */", read(mine))
        self.assertTrue(os.path.isfile(os.path.join(self.d, "page", "hosted", "ui.js")))
        self.assertIn("/* my change */", read(os.path.join(out["old_files_kept_in"], "style.css")))
        self.assertIn("updated_at", json.loads(read(os.path.join(self.d, "config.json"))))

        # Nothing left to do the second time, and nothing set aside.
        out = json.loads(run("update", self.d).stdout)
        self.assertFalse(out["updated"])
        self.assertEqual(out["differing_files"], [])

    def test_update_needs_a_folder(self):
        self.assertNotEqual(run("update", self.d, ok=False).returncode, 0)


if __name__ == "__main__":
    unittest.main()
