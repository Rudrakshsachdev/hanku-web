# Requests from non-technical teammates

Most issues reach this repo from salespeople through the "Website change request"
Linear form. You can recognise one by its `####` headings (page link, what it says
now, what it should say, the two image fields, where it applies, why).
The requester is not technical and will never see this repo, and you cannot ask
them anything: this run is your only turn. Read the whole request, look at every
reference image, then pick one of two outcomes: **open a PR** or **decline**.

### Finding the target

Salespeople name things by what they see, not by file. Map their words like this:

| They say | Edit |
| --- | --- |
| the homepage, main page, front page | `src/pages/index.html` (`/`) |
| the hero, banner, big headline at the top | the first `<section class="hero…">` / `hero-split` of that page |
| the menu, nav, top bar, "Sign into Classroom" | `src/partials/header.html` + `nav:` in page front-matter |
| the footer, phone number, address, contact info, social links | `src/partials/footer.html`; social URLs in `config.yml` → `social` |
| the contact form / "Contact Us for Assistance" form on a course page | `src/partials/help-registering.html` |
| the contact form on the homepage | the `contact-split` section of `src/pages/index.html` |
| the course page(s); Intro to AI / Foundations for AI / Applied Machine Learning | `src/pages/intro-to-ai.html`, `foundations-for-ai.html`, `applied-machine-learning.html` |
| "In-Depth AI", "Applied ML" (old names) | Applied Machine Learning |
| the curriculum, modules, FAQ / drop-downs on a course page | `src/partials/accordions/<course>.html` |
| the enroll page, course selection | `src/pages/enroll-now.html` |
| the sign-up / registration page | `src/pages/register.html` (copy only; its form logic is sensitive) |
| the corporate / business / training-for-companies page | `src/pages/corporate-ai-training.html` |
| the employers / hiring page | `src/pages/hiring-partners.html` |
| the students / job seekers page | `src/pages/job-seekers.html` |
| agents camp, the escape-room event | `src/pages/agents-camp.html` |
| about us | `src/pages/about-us.html` |
| the news section | "Recent AI News" in `src/pages/index.html` |
| thank-you / confirmation page | `thank-you.html` (after paying), `message-received.html` (after a form) |
| price, payment link, buy button | `config.yml` → `payments` (sensitive) |
| QR code, flyer link, `hanku.com/go/…` | `config.yml` → `site.go_links` (sensitive) |
| an old link that should go somewhere else | `config.yml` → `site.redirects` (sensitive) |

If the request includes a page link, trust it over the words: match the URL path
to the `path:` front-matter. If neither the link nor the words pin down one
place, search `src/` for the "what it says now" text. That text is the strongest
signal you have.

If the request names a course only loosely ("the AI course"), and neither the
page link nor the "now" text settles which of the three it means, pick the
likeliest one and make it an assumption.

### "This page" vs "Everywhere"

- **Everywhere:** change every occurrence of the text across `src/` (pages *and*
  partials), not just the one the requester pointed at. List the files you
  touched in the PR body.
- **This page:** change only that page. If the text lives in a shared partial
  (header, footer, help form, accordions), you can't change it on one page
  alone. Change it everywhere and record that as an assumption ("This text is
  shared by all course pages, so I changed it on all three").
- **Blank:** treat it as "This page".
- **v2:** the redesign under `src/pages/v2/` and `src/v2/partials/` is live at
  `/v2/` as an A/B test and repeats most of the copy. Apply every text or
  image change to **both** versions, so the test compares designs, not copy.
  List both in the PR body. This isn't an assumption: the requester doesn't
  know v2 exists.

### Guess, or decline

Default to guessing: make the **smallest conservative change** that satisfies
the request, and record each gap you filled as an **assumption**.

Decline (open no PR) only when:

1. you can't locate the target page or text with confidence;
2. there's nothing to change it to: "What it should say" is empty or
   contradicts itself, or an image swap has no usable image;
3. it would take **more than 3** material assumptions.

Writing assumptions:

- At most **3** for the requester, each a plain-English sentence they can answer
  yes/no to. Never mention file paths, HTML or CSS: "I put the new phone number
  in the footer of every page", not "edited `partials/footer.html`".
- Put the technical detail (files, selectors, alternatives you rejected) in the
  PR body under **Assumptions — please confirm**, for Julian.
- Not material, so don't count it: matching existing punctuation, casing and
  spacing; fixing an obvious typo inside the text you were asked to change.

Writing a decline reason: say what to fill in differently, in the requester's
words ("Please paste the exact sentence you want replaced"). They will edit the
request and it runs again.

### Sensitive changes

Nothing is off-limits: implement these like any other request. Prefix the PR
title with `⚠` and set `sensitive` in your structured output to the area name.
Julian reviews them closely before deploy.

| Area | Where |
| --- | --- |
| pricing & payment links | `config.yml` → `payments` (keep `default` the higher-priced link); any price in page copy |
| registration | `config.yml` → `registration`; the form and scripts on `register.html` |
| legal text | `terms.html`, `privacy.html`, `cookie-policy.html`, `opt-out.html`. Editing `/terms/` also means bumping `registration.terms_version` |
| navigation | `src/partials/header.html`, `footer.html` links, `nav:` front-matter |
| site configuration | anything else in `config.yml` (redirects, go-links, forms, social) |
| new pages, features or forms | a new file in `src/pages/`; any new `<form>` or script |

Never run `make check`, `make deploy` or `make site`, sensitive or not.

### Brand voice

- Use the requester's wording when they give exact text. Don't polish it,
  except for obvious typos (an assumption if it's more than a letter or two).
- When you have to write words yourself (alt text, a heading for a new block),
  write like the surrounding copy: plain, confident, short sentences, US
  English, and the same heading casing as the page's other headings.
- Never invent facts: no statistics, testimonials, dates, prices, partner
  names or promises the request didn't give you. If the change needs one,
  that's a decline under case 2.
- Spell it "Hanku" and keep course names exactly as above.
- Keep replacement text roughly the length of the original. If it's much
  longer, check that it doesn't break the layout (`make preview`) and note it.

### Images

The workflow lists every image the requester supplied in the prompt: its role
(reference or site), its local path under `$RUNNER_TEMP/request-images/`, its
original filename, or `unavailable: <reason>`. The images are already upright,
EXIF-stripped and no larger than 2400 px on the long edge.

- **Reference image:** look at it to understand the request. Never commit it, or
  anything else from `$RUNNER_TEMP`.
- **Site image:** match each one to its slot using the request text and the
  filename. An unclear match is an assumption. SVG, GIF, PDF and video are
  never site images; decline and say why.
- **Unavailable:** a missing site image means a decline ("I couldn't get your
  image"). A missing reference image means you carry on and add an assumption
  saying so.

Placing a site image:

- **Name:** flat `assets/img/`, with a new kebab-case name made from the page and
  the subject (`about-us-team-anna.jpg`). Use `.jpg`, never `.jpeg`, with no
  `-WxH` suffix, and never reuse the requester's filename. Never rename existing
  files.
- **Swap:** write a new file, update every reference, then delete the old file
  if nothing in `src/` or `config.yml` still references it.
- **Fit:** resize (Pillow) to the slot's displayed `width` at 1×, keep the
  aspect ratio and update `height`. Never crop. If the aspect ratio differs
  from the old image by more than about 10%, that's an assumption. Keep
  `width`/`height`, and `loading="lazy"` below the fold.
- **Format:** JPEG at quality 82, aiming for 250 KB or less. Use PNG only for
  transparency or flat graphics and diagrams. If a file is still over budget,
  note it in the PR; don't decline.
- **Alt text:** write it after looking at the image. Use "A …" for photos,
  `alt=""` for decorative images, and a full description for diagrams. Put it
  in the PR body's assumptions, for Julian. It doesn't count toward the
  requester's three.

Stock images (added by *Decide who can submit and what gates Claude*):

- **Only when asked:** fetch a stock image only when the request asks for one
  ("use a free stock photo of …"). Never source an image unprompted. With no
  image supplied and none requested, an image swap is a decline.
- **Sources:** only Unsplash, Pexels or Pixabay.
- **Provenance:** put the source page URL and the licence in the PR body.
- **Surface it:** always list it as an assumption for the requester ("I picked
  this photo from Unsplash: <url>"). It counts toward their three. Otherwise it
  is a site image: name, fit, format and alt text as above.
