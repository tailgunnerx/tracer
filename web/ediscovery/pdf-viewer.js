/*
 * tracer's own PDF viewer.
 *
 * Native PDFs are drawn here with PDF.js (vendor/pdfjs, served by tracer) instead of being handed
 * to the browser's built-in PDF viewer or a plugin such as Adobe Reader. Those viewers bring their
 * own comment, highlight, draw, summarize, download and print tools, and nothing done with them
 * reaches tracer's metadata or audit trail. This viewer only shows the document: page navigation,
 * zoom and rotation. Markup belongs to tracer's own tools, which can draw on the empty layer that
 * sits above every page (markupLayer(n)).
 *
 * Each page has a canvas (drawn when scrolled near) and a text layer of invisible, selectable
 * words, so tracer's Find and highlighting work on PDFs the same way they do on text.
 * Annotations already saved inside the PDF are drawn as part of the page but cannot be edited,
 * links in it are not clickable, and JavaScript embedded in it never runs.
 *
 * Usage: const viewer = await TracerPdfViewer.mount(hostElement, arrayBuffer, { height: '70vh' });
 * Pages are added in batches; each batch fires a bubbling 'tracerpdf:pagesadded' event.
 * Works for a host element in another window (the pop-out viewer) as well.
 */
(function () {
  'use strict';

  const BASE = '/vendor/pdfjs/';
  const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
  const MAX_CANVAS_PIXELS = 4096 * 4096;
  const FIRST_BATCH = 3;
  const BATCH = 20;

  let libPromise = null;
  const live = new Set();
  let sweepTimer = null;

  const absUrl = (path) => new URL(BASE + path, window.location.origin).href;

  function loadLib() {
    if (!libPromise) {
      libPromise = import(absUrl('pdf.min.mjs'))
        .then((lib) => {
          lib.GlobalWorkerOptions.workerSrc = absUrl('pdf.worker.min.mjs');
          return lib;
        })
        .catch((err) => {
          libPromise = null;
          throw err;
        });
    }
    return libPromise;
  }

  // Viewers are replaced by setting innerHTML elsewhere in the app, so release any whose element
  // has left the page (or whose pop-out window closed); each one holds a worker and page memory.
  function sweep() {
    for (const v of live) {
      const win = v.doc.defaultView;
      if (!win || win.closed || !v.root.isConnected) v.destroy();
    }
    if (!live.size && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function friendlyError(err) {
    const name = err && err.name;
    if (name === 'PasswordException') return 'This PDF is password-protected, so it cannot be shown here. Use the Text or Image tab.';
    if (name === 'InvalidPDFException') return 'This file is not a valid PDF or is damaged. Use the Text or Image tab.';
    if (name === 'MissingPDFException') return 'The PDF file is missing.';
    return `This PDF could not be shown${err && err.message ? ` (${err.message})` : ''}. Use the Text or Image tab.`;
  }

  class Viewer {
    constructor(host, opts) {
      this.host = host;
      this.doc = host.ownerDocument;
      this.win = this.doc.defaultView || window;
      this.opts = opts || {};
      this.scaleMode = 'fit';
      this.scale = 1;
      this.rotation = 0;
      this.current = 1;
      this.pages = [];
      this.gen = 0;
      this.destroyed = false;
      this.lib = null;
      this.task = null;
      this.pdf = null;
      this.io = null;
      this.build();
    }

    build() {
      const root = this.doc.createElement('div');
      root.className = 'tracer-pdf';
      if (this.opts.height) root.style.setProperty('--tracer-pdf-height', this.opts.height);
      root.innerHTML = `
        <div class="tracer-pdf-bar" role="toolbar" aria-label="PDF viewer">
          <div class="tracer-pdf-group">
            <button type="button" data-act="prev" title="Previous page" aria-label="Previous page">&#8249;</button>
            <input type="text" inputmode="numeric" class="tracer-pdf-pagein" aria-label="Page number" value="1" />
            <span class="tracer-pdf-pagecount">/ &hellip;</span>
            <button type="button" data-act="next" title="Next page" aria-label="Next page">&#8250;</button>
          </div>
          <div class="tracer-pdf-group">
            <button type="button" data-act="zoomout" title="Zoom out" aria-label="Zoom out">&minus;</button>
            <span class="tracer-pdf-zoom">Fit</span>
            <button type="button" data-act="zoomin" title="Zoom in" aria-label="Zoom in">+</button>
            <button type="button" data-act="fit" title="Fit page width">Fit width</button>
            <button type="button" data-act="rotate" title="Rotate the view 90&deg; (the document is not changed)" aria-label="Rotate view">&#8635;</button>
          </div>
        </div>
        <div class="tracer-pdf-scroll" tabindex="0">
          <div class="tracer-pdf-pages"><div class="tracer-pdf-msg">Loading PDF&hellip;</div></div>
        </div>`;
      this.root = root;
      this.bar = root.querySelector('.tracer-pdf-bar');
      this.scroller = root.querySelector('.tracer-pdf-scroll');
      this.pagesEl = root.querySelector('.tracer-pdf-pages');
      this.pageIn = root.querySelector('.tracer-pdf-pagein');
      this.pageCount = root.querySelector('.tracer-pdf-pagecount');
      this.zoomLabel = root.querySelector('.tracer-pdf-zoom');
      this.setBarEnabled(false);

      this.bar.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn || btn.disabled || !this.pdf) return;
        const act = btn.dataset.act;
        if (act === 'prev') this.goToPage(this.current - 1);
        else if (act === 'next') this.goToPage(this.current + 1);
        else if (act === 'zoomin') this.zoomBy(1);
        else if (act === 'zoomout') this.zoomBy(-1);
        else if (act === 'fit') this.setScale('fit');
        else if (act === 'rotate') {
          this.rotation = (this.rotation + 90) % 360;
          this.layout(true);
        }
      });
      this.pageIn.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const n = parseInt(this.pageIn.value, 10);
        if (Number.isFinite(n)) this.goToPage(n);
        else this.pageIn.value = String(this.current);
      });
      this.pageIn.addEventListener('blur', () => { this.pageIn.value = String(this.pendingPage || this.current); });
      let ticking = false;
      this.scroller.addEventListener('scroll', () => {
        if (ticking) return;
        ticking = true;
        this.win.requestAnimationFrame(() => {
          ticking = false;
          this.updateCurrent();
        });
      });

      // "Fit width" follows the viewer's width: it may be measured while still hidden (a modal that
      // opens after the PDF loads) or change when panes or the window are resized.
      this.fitWidth = 0;
      this.refitTimer = null;
      if (this.win.ResizeObserver) {
        this.ro = new this.win.ResizeObserver(() => {
          if (this.scaleMode !== 'fit' || !this.pdf || this.gone()) return;
          const w = this.scroller.clientWidth;
          if (w > 0 && Math.abs(w - this.fitWidth) > 16) {
            clearTimeout(this.refitTimer);
            this.refitTimer = setTimeout(() => { if (!this.gone()) this.layout(true); }, 120);
          }
        });
        this.ro.observe(this.scroller);
      }

      this.host.innerHTML = '';
      this.host.appendChild(root);
    }

    gone() {
      return this.destroyed || !this.root.isConnected;
    }

    setBarEnabled(on) {
      this.bar.querySelectorAll('button, input').forEach((el) => { el.disabled = !on; });
    }

    showMessage(text, isError) {
      this.pagesEl.textContent = '';
      const msg = this.doc.createElement('div');
      msg.className = `tracer-pdf-msg${isError ? ' err' : ''}`;
      msg.textContent = text;
      this.pagesEl.appendChild(msg);
    }

    async open(data) {
      try {
        this.lib = await loadLib();
        if (this.gone()) return;
        // Copy the bytes: PDF.js hands its buffer to the worker, and the caller may still need theirs.
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data);
        this.task = this.lib.getDocument({
          data: bytes,
          cMapUrl: absUrl('cmaps/'),
          cMapPacked: true,
          standardFontDataUrl: absUrl('standard_fonts/'),
          wasmUrl: absUrl('wasm/'),
          iccUrl: absUrl('iccs/'),
          isEvalSupported: false,
          enableXfa: false,
          ownerDocument: this.doc,
        });
        this.pdf = await this.task.promise;
        if (this.gone()) return;
        this.pageCount.textContent = `/ ${this.pdf.numPages}`;
        await this.layout(false);
      } catch (err) {
        if (this.gone()) return;
        if (!this.lib) this.showMessage('The PDF viewer could not be loaded. Reload the page, or use the Text or Image tab.', true);
        else this.showMessage(friendlyError(err), true);
      }
    }

    teardownPages() {
      if (this.io) this.io.disconnect();
      this.io = null;
      for (const p of this.pages) {
        if (p.task) p.task.cancel();
        p.task = null;
      }
      this.pages = [];
    }

    async layout(keepPage) {
      const gen = ++this.gen;
      this.pendingPage = keepPage ? (this.pendingPage || this.current) : null;
      this.teardownPages();
      this.setBarEnabled(false);
      const pdf = this.pdf;
      const first = await pdf.getPage(1);
      if (gen !== this.gen || this.gone()) return;
      if (this.scaleMode === 'fit') {
        const base = first.getViewport({ scale: 1, rotation: (first.rotate + this.rotation) % 360 });
        this.fitWidth = this.scroller.clientWidth;
        const avail = Math.max(200, this.fitWidth - 30);
        this.scale = Math.min(4, Math.max(0.25, avail / base.width));
      } else {
        this.scale = this.scaleMode;
      }
      this.zoomLabel.textContent = `${Math.round(this.scale * 100)}%`;
      this.pagesEl.textContent = '';
      this.scroller.scrollTop = 0;

      const IO = this.win.IntersectionObserver;
      this.io = new IO((entries) => {
        for (const entry of entries) {
          const p = this.pages[Number(entry.target.dataset.pageNumber) - 1];
          if (!p) continue;
          if (entry.isIntersecting) this.drawPage(p);
          else this.releasePage(p);
        }
      }, { root: this.scroller, rootMargin: '900px 0px' });

      let frag = this.doc.createDocumentFragment();
      let batch = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = n === 1 ? first : await pdf.getPage(n);
        if (gen !== this.gen || this.gone()) return;
        const p = this.makePage(page, n);
        this.pages.push(p);
        await this.renderText(p);
        if (gen !== this.gen || this.gone()) return;
        frag.appendChild(p.shell);
        batch.push(p);
        if (n === FIRST_BATCH || batch.length >= BATCH || n === pdf.numPages) {
          // One append per batch: the app re-applies highlights whenever pages are added.
          this.pagesEl.appendChild(frag);
          for (const bp of batch) this.io.observe(bp.shell);
          // Lets the page highlight the words in each batch as it arrives (Find, search terms).
          this.root.dispatchEvent(new this.win.CustomEvent('tracerpdf:pagesadded', { bubbles: true, detail: { pages: this.pages.length } }));
          frag = this.doc.createDocumentFragment();
          batch = [];
          if (n === FIRST_BATCH || n === pdf.numPages) this.setBarEnabled(true);
          if (this.pendingPage && n >= this.pendingPage) this.goToPage(this.pendingPage);
          this.updateCurrent();
        }
      }
    }

    makePage(page, n) {
      const d = this.doc;
      const vp = page.getViewport({ scale: this.scale, rotation: (page.rotate + this.rotation) % 360 });
      const shell = d.createElement('div');
      shell.className = 'tracer-pdf-page';
      shell.dataset.pageNumber = String(n);
      shell.style.width = `${Math.floor(vp.width)}px`;
      shell.style.height = `${Math.floor(vp.height)}px`;
      shell.style.setProperty('--scale-factor', String(this.scale));
      shell.style.setProperty('--user-unit', String(page.userUnit || 1));
      // The canvas exists from the start and is only drawn into later, so drawing a page does not
      // add elements (which would make the app re-run its highlighting on every scroll).
      const canvas = d.createElement('canvas');
      canvas.className = 'tracer-pdf-canvas';
      canvas.width = 0;
      canvas.height = 0;
      const textDiv = d.createElement('div');
      textDiv.className = 'textLayer';
      const markup = d.createElement('div');
      markup.className = 'tracer-pdf-markup';
      markup.dataset.pageNumber = String(n);
      shell.append(canvas, textDiv, markup);
      return { num: n, page, vp, shell, canvas, textDiv, markup, drawn: false, task: null };
    }

    async renderText(p) {
      try {
        const layer = new this.lib.TextLayer({
          textContentSource: p.page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
          container: p.textDiv,
          viewport: p.vp,
        });
        await layer.render();
      } catch (err) {
        // A page with no extractable text (e.g. a scan) still displays; it just has no words to find.
      }
    }

    async drawPage(p) {
      if (p.drawn || this.gone()) return;
      p.drawn = true;
      const vp = p.vp;
      let ratio = this.win.devicePixelRatio || 1;
      const area = vp.width * vp.height;
      if (area * ratio * ratio > MAX_CANVAS_PIXELS) ratio = Math.sqrt(MAX_CANVAS_PIXELS / area);
      p.canvas.width = Math.max(1, Math.floor(vp.width * ratio));
      p.canvas.height = Math.max(1, Math.floor(vp.height * ratio));
      const ctx = p.canvas.getContext('2d');
      p.task = p.page.render({
        canvasContext: ctx,
        canvas: p.canvas,
        viewport: vp,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
        annotationMode: this.lib.AnnotationMode.ENABLE,
      });
      try {
        await p.task.promise;
      } catch (err) {
        if (!err || err.name !== 'RenderingCancelledException') p.drawn = false;
      } finally {
        p.task = null;
      }
    }

    // Pages far from view give back their canvas memory and are redrawn when scrolled back to.
    releasePage(p) {
      if (!p.drawn) return;
      if (p.task) p.task.cancel();
      p.task = null;
      p.drawn = false;
      p.canvas.width = 0;
      p.canvas.height = 0;
    }

    updateCurrent() {
      if (!this.pages.length) return;
      // The current page is the one crossing the middle of the view.
      const line = this.scroller.scrollTop + this.scroller.clientHeight * 0.5;
      let lo = 0;
      let hi = this.pages.length - 1;
      let found = 0;
      // At the very top the reader is on page 1, even when several small pages fit in the view.
      if (this.scroller.scrollTop <= 2) hi = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const shell = this.pages[mid].shell;
        if (!shell.isConnected) {
          hi = mid - 1;
          continue;
        }
        if (shell.offsetTop <= line) {
          found = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      this.current = found + 1;
      if (this.doc.activeElement !== this.pageIn) this.pageIn.value = String(this.pendingPage || this.current);
      const prev = this.bar.querySelector('[data-act="prev"]');
      const next = this.bar.querySelector('[data-act="next"]');
      if (prev && !this.pageIn.disabled) prev.disabled = this.current <= 1;
      if (next && !this.pageIn.disabled) next.disabled = this.current >= this.pdf.numPages;
    }

    goToPage(n) {
      if (!this.pdf) return;
      const target = Math.min(this.pdf.numPages, Math.max(1, n));
      const p = this.pages[target - 1];
      if (!p || !p.shell.isConnected) {
        this.pendingPage = target;
        this.pageIn.value = String(target);
        return;
      }
      this.pendingPage = null;
      this.scroller.scrollTop = p.shell.offsetTop - 14;
      this.current = target;
      this.pageIn.value = String(target);
      this.updateCurrent();
    }

    zoomBy(dir) {
      const s = this.scale;
      const next = dir > 0 ? ZOOM_STEPS.find((z) => z > s + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < s - 0.001);
      if (next) this.setScale(next);
    }

    setScale(mode) {
      this.scaleMode = mode;
      this.layout(true);
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.gen++;
      clearTimeout(this.refitTimer);
      if (this.ro) this.ro.disconnect();
      this.teardownPages();
      live.delete(this);
      if (this.task) this.task.destroy().catch(() => {});
      this.task = null;
      this.pdf = null;
    }

    api() {
      const v = this;
      return {
        root: v.root,
        get pageCount() { return v.pdf ? v.pdf.numPages : 0; },
        get currentPage() { return v.current; },
        goToPage: (n) => v.goToPage(n),
        // The empty layer above page n, for tracer's own annotation tools to draw on.
        markupLayer: (n) => (v.pages[n - 1] ? v.pages[n - 1].markup : null),
        destroy: () => v.destroy(),
      };
    }
  }

  async function mount(host, data, opts) {
    sweep();
    const viewer = new Viewer(host, opts);
    live.add(viewer);
    if (!sweepTimer) sweepTimer = setInterval(sweep, 30000);
    await viewer.open(data);
    return viewer.api();
  }

  window.TracerPdfViewer = { mount, preload: loadLib };
})();
