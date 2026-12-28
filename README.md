# Idan Tal — Website

Modern Hebrew (RTL) website mockup for Idan Tal barber shop & academy, Netanya.
Static site: open `index.html` or serve the folder with any static host (GitHub Pages, Cloudflare Pages, Netlify).

## Stack
- Single `index.html` (HTML/CSS/JS, no build step)
- `assets/` — photos + self-hosted Google Fonts (variable woff2)
  - **Rubik** 300–900 — headlines (half light 300 / half black 900, gold accent), buttons, UI labels
  - **Heebo** 100–900 — body text

## Design
- Official logo from idan-tal.co.il (header, booking drawer, footer, favicon)
- No emojis — inline SVG icons only (Lucide/Feather style)
- Solid-color square buttons with sharp corners; round floating "קבע תור" button
- Smooth scroll, staggered fade-in on scroll, animated menu/accordions,
  hero parallax; all respect `prefers-reduced-motion`

## Booking flow
Opens in a side drawer (floating round button, nav, hero, service cards).
5 steps: service → barber → date (Mon/Sat closed) → time → details.
Ends with a ready-made WhatsApp message to the shop (050-493-9639),
an .ics calendar download, and a copyable summary.
Later: connect to the shop calendar for automatic confirmation.

## TODO before launch
- [ ] Real price list + treatment durations (currently "מחיר יתעדכן")
- [ ] Confirm barber roster (currently: Idan / team / first available)
- [ ] Confirm opening hours & time slots against the real diary
- [ ] Domain / hosting + analytics
