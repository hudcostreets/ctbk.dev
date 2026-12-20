# Card fonts

Inter 400 and 600 (static TTF; resvg wants TTF/OTF, not WOFF2), used for the drawn share cards (`/og.png`, `server/chart-card.ts`). The worker measures text with these files and resvg draws with them, so layout and raster agree. Inter is by Rasmus Andersson, under the [SIL Open Font License 1.1][ofl].

[ofl]: https://openfontlicense.org
