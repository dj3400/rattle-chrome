'use strict';

const fs = require('node:fs');
const path = require('node:path');

const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function saveFileName(title, url) {
  let base = String(title || '').trim();
  if (!base) {
    try { base = path.basename(new URL(url).pathname); } catch { base = ''; }
  }
  base = base
    .replace(INVALID_FILENAME_CHARS, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/g, '');
  if (!base || WINDOWS_RESERVED_NAME.test(base)) base = 'page';
  return `${base}.html`;
}

function renderedHtmlScript() {
  return `(() => {
    const doctype = document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>\\n' : '';
    return doctype + document.documentElement.outerHTML;
  })()`;
}

async function saveRenderedPage(webContents, options = {}) {
  if (!webContents || typeof webContents.executeJavaScript !== 'function') {
    throw new Error('The page is not available to save.');
  }
  const html = await webContents.executeJavaScript(renderedHtmlScript());
  if (typeof html !== 'string' || !html) throw new Error('The page did not provide HTML to save.');

  let filePath = options.filePath;
  if (!filePath) {
    if (!options.dialog || typeof options.dialog.showSaveDialog !== 'function') {
      throw new Error('The save dialog is unavailable.');
    }
    const dialogOptions = {
      title: 'Save page as',
      defaultPath: options.defaultPath,
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    };
    const result = options.window
      ? await options.dialog.showSaveDialog(options.window, dialogOptions)
      : await options.dialog.showSaveDialog(dialogOptions);
    if (result.canceled || !result.filePath) return { saved: false, canceled: true };
    filePath = result.filePath;
  }

  await (options.fs || fs).promises.writeFile(filePath, html, 'utf8');
  return { saved: true, canceled: false, filePath, bytes: Buffer.byteLength(html, 'utf8') };
}

module.exports = { saveFileName, renderedHtmlScript, saveRenderedPage };
