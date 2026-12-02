// src/services/agreementPdf.js — signed Provider Agreement as a PDF (task 8).
//
// The PDF carries the full agreement text plus a signature block with the
// provider's typed full name, ID/passport number from the identity check, the
// date and time of acceptance (Tbilisi time) and the agreement version.
// Names may be in Georgian, so text is split into runs and each run is drawn
// with a font that has its letters (Noto Sans / Noto Sans Georgian, OFL).
const path = require('path');

const FONT_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts');
const LATIN = path.join(FONT_DIR, 'NotoSans-Regular.ttf');
const GEORGIAN = path.join(FONT_DIR, 'NotoSansGeorgian-Regular.ttf');
const GEORGIAN_RE = /[Ⴀ-ჿᲐ-Ჿⴀ-⴯]/;
const BURGUNDY = '#89273B';

/** Split text into runs of [isGeorgian, text]; spaces join the current run. */
function scriptRuns(text) {
  const runs = [];
  for (const ch of String(text)) {
    const ka = GEORGIAN_RE.test(ch) || (ch === ' ' && runs.length && runs[runs.length - 1][0]);
    if (runs.length && runs[runs.length - 1][0] === ka) runs[runs.length - 1][1] += ch;
    else runs.push([ka, ch]);
  }
  return runs;
}

function write(doc, text, { size = 10, color = '#222222', ...opts } = {}) {
  const runs = scriptRuns(text);
  doc.fontSize(size).fillColor(color);
  runs.forEach(([ka, run], i) => {
    doc.font(ka ? 'ka' : 'latin').text(run, { ...opts, continued: i < runs.length - 1 });
  });
}

function tbilisiTimestamp(date) {
  const d = new Date(new Date(date).getTime() + 4 * 3600 * 1000);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)} (Tbilisi, UTC+4)`;
}

/** Resolves to a Buffer. */
function renderAgreementPdf({ agreement, fullName, idNumber, signedAt, userId }) {
  // Loaded on demand so a PDF problem can never stop the whole API from booting.
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 56, bottom: 56, left: 60, right: 60 },
      info: {
        Title: `${agreement.title} v${agreement.version} — ${fullName}`,
        Author: agreement.company,
        Subject: 'Signed Provider Agreement',
      },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.registerFont('latin', LATIN);
    doc.registerFont('ka', GEORGIAN);

    write(doc, agreement.title, { size: 20, color: BURGUNDY });
    write(doc, agreement.subtitle, { size: 10, color: '#666666' });
    doc.moveDown(1);

    for (const b of agreement.blocks) {
      if (b.type === 'h') {
        doc.moveDown(0.6);
        write(doc, b.text, { size: 12, color: BURGUNDY });
        doc.moveDown(0.2);
      } else if (b.type === 'li') {
        write(doc, `•  ${b.text}`, { size: 10, indent: 0, paragraphGap: 3, align: 'left' });
      } else {
        write(doc, b.text, { size: 10, paragraphGap: 5, align: 'justify' });
      }
    }

    // Signature page
    doc.addPage();
    write(doc, 'Signatures', { size: 16, color: BURGUNDY });
    doc.moveDown(1);
    const rows = [
      ['Agreement', `${agreement.title}, version ${agreement.version}`],
      ['Provider full name', fullName],
      ['ID or passport number', idNumber || 'Not available'],
      ['Accepted on', tbilisiTimestamp(signedAt)],
      ['Accepted by', 'Ticking "I have read and agree" and typing the full name in the LifeKit app'],
      ['LifeKit account', userId],
    ];
    for (const [label, value] of rows) {
      write(doc, label, { size: 9, color: '#666666' });
      write(doc, value, { size: 12 });
      doc.moveDown(0.6);
    }
    doc.moveDown(1);
    write(doc, `For ${agreement.company}`, { size: 9, color: '#666666' });
    write(doc, agreement.company_signatory, { size: 12 });

    doc.end();
  });
}

module.exports = { renderAgreementPdf, scriptRuns, tbilisiTimestamp };
