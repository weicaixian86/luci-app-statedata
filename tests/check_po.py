#!/usr/bin/env python3
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAIN_JS = ROOT / "htdocs" / "luci-static" / "resources" / "view" / "statedata" / "main.js"
PO_FILES = {
    "en": ROOT / "po" / "en" / "luci-app-statedata.po",
    "zh_Hans": ROOT / "po" / "zh_Hans" / "luci-app-statedata.po",
}

ENTRY_RE = re.compile(r'^msgid "(.*)"\nmsgstr "(.*)"$', re.M)


def read_po(path):
    raw = path.read_bytes()
    if raw.startswith(b"\xef\xbb\xbf"):
        raise SystemExit(f"{path}: UTF-8 BOM is not allowed")
    text = raw.decode("utf-8")
    entries = ENTRY_RE.findall(text)
    msgids = [msgid for msgid, _ in entries if msgid]
    duplicates = sorted({msgid for msgid in msgids if msgids.count(msgid) > 1})
    if duplicates:
        raise SystemExit(f"{path}: duplicate msgids: {duplicates}")
    return text, dict(entries)


def main():
    text, en = read_po(PO_FILES["en"])
    _, zh = read_po(PO_FILES["zh_Hans"])

    if "Language: en\\n" not in text:
        raise SystemExit("en catalog is missing Language: en header")

    empty = sorted(msgid for msgid, msgstr in en.items() if msgid and not msgstr)
    if empty:
        raise SystemExit(f"en catalog has untranslated entries: {empty}")

    if set(en) != set(zh):
        raise SystemExit("en and zh_Hans catalogs have different msgids")

    wrong = sorted(msgid for msgid, msgstr in zh.items() if msgid and msgid != msgstr)
    if wrong:
        raise SystemExit(f"zh_Hans catalog is not an identity catalog: {wrong}")

    source = MAIN_JS.read_text(encoding="utf-8")
    used = set(re.findall(r"_\('([^'\\]*)'\)", source))
    missing = sorted(used - set(en))
    if missing:
        raise SystemExit(f"UI strings missing from catalogs: {missing}")

    print(f"po checks passed: {len(en) - 1} translated msgids, {len(used)} UI strings")


if __name__ == "__main__":
    main()
