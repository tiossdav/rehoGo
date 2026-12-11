# API

Node.js, Express 5, MongoDB. Business rules come from `@logistics/domain`.

## Run MongoDB locally (macOS, Homebrew)

MongoDB must run as a **replica set**, even with one node. A plain install rejects transactions, and the ledger needs them.

```sh
brew tap mongodb/brew
brew install mongodb-community
```

Open `/opt/homebrew/etc/mongod.conf` (Intel Macs: `/usr/local/etc/mongod.conf`) and add:

```yaml
replication:
  replSetName: rs0
```

Then:

```sh
brew services start mongodb/brew/mongodb-community
mongosh --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
```

Check it: `mongosh --eval 'rs.status().ok'` prints `1`.

MongoDB Atlas works too. Put its connection string in `MONGODB_URI`.

## Commands (from the project root)

```sh
cp apps/api/.env.example apps/api/.env   # already done once
pnpm --filter @logistics/api setup-db    # creates collections, indexes and database rules
pnpm dev:api                             # starts the server on port 4000
pnpm test                                # needs no install: tests start a temporary MongoDB
```

The first `pnpm test` downloads a MongoDB binary (about 77 MB) into a cache.

## Money safety on MongoDB

| Guarantee | Where it is enforced |
|---|---|
| Journal adds up to zero | Code, and a database validator on `journals` |
| Wallet never negative | Guarded update in the transaction, and a database validator on `accounts` |
| All-or-nothing | Multi-document transaction |
| A retry never pays twice | Unique `idempotencyKey` |
| Records never edited or deleted | **Convention only.** MongoDB has no trigger to forbid it |

For the last row, before real money flows: give the app a database user that can only insert and read `journals`, and keep backups.

## Payments (OPay)

All money coming in goes through OPay Checkout. [Docs](https://documentation.opaycheckout.com/).

1. Put your **sandbox** merchant ID, public key and secret key in `.env`.
2. `pnpm --filter @logistics/api opay:check` prints a ₦100 test checkout link. It uses a separate `logistics_sandbox` database.
3. Pay with OPay's test details, then run the command again with the printed reference.

| Piece | File |
|---|---|
| API calls and signatures | `src/payments/opay.ts` |
| Start, confirm and refund | `src/payments/service.ts` |
| Callback endpoint | `POST /webhooks/opay` |

Not done yet:
- Confirm against the sandbox. The docs disagree on how the status query is authorised.
- App-facing payment endpoints (need sign-in).
- A scheduled sweep that re-checks pending payments and refunds.
- Partner payouts and shopper float: not covered by the checkout API.

## Endpoints so far

| Method and path | Needs sign-in | Does |
|---|---|---|
| `POST /auth/code` `{phone}` | No | Sends a six-digit code. In development it prints in the server terminal |
| `POST /auth/verify` `{phone, code}` | No | Returns a token; creates the account the first time |
| `POST /auth/logout` | Yes | Ends the session |
| `GET /me`, `PATCH /me` `{fullName}` | Yes | Profile |
| `GET /wallet` | Yes | Available, held and promo balances in kobo |
| `GET /wallet/transactions?limit=` | Yes | History |
| `POST /wallet/top-ups` `{amountKobo, method}` | Yes | `method` is `checkout` or `transfer` |
| `GET /payments/:reference` | Yes (owner) | Status; re-checks OPay while pending |
| `POST /webhooks/opay` | Signature | OPay notifications |

Send the token as `Authorization: Bearer <token>`.

First admin: sign in once, then `pnpm --filter @logistics/api make-admin 08031234567 admin_super`.

Before production: choose an SMS provider (the server refuses to start with `NODE_ENV=production` until then).

## Courier orders

| Method and path | Does |
|---|---|
| `POST /courier/quotes` `{pickup, dropoff, size}` | Price, valid 15 minutes. Places are `{lat, lng, address, landmark?}`, Lagos only |
| `POST /courier/orders` `{quoteId, receiver:{name,phone}, description, noProhibitedItems:true}` | Creates an unpaid order |
| `POST /courier/orders/:id/pay` `{method}` | `wallet`, `checkout` or `transfer` |
| `POST /courier/orders/:id/cancel` | Full refund to wallet, only before a rider is assigned |
| `GET /courier/orders`, `GET /courier/orders/:id` | The customer's own orders |
| `GET/PUT /admin/settings/courier-pricing` | Admins read; Super admin changes (logged) |

`pnpm --filter @logistics/api seed-sample-pricing` loads illustrative prices for development.

**Temporary:** distance is straight line × 1.3 (`src/courier/distance.ts`). Replace with a map service before pricing real orders.

## Rider side

| Method and path | Does |
|---|---|
| `POST /files` (JPEG or PNG body, up to 5 MB) | Stores a photo or document, returns `fileId` |
| `GET/PUT /partner/application` | Apply: `{fullName, guarantor:{name,phone}, vehicle:{type,plate}, bank:{bankCode,accountNumber}, idDocumentFileId, vehiclePapersFileId}` |
| `POST /partner/online` `{online, lat, lng}`, `POST /partner/location` `{lat, lng}` | Availability and position |
| `GET /partner/offer`, `POST /partner/offers/:id/accept` or `/decline` | Job offers |
| `GET /partner/job` | The current job |
| `POST /partner/job/arrived-pickup`, `/picked-up` `{photoFileId}`, `/arrived-dropoff`, `/deliver` `{code, photoFileId}` | Delivery steps, in order |
| `POST /partner/job/release` `{reason}` | Give a job back, only before collecting the parcel |
| `GET /partner/earnings` | Unpaid balance and delivered jobs |
| `GET /admin/partners`, `POST /admin/partners/:id/review` `{decision, reason}` | Approve or reject (Super, Operations) |
| `GET /admin/files/:id` | View a document; every view is logged |
| `POST /admin/jobs/:id/reset-code-tries` | Unlock a delivery after five wrong codes |
| `GET/PUT /admin/settings/rider-share` `{bps}` | Rider's share of the delivery fee; Super changes it |

The server offers waiting jobs every 2 seconds. No offers go out until a rider share is set (`seed-sample-pricing` loads an illustrative 70%).

Proposed values, not yet approved: offer lasts 30 s, search stops after 10 min, riders within 15 km with a position under 2 min old.

**Development only:** files are encrypted on local disk (`.data/uploads`) with a key derived from `AUTH_SECRET`, so changing the secret makes them unreadable. Production needs private object storage and its own key.

Not built: receiver unavailable and return, cancellation after a rider is assigned, paying riders out.

## Shopping orders

**Customer**

| Method and path | Does |
|---|---|
| `GET /shopping/price-list` | Admin price list |
| `POST /shopping/orders` `{store, dropoff, receiver?, items}` | Items are `{name, quantity, unit, substitution: similar\|ask\|none, budgetKobo?, priceListId?, note?}`. A budget covers the whole line |
| `POST /shopping/orders/:id/pay` `{method}` | `wallet`, `checkout` or `transfer` |
| `POST /shopping/orders/:id/approval` `{approve}` | Answer the shopper. Any extra is taken from the wallet first |
| `POST /shopping/orders/:id/cancel`, `/search-again` | Cancel is free only before a shopper is assigned |
| `GET /shopping/orders`, `/:id`, `/:id/proof/:fileId` | Orders, delivery code, summary, photos and receipts |

**Shopper** (applies like a rider with `role: "shopper"`; vehicle optional; same online, offer and earnings endpoints)

| Method and path | Does |
|---|---|
| `GET /partner/shopping` | Current order |
| `POST /partner/shopping/items/:id/buy` `{priceKobo, photoFileId, substituteName?}` | Price is for the whole line |
| `POST /partner/shopping/items/:id/ask` `{priceKobo, substituteName?}` | Ask the customer; 5 minutes, then the item is dropped |
| `POST /partner/shopping/items/:id/unavailable` | Skip an item |
| `POST /partner/shopping/finish` `{receiptFileIds}` | An empty list flags the order for review |
| `POST /partner/shopping/arrived-dropoff`, `/deliver` `{code, photoFileId}`, `/release` `{reason}` | Delivery; release only before money is sent |

**Admin**

| Method and path | Does |
|---|---|
| `GET /admin/shopping/floats-due` | Who needs money, how much, which bank account (Super, Finance) |
| `POST /admin/shopping/:id/float-sent` `{amountKobo, reference}` | Record a transfer already made. **This does not send money** |
| `POST /admin/shopping/:id/cancel` `{reason, floatReturned}` | Full refund, only if nothing was bought |
| `GET/PUT /admin/settings/shopping` | Buffer, fees, shopper share, price list |

Not built: partly bought orders that must be cancelled, flagged-receipt review screen, distance-based shopping delivery fee, chat.
