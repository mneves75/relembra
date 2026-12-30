# Landing page measurements

Chrome on loopback, uncached, 500 kbps in each direction and 400 ms latency. These are medians
of three runs each at 390 × 844 and 1440 × 900 in English and Brazilian Portuguese, 12 visits per
revision. Both runs used the same in-memory HTTP server with level 9 gzip for text.

| Measurement | 783953c | Updated page |
| --- | ---: | ---: |
| First contentful paint | 1,192 ms | 1,006 ms |
| DOMContentLoaded end | 1,926 ms | 1,855.5 ms |
| Initial response bytes | 64,533 | 46,020 |
| Initial requests | 6 | 5 |
| Full visit response bytes | 99,492 | 47,136 |
| Full visit estimated request header bytes | 5,338 | 4,220 |
| Full visit requests | 9 | 7 |

The full visit includes the preview and language change. It ends before deliberate playback.
Chrome reports response bytes via CDP. The request estimate counts HTTP header fields and line
endings. It excludes the request line, TLS and transport overhead. Responses fell 52.6% over the
visit and 28.7% on initial load. Real network conditions, hosting and cache policy can change both.

* Avoid competing with CSS for 18,484 bytes of optional type on slow links. When Data Saver,
  slow 2G, 2G or 3G is reported, the existing system fallback is selected before first paint.
  Other browsers still get Instrument Sans through CSS.
* Replace the 29,074-byte WebP preview with a scalable diagram under 2 KB. Preserve the
  1280 × 720 intrinsic dimensions, lazy loading and native video controls.
* Activate English captions at first play, respecting a manually selected track. A visitor who
  only browses the demos no longer downloads subtitle cues.

The observer recorded zero load shifts and zero unexpected interaction shifts on both revisions.
Each visit recorded two recent-input shifts from expanding and collapsing the first native FAQ.
Each measured 0.01698 on mobile or 0.01208 on desktop. The following questions intentionally
move to make room for the answer. The instrument, save button, drawers, search, budget, erase,
slice, copy and language controls produced no shift entries. The playback check separately
started the actual film and verified English cues at both sizes. It did not play the entire film.

## Mobile checks

A separate run after the mobile changes used the same network settings and one visit per
language at each of 390 × 844 and 1440 × 900. Chrome recorded no layout shifts in any of
the four visits, including the current FAQ interactions. These checks cover the single
landing page and its demos. They do not replace the historical timing medians above.

* In both languages, compare the save button’s top edge while switching from the valid example
  to the password, invisible character and valid examples again. Its position varied by up to
  51 px at 320 px and 53 px at 640 px. Reserving lines for the input, verdict and preview
  reduced both ranges to zero in Chrome.
* At 320, 390 and 1440 px, repeat with the root font at 200%. Check that Install stays visible,
  the search field fits its column and the wake text stays readable. Try a blank note, a 280-byte
  note and a longer one. Only the 280-byte sample should enable saving. Search for 39 ASCII
  characters followed by an emoji and more text. The preview should show the whole emoji before
  the ellipsis.
* With touch emulation, check that the language and agent controls measure at least 44 × 44 CSS
  pixels. With reduced motion, press a button and change the byte count. The button should dim
  without moving and the ruler should update immediately. Emulation does not verify the software
  keyboard or Safari’s focus zoom on a physical phone.

## Repeat

Use Chrome, Node and Playwright Core 1.66 with the dependency available via Node resolution
or `NODE_PATH`. The optional revision selects a committed site. The default uses the working tree.
The script emits one JSON line per visit, including every shift and its affected nodes.

```sh
git fetch origin gh-pages
node scripts/site/measure.mjs 3 783953c
node scripts/site/measure.mjs 3
bun test test/site.test.ts test/site-assemble.test.ts
```
