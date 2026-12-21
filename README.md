# NK_Reading

Phone reading aid prototype. Point the camera at a printed page and the app shows the live image beside a calm, reflowed copy of the text in a dyslexia-friendly font (OpenDyslexic), with adjustable size, spacing, background and an automatic bookmark. OCR runs in the browser via Tesseract.js (offline, languages: cs, en, fr).

Open `index.html` through a local web server (camera access needs HTTPS or localhost), e.g. `python3 -m http.server`.

Third-party: Tesseract.js and tesseract-core (Apache-2.0), OpenDyslexic font (see its own license), Tesseract language data (Apache-2.0).
