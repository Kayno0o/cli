# page

A page's layout defects measured in a browser, one line each, for Claude Code checking UI work it would otherwise judge from screenshots alone; a page driven step by step, each step reporting the defects it caused; and a built page diffed against its mockup.

```sh
bun install -g @kaynooo/cli-page
```

## Commands

| Command | What it does |
| --- | --- |
| `page check <file\|url>...` | shoots each target full-page at every width, prints the PNG paths, then a `<target> <width>px <kind>` line per kind found with its defects under it, `<selector>: <measure>`, a repeated one counted once |
| `page diff <mockup> <built>` | shoots both at every width and writes `<name>-side-<width>.png` (mockup left, built right) and `<name>-diff-<width>.png` (built faded, differing pixels red), the differing regions boxed and numbered on both and printed one line each |
| `page shift <before> <after>` | pairs both pages' elements at every width and prints one line per cause of a change, `<after> <width>px <kind> <selector>: <change>, pushing <n> elements` |
| `page open <target>` | opens the target in a session, a browser kept running for the commands after it, and prints the URL it is at and its defects, one `+` line each |
| `page snapshot` | prints the session's page as its accessibility tree, each element with a ref such as `e5` |
| `page click\|hover <ref\|selector>`, `page fill\|select <ref\|selector> <value>`, `page press <key>` | acts on the session's page, then prints the URL when it changed, `+` for each defect, console or request error that appeared and `-` for each defect gone |
| `page state <file>` | writes the session's cookies and localStorage to a storage state file for `--storage-state` |
| `page close` | stops the session and its browser |
| `page pdf <target> [out.pdf]` | opens an HTML file or URL in Chromium, emulates `@media print` (or `screen` with `--screen`) with print backgrounds enabled, and writes a PDF (`<name>.pdf` in the current directory when `[out.pdf]` is omitted) |

Targets are HTML files (a path or a `file://` URL, `#fragment` kept) or URLs already served: `page` never starts or builds an app. The viewports are 1440 and 400 unless `-w` says otherwise, each a width, `WxH` or `WxH@2x` (`-w 1280,768,390x844@2x`), 900px tall by default. Below 600px wide the page is laid out as a phone lays it out: touch, overlay scrollbars and the viewport meta honoured, so a page without one is 980px wide. Wider, it gets the classic scrollbars a desktop draws. PNGs go under `~/.cache/kaynooo-page` unless `-o <dir>` says otherwise.

A page behind a login takes `--cookie name=value`, `-H "Authorization: Bearer <token>"` (sent to the target's origin only, never to the third-party scripts and fonts it loads) or `--storage-state <file>`, a Playwright storage state with cookies and localStorage; `-k` / `--insecure` accepts self-signed HTTPS certificates. A malformed value is refused without being echoed.

A state other than the loaded page takes `--dark` (`prefers-color-scheme: dark`), `--scroll` (scrolls down in viewport steps to trigger `loading="lazy"` images and scroll-reveal sections, then returns to top), `--block <pattern>` (aborts matching third-party URLs by substring or `*` glob without reporting them as failed requests), and `--fill selector=value`, `--click`, `--hover` and `--focus <selector>`, run in the exact order given on the command line after load. The page counts as loaded at network idle, or at most 5 seconds, unless `--wait-for <selector>` names what to wait for; `--delay <ms>` waits longer still. All commands take these options.

What `check` reports:

- `redirect`: the page landed on another URL, a login page say, so every other line is about that page. `diff` says so on stderr instead.
- `overflow`: the page scrolls sideways; the up to three elements where it starts, with their right edge.
- `console`: console errors and warnings (a `[Vue warn]` say) and uncaught exceptions. `request`: requests that failed or answered 4xx/5xx. Both once per target, at the first width they show at.
- `font`: text drawn in another font than its `font-family` asks for, naming the font Chromium drew it with (CDP `CSS.getPlatformFontsForNode`): a named family that is not available, or a generic one such as `system-ui` resolving to a monospace font.
- `contrast`: text under WCAG AA, 4.5:1 or 3:1 for large text, with both colours and the ratio (measured by `@kaynooo/audit-engine`); text over an image, a gradient or a filter cannot be measured and is left out.
- `tap-target`: a control under 44px wide or tall below 600px wide, under 24px otherwise; a link inside a sentence is exempt, a checkbox counts its label.
- `padding`: text touching an edge its box draws, a border side or a background unlike what is behind it.
- `wrap`: a word broken between two letters or digits, such as a label squeezed to one letter per line or a hostname ending on a line of its own, shown with `|` where it breaks; a break after a hyphen or slash is left alone.
- `clip`: text cut by a box hiding what runs past it (`overflow: hidden` or `clip`, an ellipsis included) when no `title` holds it whole; a 1px visually-hidden box and text wholly outside the box, a slide put away say, are left out.
- `spill`: text running past the edge its box draws while nothing clips or scrolls it, with how far and on which side.
- `overlap`: text drawn over other text with nothing opaque between them, naming both; a panel laid over text is fine.
- `text-size`: text under 12px, and below 600px wide a form field under 16px, which iOS zooms in on when it takes focus.
- `stretch`: a raster image drawn at another aspect ratio than its file while `object-fit` stays `fill`; an svg letterboxes instead and is left out.
- `double-border`: a border drawn against its container's or the next sibling's in the same colour with nothing between, a table's border flush with its card's say; a -1px margin laying one over the other, a collapsed table and an accent against a hairline are left out.
- `image`: an image that finished loading with nothing to draw, an oversized raster image (`naturalWidth >= 1000` and over 3× its rendered width × device pixel ratio), or a broken inline `<svg>` (`<use href="#id">` pointing to a missing id, or a visible non-`aria-hidden` `<svg>` with no drawable elements). `layout-shift`: a cumulative layout shift score above 0.1, naming the element that moved most; a shift within half a second of a click, key or typing is the page answering it and is left out.
- `covered`: a control another element takes the click from even scrolled to the middle of the window, a fixed bar over the last button say, naming what covers it; a sticky header it scrolls clear of, its own label, a modal dialog and a backdrop over the whole window are left out.
- `blank-scroll`: the document, or any inner scroll container (an `overflow-x: hidden` root div included, its overflow-y computing to `auto`), scrolls more than 100px past its last painted content (text, media, a control, a border or a background), with the blank height and up to three elements stretching it, an absolutely positioned one whose containing block lies outside the scroll container holding it named first (a `sr-only` span in an `overflow: auto` pane say); an invisible but sized element counts, fixed elements and the padding of the page's own wrappers do not.
- `a11y`: an `<img>` without `alt`, a form field without a label, a visible button or link without an accessible name, a skipped heading level, more than one `<h1>`, duplicate `id` attributes, or a broken same-page `#anchor` link. `head`: a missing `<title>`, a charset other than UTF-8, a viewport meta missing or blocking pinch-to-zoom, an empty meta description. Both once per target.

`--only contrast,a11y` runs only those kinds, `--skip font,padding` leaves kinds out, and `--ignore <selector>` excludes matching elements and their descendants from DOM, font and contrast checks. `--perf` adds a compact performance summary per viewport (Navigation Timing TTFB/DCL/Load, LCP, CLS, total transfer weight and request count, top largest assets, and render-blocking scripts/stylesheets), and includes `perf` in `--json` output. Each kind lists 10 defects unless `--all` is given. `--no-shots` writes no PNG, and `--json` prints `{shots, findings, failed}` (plus `perf` when `--perf` is set). `diff` counts a pixel as different when a channel moves by more than `--threshold` (32 of 255) and ignores a lone differing pixel in an 8px cell.

`pdf` defaults to `A4` portrait with `@media print` and print backgrounds enabled; pass `--format <A4|Letter|Legal|Tabloid|Ledger|A0..A6>`, `--landscape`, `--margin <css>` (1 to 4 CSS lengths in `mm`, `cm`, `in`, `px` or `0`, e.g. `12mm` or `"10mm 15mm"`), `--screen` (use `screen` media instead of `print`), `--dark`, `--wait-for`, `--delay`, or `--json`.

What `shift` reports: `resized` with both sizes, `padding` (padding or border changed, size kept), `moved` (a margin say), `added` and `removed`. An element keeping its offset from its parent's content box or its gap to its previous sibling was pushed, so it gets no line and counts in the cause it follows; neither does a box resized by what changed inside it, or one whose width follows its parent's. A header grown 10px is one line, not one per element below it. Elements pair by id, then by tag with their text or accessible name, then by that text alone, when unique on both pages, then by tag in order under parents already paired: two builds of one page pair throughout, and a mockup against the built app pairs on its headings, labels and buttons, the rest showing up as added and removed.

A session is named with `-s` (`default` otherwise) and holds one page at one viewport, `-w` taking a single one (1440 by default). `page open` takes the same page options as `check`. On a running session it navigates the page it has, keeping its cookies and storage, unless the viewport or the cookie, header, storage, dark, insecure or block options differ, which start a new page. Each session is a background process answering over a unix socket under `~/.cache/kaynooo-page/sessions`, and it stops after `--idle` minutes without a command (60). A ref comes from the last `page snapshot` and is refused once the page no longer has it. A click or hover whose target another element would take, a cookie banner say, is refused at once, naming what covers it. After each action the page settles (load, network idle for up to 2 seconds, fonts, running animations for up to 1 second) and is measured scrolled to the top left, as `check` measures. `page check --session` (or `-s <name>`), with no target, measures the page as the session left it, at its viewport, and reports the console and request errors logged since the session's last command. Actions exit 0 when nothing new was found, 1 when something was or the action was refused, and 2 on a usage error or no such session. Sessions are for HTML files and disposable test stacks.

Chromium is never downloaded: `PAGE_CHROMIUM` when set, else the newest full build under `~/.cache/ms-playwright` (then its headless shell, which resolves fonts unlike a desktop browser), else `/usr/bin/chromium`, `chromium-browser`, `google-chrome-stable` or `brave`.

`check`, `diff` and `shift` exit 0 when nothing is found and 1 when something is; `check` exits 2 on a usage error or a target that would not load, `diff` and `shift` 1 on a page that would not load and 2 on a usage error. `pdf` exits 0 when the PDF is written, 1 when the page would not load or PDF generation fails, and 2 on a usage error.
