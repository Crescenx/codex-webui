# Noto Serif SC mobile web font

Source: Google Fonts, Noto Serif SC v36, retrieved 2026-11-07.

- CSS: https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600&display=swap
- Font license: https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifsc/OFL.txt
- License: SIL Open Font License 1.1, preserved in `OFL.txt`.

The unmodified response is `google-fonts-source.css`. It contains the full
stylesheet for this family and has no `text=` sample subsetting. The 400 and 600
rules share their source URLs, so the 202 source rules use 101 distinct files.
`manifest.json` records each original URL, byte count and SHA-256.

`web/mobile-fonts.css` merges each pair into one variable-weight rule, retains
every original Unicode range and references these local WOFF2 files. Browsers
load only the shards needed for displayed text; no font is preloaded and
`font-display: swap` leaves the system fallback visible during loading.

Verified with FontTools: all 101 files are variable WOFF2 fonts with a `wght`
axis from 200 to 900, including the requested 400 and 600 weights. The union of
their character maps contains 13,666 code points. A source/generated stylesheet
comparison verifies identical Unicode-range sets and no remote runtime URLs.
The font files total 6,030,988 bytes; individual files are 2,416–104,964 bytes.
