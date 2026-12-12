# PDF.js (vendored)

tracer draws native PDFs with its own viewer (`/pdf-viewer.js`) instead of
handing them to the browser's built-in PDF viewer or a plugin such as Adobe
Reader. Those viewers bring their own comment, highlight, draw, summarize,
download and print tools, and nothing done with them reaches tracer's
metadata, audit trail or annotation tools.

- Package: `pdfjs-dist` 6.5.438 from the npm registry (Mozilla, Apache-2.0, see `LICENSE`)
- Copied: `build/pdf.min.mjs`, `build/pdf.worker.min.mjs`, `cmaps/`,
  `standard_fonts/`, `iccs/`, and the JBIG2, OpenJPEG and QCMS decoders in `wasm/`
- Left out on purpose: the QuickJS engine and scripting sandbox, which run
  JavaScript embedded in a PDF. Evidence files never execute their own scripts.

Everything is served by tracer itself; the viewer makes no outside requests.

To upgrade: `npm pack pdfjs-dist@<version>`, copy the same files over these,
update the version above, and check a few PDFs in Review, the pop-out viewer
and Timeline.
