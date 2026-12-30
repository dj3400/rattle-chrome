'use strict';

// Print option mapping (Chrome print preview selections -> Electron print /
// printToPDF options), extracted from main.js so it is unit-testable
// without Electron. Header/footer text and duplex apply to the printer
// path (wc.print supports them); printToPDF has no equivalent, so the
// PDF path stamps header/footer divs into the hidden render window
// instead (see stampPrintHeaderFooter in main.js).

function parsePrintRanges(text) {
  const out = [];
  for (const part of String(text || '').split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!m) continue;
    const from = Math.max(1, Number(m[1]));
    const to = Math.max(from, Number(m[2] || m[1]));
    out.push({ from: from - 1, to: to - 1 });
  }
  return out.length ? out : null;
}

function mapPrintOptions(options) {
  const o = options && typeof options === 'object' ? options : {};
  const landscape = o.orientation === 'landscape';
  const color = o.color !== 'bw';
  const background = o.background !== false;
  const pageSize = o.paper === 'A4' ? 'A4' : 'Letter';
  const copies = Math.max(1, Math.min(999, Number(o.copies) || 1));
  const ranges = o.pagesMode === 'range' ? parsePrintRanges(o.pageRange) : null;
  const preset = o.margins === 'none' || o.margins === 'minimum' ? o.margins : 'default';
  const pdfMargins = preset === 'none'
    ? { marginType: 'none' }
    : preset === 'minimum'
      ? { marginType: 'custom', top: 0.2, bottom: 0.2, left: 0.2, right: 0.2 }
      : { marginType: 'default' };
  const printMargins = preset === 'none'
    ? { marginType: 'none' }
    : preset === 'minimum'
      ? { marginType: 'custom', top: 19, bottom: 19, left: 19, right: 19 }
      : { marginType: 'default' };
  const pdf = { landscape, color, printBackground: background, pageSize, margins: pdfMargins };
  if (ranges) pdf.pageRanges = ranges;
  const print = { landscape, color, printBackground: background, copies, margins: printMargins };
  if (ranges) print.pageRanges = ranges;
  // Duplex (Chrome's two-sided select): printer path only.
  if (o.duplex === 'long' || o.duplex === 'short' || o.duplex === 'single') {
    print.duplexMode = o.duplex === 'long' ? 'longEdge' : o.duplex === 'short' ? 'shortEdge' : 'simplex';
  }
  // Headers/footers (Chrome's title/URL/date furniture): wc.print prints
  // the strings on every page. The PDF path stamps DOM divs instead.
  if (o.headersFooters) {
    print.header = String(o.headerTitle || '');
    print.footer = String(o.headerUrl || '');
  }
  return { pdf, print };
}

module.exports = { mapPrintOptions, parsePrintRanges };
