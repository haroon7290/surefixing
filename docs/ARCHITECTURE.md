# Architecture

```
surefixing/
├── backend/      Node 18+ · Express 5 · Mongoose · Socket.IO        (:4000)
├── ai-service/   Python · FastAPI · Naive Bayes + explainable scorer (:5001)
├── mobile/       Flutter 3.35: Android / iOS app and the website
├── scripts/      Windows start / test / demo-data helpers
├── docker-compose.yml   MongoDB + backend + AI service in containers
└── docs/
```

## Components

```mermaid
flowchart LR
    subgraph App[Flutter app + website]
      Screens[features/* screens]
      Session[Session · ChangeNotifier]
      API[Api · http + JWT]
      RT[Realtime · socket_io_client]
      Badges[Badges · unread counts, wallet balance]
    end

    subgraph Backend[Node backend :4000]
      AppJs[app.js · helmet, CORS, rate limit, compression]
      Routes[routes/*]
      Services[services/ jobs · wallet · rentals · pricing · mailer · scoring]
      AIClient[utils/ai.js]
      Notify[utils/notify.js]
      Realtime[utils/realtime.js · rooms + presence]
    end

    subgraph AI[Python AI service :5001]
      Clf[classifier.py · Naive Bayes]
      Urg[urgency.py]
      Score[scoring.py]
    end

    Mongo[(MongoDB)]
    Uploads[(uploads/)]

    Screens --> API --> AppJs --> Routes --> Services
    Screens --> RT <--> Realtime
    Services --> Mongo
    Routes --> Uploads
    Routes --> AIClient -->|HTTP, 2.5 s timeout| Clf & Score
    AIClient -.->|service down| Services
    Services --> Notify --> Realtime
```

- **One JWT for everything**: HTTP uses `Authorization: Bearer <jwt>`; the socket sends it in
  `handshake.auth.token`. Suspended users are rejected at login, on every API call, and their
  sockets are disconnected.
- **Rules live in services, routes stay thin.** `services/jobs.js` owns the job lifecycle,
  `services/wallet.js` owns every movement of money, `services/rentals.js` owns what a rental
  looks like to each side. Routes validate, authorise and call them.
- **AI is optional at runtime**: `utils/ai.js` calls the Python service with a timeout and falls
  back to `services/scoring.js`, a port of the same scorer (kept identical by a parity test in
  `ai-service/tests/test_scoring.py`). Every AI response carries `engine: "ai-service" | "fallback"`.
- **One Flutter codebase, two layouts.** Below 1000 px wide the app uses the phone layout: a
  bottom tab bar and stacked screens. On wider windows `features/shell/web_frame.dart` wraps the
  navigator in persistent chrome — a sidebar when signed in, the site header when signed out —
  and pages switch to multi-column layouts. The current section lives in `SiteNav` and is
  mirrored in the address bar (`#/tools`, `#/wallet` …); jobs, tools and technicians have their
  own addresses (`#/jobs/<id>`), so pages can be refreshed and shared.
- **Express 5** forwards async errors to one error handler (`middleware/error.js`), which turns
  Mongoose cast/validation errors, multer errors and bad JSON into clean `400`s. Errors are
  `{ error, code?, details? }` — e.g. `402 { code: "insufficient_funds" }`.

## Data model

```mermaid
erDiagram
    User ||--o{ Job : "client posts"
    User ||--o{ Job : "technician hired / requested"
    Job  ||--o{ Bid : "quotes (embedded)"
    Job  ||--o{ JobEvent : "activity log (embedded)"
    Job  ||--|| Payment : "embedded"
    User ||--o{ Tool : "supplier owns"
    Tool ||--o{ Rental : "rented / bought as"
    Rental ||--|| Payment : "embedded"
    User ||--o{ Rental : "renter"
    User ||--o{ Transaction : "wallet ledger"
    Job  ||--o{ Message : "thread"
    Tool ||--o{ Message : "thread"
    User ||--o{ Notification : "for"
    User ||--|| Kyc : "submits"
    User ||--o{ Report : "files"
```

| Model | Notable fields |
|---|---|
| **User** | role (client/technician/supplier/admin), status (active/suspended), kycStatus, avatar, city, address (private), bio · **geo** (GeoJSON point, 2dsphere index, never sent to anyone else), area (neighbourhood shown publicly) · technician profile: headline, skills[], hourlyRate, experienceYears, isAvailable, portfolio[], serviceRadiusKm (how far they travel, default 15) · stats: rating, ratingCount, jobsCompleted, jobsAssigned, avgResponseMinutes · **walletBalance** · favoriteTechnicians[], favoriteTools[] · password-reset code hash, expiry and attempt counter |
| **Job** | **number** (SF-1001…, from an atomic counter; searchable), client, title, description, category, budget, city, location, **geo** + area (where the work is; defaults to the client's saved location), urgency, preferredDate, images[], **status** (pending / in_progress / completed / cancelled), **stage** (hired / on_the_way / working / done), requestedTechnician + requestDeclined, assignedTechnician, agreedPrice, bids[] {technician, amount, etaDays, message, status}, history[] {event, note, by, at}, completionNote, completionImages[], **payment**, rating, review, clientRating, clientReview, technicianReview (waiting / done / skipped) |
| **Payment** (embedded) | method (wallet / cash), status (none / held / released / refunded / cash_due / cash_paid), amount, deposit, fee, net |
| **WalletRequest** | user, kind (deposit / withdrawal), amount, status (pending / approved / rejected / cancelled), deposit: companyAccount + sentTo snapshot, transactionId (normalised key for duplicate checks), proofImage · withdrawal: payout {method, provider, accountTitle, accountNumber} · adminNote, reference, reviewedBy, reviewedAt |
| **PaymentAccount** | kind (bank / mobile_wallet), provider, accountTitle, accountNumber, iban, instructions, active |
| **Transaction** | user (null = the platform), type (deposit, withdrawal, withdrawal_reversed, job_hold, job_refund, job_earning, rental_hold, rental_refund, rental_earning, platform_fee; installment_payment / installment_earning on older records), signed amount, balanceAfter, job / rental, note |
| **Tool** | supplier, name, description, category, condition, city, **geo** + area (the supplier's shop, kept in sync when they move), images[], rentPricePerDay, deposit, purchasePrice (0 = rent only), deliveryAvailable, deliveryFee, available (listed), stock, rating, ratingCount, rentalsCount |
| **Rental** | tool, renter, supplier, type (rent / purchase), **number** (invoice), startDate, endDate, days, dailyRate, deposit, lateDays, lateFee, totalCost (rent or price), deliveryFee, **payment**, fulfillment (pickup / delivery), deliveryAddress, status (requested / active / returned / completed / rejected / cancelled) · completedAt · computed in responses: overdue, daysLeft, invoiceNo, handover `{method, address, city, revealed}` |
| **Message** | job *or* tool *or* support (the user whose support conversation it is), sender, recipient (none when a user writes to the team), about (the team's topic), text, image, readAt |
| **Notification** | user, type, title, body, data {jobId / toolId / rentalId …}, readAt |
| **Kyc** | user, fullName, idType, idNumber, idFrontImage, idBackImage, selfieImage, status, rejectionReason |
| **Report** | reporter, targetType (user / job / tool), targetId, reason, details, status, resolutionNote |

## Lifecycles

### Job

```mermaid
stateDiagram-v2
    [*] --> pending: client posts (open, or a direct request)
    pending --> in_progress: client hires a quote and chooses wallet or cash
    pending --> cancelled: client / admin
    state in_progress {
      [*] --> hired
      hired --> on_the_way
      on_the_way --> working
      hired --> working
      working --> done: technician adds a note and photos
    }
    in_progress --> pending: technician withdraws before work starts (refund, job reopens)
    in_progress --> cancelled: client before work starts · admin any time (refund)
    in_progress --> completed: client confirms · technician after 72 h of silence · admin
    completed --> [*]: client rates 1–5 ★ (once)
```

- **Completion is two-sided.** The technician can only report the work as done; the client
  confirms. If the client does nothing for `AUTO_CONFIRM_HOURS` (72), the technician may close
  the job. A dispute goes to an admin, who refunds or releases.
- **Reliability is fair.** A client cancelling before work starts removes the hire from the
  technician's record; an admin can mark a refund as the technician's fault, which keeps it.
- **Privacy.** Phone numbers and emails are shared only between the client and the hired
  technician. Technicians see how many quotes a job has, never the others' prices — not even
  in the activity log.

### Money

```
wallet:  hire ──▶ held (client − price)  ──confirm──▶ released: technician + (price − fee), platform + fee
                                         ──cancel / withdraw──▶ refunded: client + price
cash:    hire ──▶ cash_due ──confirm──▶ cash_paid        (no fee, not protected)
```

`services/wallet.js` is the only code that changes a balance. A debit is one
`findOneAndUpdate({ walletBalance: { $gte: amount } })`, so a balance can never go negative and
two payments cannot both succeed; every change writes a `Transaction` with the balance after
it. The fee is `PLATFORM_FEE_PERCENT` (10) of wallet payments.

### Rental and purchase

```
requested ──approve──▶ active ──return──▶ returned                     (rent)
requested ──approve──▶ active ──handed over / received──▶ completed   (purchase)
requested ──reject───▶ rejected      requested ──cancel (renter)──▶ cancelled
```

- **Rent by wallet**: cost + deposit are held at request time, refunded in full if declined or
  cancelled. On return the supplier is paid the cost minus the fee, plus any late fee; the
  renter gets the deposit back minus the late fee.
- **Late fee**: one daily rate per late day, capped at the deposit.
- **Purchase**: one payment for the sale price (+ delivery). By wallet it is held at request
  time and released to the supplier (minus the fee) when the supplier marks it handed over /
  delivered or the buyer confirms receipt; cash is paid on handover.
- **Delivery**: only where the supplier offers it (`deliveryAvailable`), at their
  `deliveryFee`, which is copied onto the rental / purchase and added to what is paid.
- **Invoice numbers**: every rental and purchase gets `INV-1001`, `INV-1002`, … (atomic
  counter). Older installment plans were turned into purchases on startup.
- Stock is reserved on approve with an atomic `findOneAndUpdate({ stock: { $gt: 0 } })` and
  released on return (a sold tool doesn't come back). The pickup address and both phone numbers are revealed on approval.

## Location and near-me search

- **Where things are.** Users, jobs and tools store a GeoJSON point (`geo`) with a 2dsphere
  index, plus a public `area` name. Points come from the phone's GPS, a pin dropped on the map,
  or a neighbourhood picked from `config/areas.js` (about 70 areas in 10 cities; also used to
  name a GPS point after the nearest area). A supplier's tools move with their shop location;
  a job takes the client's saved location unless they pick another spot.
- **Privacy.** Coordinates never leave the server for anyone but their owner. Lists and detail
  pages get `distanceKm` (rounded to 0.1 km) and `area` only; the street address stays hidden
  until hire / approval as before.
- **Searching.** `services/nearby.js` serves the technician directory, the tool market and the
  job market. With `?radius=` it runs MongoDB `$geoNear` (only results within that many km,
  nearest first, or by another `sort`); without one it returns everything that matches with
  its distance, nearest first and unknown locations last. `?covers=1` keeps technicians whose
  own `serviceRadiusKm` reaches the searcher.
- **Ranking.** Smart Match and ranked quotes pass each technician's `distanceKm` to the scorer:
  proximity becomes `1 / (1 + km/8)`, and the explanation says "2.3 km from you" or warns
  "18 km away, outside the 10 km they usually cover" (both engines, kept equal by the parity test).
- **In the app.** `core/location.dart` (`Locations`) holds the search place — GPS, an area, a map
  pin, or the profile's saved location — and the radius, remembered on the device and shared by
  every list. `features/location/` has the picker (current location / map with a centre pin on
  OpenStreetMap tiles / area list) and the distance filter. `ui/filters.dart` lays a filter
  column beside the results on wide windows, and a location chip, a *Filters* sheet (applied
  with *Show results*) and a sort menu on phones.

## REST API

All paths start with `/api`. 🔒 = needs a JWT. 🌐 = also works signed out (the public website).
Lists accept `?page=&limit=` and return a plain array with the total in `X-Total-Count`.

### Auth, account, wallet

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/register` | Creates the account but gives no session yet: `202 {verify:"link"\|"code", email}`. With Firebase on the server, Firebase emails a confirmation **link**; otherwise a 6-digit **code** is emailed (`minutes`, `emailed`; outside production without SMTP also `devCode`) |
| POST | `/auth/verify-email` | `{email, code}` → `{token, user}`; 5 attempts per code |
| POST | `/auth/resend-verification` | `{email, password?}` (password needed for link accounts) → `{ok}`; never reveals whether the account exists |
| POST | `/auth/login` | → `{token, user}`; `403 {code:"email_unverified", details:{method, email}}` until the email is confirmed; `403 {code:"suspended"}` for suspended accounts |
| POST | `/auth/firebase` | `{idToken, profile?}` → `{token, user}`; `403 email_unverified` while Firebase says the email isn't verified (the account is still created from `profile`) |
| POST | `/auth/change-password` 🔒 | `{currentPassword, newPassword}` |
| POST | `/auth/forgot-password` | `{email}` → with Firebase on the server `{ok, method:"link"}` (Firebase emails a reset link); otherwise always `{ok, method:"code", minutes, emailed}`, outside production without SMTP also `devCode` |
| POST | `/auth/reset-password` | `{email, code, newPassword}` → `{token, user}`; 5 attempts per code |
| GET / PATCH | `/users/me` 🔒 | Profile (own `geo` as `{lat, lng}`); PATCH whitelists name, phone, bio, city, address, headline, skills[], hourlyRate, experienceYears, isAvailable, serviceRadiusKm (1–100), and the location as `{lat, lng, area?}` (area defaults to the nearest known one) or `{clearLocation: true}` |
| POST | `/users/me/avatar` 🔒 | multipart `avatar` |
| POST / DELETE | `/users/me/portfolio` · `/users/me/portfolio/:file` 🔒 technician | Up to 8 photos of past work |
| GET / POST | `/users/me/favorites` 🔒 | List · `{type: technician\|tool, id, saved?}` toggles |
| GET | `/users/me/summary` 🔒 | Dashboard numbers for the caller's role |
| GET | `/users/me/notifications` 🔒 | Also `/unread-count`, `POST /read-all`, `POST /:id/read` |
| GET | `/wallet` 🔒 | `{balance, held, incoming, feePercent, recent[]}` |
| GET | `/wallet/transactions` 🔒 | Full ledger |
| GET | `/wallet/accounts` 🔒 | Company accounts to send deposits to |
| GET | `/wallet/requests` 🔒 | My deposits and withdrawals (`?kind=&status=`) |
| POST | `/wallet/deposits` 🔒 | multipart `{accountId, amount, transactionId, note?, proof?}` → pending; `409` for a transaction ID already used |
| POST | `/wallet/withdrawals` 🔒 | `{amount, method: bank\|mobile_wallet, provider, accountTitle, accountNumber}` → amount set aside, pending; `402` if short |
| POST | `/wallet/requests/:id/cancel` 🔒 | While pending; a withdrawal's money returns |

### Discovery

| Method | Path | Notes |
|---|---|---|
| GET | `/users/technicians` 🌐 | `?q=&category=&city=&minRating=&available=1&verified=1&sort=distance\|rating\|jobs\|price\|newest` · near-me: `&lat=&lng=` (adds `distanceKm`, nearest first unless another sort) `&radius=km` `&covers=1` |
| GET | `/users/:id` 🌐 | Public profile + `online` (private fields only for self / admin); `distanceKm` from `?lat=&lng=` or the viewer's saved location |
| GET | `/reviews/technician/:id` 🌐 | Reviews · `/summary` → `{count, average, distribution}` |
| GET | `/meta` 🌐 | Categories, stages, payment methods, fee percent |
| GET | `/meta/areas` 🌐 | Neighbourhoods `[{city, name, lat, lng}]` for the area picker |
| GET | `/meta/stats` · `/meta/testimonials` 🌐 | Landing-page numbers and recent 4–5★ reviews (cached) |

### Jobs

| Method | Path | Notes |
|---|---|---|
| GET | `/jobs` 🔒 | Client: own jobs. Technician: open market (`?q=&category=&city=&urgency=a,b&minBudget=&matching=1&sort=newest\|oldest\|budget\|distance`, `&lat=&lng=&radius=` — from their saved location by default; each job has `distanceKm`), `?view=requests`, `?view=bids`, `?mine=1&status=`. Admin: all |
| POST | `/jobs` 🔒 client | multipart: title, description, category, budget, city, location, `lat`, `lng`, `area` (else the client's saved location), urgency, preferredDate, requestedTechnician?, `images` (≤ 5) |
| GET | `/jobs/:id` 🔒 | `:id` is the job's id or its number (`SF-1024`; every `/jobs/:id/…` route accepts both). Adds `bidCount`, `autoCompleteAt`; hides what the viewer may not see |
| GET | `/jobs/:id/ranked-bids` 🔒 owner / admin | Quotes ranked by the AI: `matchPercent`, `reasons[]`, `notes[]`, `breakdown`, `engine`, `distanceKm`, `serviceRadiusKm` |
| POST / DELETE | `/jobs/:id/bids` · `/jobs/:id/bids/me` 🔒 technician | Quote `{amount, etaDays?, message?}` · take it back |
| POST | `/jobs/:id/decline` · `/jobs/:id/open` 🔒 | Requested technician declines · client opens the job to everyone |
| POST | `/jobs/:id/accept/:bidId` 🔒 client | `{paymentMethod: wallet\|cash}` → hires; wallet holds the price (`402` if short) |
| PATCH | `/jobs/:id/stage` 🔒 hired technician | `{stage: on_the_way\|working}` |
| POST | `/jobs/:id/done` 🔒 hired technician | multipart `note`, `images` (≤ 4) |
| POST | `/jobs/:id/complete` 🔒 | Client any time · technician after the auto-confirm window · admin |
| POST | `/jobs/:id/cancel` 🔒 | Client while pending or before work starts · admin any time `{reason}` |
| POST | `/jobs/:id/withdraw` 🔒 hired technician | Before work starts: refund, job reopens `{reason}` |
| POST | `/jobs/:id/rate` 🔒 client or hired technician | `{rating 1–5, review?}` once each, after completion: the client first, then the technician. The technician sees the client's review only after reviewing back or skipping |
| POST | `/jobs/:id/skip-review` 🔒 hired technician | reads the client's review without leaving one (final) |

### Tools and rentals

| Method | Path | Notes |
|---|---|---|
| GET | `/tools` · `/tools/:id` 🌐 | `?q=&category=&city=&minPrice=&maxPrice=&available=1&forSale=1&delivery=1&sort=distance\|popular\|rating\|price_asc\|price_desc\|newest`, near-me `&lat=&lng=&radius=` (adds `distanceKm`); supplier `?mine=1` · detail includes reviews and the distance |
| POST / PATCH / DELETE | `/tools` · `/tools/:id` 🔒 supplier | multipart; `images` (≤ 4) appended, `removeImages` list. Delete refunds pending requests |
| POST | `/tools/:id/rent` 🔒 | `{days \| startDate+endDate, fulfillment, deliveryAddress?, paymentMethod, note}` |
| POST | `/tools/:id/purchase` 🔒 | Buy outright `{paymentMethod, fulfillment, deliveryAddress?, note}`; 400 for rent-only tools or delivery the supplier doesn't offer |
| GET | `/rentals` · `/rentals/:id` 🔒 | `?as=renter\|supplier&status=a,b` |
| POST | `/rentals/:id/approve` · `/reject` · `/return` 🔒 supplier | Approving a pickup needs the supplier's address on their profile |
| POST | `/rentals/:id/complete` 🔒 supplier or buyer | Purchase handed over / received: pays the supplier |
| POST | `/rentals/:id/cancel` · `/review` 🔒 renter | |

### Messages, KYC, reports, AI, admin

| Method | Path | Notes |
|---|---|---|
| GET / POST | `/messages/support` 🔒 user | The caller's conversation with SureFix Support (team messages arrive with `sender: "support"`) · send `{text}` or multipart `image` · `POST /support/read` |
| GET / POST | `/messages/support/:userId` 🔒 admin | Any user's support conversation; send as SureFix Support `{text, about?}`; each message carries `senderName` for the team · `POST /:userId/read` |
| GET | `/messages` · `/messages/unread-count` 🔒 | Inbox: one row per (job or tool, other person) |
| GET / POST | `/messages/:jobId` · `/messages/tool/:toolId` 🔒 | Thread (`?with=`); POST JSON `{text, to?}` or multipart `image`; `/read` marks read |
| GET / POST | `/kyc/me` · `/kyc` 🔒 | multipart `idFront`, `idBack`, `selfie` |
| POST | `/reports` 🔒 | `{targetType, targetId, reason, details?}` |
| GET | `/ai/status` 🌐 | Is the Python service reachable? |
| POST | `/ai/analyze` 🌐 | `{text}` → `{category, confidence, urgency, keywords[], engine, estimate}` |
| GET | `/ai/estimate` 🌐 | `?category=&urgency=` → `{low, high, typical, basis: history\|baseline, samples}` |
| POST | `/ai/recommend` 🔒 | `{description, category?, city?, budget?, urgency?, lat?, lng?, limit?}` (location defaults to the caller's saved one) → `{analysis, estimate, ranked[] with distanceKm, area, serviceRadiusKm, engine}` |
| GET | `/admin/stats` 🔒 admin | Counts, breakdowns, platform revenue, escrow held, 7-day series |
| GET / PATCH / DELETE | `/admin/users` · `/admin/users/:id/status` · `/admin/users/:id` 🔒 admin | Delete is refused with work in flight, otherwise cascades |
| GET / POST | `/admin/kyc` · `/admin/kyc/:id/verify` 🔒 admin | `{decision, reason?}` |
| GET / POST | `/admin/reports` · `/admin/reports/:id/resolve` 🔒 admin | `{status, note?, suspendUser?}` |
| GET / POST | `/admin/jobs` · `/admin/jobs/:id/resolve` 🔒 admin | `{action: refund\|release, note?, technicianAtFault?}` |
| GET | `/admin/tools` · `/admin/transactions` 🔒 admin | Oversight · the whole ledger (`?type=`) |
| GET | `/admin/wallet-requests` 🔒 admin | `?kind=deposit\|withdrawal&status=pending (default)\|approved\|rejected\|all` |
| POST | `/admin/wallet-requests/:id/approve` 🔒 admin | Deposit `{amount?}` credits the wallet · withdrawal `{reference?}` marks it sent. Each request is decided once (`409` after) |
| POST | `/admin/wallet-requests/:id/reject` 🔒 admin | `{reason}`; a withdrawal's money returns |
| GET / POST / PATCH / DELETE | `/admin/payment-accounts` 🔒 admin | Company accounts; delete hides an account already used by deposits |
| GET | `/health` | `{ok, db, uptime}` |

## Realtime (Socket.IO)

Each socket joins `user:<id>` and `role:<role>`. Presence (open sockets per user) powers the
green "online" dots.

| Event | To | When |
|---|---|---|
| `notification` | user | Every stored notification (toast + badge) |
| `job:new` | role:technician | Open job posted, opened to all, or reopened |
| `job:request` · `job:hired` | technician | Direct request · their quote was accepted |
| `job:bid` | client | Quote placed or withdrawn |
| `job:status` | the other parties | Stage change, completion, cancellation, withdrawal |
| `job:rated` | technician | Review left |
| `rental:new` | supplier | Rental or purchase requested |
| `rental:update` | renter + supplier | Any rental status change |
| `wallet:update` | user | Any wallet movement `{balance, type, amount}` |
| `wallet:request` | role:admin | New deposit or withdrawal to review |
| `message:new` · `message:read` · `typing` | the thread's people | Chat |
| `kyc:new`, `report:new` | role:admin | New submission / report |

## AI pipeline

```mermaid
sequenceDiagram
    participant App
    participant API as Backend /api/ai/recommend
    participant AI as AI service /recommend
    App->>API: "AC is running but the room is not cold"
    API->>API: load active technicians (stats, skills, city, distance from the client, availability, KYC)
    API->>AI: description + candidates (2.5 s timeout)
    AI->>AI: tokenize → stem → unigrams+bigrams → Naive Bayes → hvac
    AI->>AI: urgency rules
    AI->>AI: score 8 components, urgency-aware weights, reasons + notes
    AI-->>API: {analysis, ranked}
    API->>API: price estimate: P25–P75 of completed jobs in the category
    API-->>App: ranked matches + estimate, engine "ai-service"
    Note over API: if the AI call fails → services/scoring.js does the same with a keyword classifier
```

**Price estimates** (`services/pricing.js`) use the interquartile range of the most recent
completed jobs in a category once there are enough of them, and a per-category baseline until
then; urgent and emergency jobs scale the range up. Scoring components, weights and the
classifier are documented in [ai-service/README.md](../ai-service/README.md).

## Security

- Passwords: bcrypt. JWT (HS256) with configurable expiry; production refuses the default secret.
- Password reset: a 6-digit code stored only as a bcrypt hash, valid 15 minutes, 5 attempts;
  the answer is the same whether or not the email has an account.
- `helmet` headers; CORS allow-list via `CORS_ORIGINS`; rate limits: 1000 req / 15 min per IP
  on the API and 30 / 15 min on login, register and reset.
- Validation with `express-validator` on every write; field whitelists on profile and tool
  updates; uploads are images only, 10 MB max, random file names; failed requests delete
  already-uploaded files.
- Identity photos are kept in a separate private folder (`uploads/.kyc`). Only the owner and
  admins receive links to them; each link is signed and stops working after 15 minutes.
- Payouts and refunds happen once: the job or rental is saved in its final state only if nobody
  else changed it first, and the wallet is credited after that. The slower of two requests gets
  a 409 and no money moves.
- Authorisation in every handler: ownership checks for jobs, tools, rentals, wallets and chat
  threads; contact details hidden until hire / approval; suspended accounts locked out everywhere.

## File map

```
backend/src/
├── app.js / server.js     app factory (used by tests) · HTTP + Socket.IO + graceful shutdown
├── config/                index.js (env with defaults) · catalog.js (categories, stages, enums) · areas.js (neighbourhoods)
├── middleware/            auth · upload (images only) · validate · error
├── models/                User Job Tool Rental Transaction WalletRequest PaymentAccount Message Notification Kyc Report · payment (embedded)
├── routes/                auth users jobs tools rentals wallet messages kyc reviews reports ai meta admin
├── services/              jobs · wallet · walletRequests · rentals · pricing · nearby (near-me search) · mailer · scoring (AI fallback)
├── scripts/               seed · create-admin · check-db
└── utils/                 ai · notify · realtime · http · files · geo

ai-service/app/            main.py · classifier.py · training_data.py · urgency.py · scoring.py · text.py

mobile/lib/
├── main.dart / app.dart / routes.dart   bootstrap · root gate · realtime toasts · addressable pages
├── kit.dart               one import for screens: tokens, components, models, services
├── core/                  theme (design tokens) · api · session · location (search place + GPS) · realtime · nav · format · catalog · responsive
├── models/                user · job · tool (+ rental) · chat · wallet · json helpers
├── ui/                    brand · buttons · inputs · filters · cards · pills · states · media · sheets · charts · page · icons
└── features/
    ├── shell/             sections per role · phone tab bar · web frame + sidebar
    ├── site/              public website: header, footer, landing, how it works, help, legal
    ├── auth/              intro · log in · sign up · password reset
    ├── home/              customer · technician · supplier dashboards
    ├── jobs/              post · detail (all roles) · lists · Smart Match
    ├── location/          location picker (GPS · map pin · area list), distance filter
    ├── technicians/  tools/  rentals/  wallet/  chat/  account/  admin/
```
