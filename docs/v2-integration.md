# Hanku v2 — brief for `claude -c`

Paste this file (or point Claude Code at it) in the repo root. It describes a complete task: ship the v2 redesign at `https://hanku.com/v2/` as an A/B test surface alongside the current site.

**Primary metric:** Calendly booking started, plus payment-link clicked. Everything below is in service of measuring those two on both designs.

---

## 1. What you are given

A `v2/` directory containing production-ready source in this repo's own idiom (HTML-comment front-matter, `{{include: …}}`, `{{form_action}}`, `{{active_*}}`):

```
v2/
  layout.html                      # v2 page shell — loads main.css then v2.css, body class="v2"
  index.html                       # homepage — REFERENCE IMPLEMENTATION, read this first
  partials/header.html             # masthead + topbar, /v2/-scoped links
  partials/footer.html
  partials/help-registering.html   # v2 form, reuses partials/form-hidden.html
  assets/css/v2.css                # the whole design system, scoped to .v2
  assets/js/v2-nav.js              # mobile drawer + accordions, ~30 lines, no deps
```

Copy them to the paths your build expects. `v2.css` and `v2-nav.js` belong beside the existing assets (`/assets/css/v2.css`, `/assets/js/v2-nav.js`); the CSS is namespaced under `.v2` so it cannot affect the live site.

## 2. Design system (already implemented in `v2.css`)

Brand colors are unchanged — purple `#8a2be2`, blue `#0047ab`, ink `#1a1a1a`. What changed: gradient buttons, card shadows and rounded corners are gone; structure is carried by 1px hairlines (`#dcdad1`) on off-white paper (`#f6f6f3`), with alternating `#1a1a1a` bands. Labels, nav, buttons and numbering are IBM Plex Mono, uppercase, wide-tracked. Headings are Garet (falls back to Bricolage Grotesque). Photography is grayscale + slight contrast.

Class vocabulary: `.section` / `.section--dark`, `.split`, `.stack`, `.eyebrow`, `.lead`, `.muted`, `.pull`, `.meta`, `.btn` (+ `--purple`, `--ghost`, `--on-dark`, `--outline-light`), `.hero` / `.hero--tall` / `.hero--band` / `.hero-split`, `.spec-strip`, `.tracks` / `.track`, `.spec` / `.spec__row`, `.rules`, `.steps`, `.modules` / `.module`, `.cards` / `.course-card`, `.outcomes` / `.outcome`, `.media`, `.framed`, `.boxed`, `.chips` / `.chip`, `.news`, `.accordion`, `.form` / `.form--on-dark`, `.contact`.

**Fonts:** v2 adds IBM Plex Mono. Self-host it like the others — put `IBMPlexMono-Regular.woff2` and `-Medium.woff2` in `/assets/fonts/` and add the `@font-face` blocks (the layout already preloads Regular). Do **not** add a Google Fonts link; it costs a third-party round trip that v1 doesn't pay and would bias the test.

## 3. Pages to build

`v2/index.html` is done and demonstrates every pattern. Port the remaining nine by converting each existing template's content into the v2 class vocabulary. Content is already written — take the copy from the corresponding prototype file listed in the right column (these live outside the repo; ask for them if you don't have them, or lift the copy from the existing templates and apply the new structure).

| Build this | From this template | Front-matter `nav:` |
| --- | --- | --- |
| `v2/about-us.html` | `about-us.html` | `about` |
| `v2/hiring-partners.html` | `hiring-partners.html` | `hiring` |
| `v2/job-seekers.html` | `job-seekers.html` | `jobseekers` |
| `v2/enroll-now.html` | `enroll-now.html` | `enroll` |
| `v2/foundations-for-ai.html` | `foundations-for-ai.html` | `enroll` |
| `v2/intro-to-ai.html` | `intro-to-ai.html` | `enroll` |
| `v2/applied-machine-learning.html` | `applied-machine-learning.html` | `enroll` |
| `v2/corporate-ai-training.html` | `corporate-ai-training.html` | `corporate` |
| `v2/agents-camp.html` | `agents-camp.html` | (none) |

Each needs front-matter in the existing format, with `out:` and `path:` under `v2/`, plus `layout: v2/layout.html`:

```html
<!--
out: v2/hiring-partners/index.html
path: /v2/hiring-partners/
title: Hiring Partners – Hanku
description: …
layout: v2/layout.html
nav: hiring
-->
```

Structural mapping from the old markup:

- `.hero.hero--band` + `.hero__overlay--blue` for inner-page heroes (video stays `/assets/video/12955464-hd_1920_1080_24fps.mp4`).
- `.hero-split` for the three course pages (text left, image right).
- Old `ul.checklist` becomes either `.rules` (flat hairline rows) or `.steps` (numbered, for processes like "How hiring works" and "How it works") or `.spec` (`<dl>`, for labelled facts). Pick by content: a process gets `.steps`, labelled attributes get `.spec`, a plain list gets `.rules`.
- Old `.grid.grid--split` becomes `.split`; `.media-cover` / `.media-fill` become `.media`.
- `.section--dark` on every other section for rhythm — never two adjacent.
- Course pages end with `{{include: v2/partials/help-registering.html}}` then a `.framed` CTA row.
- The accordion bodies from `partials/accordions/*.html` were not available when the redesign was made, so course pages carry an `.outcomes` grid where they belong. Put the real accordions back in that slot using the `.accordion` classes.

**All internal links must stay inside `/v2/`.** A visitor who clicks through to a v1 page mid-session corrupts the experiment. Audit for this at the end: no `href="/about-us/"` etc. anywhere in `v2/`.

Set `<meta name="robots" content="noindex, nofollow">` (already in `v2/layout.html`) and make sure `/v2/` is excluded from `sitemap.xml`.

## 4. Routing — the actual A/B split

Serve both designs at `/` with a sticky cookie, so the URL never reveals the variant and no redirect is involved.

Implement at the edge — Cloudflare Worker, Netlify Edge Function or Vercel middleware, whichever matches this repo's deploy:

1. On a request to a v1 path, read cookie `hanku_ab`.
2. If absent, assign `a` or `b` 50/50, set the cookie (`Path=/`, `Max-Age` ≥ 30 days, `SameSite=Lax`).
3. If bucket `b`, rewrite (do **not** redirect) the request to the `/v2/` equivalent of the path.
4. Always echo the bucket back in a response header (`x-hanku-ab`) so analytics and debugging can read it.
5. Exempt `/v2/` itself from rewriting so the design can be reviewed directly, and exempt asset paths.

Bots should not be bucketed — pass known crawler user-agents straight to v1.

## 5. Instrumentation — this is the part that determines whether the test is worth running

Both designs must emit the same events, or the comparison is meaningless. Add a small shared script loaded by **both** layouts:

- Every Calendly link (`https://calendly.com/hanku-info/30min`) fires `calendly_click` with the variant and the source section.
- Payment-link clicks fire `payment_click` with the same fields.
- Form submits fire `form_submit` with the form name.

To make that cheap, every CTA in the v2 templates already carries a `data-cta` attribute (`hero-hiring`, `calendly-verified`, `enroll-tracks`, `form-corporate`, …). **Add matching `data-cta` attributes to the equivalent CTAs in the v1 templates** — same names for the same intent — so the two variants are directly comparable section by section. The script can then be one delegated listener:

```js
document.addEventListener('click', function (e) {
  var el = e.target.closest('[data-cta]');
  if (!el) return;
  track(el.href && el.href.indexOf('calendly.com') > -1 ? 'calendly_click' : 'cta_click', {
    cta: el.dataset.cta,
    variant: window.__HANKU_AB || 'a'
  });
});
```

Set `window.__HANKU_AB` from the edge function (inject it, or read the cookie client-side).

Note the honest caveat: `calendly_click` measures intent to book, not a completed booking. If Calendly's own conversion tracking or webhook can be wired to the variant, do that too — otherwise report the click as the primary metric and say so.

## 6. Ship order

1. Copy `v2/` in, wire the layout, self-host IBM Plex Mono, build — confirm `/v2/` renders.
2. Port the nine remaining pages; audit that no link escapes `/v2/`.
3. Add `data-cta` to v1 CTAs + the shared tracking script to both layouts. Deploy this and let it run — **baseline data on v1 only, no split yet.**
4. Once the baseline shows the event volume is sufficient to detect a difference, enable the edge split.

Step 3 before step 4 matters: without a baseline there is nothing to compare against, and at low traffic the split may never reach significance — better to learn that before splitting.

## 7. Known open items

- **Garet** — the redesign was built with Bricolage as a stand-in because Garet isn't publicly available. `v2.css` lists Garet first in `--font-display`, so it picks up the self-hosted file automatically. Check the heading weight reads as intended once it loads.
- **Course accordions** — see §3.
- **Hero video** is reused from v1 unchanged, so it isn't a variable in the test.
