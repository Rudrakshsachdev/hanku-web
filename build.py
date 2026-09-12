#!/usr/bin/env python3
"""Assemble the static Hanku site from src/ into the repository root.

Each file in src/pages/ is a body fragment preceded by an HTML comment holding
its metadata, e.g.

    <!--
    out: about-us/index.html
    path: /about-us/
    title: About Hanku
    description: ...
    nav: about
    -->

Output is plain static HTML — nginx serves the root directly, no runtime needed.
"""

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).parent
SRC = ROOT / "src"

CONFIG_PATH = ROOT / "config.yml"

try:
    import yaml
except ModuleNotFoundError:                                  # pragma: no cover
    sys.exit(
        "build.py needs PyYAML to read config.yml.\n"
        "  pip3 install PyYAML        (Ansible installs it too)"
    )

with CONFIG_PATH.open(encoding="utf-8") as handle:
    CONFIG = yaml.safe_load(handle)

SITE_URL = CONFIG["site"]["url"]
FORM_ACTION = CONFIG["forms"]["action"]
FORM_KEY = CONFIG["forms"]["access_key"]
FORM_FROM_NAME = CONFIG["forms"]["from_name"]
FORM_SUCCESS_PATH = CONFIG["forms"]["success_path"]
CLASSROOM_FORM_ACTION = CONFIG["forms"]["classroom_action"]

# Nav items whose links get aria-current="page" on their own page.
NAV_KEYS = ("home", "about", "corporate", "enroll")

# Each course button points at /pay/<key> on our own site; nginx resolves that
# to a provider URL based on the visitor's country. See config.yml.
ENROLL_PATHS = {
    course["key"]: "/pay/" + course["key"]
    for course in CONFIG["payments"]["courses"]
}

def read(path):
    return path.read_text(encoding="utf-8")


def parse(text):
    """Split a page fragment into (metadata dict, body)."""
    match = re.match(r"\s*<!--(.*?)-->\s*", text, re.S)
    if not match:
        raise ValueError("page is missing its metadata comment")
    meta = {}
    for line in match.group(1).strip().splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            meta[key.strip()] = value.strip()
    return meta, text[match.end():]


INCLUDE = re.compile(r"\{\{include:\s*([\w./-]+)\s*\}\}")


def expand_includes(markup):
    """Inline {{include: partials/foo.html}} references, recursively."""
    def swap(match):
        return expand_includes(read(SRC / match.group(1)).rstrip())
    return INCLUDE.sub(swap, markup)


def apply_nav(markup, active):
    for key in NAV_KEYS:
        marker = ' aria-current="page"' if key == active else ""
        markup = markup.replace("{{active_%s}}" % key, marker)
    return markup


def main():
    layout = read(SRC / "layout.html")
    header = read(SRC / "partials" / "header.html")
    footer = read(SRC / "partials" / "footer.html")

    pages = sorted((SRC / "pages").glob("*.html"))
    if not pages:
        sys.exit("no pages found in src/pages/")

    print(f"config: {CONFIG_PATH.name} -> {SITE_URL}")

    if FORM_KEY.startswith("REPLACE_"):
        print('note: FORM_KEY is a placeholder — contact forms will not deliver')

    for page in pages:
        meta, body = parse(read(page))
        active = meta.get("nav", "")

        body = expand_includes(body)
        # Page name without the " – Hanku" suffix, for form subject lines.
        page_name = meta.get("title", "Hanku").split(" – ")[0]
        body = body.replace("{{page_name}}", page_name)
        body = body.replace("{{classroom_form_action}}", CLASSROOM_FORM_ACTION)
        body = body.replace("{{form_from_name}}", FORM_FROM_NAME)
        body = body.replace("{{form_success_url}}", SITE_URL + FORM_SUCCESS_PATH)
        body = body.replace("{{form_action}}", FORM_ACTION)
        body = body.replace("{{form_key}}", FORM_KEY)
        body = body.replace("{{site_url}}", SITE_URL)

        enroll = meta.get("enroll")
        if enroll:
            if enroll not in ENROLL_PATHS:
                sys.exit(f"{page.name}: unknown enroll key {enroll!r}")
            body = body.replace("{{enroll_url}}", ENROLL_PATHS[enroll])
        elif "{{enroll_url}}" in body:
            sys.exit(f"{page.name}: uses {{{{enroll_url}}}} but has no `enroll:` key")

        html = layout
        for key, value in (
            ("title", meta.get("title", "Hanku")),
            ("description", meta.get("description", "")),
            ("path", meta.get("path", "/")),
            ("site_url", SITE_URL),
            ("header", apply_nav(header, active)),
            ("footer", apply_nav(footer, active)),
            ("content", body.rstrip() + "\n"),
        ):
            html = html.replace("{{%s}}" % key, value)

        out = ROOT / meta["out"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(html, encoding="utf-8")
        print("built", meta["out"])



if __name__ == "__main__":
    main()
