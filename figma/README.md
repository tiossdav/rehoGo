# Figma design

## 1. Build the design system

Needs the Figma **desktop** app (development plugins do not load in the browser).

1. Create a new, empty design file.
2. Menu → Plugins → Development → **Import plugin from manifest…**
3. Choose `figma/design-system-plugin/manifest.json`.
4. Menu → Plugins → Development → **Logistics Design System Builder**.

It creates colour and size variables, text styles, and a board with: swatches, type, buttons, text inputs, status badges, chips, fee breakdown and assurance banner. It uses Manrope, or Inter if Manrope is unavailable.

Run it only once, on an empty file.

## 2. Colour rules found in a contrast check

| Pair | Ratio | Rule |
|---|---|---|
| Warning on paper | 4.29 | Below 4.5. Put status text on white |
| Danger on paper | 4.43 | Below 4.5. Put status text on white |
| Success, warning, danger on dark | 3.3 to 4.1 | Below 4.5 for small text. Keep badges on their white pill |
| Muted and violet on dark | 2.6 to 3.1 | Use `dark/muted` and `dark/link` instead |

`dark/muted`, `dark/line`, `dark/link` and `lime-pressed` are additions that are not in the brief.

Light and dark are separate variables (`light/…`, `dark/…`) so that no paid variable modes are needed.

## 3. Components

Built by the plugin:
- [ ] Button (4 types, 5 states, 2 apps)
- [ ] Text input (5 states)
- [ ] Status badge
- [ ] Chip
- [ ] Fee breakdown (with and without buffer)
- [ ] Assurance banner

Tick each after checking it in Figma.

Still to build:
- Actions and fields: icon button, phone input, code input, search, segmented control, selection card, stepper
- Lists and services: list row, service tile, order card, status stepper, locked preview
- Money and proof: money figure, approval card (4 states), delivery code, photo uploader, rating
- Navigation and feedback: bottom sheet (3 heights), tab bar, top bar, toast and banner, modal, skeleton, empty state
- Dashboard: KPI card, data table, filter bar, slide-over, sidebar item
- Dark-surface variants for the Partner app

## 4. Screen order

Mobile frames 390 × 844, margins 20. Desktop frames 1440 × 900, margins 32.

1. Customer Home (C6)
2. Courier addresses (C7)
3. Shopping list (C11)
4. Review and pay (C9, C12)
5. Shopping tracking (C15)
6. Approval (C16)
7. Delivered (C18)
8. Partner: online home, offer, shopping job, earnings
9. Admin: overview, jobs and detail, finance

Use `[Product name]` for the brand, the brief's Lagos sample data, and "Illustrative sample" next to sample figures.

## 5. Design decisions

| Date | Decision | Brief item changed |
|---|---|---|
| 2 Dec 2026 | Home has no address selector. The address is chosen on the profile page, designed later. | C6 lists "address selector" on Home |
| 2 Dec 2026 | Home header is profile picture, "Hi, Ngozi" and the notification bell | C6 greeting |
| 2 Dec 2026 | Tab bar is a pill shape, 64 px tall | None |
| 2 Dec 2026 | Maps in the app are real maps. Home shows a lightweight static map; tracking is interactive | None |

Open: the delivery address is still needed at booking (C7, C12). Those screens must show it clearly.

C7 Courier addresses was drafted on the design canvas on 8 Dec 2026, awaiting review. Its map is a drawing standing in for the real one.
