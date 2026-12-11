# [Product name]: Product Requirements Document

Version 0.1 (draft) · 30 November 2026

**How to read this**
- Unmarked statements come from the design brief.
- **[P#]** marks a proposal that is not yet approved. All are listed in section 12 for a decision.
- Detailed screen content stays in the design brief. This document covers behaviour and business rules.

## 1. Purpose

A premium Lagos logistics service that earns trust quickly. Customers shop from a market or supermarket, or send a parcel. Riders and shoppers do the work. An admin team runs operations. Money, status, ownership and proof must be clear at every step.

## 2. Users

| User | Context | Main needs |
|---|---|---|
| Customer | Android and iOS, busy, often one-handed, mobile data | Book quickly, know the cost, see progress, trust that money is safe |
| Receiver | May not have the app **[P1]** | Know a parcel is coming, give the delivery code |
| Rider | Android, outdoors, weak network | Clear next step, clear earnings |
| Shopper | Same as rider | Clear list, enough money to buy, fast approvals |
| Admin: Super, Operations, Finance, Support | Desktop, long sessions | Find problems, act on them, keep a record |

## 3. Success measures

All targets are proposals **[P2]**, measured during the pilot.

| Measure | Target |
|---|---|
| Paid jobs completed | 95% or more |
| Paid jobs that find a partner | 90% or more |
| Courier delivered within the quoted time | 85% or more |
| Jobs with a support ticket | Under 5% |
| Unexplained money differences | Zero |

## 4. Scope

**Release 1:** Shopping and Courier, in Lagos only, through a Customer app, a Partner app and an admin dashboard.

**Preview only:** House Moving (R2) and Food delivery (R3). Locked, with "Notify me" and no booking path. House Moving never shows crew identity, only vehicle type and plate.

**Not included:** public website, other cities, cash on delivery.

## 5. Accounts and access

- One account and one wallet serve all services.
- Customers and partners sign in with a +234 phone number and a six-digit code.
- Customer profile: name required; avatar, email and referral optional.
- Partners choose Rider or Shopper **[P3: one role per account]**.
- Partner approval needs profile, ID, guarantor, vehicle papers, bank details and admin review. A partner cannot go online before approval.
- Shoppers who have no vehicle skip vehicle papers **[P4]**.

## 6. Courier

### 6.1 Journey
1. Customer sets pickup and drop-off on a Lagos map.
2. Customer adds receiver, parcel size (one of four), description and optional photo.
3. Customer sees the fixed price and fee breakdown, then pays.
4. After payment is confirmed, the system searches for a rider.
5. Rider accepts, goes to pickup and photographs the parcel.
6. Rider goes to drop-off. Customer follows live.
7. Receiver gives the delivery code. Rider enters it and captures proof.
8. Held money is released. Customer can rate or report an issue.

### 6.2 Rules
- **CR-1** Price = delivery fee (distance band × parcel size multiplier) + booking fee.
- **CR-2** The price shown at payment does not change **[P5: unless the customer changes the route or size]**.
- **CR-3** Prohibited items are explained before payment, and the customer confirms the parcel contains none **[P6]**.
- **CR-4** The delivery code is sent to the receiver by SMS and shown to the customer.
- **CR-5** If the receiver is unavailable, a timer starts and any fee is disclosed. The rider can then report or return the parcel.

### 6.3 Parcel sizes **[P7]**

| Size | Example | Limit |
|---|---|---|
| Small | Documents, phone | up to 2 kg |
| Medium | Shoebox | up to 5 kg |
| Large | Small carton | up to 10 kg |
| Extra large | Large carton | up to 20 kg |

## 7. Shopping

### 7.1 Journey
1. Customer picks a supermarket or open market.
2. Customer builds a list: item, quantity, unit, budget, note, photo and substitution rule.
3. Customer sets address and delivery window.
4. Customer sees estimate, buffer and fees, then pays.
5. After payment, the system assigns a shopper.
6. Shopper receives a float, buys items, and records actual price and photo.
7. Anything over the authorised limit goes to the customer for approval.
8. Shopper uploads receipts. All items must be resolved with proof.
9. Delivery proceeds as for Courier, with a delivery code.
10. The bill is reconciled and unused money returns to the wallet.

### 7.2 Rules
- **SH-1** Amount paid = item estimate + buffer + service fee + delivery fee.
- **SH-2** Authorised item limit = item estimate + buffer. The shopper can never exceed it without customer approval.
- **SH-3** If the customer approves a higher amount, they pay the difference before the shopper continues **[P8]**.
- **SH-4** If approval times out, the item is not bought and is marked unavailable **[P9]**.
- **SH-5** Substitution choices per item: allow similar, ask me first, or do not substitute **[P10]**.
- **SH-6** Receipts are required. Where a market seller gives none, an item photo and entered price are accepted and flagged for review **[P11]**.
- **SH-7** Estimates use a price list maintained by admins, and the customer can set a budget per item **[P12]**.

### 7.3 Worked example (illustrative)

| Line | Paid | Final |
|---|---|---|
| Items | ₦24,500 | ₦22,700 |
| Buffer (10%) | ₦2,450 | not used |
| Service fee | ₦1,800 | ₦1,800 |
| Delivery fee | ₦1,500 | ₦1,500 |
| **Total** | **₦30,250** | **₦26,000** |

₦4,250 returns to the wallet. The final item figure is calculated from the brief's totals.

## 8. Money

- **MO-1** Customers pay before work starts. No cash on delivery.
- **MO-2** Money is held until delivery is confirmed.
- **MO-3** Wallet shows available and held balances, promo credit and transactions.
- **MO-4** Payment methods: wallet, card and bank transfer **[P13]**.
- **MO-5** Refunds go to the wallet by default. Return to the original method is available.
- **MO-6** Customers can top up, and withdraw available (not promo or held) balance to a verified bank account **[P14]**.
- **MO-7** Shopper float is paid per job to the shopper's verified account or card, only after customer payment **[P15]**.
- **MO-8** Partners are paid weekly after Finance approval **[P16]**.
- **MO-9** Amounts display with ₦, thousands separators and no decimals.

**To confirm with a lawyer:** whether holding customer money and running a wallet needs a licence or a licensed partner. This is unverified and may change this section.

## 9. Matching, timeouts and cancellation

All values are proposals **[P17]** and must be adjustable by admins.

| Event | Time | Outcome |
|---|---|---|
| Partner answers an offer | 30 seconds | Offer expires, next partner |
| Search for a partner | 10 minutes | Customer waits, schedules or cancels with full refund |
| Customer answers an approval | 5 minutes | See SH-4 |
| Rider waits for receiver | 10 minutes | Report or return |
| Sign-in code | 10 minutes, resend after 60 seconds | Request a new code |

**Cancellation [P18]**

| When | Fee |
|---|---|
| Before a partner is assigned | None |
| After assignment, before pickup or buying | Fixed fee |
| After buying has started | Cost of goods bought plus fees |
| After parcel pickup | Cannot cancel in the app; contact Support |

The customer always sees the fee, refund amount and destination before confirming.

## 10. Operations

### 10.1 Admin permissions **[P19]**

| Action | Super | Operations | Finance | Support |
|---|---|---|---|---|
| View jobs and customers | ✓ | ✓ | ✓ | ✓ |
| Reassign or cancel a job | ✓ | ✓ | | |
| Issue a refund | ✓ | | ✓ | Request only |
| Approve payouts | ✓ | | ✓ | |
| Review partner documents, suspend | ✓ | ✓ | | |
| Block a customer | ✓ | ✓ | | |
| Change pricing and zones | ✓ | | | |
| View audit log | ✓ | | | |

- Refund, reassign and cancel need a review and confirmation step.
- Suspension needs a reason and typed confirmation.
- Pricing changes show before, after and effective date.
- Document views and sensitive actions are logged with actor, role, target and before and after values.

### 10.2 Notifications
Push with SMS fallback for: partner assigned, approval needed, picked up, arriving, delivered, refund received. Lock-screen text shows no parcel or money details.

### 10.3 Privacy and safety
- Calls are masked, with "Number hidden" beside every call button.
- Partners see only what the current job needs.
- Identity documents are encrypted.
- Data retention and account deletion follow legal advice **[P20]**.

## 11. Quality requirements

- Text contrast 4.5:1; large text and essential icons 3:1.
- Touch targets at least 48 px. Status is never shown by colour alone.
- Home and Tracking work at 130% text size.
- Customer tracking shows last known location and time when offline.
- Partner updates queue offline and are never shown as sent until confirmed.
- Uploads can retry without restarting.
- Admin tables work by keyboard.
- Availability target of 99.5% **[P21]**.

**Ready to launch when** the three linked flows pass (customer sign-in to rating; partner sign-up to completed job; admin delayed job to refund), money reconciles with no unexplained difference, and legal and provider checks are complete.

## 12. Decisions needed

Write "yes" to accept, or the replacement.

| # | Proposal | Decision |
|---|---|---|
| P1 | Receivers do not need the app | |
| P2 | Success targets in section 3 | |
| P3 | One partner role per account | |
| P4 | Shoppers without a vehicle skip vehicle papers | |
| P5 | Price changes only if route or size changes | |
| P6 | Customer confirms no prohibited items | |
| P7 | Parcel sizes and weight limits | |
| P8 | Customer pays the difference before shopper continues | |
| P9 | Timed-out approval means item not bought | |
| P10 | Three substitution choices | |
| P11 | Photo and price accepted where no receipt exists | |
| P12 | Estimates from an admin price list | |
| P13 | Wallet, card and bank transfer | |
| P14 | Top-up and withdrawal rules | |
| P15 | Per-job shopper float | |
| P16 | Weekly partner payouts | |
| P17 | Timeout values | |
| P18 | Cancellation rules | |
| P19 | Admin permissions | |
| P20 | Retention and deletion follow legal advice | |
| P21 | 99.5% availability | |

**Only you can supply these**

| Item | Value |
|---|---|
| Product name | |
| Booking fee, distance bands, parcel multipliers | |
| Shopping service fee, minimum fee, market fee, delivery fee | |
| Buffer percentage | |
| Partner commission and earnings | |
| Cancellation, no-show and return fees | |
| Launch zones, markets and stores | |
| Operating hours | |
| Compensation for lost or damaged items | |
| Referral and promo rules | |
