# onlinetopomap.com/flyover

`flyover.html` is the page served at https://onlinetopomap.com/flyover. It uses the site's
`style.css`, header and menu, and loads the player from `dist/main.js`.

Build the player for the site:

    npm ci
    node scripts/build.mjs --release

Then upload to the web server, next to the existing files:

- `site/flyover.html` → the page (replace the old one)
- `demo/dist/main.js` → `dist/main.js`

`maplibre-gl-worker.mjs` and `maplibre-gl.css` in `dist/` stay as they are.
The logo in the video is the site's `/favicon-96.png`; it must stay on the same domain,
otherwise the browser blocks the video export.

The page loads, in this order and before anything else (as the site's other pages do):
`/consent.js` (terms pop-up), Google consent-mode defaults, then AdSense with Google's CMP.
Ads: one unit per page view, laid out like the map pages with the classes from `style.css`:
from 1000 px wide "Flyover - vertikal" (slot 6784048427) in an `.ad-rail` column beside the video
(160 px, from 1700 px 300 px); below that "Flyover - waagrecht" (slot 2710915355) as an `.ad-banner`
strip at the bottom of the page (320×50, from 768 px 728×90). None in windows under 561 px high.
An empty or blocked unit gives its space back.
