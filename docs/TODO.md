
# v2 A/B test — remaining work

Tracks the ship order in [v2-integration.md](v2-integration.md). Steps 1 and 2 are
done; what follows is everything still outstanding, in the order it should happen.

## Done

- [x] **Step 1 — v2 wired in.** All ten pages live in `src/pages/v2/`, build cleanly
      via `build.py`, and render under `/v2/`. IBM Plex Mono is self-hosted
      (`assets/fonts/`, `@font-face` in `assets/css/v2.css`, preloaded by
      `src/v2/layout.html`) — no Google Fonts round trip, so the font loading cost
      is not a variable in the test.
- [x] **Step 2 — pages ported and audited.** No `href` in `src/pages/v2/` or
      `src/v2/` escapes `/v2/`, so a bucketed visitor cannot fall through to v1
      mid-session.

## Step 3 — instrumentation (next, and blocking step 4)

Both designs must emit the same events or the comparison means nothing. v2 already
carries `data-cta` on every CTA (~45 across pages and partials); v1 carries none.

- [ ] **Add `data-cta` to the v1 CTAs**, reusing the v2 names for the same intent
      (`hero-hiring`, `calendly-verified`, `enroll-tracks`, `form-corporate`, …).
      Touches `src/pages/*.html`, `src/partials/`, `src/layout.html`. Matching names
      are what make the two variants comparable section by section.
- [ ] **Write the shared tracking script.** One delegated click listener emitting
      `calendly_click`, `payment_click` and `cta_click` with `{cta, variant}`, plus
      `form_submit` with the form name. `assets/js/` currently holds only `main.js`
      and `v2-nav.js`.
- [ ] **Load it from both layouts** — `src/layout.html` and `src/v2/layout.html`.
- [ ] **Decide where events go.** No analytics provider is wired up anywhere in the
      repo, so `track()` has no destination yet. This is a prerequisite, not a
      detail: without it the script is a no-op and step 4 has nothing to compare.
- [ ] **Set `window.__HANKU_AB`** so events carry the variant. Until the split
      exists every visitor is bucket `a`, which is correct for the baseline.
- [ ] **Deploy and let it run — baseline on v1 only, no split yet.** The point is to
      learn whether event volume can detect a difference at all before splitting.

## Step 4 — the split (only after the baseline says it is worth running)

- [ ] **Rewrite §4 of `v2-integration.md`.** It assumes a Cloudflare Worker, Netlify
      Edge Function or Vercel middleware. None apply: this site is static files
      rsynced to nginx on a Linode box by Ansible. The mechanism has to be nginx
      `split_clients` + a cookie + `rewrite`, in
      `deployment/roles/nginx/templates/site.conf.j2`. Same behaviour, different
      implementation — worth correcting in the doc before anyone builds from it.
- [ ] **Implement the split in nginx.** Read cookie `hanku_ab`; if absent assign
      `a`/`b` 50/50 and set it (`Path=/`, `Max-Age` ≥ 30 days, `SameSite=Lax`); if
      `b`, internally rewrite to the `/v2/` equivalent — a rewrite, never a
      redirect, so the URL never reveals the variant.
- [ ] **Echo the bucket** back as an `x-hanku-ab` response header for analytics and
      debugging.
- [ ] **Exempt `/v2/` itself and the asset paths** from rewriting, so the design can
      still be reviewed directly.
- [ ] **Pass known crawler user-agents straight to v1** — bots should not be
      bucketed.

## Incidental

- [ ] **No `sitemap.xml` or `robots.txt` exists in the repo.** "Exclude `/v2/` from
      the sitemap" is therefore moot today; the `noindex, nofollow` meta in
      `src/v2/layout.html` is doing that work alone. If a sitemap is ever added,
      `/v2/` must be kept out of it.
- [ ] **Course accordions.** `v2-integration.md` §3 notes the course pages carry an
      `.outcomes` grid where the real accordions belong; the bodies exist at
      `src/partials/accordions/*.html`. Verify whether this was finished during the
      port, and put them back using the `.accordion` classes if not.
- [ ] **Garet.** `v2.css` lists it first in `--font-display` with Bricolage Grotesque
      as the stand-in. Check the heading weight reads as intended once the real
      font is self-hosted.

## Caveat to carry into any report

`calendly_click` measures *intent to book*, not a completed booking. If Calendly's
own conversion tracking or webhook can be tied to the variant, do that as well —
otherwise report the click as the primary metric and say plainly that is what it is.
