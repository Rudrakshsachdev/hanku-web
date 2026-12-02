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

import hashlib
import json
import pathlib
import re
import sys
from html import escape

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
SOCIAL = CONFIG["social"]
FORM_ACTION = CONFIG["forms"]["action"]
FORM_KEY = CONFIG["forms"]["access_key"]
FORM_FROM_NAME = CONFIG["forms"]["from_name"]
FORM_SUCCESS_PATH = CONFIG["forms"]["success_path"]

# Nav items whose links get aria-current="page" on their own page.
NAV_KEYS = ("home", "about", "hiring", "jobseekers", "corporate", "enroll")

COURSES = CONFIG["payments"]["courses"]
COURSE_NAMES = {course["key"]: course["name"] for course in COURSES}

REGISTRATION = CONFIG["registration"]
for _key in ("api_url", "lookup_url", "google_client_id", "terms_version"):
    if not REGISTRATION.get(_key):
        sys.exit(f"config.yml: registration.{_key} is missing")
# Must match the backend's rule, or every registration fails with a 422.
if not re.fullmatch(r"v[0-9]+", REGISTRATION["terms_version"]):
    sys.exit("config.yml: registration.terms_version must look like v1, v2, ...")

# The phone country codes on /register/ (HAN-458): [ISO 3166 code, English
# name, dial code, trunk prefix], sorted by name. Generated from Google's
# libphonenumber metadata; the trunk prefix is what a local number starts
# with inside the country ("0" in India), dropped when the number is joined
# to the dial code.
COUNTRY_CODES = json.loads((SRC / "data" / "country-codes.json").read_text(encoding="utf-8"))
# Selected until the visitor's country is known (most students are in India),
# and kept when it can't be.
DEFAULT_COUNTRY = "IN"
if DEFAULT_COUNTRY not in {row[0] for row in COUNTRY_CODES}:
    sys.exit(f"src/data/country-codes.json: no row for the default country {DEFAULT_COUNTRY}")

# The courses /register/ takes registrations for, in config order (spec 04).
# Every other course is closed: its page shows "Coming soon".
OPEN_COURSES = REGISTRATION.get("open_courses")
if not isinstance(OPEN_COURSES, list) or not OPEN_COURSES:
    sys.exit("config.yml: registration.open_courses must list at least one course")
for _index, _key in enumerate(OPEN_COURSES):
    if not isinstance(_key, str) or _key not in COURSE_NAMES:
        sys.exit(f"config.yml: registration.open_courses: unknown course '{_key}'")
    if _key in OPEN_COURSES[:_index]:
        sys.exit(f"config.yml: registration.open_courses lists '{_key}' twice")


def register_path(key):
    """An open course's buttons point at the free registration page with the
    course preselected. The /pay/<key> routes stay live in nginx, just
    unlinked. See the `registration` block in config.yml."""
    return "/register/?course=" + key


# The enroll link (spec 04 §3.1): where "Enroll Now" in the header and footer
# goes. With one open course, straight to its registration page; with several,
# to the course list.
ENROLL_NOW_URL = (
    register_path(OPEN_COURSES[0]) if len(OPEN_COURSES) == 1 else "/enroll-now/"
)

# A closed course's "Enroll Now" button becomes this text (spec 04 §3.2). Only
# the v1 markup matches; the v2 pages' buttons keep linking, to /enroll-now/.
ENROLL_BUTTON = re.compile(r'<a class="[^"]*" href="\{\{enroll_url\}\}">Enroll Now</a>')
COMING_SOON = '<span class="course-soon">Coming soon</span>'

# A closed course's page has no "Need Help Registering?" section (spec 04
# §3.2): there is nothing to register for there. Its include line is dropped
# before includes are expanded, so reopening the course brings it back. Only
# the v1 include matches; the v2 pages are out of scope.
HELP_INCLUDE = re.compile(
    r"^[ \t]*\{\{include:\s*partials/help-registering\.html\s*\}\}[ \t]*\n?", re.MULTILINE
)


def register_courses():
    """The open courses as a JSON object of key to name, for the register
    page's data-courses attribute."""
    courses = {key: COURSE_NAMES[key] for key in OPEN_COURSES}
    return escape(json.dumps(courses))


def register_course_field():
    """Screen 2's course field (spec 04 §5.1). With one open course, its name
    as text and a hidden input; with several, a select of the open courses."""
    if len(OPEN_COURSES) == 1:
        key = OPEN_COURSES[0]
        return (
            '          <div class="form-field form-field--full">\n'
            '            <p class="register-course">Enrolled in Hanku Program: <strong>%s</strong></p>\n'
            '            <input id="register-course_key" name="course_key" type="hidden" value="%s">\n'
            '            <p class="register-error" id="register-course_key-error"></p>\n'
            '          </div>'
        ) % (escape(COURSE_NAMES[key]), escape(key))
    options = "\n".join(
        '              <option value="%s">%s</option>' % (escape(key), escape(COURSE_NAMES[key]))
        for key in OPEN_COURSES
    )
    return (
        '          <div class="form-field form-field--full">\n'
        '            <label class="field-label" for="register-course_key">Course</label>\n'
        '            <select id="register-course_key" name="course_key" required aria-describedby="register-course_key-error">\n'
        '              <option value="">Choose a course</option>\n'
        '%s\n'
        '            </select>\n'
        '            <p class="register-error" id="register-course_key-error"></p>\n'
        '          </div>'
    ) % options


def register_country_options():
    """The phone field's country code options (HAN-458). register.js selects
    the visitor's country by data-country and reads data-trunk."""
    return "\n".join(
        '              <option value="%s" data-country="%s" data-trunk="%s"%s>%s (%s)</option>'
        % (escape(dial), escape(iso), escape(trunk),
           " selected" if iso == DEFAULT_COUNTRY else "", escape(name), escape(dial))
        for iso, name, dial, trunk in COUNTRY_CODES
    )


def asset_version(relative_path):
    """Short content hash for cache-busting.

    Assets are served with `immutable, max-age=1y`, which is right for
    performance but means a browser will never re-fetch a file whose URL has
    not changed. Without this a returning visitor keeps their stale CSS after
    every deploy — the styles silently stop matching the markup.
    """
    data = (ROOT / relative_path).read_bytes()
    return hashlib.sha256(data).hexdigest()[:10]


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


LAYOUTS = {}


def layout_for(name):
    """Read a layout, expanding any {{include: ...}} it carries.

    v1's layout takes its masthead through {{header}}/{{footer}}; the v2 layout
    pulls its own partials in with {{include: ...}}. Expanding here means both
    styles work and neither layout has to know about the other.
    """
    if name not in LAYOUTS:
        LAYOUTS[name] = expand_includes(read(SRC / name))
    return LAYOUTS[name]


def apply_nav(markup, active):
    for key in NAV_KEYS:
        marker = ' aria-current="page"' if key == active else ""
        markup = markup.replace("{{active_%s}}" % key, marker)
    return markup


# The experiment mastheads (v2, v3 option 1) link to every section, but not
# every page has been ported to each. Rather than ship dead links, any target
# under an experiment prefix that has not been built yet falls back to its v1
# equivalent at write time. As each page is ported the link re-points itself,
# and nobody has to maintain a list.
# The path is captured apart from any #fragment or ?query so a link such as
# /v2/enroll-now/#course-selection is still recognised and rewritten.
EXPERIMENT_LINK = re.compile(r'href="((/v2|/v3/opt1)/[^"?#]*)([^"]*)"')


def write_pages(built):
    paths = {meta.get("path", "/") for meta, _ in built}
    missing = set()

    def resolve(match):
        target, prefix = match.group(1), match.group(2)
        if target in paths:
            return match.group(0)
        missing.add(target)
        return 'href="%s%s"' % (target[len(prefix):], match.group(3))

    for meta, html in built:
        out = ROOT / meta["out"]
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(EXPERIMENT_LINK.sub(resolve, html), encoding="utf-8")
        print("built", meta["out"])

    if missing:
        print(
            "note: %d experiment route(s) not ported yet, linking to v1 instead:\n  %s"
            % (len(missing), "\n  ".join(sorted(missing)))
        )


def main():
    header = read(SRC / "partials" / "header.html")
    footer = read(SRC / "partials" / "footer.html")

    # rglob, not glob: v2 pages live in src/pages/v2/, v3 option 1 in
    # src/pages/v3/opt1/.
    pages = sorted((SRC / "pages").rglob("*.html"))
    if not pages:
        sys.exit("no pages found in src/pages/")

    print(f"config: {CONFIG_PATH.name} -> {SITE_URL}")

    if FORM_KEY.startswith("REPLACE_"):
        print('note: FORM_KEY is a placeholder — contact forms will not deliver')

    css_v = asset_version("assets/css/main.css")
    js_v = asset_version("assets/js/main.js")
    # v2 ships its own stylesheet and script. They need their own hashes: reusing
    # main.css's would leave a v2-only edit stuck behind `immutable, max-age=1y`.
    v2_css_v = asset_version("assets/css/v2.css")
    v2_js_v = asset_version("assets/js/v2-nav.js")
    # v3 option 1 has its own stylesheet for the same reason. It reuses
    # v2-nav.js unchanged (nav drawer + accordions), so it shares v2_js_v.
    v3_opt1_css_v = asset_version("assets/css/v3-opt1.css")
    # The registration page's module scripts. register-logic.js is imported by
    # register.js, so its hash reaches the browser through the page's import map.
    register_v = asset_version("assets/js/register.js")
    register_logic_v = asset_version("assets/js/register-logic.js")
    print(f"assets: css {css_v}  js {js_v}  v2css {v2_css_v}  v2js {v2_js_v}"
          f"  v3opt1css {v3_opt1_css_v}"
          f"  register {register_v}  register-logic {register_logic_v}")

    built = []

    for page in pages:
        meta, body = parse(read(page))
        active = meta.get("nav", "")

        enroll = meta.get("enroll")
        if enroll and enroll not in COURSE_NAMES:
            sys.exit(f"{page.name}: unknown enroll key {enroll!r}")
        closed = bool(enroll) and enroll not in OPEN_COURSES
        if closed:
            body = HELP_INCLUDE.sub("", body)

        body = expand_includes(body)
        # Page name without the " – Hanku" suffix, for form subject lines.
        page_name = meta.get("title", "Hanku").split(" – ")[0]
        body = body.replace("{{page_name}}", page_name)
        body = body.replace("{{form_from_name}}", FORM_FROM_NAME)
        body = body.replace("{{form_success_url}}", SITE_URL + FORM_SUCCESS_PATH)
        body = body.replace("{{form_action}}", FORM_ACTION)
        body = body.replace("{{form_key}}", FORM_KEY)
        body = body.replace("{{site_url}}", SITE_URL)
        for key, value in (
            ("register_api_url", escape(REGISTRATION["api_url"])),
            ("register_lookup_url", escape(REGISTRATION["lookup_url"])),
            ("register_client_id", escape(REGISTRATION["google_client_id"])),
            ("register_terms_version", escape(REGISTRATION["terms_version"])),
            ("register_courses", register_courses()),
            ("register_course_field", register_course_field()),
            ("register_country_options", register_country_options()),
            ("register_js_version", register_v),
            ("register_logic_js_version", register_logic_v),
        ):
            body = body.replace("{{%s}}" % key, value)

        if enroll:
            if closed:
                body = ENROLL_BUTTON.sub(COMING_SOON, body)
                body = body.replace("{{enroll_url}}", "/enroll-now/")
            else:
                body = body.replace("{{enroll_url}}", register_path(enroll))
        elif "{{enroll_url}}" in body:
            sys.exit(f"{page.name}: uses {{{{enroll_url}}}} but has no `enroll:` key")

        html = layout_for(meta.get("layout", "layout.html"))
        for key, value in (
            ("title", meta.get("title", "Hanku")),
            ("description", meta.get("description", "")),
            ("path", meta.get("path", "/")),
            ("site_url", SITE_URL),
            ("css_version", css_v),
            ("js_version", js_v),
            ("v2_css_version", v2_css_v),
            ("v2_js_version", v2_js_v),
            ("v3_opt1_css_version", v3_opt1_css_v),
            ("header", apply_nav(header, active)),
            ("footer", apply_nav(footer, active)),
            ("content", body.rstrip() + "\n"),
            # These live inside the header and footer partials, so they must be
            # substituted after those have been inserted into the layout.
            ("social_facebook", SOCIAL["facebook"]),
            ("social_instagram", SOCIAL["instagram"]),
            ("social_linkedin", SOCIAL["linkedin"]),
            # The enroll link (spec 04 §3.1, §5.1): in the header and footer
            # partials and in page bodies, so it too comes after them.
            ("enroll_now_url", escape(ENROLL_NOW_URL)),
        ):
            html = html.replace("{{%s}}" % key, value)

        # The v2 layout pulls its header and footer in by include, so the nav
        # markers live in the assembled document rather than in the partials
        # substituted above. Applying here covers both layouts.
        html = apply_nav(html, active)

        built.append((meta, html))

    write_pages(built)



if __name__ == "__main__":
    main()
