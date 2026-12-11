# [Product name]: Development Plan

Lagos logistics platform. Source: *Updated Design Brief* (30 Nov 2026).
Status: **draft for approval**. Durations are estimates, not part of the brief.

Agreed so far:
- One developer.
- The owner will write the PRD.
- Design in Figma before code.
- Stack: React Native, Next.js and Node.js.

## 1. What we are building

| Surface | Users | Size in brief |
|---|---|---|
| Customer app (Android, iOS) | Households, professionals | 22 screens |
| Partner app (Android first) | Riders, shoppers | 10 screen groups |
| Admin dashboard (desktop web) | Super, Operations, Finance, Support | 12 views |
| Backend (not in brief, but required) | All of the above | API, money, dispatch, tracking |

- **Bookable:** Shopping and Courier.
- **Preview only:** House Moving and Food delivery, locked, with "Notify me".
- **Excluded:** public marketing website.

## 2. Technology

| Layer | Choice |
|---|---|
| Customer and Partner apps | React Native with Expo |
| Admin dashboard | Next.js |
| API and background worker | Node.js with Express |
| Language | TypeScript (runs on the three above) |

Supporting pieces the product cannot do without:

| Need | Proposal |
|---|---|
| Database | MongoDB (owner's choice) as a replica set, official driver, no ORM. The ledger uses multi-document transactions |
| Timers for offers, approvals and codes | pg-boss, a Node.js queue stored in PostgreSQL, so no extra server |
| Live tracking and chat | Socket.IO |
| Private file storage | S3-compatible service |
| Payments | OPay Checkout (owner's choice). Partner payouts still need a method |
| Maps | Google Maps or Mapbox |
| SMS and push | A Nigerian SMS provider, plus Expo push |
| Masked calls | Provider to be confirmed; availability in Nigeria is unverified |

```
apps/       customer  partner  admin  api
packages/   tokens  ui-native  types  domain (fees, states)
docs/       brief  PRD  decisions
```

The dashboard talks to the same API as the apps. Business rules live in the API, not in Next.js.

## 3. Core design of the system

Settle these before writing features. They are costly to change later.

**Money**
- Store amounts as whole kobo, never as floating-point numbers.
- Use a double-entry ledger. Balances come from ledger entries.
- Keep separate accounts for available, held, partner float, partner payable, revenue and refunds.
- Make every payment, webhook, payout and refund safe to repeat without charging twice.
- Reconcile daily against the payment provider.

**Job states** (enforced by the server, every change recorded with actor and time)

```
Courier:  draft → paid → matching → assigned → at pickup → picked up
          → at drop-off → delivered → settled
Shopping: draft → paid → matching → assigned → shopping ⇄ awaiting approval
          → receipt verified → on the way → delivered → reconciled
Exceptions: cancelled, no partner, receiver unavailable, returned, disputed
```

**Fixed rules, enforced on the server and not only in the UI**
- No partner search before payment is confirmed. No cash on delivery.
- A shopper cannot exceed the authorised buffer without customer approval.
- Delivery is confirmed by code before held money is released.
- One account and one wallet across services.
- Document views and sensitive admin actions are logged.
- Fees, buffer percentage and time limits are settings, never hard-coded.

## 4. Phases

Durations assume one full-time developer, who also does the design, working with AI help. They are rough.

| # | Phase | Weeks | Done when |
|---|---|---|---|
| 0 | PRD and decisions | 3 | PRD answers section 7; providers shortlisted |
| 1 | Figma design | 10 | All screens, states and three linked prototypes approved |
| 2 | Foundations | 3 | Sign-in, roles, wallet ledger and test payment work on staging |
| 3 | Courier, end to end | 8 | A real parcel can be booked, tracked, delivered and refunded |
| 4 | Shopping | 7 | A list can be paid, bought, approved, delivered and reconciled |
| 5 | Remaining features and admin | 4 | All screens, views and states in the brief work |
| 6 | Hardening | 4 | Security, accessibility, offline and load checks pass |
| 7 | Pilot and launch | 4 | Pilot in limited zones is stable, then wider Lagos release |

**Total: about 43 weeks.** Starting early December 2026, that points to about October 2027, before allowing for holidays, illness or app store delays.

### Phase 0: PRD and decisions (weeks 1–3)
- Write the PRD: users, journeys, business rules, fees, timeouts, roles, edge cases, release criteria.
- Start legal checks and provider account applications (section 6).

### Phase 1: Figma design (weeks 4–13)

| Weeks | Work |
|---|---|
| 4–5 | Design system: variables for colour, type, spacing and radius; components with all states, light and dark |
| 6–8 | Hero screens (listed below) |
| 8 | Review gate: fix problems in components and variables, not screen by screen |
| 9–12 | Remaining Customer screens, Partner groups, admin views and states |
| 13 | Three linked prototypes, responsive and accessibility checks, one-page token summary |

Hero screens:
- Customer: Home, Courier addresses, Shopping list, Review/pay, Shopping tracking, Approval, Delivered.
- Admin: Overview, Jobs and detail, Finance.
- Partner: Online home, Offer, Shopping job, Earnings.

Show the hero prototype to a few likely customers and riders before designing the rest.

Alongside design, test the risky providers (payments, maps, masked calls) with small throwaway scripts.

Maps are real, not drawings. Compare Mapbox and Google Maps on:
- how well each finds real Lagos addresses and landmarks
- whether the brief's custom map style can be built
- cost per Home view and per tracked job
- how each behaves on a weak connection

Plan: live interactive map on tracking screens, lightweight static map on the Home card.

### Phase 2: Foundations
- Create the monorepo, linting, tests, CI, environments and secrets handling.
- Turn the Figma variables and core components into code.
- Phone and code sign-in, profiles, saved addresses, admin roles.
- Ledger, wallet, payment provider integration and webhooks.
- Partner onboarding (P1–P3) and admin document review.
- Notifications, file upload with retry, audit log, error monitoring.

### Phase 3: Courier (first full slice)
- Customer: C7–C9, C13, C14, C17, C18.
- Partner: online status, location sharing, offer, courier job, delivery code, proof.
- Server: pricing, matching, timeouts, live tracking, cancellation, refunds.
- Admin: enough to run it (jobs, detail, reassign, cancel, refund, live map, pricing).
- Offline queue and sync status in the Partner app from the start.

### Phase 4: Shopping
- Stores and markets, item list, units, substitution rules, saved lists.
- Estimate, buffer and fees; payment and hold.
- Partner float, price entry, item photos, receipt upload.
- Approval and substitution with countdown and timeout.
- Reconciliation and return of unused funds.

### Phase 5: Remaining features and admin
- Admin: people, pricing and zones, finance, support, reports, audit log.
- Customer: onboarding, orders, wallet, account, tickets, cancellation.
- Partner: earnings, payouts, account.
- Locked previews with "Notify me". Lock-screen notification mock-up.
- Build all loading, empty, error, offline, pending and permission-denied states.

### Phase 6: Hardening
- Payment and ledger tests, including duplicate and out-of-order webhooks.
- Security review: access control, rate limits, document privacy, masked numbers.
- Contrast, 48 px targets, 130% text scale, keyboard use in admin.
- Tests at 360 × 640 and 1280 px, on low-cost Android phones and poor networks.
- Backups and a tested restore.

### Phase 7: Pilot and launch
- Staff-only trial, then a few zones with a small group of partners.
- Support runbook and a way to pause bookings.
- Play Store and App Store submission.
- Track completion rate, approval timeouts, refunds, disputes and ledger mismatches.

### Linked flows to demonstrate
1. Customer sign-in to delivery and rating.
2. Partner sign-up to completed job.
3. Admin overview to delayed job to refund.

## 5. Testing throughout

| What | How |
|---|---|
| Fees, buffer, ledger, state changes | Unit tests, written with the code |
| API and database | Integration tests against real PostgreSQL |
| Payment, SMS, maps | Provider test modes and fakes |
| Three linked flows | End-to-end tests before each release |

## 6. Risks to start early

These need checking with providers or a lawyer. None has been verified yet.

| Risk | Why it matters | Action |
|---|---|---|
| Holding customer money and running a wallet | May need a licence or a licensed partner (CBN rules) | Legal advice in Phase 0. This can change the whole money design |
| Courier operating permits and rider restrictions in Lagos | May limit where and how motorbikes operate | Legal advice in Phase 0 |
| Personal data and identity documents | Nigeria Data Protection Act duties | Privacy policy, retention rules, encryption |
| Shopper float | Money leaves the platform before delivery; fraud risk | Decide funding method and limits |
| Masked calls | May be unavailable or expensive | Test providers early; in-app chat as fallback |
| Lagos addresses and maps | Landmarks often matter more than street numbers | Pin confirmation and landmark field |
| Supply of riders and shoppers | No partners means no service | Recruit before the pilot |
| One person does everything | Any delay moves the whole schedule; no second reviewer | Finish Courier before Shopping; get an outside review of payment code and security |

## 7. Questions for the product owner

1. What is the approved product name?
2. Which settings in the brief's sample data become real policy?
3. How does wallet top-up and withdrawal work?
4. Is the shopping amount charged up front or only authorised?
5. How is the shopper funded at the market?
6. What are the buffer percentage, fees and commissions?
7. What are the timeouts for offers, approvals and codes?
8. What happens when an approval times out?
9. What are the cancellation and no-show fees?
10. How often are partners paid?
11. Which payment methods are allowed?
12. What can each admin role do?
13. How are prices estimated for open-market items?

## 8. Environment notes

- Installed: Node 26.12.1, npm, pnpm, Git, PostgreSQL 17 client.
- Not installed: Docker. It is not needed with a local PostgreSQL.
- Check Expo's supported Node version before setup; an LTS release may be needed.
- Android Studio and Xcode were not checked.
