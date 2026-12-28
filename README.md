# Idan Tal — Website

Modern Hebrew (RTL) website mockup for Idan Tal barber shop & academy, Netanya.
Static site: open `index.html` or serve the folder with any static host (GitHub Pages, Cloudflare Pages, Netlify).

## Stack
- Single `index.html` (HTML/CSS/JS, no build step)
- `assets/` — photos + self-hosted Google Fonts (variable woff2)
  - **Rubik** 300–900 — headlines (half light 300 / half black 900, gold accent), buttons, UI labels
  - **Heebo** 100–900 — body text

## Booking flow
5 steps: service → barber → date (Mon/Sat closed) → time → details.
Ends with a ready-made WhatsApp message to the shop (050-493-9639),
an .ics calendar download, and a copyable summary.
Later: connect to the shop calendar for automatic confirmation.

## TODO before launch
- [ ] Real price list + treatment durations (currently "מחיר יתעדכן")
- [ ] Confirm barber roster (currently: Idan / team / first available)
- [ ] Confirm opening hours & time slots against the real diary
- [ ] Domain / hosting + analytics
