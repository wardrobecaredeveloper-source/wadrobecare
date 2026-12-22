#!/usr/bin/env python3
"""Crawl wardrobecare.com.ng: collect image URLs from shop/category/product pages,
then verify each image URL returns 200 and non-trivial content-length.
Outputs failing URLs."""
import re
import sys
import concurrent.futures as cf
import urllib.request
import urllib.error
import ssl
import collections

DOM = "https://wardrobecare.com.ng"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE

def fetch(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout, context=CTX) as r:
        return r.read()

def get_pages():
    pages = [f"{DOM}/", f"{DOM}/shop"]
    # category hubs
    for cat in ["clothing", "footwear", "accessories", "fragrance-grooming", "bottoms"]:
        pages.append(f"{DOM}/{cat}")
    # product pages from sitemap
    try:
        sm = fetch(f"{DOM}/sitemap.xml").decode()
        for loc in re.findall(r"<loc>([^<]+)</loc>", sm):
            if "/product/" in loc:
                pages.append(loc)
    except Exception as e:
        print(f"sitemap failed: {e}", file=sys.stderr)
    return pages

IMG_RE = re.compile(r'(?:src|srcset|data-src|href)\s*=\s*"([^"]+)"', re.I)

IMG_EXT_RE = re.compile(r"\.(jpe?g|png|webp|gif|svg|avif)([?#]|$)", re.I)

def looks_like_image(u):
    if IMG_EXT_RE.search(u):
        return True
    if "/_next/image" in u or "images.unsplash.com" in u:
        return True
    if "/storage/v1/object" in u:  # supabase storage (no ext sometimes)
        return True
    return False

def extract_imgs(html):
    urls = set()
    for m in IMG_RE.finditer(html):
        u = m.group(1).replace("&amp;", "&")
        if u.startswith("data:") or "_next/static" in u:
            continue
        if u.startswith("/_next/image?url="):
            # next image optimizer
            inner = u[len("/_next/image?url="):].split("&")[0]
            from urllib.parse import unquote
            inner = unquote(inner)
            if inner.startswith("http"):
                urls.add(inner)
            else:
                urls.add(DOM + inner)
            continue
        if u.startswith("http"):
            urls.add(u)
        elif u.startswith("/"):
            urls.add(DOM + u)
    return {u for u in urls if looks_like_image(u)}

def check_img(url):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "image/*,*/*"})
        with urllib.request.urlopen(req, timeout=30, context=CTX) as r:
            code = r.status
            data = r.read(200)  # read first 200 bytes
            clen = r.headers.get("Content-Length")
            ctype = r.headers.get("Content-Type", "")
        if code != 200:
            return (url, f"HTTP {code}")
        if "image" not in ctype and "octet-stream" not in ctype:
            return (url, f"bad type: {ctype}")
        if clen and int(clen) < 500:
            return (url, f"too small: {clen}B")
        if not data:
            return (url, "empty body")
        return None
    except urllib.error.HTTPError as e:
        return (url, f"HTTP {e.code}")
    except Exception as e:
        return (url, f"{type(e).__name__}: {e}")

def main():
    pages = get_pages()
    print(f"Pages to crawl: {len(pages)}")
    all_urls = set()
    failed_pages = []
    # crawl pages in parallel (batch)
    with cf.ThreadPoolExecutor(max_workers=16) as ex:
        futs = {ex.submit(fetch, p): p for p in pages}
        for fut in cf.as_completed(futs):
            p = futs[fut]
            try:
                html = fut.result().decode("utf-8", "ignore")
                for u in extract_imgs(html):
                    if u.startswith(DOM + "/images/") or u.startswith(DOM + "/products/"):
                        all_urls.add(u)
                    elif u.startswith("http"):
                        all_urls.add(u)
            except Exception as e:
                failed_pages.append((p, str(e)))
    print(f"Unique image URLs found: {len(all_urls)}")
    print(f"Pages that failed to load: {len(failed_pages)}")
    for p, e in failed_pages[:10]:
        print(f"  PAGEFAIL {p} -> {e}")

    fails = []
    with cf.ThreadPoolExecutor(max_workers=16) as ex:
        futs = {ex.submit(check_img, u): u for u in sorted(all_urls)}
        for fut in cf.as_completed(futs):
            res = fut.result()
            if res:
                fails.append(res)

    print(f"\n=== FAILING IMAGES: {len(fails)} ===")
    # group by pattern
    bytype = collections.Counter()
    for url, err in sorted(fails):
        print(f"  {err}  {url}")
        if "supabase" in url:
            bytype["supabase"] += 1
        elif "/images/" in url:
            bytype["local /images/"] += 1
        elif "/products/" in url:
            bytype["local /products/"] += 1
        else:
            bytype["external"] += 1
    print("\nBy type:", dict(bytype))

if __name__ == "__main__":
    main()
