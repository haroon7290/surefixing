# Public training data

`public_train.jsonl` and `public_test.jsonl` are derived from the
**Indian Synthetic Property Maintenance Ticket Triage** dataset:

* Source: <https://huggingface.co/datasets/svr99991/india-synthetic-property-maintenance-tickets>
  (also published as `dvr76/india-synthetic-property-maintenance-tickets`)
* Licence: MIT (the copyright belongs to the dataset's author)
* Original size: 4,308 tenant tickets in English and Hinglish (Hindi-English
  written in Latin script): 3,564 train, 430 validation, 314 test. Each ticket
  is labelled with issue category, sub-category, location, urgency
  (LOW / MEDIUM / HIGH / CRITICAL) and vendor type.

The files here were produced by `scripts/prepare_public_data.py`. Do not edit
them by hand; re-run the script instead.

Each line is `{"text": ..., "category": <SureFix category>, "urgency": <low|normal|high|emergency>}`.

| Step | train + validation (3,994) | test (314) |
|---|---|---|
| Not a repair request (rent, amenities, neighbours) | −579 | −30 |
| More than one issue in the ticket | −677 | −39 |
| No SureFix category (lifts, generators, gas, window glass, damp/leak "structural") | −475 | −37 |
| Ceiling / roof / rain leaks (labelled inconsistently in the source) | −302 | −29 |
| Duplicates (also against `tests/heldout.py`) or under 10 characters | −4 | 0 |
| **Kept** | **1,957** | **179** |

Category mapping: plumbing, electrical, carpentry, painting, hvac and appliance
map to the same names, pest → pest_control and cleanliness → cleaning.
Structural cracks, tiles, railings and plaster map to masonry. Door locks and
latches map to locksmith, while intercom, CCTV and video door phones map to
electrical. Urgency maps CRITICAL → emergency, HIGH → high,
MEDIUM → normal and LOW → low.
