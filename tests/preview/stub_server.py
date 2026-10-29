"""Local preview of /register/ with Google sign-in and the backend stubbed.

    make preview-stub                 (builds first; port 8080, or STUB_PORT=…)
    python3 tests/preview/stub_server.py [port] [site root]

Serves the built site from the repo root, like `make preview`. Only while
serving, and only in the responses it sends, it:
  - points the page's lookup and registration URLs at /__stub/... endpoints,
  - swaps Google's GIS script for a fake "Continue with Google" button,
  - answers /geo/country (nginx's GeoIP endpoint in prod),
  - adds a control panel to pick what the fake backend answers.
No file is changed. Every screen of the registration page can be reached from
the panel, without Google or the real backend. Dev only: stdlib + PyYAML, and
tests/ is never deployed.
"""
import base64, html, http.server, json, pathlib, re, sys, time, urllib.parse
import yaml

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
# An optional second argument serves another built checkout: the screenshot
# step (.github/scripts/report_to_linear.py) runs main's copy of this file
# against the before and after trees.
REPO = pathlib.Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else pathlib.Path(__file__).resolve().parents[2]
COURSES = {c["key"]: c["name"] for c in yaml.safe_load((REPO / "config.yml").read_text())["payments"]["courses"]}


def open_courses():
    """The courses the built page accepts (data-courses); the rest redirect."""
    page = (REPO / "register/index.html").read_text(encoding="utf-8")
    return json.loads(html.unescape(re.search(r'data-courses="([^"]*)"', page).group(1)))


JOIN_URL = "https://classroom.google.com/c/ODc2MjI0NTYyNjE1?cjc=t7yahbkd"
CLASS_URL = "https://classroom.google.com/c/ODc2MjI0NTYyNjE1"

CONFIG = {
    "gsi": "ok",                 # ok | blocked
    "email": "asha.rao@gmail.com",
    "name": "Asha Rao",
    "expiry": "valid",           # valid | expiring
    "lookup": "not_registered",
    "submit": "invited",
    "field": "contact_number",
    "geo": "US",                 # what /geo/country answers; empty → 404
}
LOG = []

LOOKUP = {
    "not_registered": "Not registered → Your details",
    "registered": "Registered (invite sent) → You're already registered",
    "in_class": "Already a student → You're already in the class",
    "join_link": "Join link → Join your class",
    "401": "401 → back to sign-in with message",
    "401_html": "401, not JSON → sign-in, expired message",
    "503": "503 → Your details (no error)",
    "429": "429 HTML → Your details (no error)",
    "network": "Network error → Your details (no error)",
    "slow": "No answer for 16 s → timeout → Your details",
}
SUBMIT = {
    "invited": "Invite sent → Check your email",
    "in_class": "Already a student → You're already in the class",
    "join_link": "Join link → Join your class",
    "422_field": "422 on a field → error under that field",
    "422_top": "422 without field → error at top of form",
    "401": "401 → back to sign-in with message",
    "503_transient": "503 transient → message at top",
    "503_permanent": "503 permanent → message at top",
    "429": "429 HTML → generic error",
    "network": "Network error → generic error",
    "slow": "No answer for 46 s → timeout → generic error",
}
# Field names the backend can put in a 422's `field`. The last two have no
# input on the page, so the page shows their message at the top of the form.
FIELDS = ["full_name", "contact_number", "university_name", "degree_program", "graduated",
          "academic_year", "semester", "university_email", "terms_accepted", "course_key", "terms_version"]


def email_from(body):
    try:
        seg = body["credential"].split(".")[1]
        return json.loads(base64.urlsafe_b64decode(seg + "=" * (-len(seg) % 4)))["email"]
    except Exception:
        return CONFIG["email"]


def outcome(result, body):
    out = {"result": result, "email": email_from(body),
           "course_name": COURSES.get(body.get("course_key"), next(iter(open_courses().values())))}
    if result == "in_class":
        out["class_url"] = CLASS_URL
    if result in ("invited_lookup", "join_link"):
        out["join_url"] = JOIN_URL
    if result == "invited_lookup":
        out["result"] = "invited"
    return out


def err(code, message, field=None):
    e = {"code": code, "message": message}
    if field:
        e["field"] = field
    return {"error": e}


EXPIRED = "Your Google sign-in has expired. Please sign in again."


def lookup_response(mode, body):
    return {
        "not_registered": (200, {"result": "none"}),
        "registered": (200, outcome("invited_lookup", body)),
        "in_class": (200, outcome("in_class", body)),
        "join_link": (200, outcome("join_link", body)),
        "401": (401, err("GOOGLE_AUTH_REQUIRED", EXPIRED)),
        "401_html": (401, None),
        "503": (503, err("ENROLLMENT_FAILED", "We couldn't send your invitation right now. Please try again in a few minutes.")),
        "429": (429, None),
        "network": ("drop", None),
        "slow": ("sleep", 16),
    }[mode]


def submit_response(mode, body):
    return {
        "invited": (200, outcome("invited", body)),
        "in_class": (200, outcome("in_class", body)),
        "join_link": (200, outcome("join_link", body)),
        "422_field": (422, err("VALIDATION_ERROR", f"(stub) The backend rejected {CONFIG['field']}.", CONFIG["field"])),
        "422_top": (422, err("VALIDATION_ERROR", "Please reload the page and try again.", "body")),
        "401": (401, err("GOOGLE_AUTH_REQUIRED", EXPIRED)),
        "503_transient": (503, err("ENROLLMENT_FAILED", "We couldn't send your invitation right now. Please try again in a few minutes.")),
        "503_permanent": (503, err("ENROLLMENT_FAILED", "We couldn't send your invitation. Our team has been notified and will contact you.")),
        "429": (429, None),
        "network": ("drop", None),
        "slow": ("sleep", 46),
    }[mode]


GSI_STUB = """
window.google = {accounts: {id: {
  initialize(o) { window.__stubCallback = o.callback; },
  renderButton(el) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'stub-gsi';
    b.innerHTML = '<span>G</span> Continue with Google <em>(stub)</em>';
    b.onclick = async () => {
      const c = await (await fetch('/__stub/config')).json();
      const enc = o => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o))))
        .replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
      const exp = Math.floor(Date.now()/1000) + (c.expiry === 'expiring' ? 30 : 3600);
      window.__stubCallback({credential: enc({alg:'none'}) + '.' + enc({email:c.email, name:c.name, exp, email_verified:true}) + '.stub'});
    };
    el.appendChild(b);
  },
  prompt() {}, disableAutoSelect() {},
}}};
"""


def panel():
    def select(key, options):
        opts = "".join(f'<option value="{k}">{v}</option>' for k, v in options.items())
        return f'<select data-key="{key}">{opts}</select>'
    fields = {f: f for f in FIELDS}
    return f"""
<style>
  #stub-panel {{ position: fixed; right: 12px; bottom: 12px; z-index: 9999; width: 340px; max-height: 85vh; overflow: auto;
    background: #fff8d6; border: 2px solid #c9a400; border-radius: 10px; padding: 10px 12px; font: 13px/1.35 system-ui, sans-serif;
    color: #222; box-shadow: 0 6px 24px rgba(0,0,0,.25); }}
  #stub-panel h2 {{ font: 700 14px system-ui; margin: 0 0 6px; text-transform: none; }}
  #stub-panel label {{ display: block; margin: 6px 0 2px; font-weight: 600; }}
  #stub-panel select, #stub-panel input {{ width: 100%; padding: 4px 6px; font: 13px system-ui; border: 1px solid #999; border-radius: 4px; }}
  #stub-panel .row {{ display: flex; gap: 6px; }} #stub-panel .row > * {{ flex: 1; }}
  #stub-panel button {{ margin-top: 8px; padding: 6px 10px; font: 600 13px system-ui; cursor: pointer; }}
  #stub-panel pre {{ white-space: pre-wrap; word-break: break-all; background: #fff; border: 1px solid #ddd; padding: 6px; max-height: 160px; overflow: auto; font-size: 11px; }}
  #stub-panel.min > :not(h2) {{ display: none; }}
  .stub-gsi {{ display: inline-flex; gap: 10px; align-items: center; padding: 10px 22px; border: 1px solid #dadce0; border-radius: 999px;
    background: #fff; font: 500 15px system-ui; color: #3c4043; cursor: pointer; }}
  .stub-gsi span {{ font-weight: 700; color: #4285f4; }} .stub-gsi em {{ color: #b06000; font-size: 12px; }}
</style>
<aside id="stub-panel" aria-label="Preview stub controls">
  <h2>Preview stub <button type="button" id="stub-min" style="float:right;margin:0">–</button></h2>
  <div>Pick what the fake backend answers, then sign in with the stub button.</div>
  <label>Lookup after sign-in</label>{select("lookup", LOOKUP)}
  <label>Register button</label>{select("submit", SUBMIT)}
  <label>…field for "422 on a field"</label>{select("field", fields)}
  <div class="row">
    <div><label>Email</label><input data-key="email"></div>
    <div><label>Name</label><input data-key="name"></div>
  </div>
  <div class="row">
    <div><label>Token</label><select data-key="expiry"><option value="valid">valid 1 h</option><option value="expiring">expires in 30 s</option></select></div>
    <div><label>Google script</label><select data-key="gsi"><option value="ok">loads</option><option value="blocked">blocked</option></select></div>
  </div>
  <label>Visitor country for the phone code (/geo/country; empty = no answer)</label><input data-key="geo" maxlength="2">
  <div class="row">
    <button type="button" id="stub-restart">Restart flow</button>
    <select id="stub-course" style="margin-top:8px"></select>
  </div>
  <label>Last requests to the fake backend</label><pre id="stub-log">(none yet)</pre>
</aside>
<script>
(async () => {{
  const panel = document.getElementById('stub-panel');
  const cfg = await (await fetch('/__stub/config')).json();
  for (const el of panel.querySelectorAll('[data-key]')) {{
    el.value = cfg[el.dataset.key];
    el.addEventListener('change', () => fetch('/__stub/config', {{method: 'POST', body: JSON.stringify({{[el.dataset.key]: el.value}})}}));
  }}
  const courseSel = document.getElementById('stub-course');
  const courses = {json.dumps({**{k: v for k, v in open_courses().items()},
                                 **{k: v + " (closed → redirect)" for k, v in COURSES.items() if k not in open_courses()},
                                 "": "(no ?course → redirect)", "typo": "(unknown → redirect)"})};
  const here = new URLSearchParams(location.search).get('course') ?? '';
  for (const [k, v] of Object.entries(courses)) courseSel.add(new Option('?course=' + (k || '') + '  ' + v, k));
  courseSel.value = here;
  document.getElementById('stub-restart').onclick = () => {{
    location.href = '/register/' + (courseSel.value ? '?course=' + courseSel.value : '');
  }};
  document.getElementById('stub-min').onclick = () => panel.classList.toggle('min');
  setInterval(async () => {{
    const log = await (await fetch('/__stub/log')).json();
    document.getElementById('stub-log').textContent = log.length ? log.slice(-4).reverse().map(e => e).join('\\n\\n') : '(none yet)';
  }}, 1000);
}})();
</script>
"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(REPO), **kw)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass

    def send_body(self, status, ctype, data):
        data = data.encode() if isinstance(data, str) else data
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/__stub/config":
            return self.send_body(200, "application/json", json.dumps(CONFIG))
        if path == "/__stub/log":
            return self.send_body(200, "application/json", json.dumps(LOG))
        if path == "/geo/country":
            if not CONFIG["geo"]:
                return self.send_body(404, "text/plain", "")
            return self.send_body(200, "text/plain", CONFIG["geo"].upper())
        if path == "/__stub/gsi.js":
            if CONFIG["gsi"] == "blocked":
                return self.send_body(404, "text/plain", "blocked by the stub")
            return self.send_body(200, "text/javascript", GSI_STUB)
        if path in ("/register/", "/register/index.html"):
            page = (REPO / "register/index.html").read_text(encoding="utf-8")
            page = re.sub(r'data-api-url="[^"]*"', 'data-api-url="/__stub/registrations"', page)
            page = re.sub(r'data-lookup-url="[^"]*"', 'data-lookup-url="/__stub/lookup"', page)
            page = page.replace("</body>", panel() + "</body>")
            return self.send_body(200, "text/html; charset=utf-8", page)
        if path == "/assets/js/register.js":
            js = (REPO / "assets/js/register.js").read_text(encoding="utf-8")
            js = js.replace('"https://accounts.google.com/gsi/client"', '"/__stub/gsi.js"')
            return self.send_body(200, "text/javascript", js)
        return super().do_GET()

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if path == "/__stub/config":
            CONFIG.update(json.loads(raw or b"{}"))
            return self.send_body(204, "text/plain", b"")
        if path not in ("/__stub/lookup", "/__stub/registrations"):
            return self.send_body(404, "text/plain", "not found")
        body = json.loads(raw or b"{}")
        shown = {k: (v[:12] + "…" if k == "credential" else v) for k, v in body.items()}
        is_lookup = path.endswith("lookup")
        mode = CONFIG["lookup" if is_lookup else "submit"]
        status, resp = (lookup_response if is_lookup else submit_response)(mode, body)
        LOG.append(f"{time.strftime('%H:%M:%S')} POST {'lookup' if is_lookup else 'registrations'} [{mode}]\n{json.dumps(shown)}")
        del LOG[:-20]
        if status == "drop":
            self.close_connection = True
            self.connection.close()
            return
        if status == "sleep":
            time.sleep(resp)
            self.close_connection = True
            return
        if resp is None:
            return self.send_body(status, "text/html", "<html><body>stub: not JSON</body></html>")
        return self.send_body(status, "application/json", json.dumps(resp))


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    first = next(iter(open_courses()))
    print(f"stub preview → http://localhost:{PORT}/register/?course={first}", flush=True)
    server.serve_forever()
