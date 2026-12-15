# Change record: public dataset added to the AI classifier

**Date:** 15 December 2026
**Branch:** `claude/busy-clarke-q03x3h`
**Main commit:** `632849c`, titled "AI: train the classifier on a public maintenance-ticket dataset too"
**Status:** merged into `main`

## Why

The report's "Dataset and Preprocessing" section needs a real, citable
training data source. Until now the classifier was trained only on
hand-written examples.

## What was added

The public **Indian Synthetic Property Maintenance Ticket Triage** dataset
(Hugging Face, MIT licence), at
https://huggingface.co/datasets/svr99991/india-synthetic-property-maintenance-tickets

- 1,957 tickets from it are used for training and 179 for testing. The
  filtering steps are in `ai-service/app/data/README.md`.
- In training, each public ticket counts a quarter as much as a hand-written
  SureFix example.

## Files changed

| File | Change |
|---|---|
| `ai-service/app/data/public_train.jsonl` | **New.** 1,957 mapped training tickets |
| `ai-service/app/data/public_test.jsonl` | **New.** 179 mapped test tickets |
| `ai-service/app/data/README.md` | **New.** Source, licence, filtering and mapping |
| `ai-service/scripts/prepare_public_data.py` | **New.** Rebuilds the two data files from the source |
| `ai-service/scripts/evaluate.py` | **New.** Prints class counts and accuracy tables |
| `ai-service/app/classifier.py` | Loads `public_train.jsonl` at weight 0.25; `/model/info` reports `publicSamples` and `publicWeight` |
| `ai-service/app/text.py` | Greeting words added to the stopwords: hi, hello, hey, dear, madam, respected, kindly, thanks, thank, regards, namaste, ji, good, morning, evening, team |
| `backend/src/services/scoring.js` | The same greeting words added to the JS fallback stopwords, so its results match the Python service |
| `ai-service/tests/test_text_and_classifier.py` | 2 new tests: public test accuracy must be at least 90%, and no training text may overlap the test sets |
| `ai-service/README.md` | Describes the two data sources and the new accuracy table |
| `docs/CHANGE_RECORD_AI_DATASET.md` | **New.** This record |

## What is *not* affected

- Urgency rules
- Technician ranking weights
- API request and response formats
- The database
- The mobile app
- Payments, chat, wallet and bids

## Results

| Test set | Before | After |
|---|---|---|
| SureFix held-out, 36 descriptions | 34/36 (94.4%) | 33/36 (91.7%) |
| Public test split, 179 tickets | 132/179 (73.7%) | 171/179 (95.5%) |

The Python tests (36) all pass. In the backend AI tests, the 14 scoring and
classifier tests pass. The one failure needs a database connection and fails
the same way without this change.

## How to check it is working

```bash
cd ai-service
python -m pytest -q          # all tests should pass
python scripts/evaluate.py   # prints the tables above
```

## How to remove it (rollback)

**Option A: git (recommended).** Run this from the repo root on `main`:

```bash
git revert 632849c           # undoes the code and data change
git push origin main
```

This record file can stay as history, or you can delete it too.

**Option B: by hand.**

1. Delete the `ai-service/app/data/` folder, plus
   `ai-service/scripts/prepare_public_data.py` and
   `ai-service/scripts/evaluate.py`.
2. In `ai-service/app/classifier.py`, remove these three pieces:
   - the `PUBLIC_WEIGHT`, `DATA_DIR`, `load_public` and `PUBLIC_TRAIN` block;
   - the `for row in PUBLIC_TRAIN:` loop in `_training_docs()`;
   - the `publicSamples` and `publicWeight` lines in `model_info()`.
3. Remove the greeting-word line from the stopwords in **both**
   `ai-service/app/text.py` and `backend/src/services/scoring.js`. Keep
   both files the same, or the parity test fails.
4. In `tests/test_text_and_classifier.py`, delete
   `test_public_test_split_accuracy` and
   `test_public_data_never_overlaps_heldout_or_test`.

Even with only step 1 done, the service still starts: if the data file is
missing, the classifier skips it and trains on the hand-written data alone.
In that case `test_public_test_split_accuracy` fails until you delete it
(step 4).
