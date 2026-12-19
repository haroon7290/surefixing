"""Build app/data/public_*.jsonl from the public Indian property-maintenance
ticket dataset on Hugging Face.

Source : https://huggingface.co/datasets/svr99991/india-synthetic-property-maintenance-tickets
Licence: MIT (see app/data/README.md)

Run from ai-service/:
    python scripts/prepare_public_data.py            # downloads the three splits
    python scripts/prepare_public_data.py RAW_DIR    # or reads train/validation/test.jsonl from RAW_DIR

Standard library only. The output is committed, so the service never needs
network access at start-up; this script only exists so the preprocessing can
be repeated and checked.
"""

import json
import re
import sys
import urllib.request
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "app" / "data"
BASE_URL = ("https://huggingface.co/datasets/svr99991/"
            "india-synthetic-property-maintenance-tickets/resolve/main/{}.jsonl")

sys.path.insert(0, str(ROOT / "tests"))
from heldout import HELDOUT  # noqa: E402

# Dataset category -> Handyman category. Two dataset categories need the
# sub-category to decide (see map_issue). "common_area" (lifts, generators,
# society water pumps) has no Handyman equivalent and is dropped.
DIRECT = {
    "plumbing": "plumbing",
    "electrical": "electrical",
    "carpentry": "carpentry",
    "painting": "painting",
    "hvac": "hvac",
    "appliance": "appliance",
    "pest": "pest_control",
    "cleanliness": "cleaning",
}

# Leaks, damp and stains are labelled "structural" in the dataset but are
# plumbing, roofing or painting jobs in Handyman, so they are too ambiguous
# to use as masonry examples.
AMBIGUOUS_STRUCTURAL = re.compile(r"leak|seep|damp|mold|mould|waterproof|drip|moist|wet|stain|paint|peel")
# Ceiling and roof leaks are split between "plumbing" and "structural" in the
# dataset; Handyman treats rain leaks as roofing. Drop those tickets entirely.
CEILING_OR_ROOF = re.compile(r"ceiling|chhat|roof|terrace|rain|baarish|barish")

URGENCY = {"CRITICAL": "emergency", "HIGH": "high", "MEDIUM": "normal", "LOW": "low"}


def map_issue(issue: dict):
    cat = issue["category"]
    sub = issue["sub_category"].lower().replace("_", " ")
    if cat == "structural":
        if AMBIGUOUS_STRUCTURAL.search(sub) or "gas" in sub or "window" in sub:
            return None
        return "masonry"            # wall cracks, loose railings, broken tiles, plaster
    if cat == "access_security":
        if re.search(r"intercom|cctv|camera|video door|biometric|remote|bell", sub):
            return "electrical"
        if re.search(r"lock|latch|key", sub):
            return "locksmith"
        return None
    return DIRECT.get(cat)


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def read_split(raw_dir, split):
    if raw_dir:
        lines = (Path(raw_dir) / f"{split}.jsonl").read_text(encoding="utf-8").splitlines()
    else:
        with urllib.request.urlopen(BASE_URL.format(split), timeout=60) as r:
            lines = r.read().decode("utf-8").splitlines()
    return [json.loads(l) for l in lines if l.strip()]


def convert(rows, seen, stats):
    out = []
    for r in rows:
        stats["tickets"] += 1
        if not r["is_maintenance_request"] or not r["issues"]:
            stats["not a repair request"] += 1
            continue
        if len(r["issues"]) != 1:
            stats["more than one issue"] += 1
            continue
        issue = r["issues"][0]
        label = map_issue(issue)
        text = clean(r["ticket_text"])
        if label is None:
            stats["no matching Handyman category"] += 1
            continue
        if CEILING_OR_ROOF.search(text.lower()):
            stats["ceiling/roof leak (ambiguous)"] += 1
            continue
        key = text.lower()
        if len(text) < 10 or key in seen:
            stats["duplicate or too short"] += 1
            continue
        seen.add(key)
        out.append({"text": text, "category": label, "urgency": URGENCY[issue["urgency"]]})
        stats["kept"] += 1
    return out


def main():
    raw_dir = sys.argv[1] if len(sys.argv) > 1 else None
    OUT.mkdir(parents=True, exist_ok=True)
    # Held-out sentences can never appear in public data used for training.
    seen = {t.lower() for t, _ in HELDOUT}
    report = {}
    train_stats, test_stats = Counter(), Counter()
    train = convert(read_split(raw_dir, "train") + read_split(raw_dir, "validation"), seen, train_stats)
    # Test tickets are deduplicated against training too, so the score is honest.
    test = convert(read_split(raw_dir, "test"), seen, test_stats)
    for name, rows in (("public_train", train), ("public_test", test)):
        with open(OUT / f"{name}.jsonl", "w", encoding="utf-8") as f:
            for row in rows:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
        report[name] = dict(sorted(Counter(r["category"] for r in rows).items()))
    print("train+validation filtering:", dict(train_stats))
    print("test filtering:            ", dict(test_stats))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
