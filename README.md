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
