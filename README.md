# hanku-web

A static rebuild of [hanku.com](https://hanku.com) in hand-written HTML, CSS, and
JavaScript. The original is a WordPress/Avada site; this is the same design with
none of the runtime — plain files nginx can serve directly.

## Layout

```
.
├── config.yml                 ← ALL configuration: domain, forms, payment links
├── Makefile                   ← every command; `make` lists them
│
├── index.html                 ← generated pages (this is what gets deployed)
├── about-us/index.html
├── corporate-ai-training/index.html
├── corporate-ai-training/enroll-now/index.html
├── enroll-now/index.html
├── intro-to-ai/index.html
├── foundations-for-ai/index.html
├── applied-machine-learning/index.html
├── agents-camp/index.html
├── terms/index.html
├── privacy/index.html
├── thank-you/index.html
├── message-received/index.html
├── no-seats-available/index.html
├── 404.html
│
├── assets/
│   ├── css/main.css           ← the whole stylesheet, one file
│   ├── js/main.js             ← nav toggle, accordions, payment reference
│   ├── fonts/                 ← Garet (headings), Bricolage Grotesque (body)
│   ├── img/
│   └── video/                 ← hero background loops
│
├── src/                       ← sources for the generated pages
│   ├── layout.html            ← the <html> shell
│   ├── partials/              ← header, footer, shared form fragments
│   └── pages/                 ← one fragment per page, with metadata
│
├── build.py                   ← assembles src/ into the pages above
├── deployment/                ← Ansible: provisions the server, publishes
└── docs/geoip-pricing.md      ← why payments are routed by country
```

## Configuration

Everything that varies lives in [`config.yml`](config.yml) — the domain, the
form endpoint and access key, and the Stripe/Razorpay link for each course in
each country. Both halves of the system read it: `build.py` for the site,
Ansible for the server.

Change a value there and run the matching target; no other file needs editing.

```yaml
site:
  domain: hanku.compgeom.com
  url: https://hanku.compgeom.com

forms:
  action: https://api.web3forms.com/submit
  access_key: "…"

payments:
  courses:
    - key: intro-to-ai
      name: Intro to AI
      default: https://buy.stripe.com/…     # everyone except India
      india:   https://…razorpay…/view?…    # India
```

`default` must always be the higher-priced link — every geolocation failure
lands there, and overcharging is refundable where undercharging is not.

## Editing

Page bodies live in `src/pages/`. Each starts with a metadata comment:

```html
<!--
out: about-us/index.html      ← where the built file goes
path: /about-us/              ← canonical URL
title: About Hanku – …
description: …
nav: about                    ← which nav item gets aria-current
-->
```

`{{include: partials/notify-form.html}}` pulls in a shared fragment. The header
and footer are injected automatically.

After editing anything under `src/`, regenerate the pages:

```sh
python3 build.py
```

`build.py` is stdlib-only — no dependencies, no build toolchain. Editing
`assets/css/main.css` or `assets/js/main.js` needs no build step at all.

## Preview locally

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>. (Directory URLs like `/about-us/` resolve to
`index.html`, the same way nginx will serve them.)

## Deploy

Ansible provisions the server and publishes the site. It works on a fresh
Ubuntu machine — nginx, fail2ban, GeoIP2 and a TLS certificate are all
installed by the playbook.

```sh
make check      # dry run: shows every change, makes none
make deploy     # provision + publish
make verify     # probe the live site from outside
```

Always run `make check` and review its output before running `make deploy`.

Narrower targets for everyday work:

| Command | Does |
|---|---|
| `make site` | Content only — no server changes, fastest |
| `make config` | Re-render nginx config and reload, no file sync |
| `make tls` | Obtain or renew the certificate |
| `make ping` | Check SSH reachability |

`make` on its own lists everything. Full detail, including the certificate
ordering and the guard rails, is in
[deployment/README.md](deployment/README.md).

## Reviewing teammate requests

Salespeople ask for website changes through the "Website change request" form
in Linear. The bridge turns each request into a GitHub issue here, and Claude
opens a PR for it (`[HAN-123] …`, prefixed `⚠` for a sensitive change). Claude
posts the change, with before/after screenshots, as a comment on the Linear
request, and the requester can 👍 it or reply.

- **Before merging,** open the Linear request and check for a 👍 or replies.
  When Claude has revised the PR after a reply, the request has an "Updated
  after your reply:" comment and the PR has new commits on the same branch.
- **Merge, then run `make deploy` in the same sitting,** so a request marked
  Done in Linear is live on the site.
- **If you close a PR without a replacement,** move the Linear request to
  **Canceled** and add a one-line comment telling the requester why.
- **To fix a PR yourself,** edit the branch by hand or run Claude Code locally
  on it. There is no `@claude` trigger on PRs.
- **Alerts** arrive here as issues titled `bridge-alert: <kind>`, assigned to
  you. Closing an error alert (`token-mint`, `bridge-error`,
  `workflow-failed`) is your acknowledgment. The health workflow closes
  `bridge-down` and `webhook-disabled` itself once they recover.

## Enrollment links

The "Enroll Now" buttons point at paths on our own site, not at a payment
provider:

```html
<a class="btn" href="/pay/intro-to-ai">Enroll Now</a>
```

nginx reads the visitor's country and redirects — India to Razorpay (INR
pricing), everyone else to Stripe (USD). The real payment URLs live only in
`geoip.conf` on the server, so the Razorpay link never appears in the HTML.

A course page names its course with `enroll: <key>` in its metadata and
writes its buttons' link via `{{enroll_url}}`. Today that link is the free
registration page, `/register/?course=<key>`, for an **open** course (listed in
`registration.open_courses` in `config.yml`). A closed course's "Enroll Now"
buttons become "Coming soon" text, and its "Need Help Registering?" section is
left out. `{{enroll_now_url}}` (the header and footer
"Enroll Now") goes to the only open course's registration page, or to
`/enroll-now/` when several are open. The `/pay/<key>` routes stay live in
nginx, unlinked.

To change a payment URL, edit `/etc/nginx/conf.d/00-geoip.conf` on the server
and reload nginx — the site does not need rebuilding.

Setup and the reasoning behind it: `docs/geoip-pricing.md`.

Note: `/pay/*` only works on the real server. Locally those links 404, because
`python3 -m http.server` has no nginx behind it.

## Forms

Five contact forms — two on the home page, one in the "Need Help Registering?"
panel on each course page. They post directly to a hosted form service, so
there is no backend to run and no JavaScript involved: the form still submits
with scripts blocked.

Configured in `build.py`:

```python
FORM_ACTION = "https://api.web3forms.com/submit"
FORM_KEY = "REPLACE_WITH_FORM_ACCESS_KEY"
```

Get a free access key from <https://web3forms.com> (enter `info@hanku.com`; the
key arrives by email, no account needed), paste it into `FORM_KEY`, rebuild.
While the key is a placeholder the build says so:

```
note: FORM_KEY is a placeholder — contact forms will not deliver
```

To switch provider — Formspree, Basin, Getform all work the same way — change
`FORM_ACTION`, and the field names in `src/partials/form-hidden.html` if they
differ.

On success the visitor lands on `/message-received/`.

### The post-payment page

`/thank-you/` is where Stripe and Razorpay should send buyers after a
successful payment. **Set that redirect in both dashboards** — nothing on the
site links to the page, so without it buyers never see it:

| Provider | Where |
|---|---|
| Stripe | Payment Link → *After payment* → *Don't show confirmation page* → redirect to `https://hanku.compgeom.com/thank-you/` |
| Razorpay | Payment Page / Link settings → redirect or callback URL → the same address |

The page asks for the Google account the student will use for Classroom, and
carries the "no Google account?" path for anyone who needs to create one. That
form posts to its own endpoint, kept separate from the contact forms:

```python
CLASSROOM_FORM_ACTION = "https://api.web3forms.com/submit"
```

When the Python backend exists, change that one line and remove the Web3Forms
hidden fields from `src/pages/thank-you.html`. Nothing else moves.

### Spam protection

`src/partials/form-hidden.html` carries two honeypot fields, hidden from people
and from screen readers, that naive bots fill in: `botcheck` (what Web3Forms
checks) and `_gotcha` (Formspree's name). Both are included so switching
provider needs no markup change. That plus the provider's own filtering handles
ordinary spam.

If spam does get through, add Cloudflare Turnstile — a free, mostly invisible
captcha. It is one script tag and one div in `form-hidden.html`, no other
changes.

## Notes on fidelity

- Colours, type scale, and spacing were read off the live site's computed styles,
  so the rendering matches closely at 1440px and reflows sensibly below that.
- Fonts are self-hosted; nothing is fetched from a third party at runtime. Garet
  is a licensed typeface — confirm the licence covers self-hosting before going
  live.
- The original's WordPress extras (WooCommerce, analytics, geolocation variants,
  Revolution Slider) are intentionally gone.
- Hero videos are the original MP4s, about 19 MB combined. If page weight
  matters more than exactness, swap them for poster images.
