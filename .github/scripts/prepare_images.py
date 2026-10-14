#!/usr/bin/env python3
"""Fetch the images a teammate request uploaded, and make them safe to use.

Runs before Claude in .github/workflows/claude.yml. The bridge has already
signed every https://uploads.linear.app/... URL in the issue body, so this step
needs no secret, and must never be given one.

    ISSUE_BODY=... prepare_images.py [OUT_DIR]

OUT_DIR defaults to $RUNNER_TEMP/request-images, outside the checkout. Each
accepted image is written, upright, EXIF-stripped and at most 2400 px on its
long edge, to OUT_DIR/{reference,site}/<n>-<safe-name>.<ext>. HEIC and WebP
become JPEG.

The manifest (OUT_DIR/manifest.txt, also printed) has one line per upload in
the body, in body order: role, local path or `unavailable: <reason>`, original
filename. Nothing is dropped silently, and no image problem fails the step:
Claude reads the manifest and decides (docs/teammate-requests.md "Images").
"""

import os
import re
import sys
import urllib.error
import urllib.request
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageOps
import pillow_heif

pillow_heif.register_heif_opener()

MAX_BYTES = 20 * 1024 * 1024
MAX_EDGE = 2400
TIMEOUT = 30  # seconds per request

# Form headings (contracts.md "Image roles").
ROLE_HEADINGS = {
    "Screenshot of the problem": "reference",
    "New image for the site": "site",
}

# An inline Linear upload: ![<original filename>](https://uploads.linear.app/...)
UPLOAD_RE = re.compile(r"!\[([^\]]*)\]\((https://uploads\.linear\.app/[^\s)]+)\)")

# Pillow format -> (output format, extension). Anything else is refused.
ACCEPTED = {
    "JPEG": ("JPEG", "jpg"),
    "PNG": ("PNG", "png"),
    "WEBP": ("JPEG", "jpg"),
    "HEIF": ("JPEG", "jpg"),
}

# Never a site image, whatever its role says (docs/teammate-requests.md).
NEVER_SITE = {
    ".svg": "an SVG", ".gif": "a GIF", ".pdf": "a PDF",
    ".mp4": "a video", ".mov": "a video", ".m4v": "a video", ".webm": "a video",
    ".avi": "a video", ".mkv": "a video",
}


class Unavailable(Exception):
    """An image that can't be used; the message becomes the manifest reason."""


def find_uploads(body):
    """Yield (role, filename, url) for every upload in the body, in order.

    Uploads under the two image headings take that heading's role. An upload
    anywhere else (another heading, or a body that isn't a form) is a
    reference image: look, never commit. That keeps "every upload appears".
    """
    role = "reference"
    for line in body.splitlines():
        heading = re.match(r"^####\s+(.*?)\s*$", line)
        if heading:
            role = ROLE_HEADINGS.get(heading.group(1), "reference")
            continue
        for m in UPLOAD_RE.finditer(line):
            yield role, m.group(1).strip() or "image", m.group(2)


def safe_name(filename):
    stem = Path(filename).stem.lower()
    stem = re.sub(r"[^a-z0-9]+", "-", stem).strip("-")
    return stem[:60].rstrip("-") or "image"


def download(url):
    req = urllib.request.Request(url, headers={"User-Agent": "hanku-web-claude-workflow"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            if not resp.geturl().startswith("https://"):
                raise Unavailable("the download redirected away from https")
            length = resp.headers.get("Content-Length")
            if length and length.isdigit() and int(length) > MAX_BYTES:
                raise Unavailable(f"larger than 20 MB ({int(length) // 1048576} MB)")
            data = resp.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise Unavailable(f"the link has expired (HTTP {e.code})")
        raise Unavailable(f"download failed (HTTP {e.code})")
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        reason = getattr(e, "reason", e)
        raise Unavailable(f"download failed ({reason})")
    if len(data) > MAX_BYTES:
        raise Unavailable("larger than 20 MB")
    if not data:
        raise Unavailable("download was empty")
    return data


def process(data, role):
    """Return (Pillow image ready to save, output format, extension)."""
    try:
        im = Image.open(BytesIO(data))
        fmt = im.format
        im.load()
    except Image.DecompressionBombError:
        raise Unavailable("the image is too large to open")
    except Exception:
        raise Unavailable("not a readable image (only jpg, png, webp or heic)")
    if fmt == "GIF" and role == "site":
        raise Unavailable("a GIF can't go on the site")
    if fmt not in ACCEPTED:
        raise Unavailable(f"unsupported type {fmt or 'unknown'} (only jpg, png, webp or heic)")
    out_fmt, ext = ACCEPTED[fmt]

    icc = im.info.get("icc_profile")
    im = ImageOps.exif_transpose(im)
    im.thumbnail((MAX_EDGE, MAX_EDGE), Image.Resampling.LANCZOS)

    if out_fmt == "JPEG" and im.mode != "RGB":
        if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
            rgba = im.convert("RGBA")
            flat = Image.new("RGB", rgba.size, (255, 255, 255))
            flat.paste(rgba, mask=rgba.getchannel("A"))
            im = flat
        else:
            im = im.convert("RGB")

    # Drop every metadata block (EXIF, XMP, text chunks): Pillow writes only
    # what is passed to save(), plus a few keys it reads back from .info.
    im.info = {}
    if icc:
        im.info["icc_profile"] = icc  # colour, not personal data
    return im, out_fmt, ext


def save(im, out_fmt, path):
    kwargs = {}
    if im.info.get("icc_profile"):
        kwargs["icc_profile"] = im.info["icc_profile"]
    if out_fmt == "JPEG":
        kwargs.update(quality=90, optimize=True)
    else:
        kwargs.update(optimize=True)
    im.save(path, out_fmt, **kwargs)


def main():
    out_dir = Path(sys.argv[1] if len(sys.argv) > 1
                   else os.path.join(os.environ["RUNNER_TEMP"], "request-images"))
    body = os.environ.get("ISSUE_BODY", "")
    for role in ("reference", "site"):
        (out_dir / role).mkdir(parents=True, exist_ok=True)

    lines = []
    for n, (role, filename, url) in enumerate(find_uploads(body), start=1):
        try:
            kind = NEVER_SITE.get(Path(filename).suffix.lower())
            if role == "site" and kind:
                raise Unavailable(f"{kind} can't go on the site")
            im, out_fmt, ext = process(download(url), role)
            path = out_dir / role / f"{n}-{safe_name(filename)}.{ext}"
            save(im, out_fmt, path)
            where = str(path)
        except Unavailable as e:
            where = f"unavailable: {e}"
        lines.append(f"{role} | {where} | {filename}")

    manifest = "\n".join(lines) if lines else "(the request has no uploaded images)"
    (out_dir / "manifest.txt").write_text(manifest + "\n")
    print(manifest)


if __name__ == "__main__":
    main()
