#!/usr/bin/env python3
"""Report a Claude run on a teammate request back to Linear.

Runs in the `report` job of .github/workflows/claude.yml, after the `implement`
or `revise` job (Claude) has finished, on a fresh runner. One subcommand per
step:

    lookup-pr                           revise job: the open PR (no guard)
    find-pr  --out PR_JSON              find the PR, run the path guard
    shoot    --pr PR_JSON --out DIR     before/after screenshots (no secret)
    mint     --out TOKEN_FILE           mint the Hanku Bridge Linear token
    report   --mode implement|revise --token-file F --pr PR_JSON --shots DIR
    needs-julian --token-file F         a run failed or was cancelled
    revoke   TOKEN_FILE...              revoke the tokens, delete the files

Rules and texts come from the build plan's contracts.md: the PR lookup, allowed
paths, comment texts C1–C5 and C10, the run cap and the alert format.

Environment (from the workflow, never interpolated into a shell):
    ISSUE_TITLE, ISSUE_NUMBER, ISSUE_BODY   the GitHub issue
    OUTCOME        Claude's structured output (JSON), possibly empty
    REVISE_PR, HEAD_BEFORE   revise only: the PR the revise job worked on
                   (empty = it found none) and its head before Claude
    GH_TOKEN       GITHUB_TOKEN; GITHUB_REPOSITORY, GITHUB_API_URL
    RUN_URL        this run, for alerts
    MODE           implement or revise (find-pr, report and needs-julian)
    CLAUDE_RESULT, JOB_STATUS   needs-julian: the Claude job's result, this job's status
    LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET   mint and needs-julian only

An expected condition (no PR, a decline, failed screenshots) posts to Linear
and exits 0. Only a genuine bug raises; the workflow's `Needs Julian on
failure` step catches that.
"""

import argparse
import base64
import html
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

LINEAR_API = "https://api.linear.app"
# Must match every other minter exactly: a different scope string revokes
# every Hanku Bridge token, the bridge's included.
LINEAR_SCOPE = "read,write,comments:create"
JULIAN_LINEAR_ID = "a61033fd-c62f-43cb-8451-8249fddd6663"
JULIAN_GITHUB = "julian1111111"
NEEDS_INFO = "Needs info"
RUN_CAP = 5
PAGE_CAP = 3
TIMEOUT = 30  # seconds per HTTP request

# tests/js/ is allowed so a change to the registration logic can keep
# `make test-js` passing. Those tests are never deployed, and the report job
# never runs them (CI does, with no secret).
ALLOWED_PREFIXES = ("src/", "assets/", "tests/js/")
ALLOWED_FILES = ("config.yml",)

CONFIRMATION = (
    "👍 this comment if it looks right. If something's wrong, reply here "
    "saying what to change, and Claude will update it a few minutes after "
    "your last reply. Julian checks everything before publishing."
)
NO_SHOTS = "Screenshots couldn't be made; Julian will check."
C5 = ("Your request needs Julian to handle it by hand, so no change was made "
      "automatically. He's been notified.")


def c5_path_guard(pr_number, offending):
    """C5 for a PR the path guard closed: the requester's line, then which
    files closed it, so Julian needn't open the PR to find out."""
    files = ", ".join(f"`{p}`" for p in offending)
    return ("Your request needs Julian to finish it by hand: the change touched files "
            "Claude isn't allowed to change automatically. He's been notified.\n\n"
            f"For Julian: the path guard closed PR #{pr_number}, which also changes {files}.")


C10 = ("This change is already published or closed, so I can't update it. "
       "Submit a new request for further changes.")

# Screenshot viewports: (label, width, height, mobile).
VIEWPORTS = (("desktop", 1280, 800, False), ("mobile", 390, 844, True))
AFTER_PORT, BEFORE_PORT = 8000, 8001
# Both trees are served by main's copy of the registration stub server: it
# serves every page as is, and on /register/ swaps Google sign-in and the
# backend for local fakes, so the shot can sign in and reach the form.
STUB_SERVER = Path(__file__).resolve().parents[2] / "tests" / "preview" / "stub_server.py"
REGISTER = "/register/"


def log(msg):
    print(msg, flush=True)


def warn(msg):
    print(f"::warning::{msg}", flush=True)


def set_output(name, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{name}={value}\n")


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def han_number(title):
    match = re.match(r"\s*\[HAN-(\d+)\]", title or "")
    if not match:
        raise SystemExit(f"issue title doesn't start with [HAN-<n>]: {title!r}")
    return int(match.group(1))


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


# ---------------------------------------------------------------- HTTP ----

def http(method, url, *, data=None, headers=None, timeout=TIMEOUT):
    """Return (status, body bytes, headers). HTTP errors are returned, not raised."""
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return res.status, res.read(), res.headers
    except urllib.error.HTTPError as err:
        return err.code, err.read(), err.headers


# -------------------------------------------------------------- GitHub ----

def gh(method, path, body=None):
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    status, data, _ = http(
        method, api + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Authorization": f"Bearer {os.environ['GH_TOKEN']}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "hanku-web-claude-report",
        },
    )
    if status >= 300:
        raise RuntimeError(f"GitHub {method} {path}: HTTP {status} {data[:300]!r}")
    return json.loads(data) if data else None


def gh_all(path):
    """Every item of a paginated list."""
    items, page = [], 1
    sep = "&" if "?" in path else "?"
    while True:
        batch = gh("GET", f"{path}{sep}per_page=100&page={page}")
        items += batch
        if len(batch) < 100:
            return items
        page += 1


def repo():
    return os.environ["GITHUB_REPOSITORY"]


def find_pr(han, issue_number):
    """contracts.md "PR lookup": the open PR whose head starts with
    claude/han-<n>- and whose body contains `Closes #<issue>`."""
    prefix = f"claude/han-{han}-"
    closes = re.compile(rf"Closes #{issue_number}(?!\d)")
    matches = [
        pr for pr in gh_all(f"/repos/{repo()}/pulls?state=open")
        if pr["head"]["ref"].startswith(prefix) and closes.search(pr.get("body") or "")
    ]
    return max(matches, key=lambda pr: pr["number"]) if matches else None


def count_runs(issue_number):
    """contracts.md "Caps": `labeled` events for `claude` on the issue."""
    events = gh_all(f"/repos/{repo()}/issues/{issue_number}/events")
    return sum(1 for e in events
               if e.get("event") == "labeled" and (e.get("label") or {}).get("name") == "claude")


def ensure_label(name, color, description):
    try:
        gh("POST", f"/repos/{repo()}/labels",
           {"name": name, "color": color, "description": description})
    except RuntimeError as err:
        if "HTTP 422" not in str(err):  # 422 = it exists already
            raise


def raise_alert(kind, han, message):
    """contracts.md "Alerts": one open issue per kind, repeats as comments.
    Never raises: an alert that can't be filed is only logged."""
    title = f"bridge-alert: {kind}"
    line = f"{now_iso()} · {f'HAN-{han}' if han else '—'} · {message}"
    if os.environ.get("RUN_URL"):
        line += f" · {os.environ['RUN_URL']}"
    try:
        # The REST issue lists lag by seconds (a just-opened alert is missing,
        # a just-closed one still shows); GraphQL reads current state.
        owner, name = repo().split("/")
        nodes = gh("POST", "/graphql", {"query": """
            query($o: String!, $n: String!) { repository(owner: $o, name: $n) {
              issues(states: OPEN, labels: ["bridge-alert"], first: 50,
                     orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number title } } } }""",
            "variables": {"o": owner, "n": name}})["data"]["repository"]["issues"]["nodes"]
        number = next((i["number"] for i in nodes if i["title"] == title), None)
        if number:
            gh("POST", f"/repos/{repo()}/issues/{number}/comments", {"body": line})
            log(f"{title}: commented on #{number}")
        else:
            ensure_label("bridge-alert", "d73a4a", "Pipeline alert for Julian")
            issue = gh("POST", f"/repos/{repo()}/issues", {
                "title": title, "labels": ["bridge-alert"], "assignees": [JULIAN_GITHUB],
                "body": line + "\n\nRaised by claude.yml. Repeats are added as comments; "
                               "close this issue once it's dealt with.",
            })
            log(f"{title}: opened {issue['html_url']}")
    except Exception as err:  # noqa: BLE001 - an alert must never fail the step
        warn(f"could not raise {title}: {err}")


# -------------------------------------------------------------- Linear ----

class LinearError(RuntimeError):
    pass


def mint_token():
    form = urllib.parse.urlencode({
        "grant_type": "client_credentials",
        "client_id": os.environ["LINEAR_CLIENT_ID"],
        "client_secret": os.environ["LINEAR_CLIENT_SECRET"],
        "scope": LINEAR_SCOPE,
    }).encode()
    try:
        status, data, _ = http("POST", f"{LINEAR_API}/oauth/token", data=form,
                               headers={"Content-Type": "application/x-www-form-urlencoded"})
    except OSError as err:
        raise LinearError(f"Linear token mint failed: {err}") from None
    body = read_body_json(data)
    if status != 200 or not body.get("access_token"):
        raise LinearError(f"Linear token mint failed: HTTP {status} {data[:200].decode(errors='replace')}")
    return body["access_token"], body.get("expires_in")


def read_body_json(data):
    try:
        return json.loads(data)
    except ValueError:
        return {}


def write_token(path, token):
    print(f"::add-mask::{token}", flush=True)
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token)


class Linear:
    def __init__(self, token):
        self.token = token

    def gql(self, query, variables=None):
        payload = json.dumps({"query": query, "variables": variables or {}}).encode()
        for attempt in (1, 2):
            try:
                status, data, _ = http("POST", f"{LINEAR_API}/graphql", data=payload, headers={
                    "Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
            except OSError as err:
                if attempt == 2:
                    raise LinearError(f"Linear unreachable: {err}") from None
                time.sleep(3)
                continue
            if status >= 500 and attempt == 1:
                time.sleep(3)
                continue
            body = read_body_json(data)
            if status != 200 or body.get("errors"):
                raise LinearError(f"Linear HTTP {status}: {data[:300].decode(errors='replace')}")
            return body["data"]

    def issue(self, han):
        return self.gql("""query($id: String!) { issue(id: $id) {
            id identifier url team { id } creator { url displayName }
            labels { nodes { id name } } } }""", {"id": f"HAN-{han}"})["issue"]

    def comment(self, issue, text):
        self.gql("""mutation($i: String!, $b: String!) {
            commentCreate(input: { issueId: $i, body: $b }) { success } }""",
                 {"i": issue["id"], "b": text})
        log(f"Posted to {issue['identifier']}:\n{text}\n")

    def assign_julian(self, issue):
        self.gql("""mutation($i: String!, $a: String!) {
            issueUpdate(id: $i, input: { assigneeId: $a }) { success } }""",
                 {"i": issue["id"], "a": JULIAN_LINEAR_ID})
        log(f"Assigned {issue['identifier']} to Julian")

    def add_needs_info(self, issue):
        nodes = self.gql("""query($n: String!) { issueLabels(filter: { name: { eq: $n } }) {
            nodes { id team { id } } } }""", {"n": NEEDS_INFO})["issueLabels"]["nodes"]
        # The team's label wins over a workspace-wide one of the same name.
        nodes.sort(key=lambda n: (n["team"] or {}).get("id") != issue["team"]["id"])
        if not nodes:
            warn(f"no Linear label named {NEEDS_INFO!r}; not added")
            return
        self.gql("""mutation($i: String!, $l: String!) {
            issueAddLabel(id: $i, labelId: $l) { success } }""",
                 {"i": issue["id"], "l": nodes[0]["id"]})
        log(f"Added {NEEDS_INFO!r} to {issue['identifier']}")

    def upload_png(self, path, filename):
        data = Path(path).read_bytes()
        upload = self.gql("""mutation($c: String!, $f: String!, $s: Int!) {
            fileUpload(contentType: $c, filename: $f, size: $s) {
              success uploadFile { uploadUrl assetUrl headers { key value } } } }""",
                          {"c": "image/png", "f": filename, "s": len(data)})["fileUpload"]["uploadFile"]
        headers = {"Content-Type": "image/png", "Cache-Control": "public, max-age=31536000"}
        headers.update({h["key"]: h["value"] for h in upload["headers"]})
        status, body, _ = http("PUT", upload["uploadUrl"], data=data, headers=headers, timeout=120)
        if status >= 300:
            raise LinearError(f"upload of {filename} failed: HTTP {status} {body[:200]!r}")
        return upload["assetUrl"]


def mention(issue):
    """`<@requester>`: the creator's profile URL, which Linear renders as an
    @mention. Gap-filled: with no creator, the comment starts without one."""
    url = (issue.get("creator") or {}).get("url")
    return f"{url} " if url else ""


# ------------------------------------------------------------- outcome ----

def parse_outcome(raw):
    """Claude's structured output, or None if missing or invalid."""
    try:
        outcome = json.loads(raw) if raw and raw.strip() else None
    except ValueError:
        return None
    if not isinstance(outcome, dict) or outcome.get("outcome") not in ("pr", "declined", "no_change"):
        return None

    def text(key):
        value = outcome.get(key)
        return value.strip() if isinstance(value, str) and value.strip() else None

    def strings(key):
        value = outcome.get(key)
        return [v.strip() for v in value if isinstance(v, str) and v.strip()] if isinstance(value, list) else []

    return {
        "outcome": outcome["outcome"],
        "requester_summary": text("requester_summary"),
        "requester_reason": text("requester_reason"),
        "requester_assumptions": strings("requester_assumptions")[:3],
        "sensitive": text("sensitive"),
        "pages": strings("pages"),
    }


# ------------------------------------------------------- PR and guard ----

def git(*args, cwd=None, env=None, check=True):
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=check, text=True,
                          capture_output=True).stdout


def git_auth_args():
    """The checkout doesn't persist credentials (so no later step, and no page
    build, can read them from .git/config). Fetch with the token for this
    command only."""
    token = os.environ.get("GH_TOKEN")
    if not (token and os.environ.get("GITHUB_ACTIONS")):
        return []
    basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
    return ["-c", f"http.https://github.com/.extraheader=AUTHORIZATION: basic {basic}"]


def outside_allowed(paths):
    return [p for p in paths if not (p.startswith(ALLOWED_PREFIXES) or p in ALLOWED_FILES)]


def cmd_lookup_pr(args):
    """The revise job's first step: the request's open PR, by the contracts.md
    lookup. Outputs pr_number and head_ref (both empty when there's none)."""
    han = han_number(os.environ["ISSUE_TITLE"])
    pr = find_pr(han, int(os.environ["ISSUE_NUMBER"]))
    if pr:
        log(f"Revising PR #{pr['number']} ({pr['head']['ref']})")
    else:
        log(f"No open PR for HAN-{han}; the report job posts C10")
    set_output("pr_number", pr["number"] if pr else "")
    set_output("head_ref", pr["head"]["ref"] if pr else "")


def revised_pr(number):
    """Revise mode: the PR the revise job worked on, if it's still open."""
    pr = gh("GET", f"/repos/{repo()}/pulls/{number}")
    return pr if pr["state"] == "open" else None


def cmd_find_pr(args):
    han = han_number(os.environ["ISSUE_TITLE"])
    issue_number = int(os.environ["ISSUE_NUMBER"])
    result = {"han": han, "pr": None, "guard": None, "offending": [], "changed": [], "moved": None}
    revise_pr = os.environ.get("REVISE_PR", "")
    head_before = os.environ.get("HEAD_BEFORE", "")
    if args.mode == "revise":
        pr = revised_pr(int(revise_pr)) if revise_pr else None
    else:
        pr = find_pr(han, issue_number)
    if pr and args.mode == "revise" and pr["head"]["sha"] == head_before:
        # Nothing pushed: the PR passed the guard before, and there's nothing new to shoot.
        result.update(pr={"number": pr["number"], "url": pr["html_url"], "head_ref": pr["head"]["ref"],
                          "head_sha": pr["head"]["sha"]}, moved=False)
        log(f"PR #{pr['number']}: head unchanged at {head_before[:10]}")
    elif pr:
        number = pr["number"]
        git(*git_auth_args(), "fetch", "--no-tags", "origin",
            "+refs/heads/main:refs/remotes/origin/main",
            f"+refs/pull/{number}/head:refs/remotes/origin/pr-head")
        head = git("rev-parse", "refs/remotes/origin/pr-head").strip()
        # --no-renames: a rename lists both its old and its new path.
        changed = git("diff", "--no-renames", "--name-only",
                      "refs/remotes/origin/main...refs/remotes/origin/pr-head").split()
        offending = outside_allowed(changed)
        result.update(pr={"number": number, "url": pr["html_url"], "head_ref": pr["head"]["ref"],
                          "head_sha": head},
                      changed=changed, offending=offending, moved=True,
                      guard="closed" if offending else "passed")
        log(f"PR #{number} ({pr['head']['ref']} @ {head[:10]}) changes:\n  " + "\n  ".join(changed))
        if offending:
            close_for_path_guard(number, offending)
        else:
            log("Path guard: passed")
    else:
        log(f"No open PR for HAN-{han} / #{issue_number}"
            + (f" (PR #{revise_pr} is no longer open)" if revise_pr and args.mode == "revise" else ""))
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, indent=2), encoding="utf-8")
    set_output("pr_number", result["pr"]["number"] if result["pr"] else "")
    set_output("guard", result["guard"] or "")
    set_output("shoot", "true" if result["guard"] == "passed" else "false")


def close_for_path_guard(number, offending):
    gh("PATCH", f"/repos/{repo()}/pulls/{number}", {"state": "closed"})
    ensure_label("path-guard", "b60205", "Closed by the path guard: changed files outside the site")
    gh("POST", f"/repos/{repo()}/issues/{number}/labels", {"labels": ["path-guard"]})
    listing = "\n".join(f"- `{p}`" for p in offending)
    gh("POST", f"/repos/{repo()}/issues/{number}/comments", {"body": (
        "Closed by the path guard: a teammate request may only change `src/`, `assets/`, "
        f"`tests/js/` and `config.yml`, and this PR also changes:\n\n{listing}\n\n"
        "The request has gone to Julian in Linear.")})
    log(f"Path guard: closed PR #{number} (outside the allowed paths: {', '.join(offending)})")


# ------------------------------------------------------------- pages ----

META = re.compile(r"\s*<!--(.*?)-->", re.S)


def page_index(root):
    """{path: source file relative to root} for every page in a checkout."""
    index = {}
    for file in sorted((Path(root) / "src" / "pages").rglob("*.html")):
        match = META.match(file.read_text(encoding="utf-8"))
        meta = dict(
            (k.strip(), v.strip()) for k, v in
            (line.split(":", 1) for line in (match.group(1) if match else "").splitlines() if ":" in line)
        )
        index[meta.get("path", "/")] = str(file.relative_to(root))
    return index


def canonical(path, known):
    """A v1 page and its src/pages/v2/ twin count as one. Gap-filled: the v1
    path is the one shot."""
    if path.startswith("/v2/") and path[3:] in known:
        return path[3:]
    return path


def form_page(body, known):
    """The page link from the form, if it resolves to a known page."""
    section = re.search(r"^####\s*Page link\s*$(.*?)(?=^####|\Z)", body or "", re.S | re.M)
    url = re.search(r"https?://[^\s<>()\]]+", section.group(1)) if section else None
    if not url:
        return None
    parts = urllib.parse.urlsplit(url.group(0).rstrip(".,;:!?'\""))
    host = (parts.hostname or "").lower()
    if host not in ("hanku.com", "www.hanku.com"):
        return None
    path = urllib.parse.unquote(parts.path or "/")
    if path.endswith("/index.html"):
        path = path[:-len("index.html")]
    elif not path.endswith("/") and "." not in path.rsplit("/", 1)[-1]:
        path += "/"
    if path not in known:
        return None
    # Keep the query: /register/ needs its ?course= to show the form.
    return canonical(path, known) + (f"?{parts.query}" if parts.query else "")


def pages_to_shoot(changed, before_root, after_root, outcome, issue_body):
    """(pages to shoot, other affected pages), per ticket 04 "Pages to shoot".
    Order, for the cap (Gap-filled): the form's page, pages from the diff, `/`
    for a site-wide change, then Claude's pages."""
    after_index, before_index = page_index(after_root), page_index(before_root)
    known = set(after_index)
    by_file = {f: p for p, f in after_index.items()}
    sources = {}  # tree root -> {relative source file: text}
    for root in (before_root, after_root):
        sources[root] = {
            str(f.relative_to(root)): f.read_text(encoding="utf-8", errors="replace")
            for sub in ("src", "assets/css") for f in (Path(root) / sub).rglob("*")
            if f.is_file() and f.suffix in (".html", ".css")
        }

    from_diff, site_wide = [], False
    for path in changed:
        if path.startswith("src/pages/") and path.endswith(".html"):
            if path in by_file:  # a deleted page has nothing to show "after"
                from_diff.append(by_file[path])
        elif path.startswith(("assets/css/", "assets/js/")) or path in ALLOWED_FILES \
                or path.startswith("src/"):
            site_wide = True  # a partial, layout, CSS/JS or config.yml change
        elif path.startswith("assets/"):
            # An image (or other asset): the pages whose sources reference it,
            # before or after. Referenced from a partial, layout or CSS = site-wide.
            for root, files in sources.items():
                for file, text in files.items():
                    if path in text:
                        if file.startswith("src/pages/"):
                            index = after_index if root == after_root else before_index
                            page = next((p for p, f in index.items() if f == file), None)
                            if page in known:
                                from_diff.append(page)
                        else:
                            site_wide = True

    ordered = []
    form = form_page(issue_body, known)
    if form:
        ordered.append(form)
    ordered += from_diff
    if site_wide:
        ordered.append("/")
    ordered += [p for p in (outcome or {}).get("pages", []) if p in known]

    unique, seen = [], set()
    for page in ordered:
        path, query = canonical(page_path(page), known), urllib.parse.urlsplit(page).query
        if path in known and path not in seen:
            seen.add(path)
            unique.append(path + (f"?{query}" if query else ""))
    return unique[:PAGE_CAP], unique[PAGE_CAP:]


def page_path(page):
    """A page to shoot is a path, sometimes with a query (/register/?course=…)."""
    return urllib.parse.urlsplit(page).path


def with_open_course(page, root):
    """/register/ without ?course= redirects to /enroll-now/, so give it the
    first course the built page accepts (its data-courses)."""
    if page_path(page) != REGISTER or urllib.parse.urlsplit(page).query:
        return page
    built = (Path(root) / "register" / "index.html").read_text(encoding="utf-8")
    match = re.search(r'data-courses="([^"]*)"', built)
    courses = json.loads(html.unescape(match.group(1))) if match else {}
    return f"{page}?course={next(iter(courses))}" if courses else page


# --------------------------------------------------------- screenshots ----

def slug(page):
    return page_path(page).strip("/").replace("/", "-") or "home"


def clean_env():
    """Builds, servers and the browser get no secret: a page's
    {{include: ...}} can read any file, /proc/self/environ included."""
    keep = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "PYTHONPATH", "pythonLocation",
            "PLAYWRIGHT_BROWSERS_PATH")
    return {k: os.environ[k] for k in keep if k in os.environ}


def wait_for_port(port, proc, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"server on :{port} exited with {proc.returncode}")
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.2)
    raise RuntimeError(f"server on :{port} didn't start")


def build_tree(root):
    res = subprocess.run([sys.executable, "build.py"], cwd=root, env=clean_env(),
                         capture_output=True, text=True, timeout=180)
    if res.returncode != 0:
        tail = (res.stderr or res.stdout).strip().splitlines()[-1:] or ["no output"]
        raise RuntimeError(f"build failed in {Path(root).name}: {tail[0]}")


# Pause every video on its first frame and stop CSS motion, so shots are stable.
FREEZE_JS = """() => {
  for (const v of document.querySelectorAll('video')) {
    v.removeAttribute('autoplay'); v.pause(); try { v.currentTime = 0; } catch (e) {}
  }
}"""
FREEZE_CSS = ("*, *::before, *::after { animation: none !important; "
              "transition: none !important; caret-color: transparent !important; } "
              "#stub-panel { display: none !important; }")


def sign_in_on_register(page):
    """Click the stub's Google button; with its default answers (sign-in ok,
    not registered) the page moves to the Your details form."""
    page.click(".stub-gsi", timeout=10000)
    page.wait_for_selector("#register-details:not([hidden])", timeout=10000)


def shoot_pages(pages, out_dir, base_urls):
    from playwright.sync_api import sync_playwright

    shots, notes = [], []
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for label, width, height, mobile in VIEWPORTS:
                context = browser.new_context(
                    viewport={"width": width, "height": height}, device_scale_factor=1,
                    is_mobile=mobile, has_touch=mobile, reduced_motion="reduce")
                # Only the local servers: nothing third-party, nothing live.
                context.route("**/*", lambda route: route.continue_()
                              if urllib.parse.urlsplit(route.request.url).hostname == "127.0.0.1"
                              else route.abort())
                page = context.new_page()
                for path in pages:
                    for when, base in base_urls:
                        page.goto(base + path, wait_until="load", timeout=30000)
                        landed = urllib.parse.urlsplit(page.url).path
                        if landed != page_path(path):
                            # Name the shot after what was asked, but say what it shows.
                            note = (f"The {when} screenshot of {page_path(path)} shows {landed} "
                                    f"instead: the page sent the browser there.")
                        elif landed == REGISTER:
                            try:
                                sign_in_on_register(page)
                                note = None
                            except Exception as err:  # noqa: BLE001 - shoot what's there
                                warn(f"{path} ({when}, {label}): sign-in failed: {err}")
                                note = (f"The {when} screenshot of {REGISTER} shows the sign-in "
                                        f"screen: the form couldn't be reached.")
                        else:
                            note = None
                        if note and note not in notes:
                            notes.append(note)
                        page.evaluate(FREEZE_JS)
                        page.add_style_tag(content=FREEZE_CSS)
                        page.wait_for_timeout(300)
                        file = out_dir / f"{slug(path)}-{when}-{label}.png"
                        page.screenshot(path=str(file), full_page=True, animations="disabled")
                        shots.append(file.name)
                        log(f"shot {file.name}")
                context.close()
        finally:
            browser.close()
    return shots, notes


def cmd_shoot(args):
    """Fail soft: any error leaves shots.json with status "failed" and a
    warning, and the report posts the fallback line instead of the shots."""
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    pr_info = read_json(args.pr, {})
    tmp = Path(os.environ.get("RUNNER_TEMP") or out.parent) / "site-builds"
    result = {"status": "failed", "reason": None, "pages": [], "other_pages": []}
    servers, trees = [], []
    try:
        if not pr_info.get("pr"):
            raise RuntimeError("no PR to shoot")
        before, after = tmp / "before", tmp / "after"
        for tree, ref in ((before, "refs/remotes/origin/main"), (after, pr_info["pr"]["head_sha"])):
            if tree.exists():
                git("worktree", "remove", "--force", str(tree), check=False)
                shutil.rmtree(tree, ignore_errors=True)
            git("worktree", "add", "--detach", str(tree), ref)
            trees.append(tree)
        shown, other = pages_to_shoot(pr_info["changed"], str(before), str(after),
                                      parse_outcome(os.environ.get("OUTCOME")),
                                      os.environ.get("ISSUE_BODY", ""))
        result.update(pages=shown, other_pages=other)
        log(f"Pages to shoot: {shown or 'none'}; other pages affected: {other or 'none'}")
        if not shown:
            raise RuntimeError("no page to shoot")
        for tree in (before, after):
            build_tree(tree)
        shown = [with_open_course(page, after) for page in shown]
        result.update(pages=shown)
        for tree, port in ((after, AFTER_PORT), (before, BEFORE_PORT)):
            proc = subprocess.Popen(
                [sys.executable, str(STUB_SERVER), str(port), str(tree)],
                env=clean_env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            servers.append(proc)
            wait_for_port(port, proc)
        _, notes = shoot_pages(shown, out, (("before", f"http://127.0.0.1:{BEFORE_PORT}"),
                                            ("after", f"http://127.0.0.1:{AFTER_PORT}")))
        result.update(status="ok", notes=notes)
    except Exception as err:  # noqa: BLE001 - fail soft, by design
        result["reason"] = (str(err).strip().splitlines() or [type(err).__name__])[0][:300]
        warn(f"Screenshots couldn't be made: {result['reason']}")
    finally:
        for proc in servers:
            proc.terminate()
        for tree in trees:
            git("worktree", "remove", "--force", str(tree), check=False)
    (out / "shots.json").write_text(json.dumps(result, indent=2), encoding="utf-8")


# -------------------------------------------------------------- report ----

def shots_markdown(linear, han, shots_dir):
    """The C1 screenshot section, or the fallback line. Any upload error
    falls back too."""
    shots = read_json(Path(shots_dir) / "shots.json", {}) if shots_dir else {}
    if shots.get("status") != "ok":
        return NO_SHOTS
    try:
        sections = []
        for path in shots["pages"]:
            url = {}
            for when in ("before", "after"):
                for label, *_ in VIEWPORTS:
                    name = f"{slug(path)}-{when}-{label}.png"
                    url[when, label] = linear.upload_png(Path(shots_dir) / name, f"han-{han}-{name}")
            # A two-column table: a label row above each pair of shots.
            rows = [f"### {path}", "| Before (desktop) | After (desktop) |", "| --- | --- |"]
            for label, *_ in VIEWPORTS:
                if label != "desktop":
                    rows.append(f"| **Before ({label})** | **After ({label})** |")
                rows.append(f"| ![Before ({label})]({url['before', label]}) "
                            f"| ![After ({label})]({url['after', label]}) |")
            sections.append("\n".join(rows))
    except Exception as err:  # noqa: BLE001 - fail soft, by design
        warn(f"Screenshots couldn't be uploaded: {err}")
        return NO_SHOTS
    if shots.get("notes"):
        sections.append("\n".join(f"Note: {note}" for note in shots["notes"]))
    if shots.get("other_pages"):
        sections.append("Other pages affected (not shown): " + ", ".join(shots["other_pages"]))
    return "\n\n".join(sections)


def c1(issue, outcome, shots, pr_number, opening="Your change is ready for Julian's review."):
    """C1; C2 is C1 opening with "Updated after your reply:"."""
    outcome = outcome or {}
    parts = [f"{mention(issue)}{opening}",
             outcome.get("requester_summary") or "Julian will describe the change."]
    if outcome.get("sensitive"):
        parts.append(f"⚠ Sensitive: {outcome['sensitive']} — Julian will review this closely.")
    if outcome.get("requester_assumptions"):
        parts.append("Please check — I assumed:\n" +
                     "\n".join(f"• {a}" for a in outcome["requester_assumptions"]))
    parts += [CONFIRMATION, shots, f"PR #{pr_number} (for Julian)"]
    return "\n\n".join(parts)


def cmd_report(args):
    if args.mode not in ("implement", "revise"):
        raise SystemExit(f"unknown mode: {args.mode}")
    if args.mode == "revise":
        return report_revise(args)
    linear = Linear(Path(args.token_file).read_text().strip())
    han = han_number(os.environ["ISSUE_TITLE"])
    issue_number = int(os.environ["ISSUE_NUMBER"])
    issue = linear.issue(han)
    pr_info = read_json(args.pr, {})
    outcome = parse_outcome(os.environ.get("OUTCOME"))
    log(f"HAN-{han}: outcome {outcome['outcome'] if outcome else 'missing or invalid'}; "
        f"PR {('#%s' % pr_info['pr']['number']) if pr_info.get('pr') else 'none'}")

    # GitHub beats Claude's outcome: a PR is reported even if Claude said declined.
    if pr_info.get("pr"):
        if pr_info.get("guard") == "closed":
            linear.comment(issue, mention(issue) + c5_path_guard(pr_info["pr"]["number"],
                                                                 pr_info["offending"]))
        else:
            shots = shots_markdown(linear, han, args.shots)
            linear.comment(issue, c1(issue, outcome, shots, pr_info["pr"]["number"]))
        linear.assign_julian(issue)
    elif outcome and outcome["outcome"] == "declined" and outcome["requester_reason"]:
        runs = count_runs(issue_number)
        log(f"Runs so far: {runs} (cap {RUN_CAP})")
        reason = outcome["requester_reason"]
        if runs < RUN_CAP:
            linear.comment(issue, (
                f"{mention(issue)}Claude couldn't start on this request: {reason}\n\n"
                "Edit the request above to fix this, and Claude will try again a few minutes "
                "after your last change. Replies here aren't read."))
            linear.add_needs_info(issue)
        else:
            linear.comment(issue, (
                f"{mention(issue)}Claude couldn't do this request: {reason}\n\n"
                "Julian will take it from here."))
            linear.assign_julian(issue)
    else:
        # A missing or invalid outcome, `pr` with no PR, or `no_change`.
        linear.comment(issue, mention(issue) + C5)
        linear.assign_julian(issue)


def report_revise(args):
    """A revise run (ticket 07). GitHub beats Claude's outcome: a pushed
    change is reported even if Claude said otherwise."""
    linear = Linear(Path(args.token_file).read_text().strip())
    han = han_number(os.environ["ISSUE_TITLE"])
    issue = linear.issue(han)
    if not os.environ.get("REVISE_PR"):
        # The PR was merged or closed before the reply came. Not counted, no alert.
        linear.comment(issue, mention(issue) + C10)
        return
    pr_info = read_json(args.pr, {})
    outcome = parse_outcome(os.environ.get("OUTCOME"))
    moved = bool(pr_info.get("pr")) and pr_info.get("moved")
    log(f"HAN-{han}: revise outcome {outcome['outcome'] if outcome else 'missing or invalid'}; "
        f"PR #{os.environ['REVISE_PR']} head {'moved' if moved else 'unchanged or PR gone'}")
    if moved:
        if pr_info.get("guard") == "closed":
            linear.comment(issue, mention(issue) + c5_path_guard(pr_info["pr"]["number"],
                                                                 pr_info["offending"]))
        else:
            shots = shots_markdown(linear, han, args.shots)
            linear.comment(issue, c1(issue, outcome, shots, pr_info["pr"]["number"],
                                     opening="Updated after your reply:"))
        linear.assign_julian(issue)
    elif outcome and outcome["outcome"] == "declined" and outcome["requester_reason"]:
        linear.comment(issue, f"{mention(issue)}I couldn't make that change: "
                              f"{outcome['requester_reason']} Reply again with more detail.")
    elif outcome and outcome["outcome"] == "no_change":
        log("no_change: nothing posted")
    else:
        # Gap-filled: `pr` with nothing pushed, or no valid outcome.
        linear.comment(issue, mention(issue) + C5)
        linear.assign_julian(issue)


def cmd_mint(args):
    han = han_number(os.environ.get("ISSUE_TITLE")) if os.environ.get("ISSUE_TITLE") else None
    try:
        token, expires_in = mint_token()
    except LinearError as err:
        warn(str(err))
        raise_alert("workflow-failed", han, str(err))
        set_output("minted", "false")
        return
    write_token(args.out, token)
    set_output("minted", "true")
    log(f"Linear token minted (expires in {expires_in} s)")


def cmd_needs_julian(args):
    """A run failed or was cancelled: C5 and Julian assigned (if a token can
    be minted), and a workflow-failed alert either way."""
    han = han_number(os.environ["ISSUE_TITLE"])
    claude = os.environ.get("CLAUDE_RESULT") or "unknown"
    claude_job = os.environ.get("MODE") or "implement"
    job = os.environ.get("JOB_STATUS") or "unknown"
    if claude != "success":
        what = f"the Claude run ({claude_job} job) ended as {claude}"
    elif job == "cancelled":
        what = "the run was cancelled while reporting"
    else:
        what = "a reporting step failed"
    try:
        token, _ = mint_token()
        write_token(args.token_file, token)
        linear = Linear(token)
        issue = linear.issue(han)
        linear.comment(issue, mention(issue) + C5)
        linear.assign_julian(issue)
        raise_alert("workflow-failed", han, f"claude.yml: {what}; posted C5 in Linear")
    except Exception as err:  # noqa: BLE001 - the alert must still fire
        warn(f"Couldn't post to Linear: {err}")
        raise_alert("workflow-failed", han, f"claude.yml: {what}; couldn't post to Linear ({err})")


def cmd_revoke(args):
    """Best effort: never fails the step."""
    for name in args.files:
        path = Path(name)
        if not path.exists():
            continue
        try:
            token = path.read_text().strip()
            fields = {"token": token, "token_type_hint": "access_token"}
            for key, env in (("client_id", "LINEAR_CLIENT_ID"), ("client_secret", "LINEAR_CLIENT_SECRET")):
                if os.environ.get(env):
                    fields[key] = os.environ[env]
            status, data, _ = http("POST", f"{LINEAR_API}/oauth/revoke",
                                   data=urllib.parse.urlencode(fields).encode(), headers={
                                       "Content-Type": "application/x-www-form-urlencoded",
                                       "Authorization": f"Bearer {token}"})
            if status < 300:
                log(f"Revoked the Linear token in {path.name} (HTTP {status})")
            else:
                warn(f"Revoking the Linear token in {path.name}: HTTP {status} {data[:200]!r}")
        except Exception as err:  # noqa: BLE001
            warn(f"Revoking the Linear token in {path.name}: {err}")
        finally:
            path.unlink(missing_ok=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="command", required=True)
    sub.add_parser("lookup-pr")
    p = sub.add_parser("find-pr")
    p.add_argument("--mode", default="implement", choices=("implement", "revise"))
    p.add_argument("--out", required=True)
    p = sub.add_parser("shoot")
    p.add_argument("--pr", required=True)
    p.add_argument("--out", required=True)
    p = sub.add_parser("mint")
    p.add_argument("--out", required=True)
    p = sub.add_parser("report")
    p.add_argument("--mode", required=True)
    p.add_argument("--token-file", required=True)
    p.add_argument("--pr", required=True)
    p.add_argument("--shots")
    p = sub.add_parser("needs-julian")
    p.add_argument("--token-file", required=True)
    p = sub.add_parser("revoke")
    p.add_argument("files", nargs="+")
    args = ap.parse_args()
    {"lookup-pr": cmd_lookup_pr, "find-pr": cmd_find_pr, "shoot": cmd_shoot, "mint": cmd_mint, "report": cmd_report,
     "needs-julian": cmd_needs_julian, "revoke": cmd_revoke}[args.command](args)


if __name__ == "__main__":
    main()
