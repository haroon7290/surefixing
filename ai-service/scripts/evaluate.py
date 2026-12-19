"""Print the numbers used in the report's "Dataset and Preprocessing" and
evaluation sections.

Run from ai-service/:   python scripts/evaluate.py
"""

import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))

from app import classifier as C  # noqa: E402
from app.training_data import LEXICON, SAMPLES  # noqa: E402
from app.urgency import detect_urgency  # noqa: E402
from heldout import HELDOUT  # noqa: E402


def accuracy(pairs):
    hits = sum(C.classify(t)["category"] == label for t, label in pairs)
    return hits, len(pairs)


def per_class(pairs):
    total, hit = Counter(), Counter()
    for t, label in pairs:
        total[label] += 1
        hit[label] += C.classify(t)["category"] == label
    return {c: f"{hit[c]}/{total[c]}" for c in sorted(total)}


def main():
    public_train = C.PUBLIC_TRAIN
    public_test = [(r["text"], r["category"]) for r in C.load_public("test")]
    pub_counts = Counter(r["category"] for r in public_train)

    print("Training data by category")
    print(f"{'category':<14}{'hand-written':>13}{'public':>8}{'lexicon':>9}")
    for c in sorted(set(SAMPLES) | set(pub_counts)):
        print(f"{c:<14}{len(SAMPLES.get(c, [])):>13}{pub_counts.get(c, 0):>8}{len(LEXICON.get(c, [])):>9}")
    print(f"{'total':<14}{sum(map(len, SAMPLES.values())):>13}{len(public_train):>8}"
          f"{sum(map(len, LEXICON.values())):>9}")
    print("vocabulary (unigram + bigram features):", len(C.MODEL.vocab))

    combined = (accuracy(HELDOUT), accuracy(public_test))
    held_pc, pub_pc = per_class(HELDOUT), per_class(public_test)

    # Same model trained on the hand-written data only, for comparison.
    model = C.MODEL
    C.MODEL = C.NaiveBayes().fit([d for d in C._training_docs() if d[2] != C.PUBLIC_WEIGHT])
    hand_only = (accuracy(HELDOUT), accuracy(public_test))
    C.MODEL = model

    print("\nCategory accuracy           hand-written only   hand-written + public")
    for name, a, b in (("Handyman held-out (36)", hand_only[0], combined[0]),
                       (f"Public test ({len(public_test)})", hand_only[1], combined[1])):
        print(f"{name:<28}{a[0]:>4}/{a[1]:<4}({a[0] / a[1]:.1%})   {b[0]:>4}/{b[1]:<4}({b[0] / b[1]:.1%})")
    print("\nPer class, held-out:   ", held_pc)
    print("Per class, public test:", pub_pc)

    # Urgency rules were not trained on anything; check them against the
    # public test tickets' urgency labels.
    rows = C.load_public("test")
    agree = sum(detect_urgency(r["text"])["urgency"] == r["urgency"] for r in rows)
    print(f"\nUrgency rules vs public test labels: {agree}/{len(rows)} ({agree / len(rows):.1%}) exact")
    conf = Counter((r["urgency"], detect_urgency(r["text"])["urgency"]) for r in rows)
    levels = ["emergency", "high", "normal", "low"]
    print("label \\ predicted  " + "".join(f"{l:>10}" for l in levels))
    for t in levels:
        print(f"{t:<18}" + "".join(f"{conf[(t, p)]:>10}" for p in levels))


if __name__ == "__main__":
    main()
