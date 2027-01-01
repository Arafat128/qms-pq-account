# Signal Grid

The public website and the PQ Wallet browser extension use Proposal C, Signal Grid.

## Tokens

- Background `#0B0C0E`
- Terminal panel `#0E1013`
- Grid lines `#23262B`
- Signal lime `#C8F542`
- Off-white `#F2F3F0`
- Muted `#A7ABB2`

## Type

- Space Grotesk for uppercase headlines
- JetBrains Mono for navigation, labels, and terminal text

## Layout

- Technical grid with visible cell borders
- Framed page edge
- Homepage hero: large headline on the left, monospace verification readout above a 2×2 live counter block on the right, lime ticker below
- Docs, roadmap, FAQ, and the 3D how-it-works view share the same grid, type, and color system

## Motion

- Headline words resolve from scrambled glyphs
- Terminal types its lines
- Lime ticker scrolls
- Lime progress rail advances through architecture stages on scroll
- `prefers-reduced-motion` disables these animations

## Browser extension

The compact wallet uses the same tokens, type, and grid. Fonts, the website logo, and token images are bundled locally. The extension CSP stays `script-src 'self'` with no remote code.

- Popup: framed 360×600 shell, lime primary actions, labeled Home / Activity / Accounts / Settings tabs in the document flow so content is never covered
- Full-page setup: framed grid panel, uppercase Space Grotesk headlines, monospace labels
- Home keeps balance, send/receive/swap/connect, tokens, daily limit, and signing-key status. Full history lives only on Activity
- Home balances show up to six decimal places with the full value on hover, cached values marked as updating, and loading or error states with Retry
- Swap quote, review, confirmation and new Activity entries show exact amounts
- The popup header has an **Open in tab** button; the full-tab wallet is centered at about 420px wide
- QMS and WQMS token icons use the official QMS mark

## Scope

This design applies to the public website in `web/` and the browser extension in `apps/extension/`.
