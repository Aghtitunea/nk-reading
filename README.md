# NK_Reading

Phone reading aid. Point the camera at a printed page: only the text inside the bright scan frame is read (OCR runs in the browser with Tesseract.js, offline; languages cs, en, fr) and shown below as a calm, reflowed copy in a dyslexia-friendly font (OpenDyslexic).

- **Scan frame** – what you see inside the frame is exactly what is read. Lines cut off at the frame edge are ignored until the whole line fits.
- **Reflow** – lines are joined into paragraphs, hyphenated words are repaired, paragraph breaks follow indents and line lengths.
- **No duplicates** – every line is confirmed over several frames and matched against the saved text; re-scanning a page adds nothing. Page numbers are recognised and shown as dividers.
- **Reader stays put** – the text never jumps by itself. A "Scan position" button appears when the scanned line is out of view; "Text follows the scan" in Settings is optional.
- **Read aloud** – uses the device voices (or Claude's voice when running as a Claude artifact).
- **Settings** open below the text, so you see the result while changing it.

Open `index.html` through a web server (camera access needs HTTPS or localhost), e.g. `python3 -m http.server`.

Tests of the merge and reflow logic: `node test/merge.test.js`.

Third-party: Tesseract.js and tesseract-core (Apache-2.0), Tesseract language data (Apache-2.0), OpenDyslexic font (see its own license).

## Round 2

- **Page numbers**: the top and bottom strips of the camera view (dashed "page no." zones) are read separately, so a number in the corner or footer is found even when it is outside the text frame. A number is registered after two sightings and shown in the text as "end of page N" (footer) or "page N" (header). The status line shows the page in view, or "~N" when it is inferred.
- **Book panel (⚑ Book)**: title, author, bookmark list, "continue where I stopped". Everything is stored in this browser automatically; **Save as EPUB** keeps text, page breaks (EPUB page-list), bookmarks and the reading position, and **Open saved book** restores them exactly. **Save as text** writes `[page N]` marks.
- **Shake**: the "hold steady" gate is gone. Only a violent swing is skipped (never twice in a row); voting handles normal tremor.
- **Translation**: Original / Translation switch (Claude when run as an artifact, otherwise the browser's built-in Translator if there is one). The original is always kept.
- **Voice**: Claude's own voice is the default when available (4 voices); the device voice is the fallback.

Tests: `node test/merge.test.js`, `node test/epub.test.js`.

## Round 3

- Every scan now corrects the book: when a later look shows lines in a different order, the order is fixed after a second agreeing look; each line keeps all its readings and shows the one with the most confidence, so later good scans override the first one.
- AI tidy is always visible in settings and runs automatically once the text has been quiet for 5 s (never on the last, still-growing paragraph). It needs Claude, so only in the artifact.
- Pages stay in numeric order: scanning page 26 after page 27 moves page 26's text in front of page 27 as soon as its number is registered.
- Page numbers: besides the strip text pass, a digits-only pass reads the six edge cells (top/bottom, left/middle/right) enlarged and contrast-stretched, which finds small, faint, blurry corner numbers.
- Plain web address (GitHub Pages): Claude is not built in there, so settings has a field for your own Anthropic API key (stored only in this browser, sent only to api.anthropic.com) which powers AI tidy and translation. Claude's own read-aloud voices exist only in the artifact.

## Round 4

- **Compact UI** for small phones: the camera pane shows only while scanning or after a photo (× closes it), the bar is a single row of icons, the translation switch lives in the thin status line, text size goes down to 10 px.
- **Page number at the bottom**: corner digits are read every round, a number next to a known page is accepted at once, and new lines that arrive while a footer number is visible are placed above it (they belong to that page).
- **Running headers** (small repeated lines at the top) are shown muted, are never read aloud, translated, tidied or exported. **Headings** (taller type, or a short centred/capitalised line alone in its space) become their own paragraph with a distinct style, are written as `<h2>` in the EPUB and as `== heading ==` in text export. Both are heuristics from geometry; check them on a real book.
- **Read aloud**: tap a paragraph → "Read from here" / "Bookmark". The player has previous, pause/resume, next and stop (granularity is a paragraph).
- **Cover photo**: Book sheet → take or choose a picture, crop to 2:3 (drag, pinch or slider, rotate), stored in the EPUB as the cover image.
- **Lock** (🔓/🔒): stops recognition completely so the text stays as it is; persists across reloads. After ~25 s without any change the app suggests it.
