"""
Google Drive folder downloader using curl.
Uses gdown's listing API to enumerate files, then downloads each via direct curl
(which doesn't go through gdown's rate-limited link resolver).

Configuration via env vars:
  GDRIVE_URL  - the Drive folder share link
  OUTPUT_DIR  - local destination directory
  SLEEP       - seconds between downloads (default 0.3)
  RETRIES     - retry attempts per file (default 3)
"""
import os
import sys
import time
import subprocess
from pathlib import Path

import gdown

FOLDER_URL = os.environ.get("GDRIVE_URL", "https://drive.google.com/drive/folders/1ljabLyPFFj0RmP6Exuy5XtG3YjUsQvtm")
OUTPUT_DIR = Path(os.environ.get("OUTPUT_DIR", "/home/z/my-project/extracted/public"))
SLEEP_BETWEEN = float(os.environ.get("SLEEP", "0.3"))
RETRIES = int(os.environ.get("RETRIES", "3"))
SLEEP_RETRY = float(os.environ.get("SLEEP_RETRY", "5"))

OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

print(f"[1/3] Listing files in Drive folder...", flush=True)
try:
    files = gdown.download_folder(url=FOLDER_URL, output=str(OUTPUT_DIR), skip_download=True, quiet=True, use_cookies=False)
except Exception as e:
    print(f"ERROR listing folder: {e}", flush=True)
    sys.exit(1)

if not files:
    print("No files returned.", flush=True)
    sys.exit(2)

print(f"[1/3] Found {len(files)} files.", flush=True)

missing = []
existing = []
for f in files:
    if hasattr(f, "path"):
        rel_path = f.path
        file_id = f.id
        size = getattr(f, "size", None)
    elif isinstance(f, dict):
        rel_path = f.get("path")
        file_id = f.get("id")
        size = f.get("size")
    else:
        continue

    if not rel_path or not file_id:
        continue

    # Skip hidden/temp files (leftover from previous gdown runs)
    if Path(rel_path).name.startswith("."):
        continue
    if ".LyDpnf" in rel_path or rel_path.endswith((".tmp", ".partial", ".crdownload")):
        continue

    abs_path = OUTPUT_DIR / rel_path
    if abs_path.exists() and abs_path.stat().st_size > 0:
        existing.append(rel_path)
    else:
        missing.append((rel_path, file_id))

print(f"[1/3] Already on disk: {len(existing)}. Need to download: {len(missing)}.", flush=True)

if not missing:
    print("All files already present.", flush=True)
    sys.exit(0)

print(f"[2/3] Downloading {len(missing)} files via curl...", flush=True)

succeeded = []
failed = []
for i, (rel_path, file_id) in enumerate(missing, 1):
    abs_path = OUTPUT_DIR / rel_path
    abs_path.parent.mkdir(parents=True, exist_ok=True)

    if abs_path.exists() and abs_path.stat().st_size > 0:
        succeeded.append(rel_path)
        continue

    url = f"https://drive.google.com/uc?export=download&id={file_id}"
    print(f"  [{i}/{len(missing)}] {rel_path}", flush=True)

    last_err = None
    for attempt in range(1, RETRIES + 1):
        try:
            # Use curl for the download. -L follows redirects, --insecure for SSL issues.
            # Google sometimes serves a confirmation page for large files; -L handles that.
            result = subprocess.run(
                ["curl", "-L", "--insecure", "-s", "--fail",
                 "--connect-timeout", "10",
                 "--max-time", "120",
                 "-o", str(abs_path), url],
                capture_output=True,
                text=True,
                timeout=130,
            )
            if abs_path.exists() and abs_path.stat().st_size > 0:
                # Verify it's not the Google "virus scan warning" HTML page
                with open(abs_path, "rb") as fh:
                    head = fh.read(50)
                if head.startswith(b"<!DOCTYPE") or head.startswith(b"<html") or head.startswith(b"\n<!DOCTYPE"):
                    last_err = "got HTML (probably confirm page)"
                    abs_path.unlink(missing_ok=True)
                else:
                    succeeded.append(rel_path)
                    last_err = None
                    break
            else:
                last_err = f"empty file or curl failed (rc={result.returncode})"
        except subprocess.TimeoutExpired:
            last_err = "curl timeout"
        except Exception as e:
            last_err = str(e)[:200]

        if attempt < RETRIES:
            time.sleep(SLEEP_RETRY * attempt)

    if last_err is not None:
        failed.append((rel_path, last_err))
        print(f"    FAILED: {last_err}", flush=True)

    time.sleep(SLEEP_BETWEEN)

print(f"[3/3] Done. Succeeded: {len(succeeded)}, Failed: {len(failed)}", flush=True)
if failed:
    print(f"\nFirst 20 failed:", flush=True)
    for path, err in failed[:20]:
        print(f"  - {path}: {err}", flush=True)
    fail_log = Path("/home/z/my-project/scripts/gdrive_failed.txt")
    with fail_log.open("w") as fh:
        for path, err in failed:
            fh.write(f"{path}\t{err}\n")
    print(f"Full failure list: {fail_log}", flush=True)
