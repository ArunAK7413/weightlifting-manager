import { ATTEMPT_STATUS, getActiveDivisions, isEliminatedInDiscipline } from './competition.js';

const encoder = new TextEncoder();

function toPdfAscii(str) {
  return String(str ?? '')
    .replace(/[\u2013\u2014\u2022]/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function escapePdfText(str) {
  return toPdfAscii(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncateText(str, maxChars) {
  const clean = toPdfAscii(str).trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 2)) + '..';
}

function formatAttemptCell(att) {
  if (!att) return { text: '-', kind: 'empty' };
  if (att.status === ATTEMPT_STATUS.GOOD && att.weight) {
    return { text: String(att.weight), kind: 'good' };
  }
  if (att.status === ATTEMPT_STATUS.NO_LIFT && att.weight) {
    return { text: String(att.weight), kind: 'nolift' };
  }
  if (att.status === ATTEMPT_STATUS.PENDING && att.weight) {
    return { text: String(att.weight), kind: 'pending' };
  }
  if (att.status === ATTEMPT_STATUS.PASSED) {
    return { text: 'PASS', kind: 'passed' };
  }
  return { text: '-', kind: 'empty' };
}

/**
 * Decode a JPEG data URL (data:image/jpeg;base64,...) into raw bytes + pixel dimensions.
 */
function parseJpegDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = /^data:image\/jpe?g;base64,(.+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  try {
    const bin = atob(match[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    // Parse SOF0..SOF3 for width & height
    let width = 100;
    let height = 100;
    let i = 2;
    while (i + 8 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        height = (bytes[i + 5] << 8) | bytes[i + 6];
        width = (bytes[i + 7] << 8) | bytes[i + 8];
        break;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        i += 2;
        continue;
      }
      const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
      if (segLen < 2) break;
      i += 2 + segLen;
    }
    return { bytes, width: Math.max(1, width), height: Math.max(1, height) };
  } catch {
    return null;
  }
}

/**
 * Generate a multi-page A4 Landscape PDF (842 x 595 pt) of the competition results.
 * - Championship name, Venue, Date centered in header middle
 * - Logo placed in right header
 * - Last 3 columns merged as "ELIMINATED" when athlete fails 3 consecutive Snatches or C&Js
 */
export function generateResultsPdfBytes(standings, options = {}, legacyFilterLabel = null, legacyEnabledDivs = null) {
  // Support both (standings, optionsObj) and legacy (standings, competitionName, filterLabel, enabledDivs)
  const opts =
    typeof options === 'string'
      ? {
          competitionName: options,
          filterLabel: legacyFilterLabel || 'All Categories & Sections',
          enabledDivisions: legacyEnabledDivs,
        }
      : options || {};

  const competitionName = opts.competitionName || 'Weightlifting Competition';
  const venue = opts.venue || '';
  const dateFrom = opts.dateFrom || '';
  const dateTo = opts.dateTo || '';
  const filterLabel = opts.filterLabel || 'All Categories & Sections';
  const enabledDivisions = opts.enabledDivisions || null;
  const logoInfo = parseJpegDataUrl(opts.logoDataUrl || '');

  const PAGE_W = 842;
  const PAGE_H = 595;
  const MARGIN_X = 24;
  const TABLE_W = PAGE_W - MARGIN_X * 2; // 794pt

  const activeDivs = getActiveDivisions(enabledDivisions);
  const divColW = activeDivs.length > 5 ? 21 : 24;
  const totalDivW = activeDivs.length * divColW;
  const nameW = Math.max(66, 124 - Math.round(totalDivW * 0.6));
  const teamW = Math.max(50, 86 - (totalDivW - Math.round(totalDivW * 0.6)));

  const divCols = activeDivs.map((d) => ({
    label: d.short.replace(' ', ''),
    w: divColW,
    align: 'center',
    max: 4,
    divKey: d.key,
  }));

  // Last 3 columns: Best C&J (46), Total (46), Sinclair (52) => 144pt merged width for ELIMINATED
  const COLS = [
    { label: 'Rk', w: 24, align: 'center', max: 4 },
    { label: 'Sr', w: 26, align: 'center', max: 5 },
    { label: 'Lot', w: 26, align: 'center', max: 4 },
    { label: 'Athlete Name', w: nameW, align: 'left', max: Math.floor(nameW / 5.4) },
    { label: 'Team', w: teamW, align: 'left', max: Math.floor(teamW / 5.4) },
    { label: 'Category', w: 68, align: 'left', max: 13 },
    ...divCols,
    { label: 'BW', w: 34, align: 'right', max: 6 },
    { label: 'Sn 1', w: 36, align: 'center', max: 6 },
    { label: 'Sn 2', w: 36, align: 'center', max: 6 },
    { label: 'Sn 3', w: 36, align: 'center', max: 6 },
    { label: 'Best Sn', w: 42, align: 'center', max: 6 },
    { label: 'C&J 1', w: 36, align: 'center', max: 6 },
    { label: 'C&J 2', w: 36, align: 'center', max: 6 },
    { label: 'C&J 3', w: 36, align: 'center', max: 6 },
    { label: 'Best C&J', w: 46, align: 'center', max: 6 },
    { label: 'Total', w: 46, align: 'center', max: 6 },
    { label: 'Sinclair', w: 52, align: 'right', max: 8 },
  ];

  const sorted = [...standings].sort((a, b) => {
    const gCmp = a.groupKey.localeCompare(b.groupKey);
    if (gCmp !== 0) return gCmp;
    const rA = a.rank ?? 9999;
    const rB = b.rank ?? 9999;
    if (rA !== rB) return rA - rB;
    return (a.lot ?? 9999) - (b.lot ?? 9999);
  });

  const ROW_H = 19;
  const HEADER_ROW_H = 22;
  const TOP_Y = PAGE_H - 28;
  const TABLE_TOP_FIRST = TOP_Y - 74;
  const BOTTOM_MARGIN = 34;

  const rowsPerPage = Math.max(1, Math.floor((TABLE_TOP_FIRST - HEADER_ROW_H - BOTTOM_MARGIN) / ROW_H));
  const totalPages = Math.max(1, Math.ceil(sorted.length / rowsPerPage));

  let dateStr = '';
  if (dateFrom && dateTo) {
    dateStr = dateFrom === dateTo ? `Date: ${dateFrom}` : `Date: ${dateFrom} to ${dateTo}`;
  } else if (dateFrom) {
    dateStr = `From: ${dateFrom}`;
  } else if (dateTo) {
    dateStr = `To: ${dateTo}`;
  }

  const pageStreams = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const ops = [];
    const chunk = sorted.slice(pageIdx * rowsPerPage, (pageIdx + 1) * rowsPerPage);

    // Centered Middle Header: a. Championship Name, b. Venue, c. Date
    const centerText = (text, font, size, y, color = [0.06, 0.09, 0.16]) => {
      const ascii = toPdfAscii(text).trim();
      if (!ascii) return;
      const charW = size * 0.52;
      const x = Math.max(MARGIN_X, (PAGE_W - ascii.length * charW) / 2);
      ops.push(`${color[0]} ${color[1]} ${color[2]} rg`);
      ops.push(`BT ${font} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td (${escapePdfText(ascii)}) Tj ET`);
    };

    centerText(competitionName, '/F2', 14.5, TOP_Y, [0.06, 0.09, 0.16]);
    if (venue) {
      centerText(`Venue: ${venue}`, '/F1', 9.5, TOP_Y - 14, [0.25, 0.31, 0.4]);
    }
    const subParts = [dateStr, `Section/Filter: ${filterLabel}`].filter(Boolean).join('  |  ');
    centerText(subParts, '/F1', 8.5, TOP_Y - (venue ? 27 : 15), [0.39, 0.45, 0.55]);

    // Right Header: Logo (if uploaded)
    if (logoInfo) {
      const maxBox = 52;
      const scale = Math.min(maxBox / logoInfo.width, maxBox / logoInfo.height);
      const drawW = logoInfo.width * scale;
      const drawH = logoInfo.height * scale;
      const lxLogo = PAGE_W - MARGIN_X - drawW;
      const lyLogo = TOP_Y + 12 - drawH;
      ops.push(`q ${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${lxLogo.toFixed(2)} ${lyLogo.toFixed(2)} cm /Im1 Do Q`);
    }

    // Legend pills (left side above table)
    const legendItems = [
      { label: 'Good Lift', bg: [0.86, 0.99, 0.91], fg: [0.08, 0.33, 0.18] },
      { label: 'No Lift', bg: [0.99, 0.89, 0.89], fg: [0.5, 0.11, 0.11] },
      { label: 'Pending', bg: [0.99, 0.95, 0.78], fg: [0.47, 0.21, 0.06] },
      { label: 'Pass', bg: [0.89, 0.91, 0.94], fg: [0.28, 0.33, 0.41] },
    ];
    let lx = MARGIN_X;
    const ly = TOP_Y - 48;
    for (const item of legendItems) {
      ops.push(`${item.bg[0]} ${item.bg[1]} ${item.bg[2]} rg`);
      ops.push(`${lx} ${ly - 3} 54 13 re f`);
      ops.push(`${item.fg[0]} ${item.fg[1]} ${item.fg[2]} rg`);
      ops.push(`BT /F2 7.5 Tf ${lx + 6} ${ly} Td (${escapePdfText(item.label)}) Tj ET`);
      lx += 60;
    }

    // Table Header Bar
    let curY = TABLE_TOP_FIRST;
    ops.push(`0.07 0.1 0.18 rg`);
    ops.push(`${MARGIN_X} ${curY - HEADER_ROW_H} ${TABLE_W} ${HEADER_ROW_H} re f`);

    let curX = MARGIN_X;
    ops.push(`1 1 1 rg`);
    for (const col of COLS) {
      const textX = col.align === 'right' ? curX + col.w - 4 - col.label.length * 4.2 : curX + 4;
      ops.push(`BT /F2 7.2 Tf ${textX.toFixed(1)} ${(curY - 14).toFixed(1)} Td (${escapePdfText(col.label)}) Tj ET`);
      curX += col.w;
    }

    curY -= HEADER_ROW_H;

    if (chunk.length === 0) {
      ops.push(`0.4 0.45 0.55 rg`);
      ops.push(`BT /F1 10 Tf ${MARGIN_X + 10} ${curY - 24} Td (No athletes match the current filter.) Tj ET`);
    }

    chunk.forEach((a, rowIdx) => {
      const rowBottom = curY - ROW_H;
      if (rowIdx % 2 === 1) {
        ops.push(`0.97 0.98 0.99 rg`);
        ops.push(`${MARGIN_X} ${rowBottom} ${TABLE_W} ${ROW_H} re f`);
      }

      ops.push(`0.88 0.91 0.94 RG 0.5 w`);
      ops.push(`${MARGIN_X} ${rowBottom} m ${MARGIN_X + TABLE_W} ${rowBottom} l S`);

      const isEliminated =
        isEliminatedInDiscipline(a.snatch) || isEliminatedInDiscipline(a.cj);

      const cells = [
        { text: a.rank ?? (isEliminated ? 'ELIM' : '-'), bold: true },
        { text: a.serialNo || '-' },
        { text: a.lot ?? '-' },
        { text: a.name || '-', bold: true },
        { text: a.team || '-' },
        { text: a.category || '-' },
        ...activeDivs.map((d) => ({ text: a.divisions?.[d.key] || '-', bold: Boolean(a.divisions?.[d.key]) })),
        { text: a.bodyWeight ?? '-' },
        formatAttemptCell(a.snatch[0]),
        formatAttemptCell(a.snatch[1]),
        formatAttemptCell(a.snatch[2]),
        { text: a.bestSnatch || '-', bold: true },
        formatAttemptCell(a.cj[0]),
        formatAttemptCell(a.cj[1]),
        formatAttemptCell(a.cj[2]),
        { text: a.bestCJ || '-', bold: true },
        { text: a.total || '-', bold: true },
        { text: a.sinclair ? a.sinclair.toFixed(2) : '-' },
      ];

      let cx = MARGIN_X;
      const lastThreeStartIdx = COLS.length - 3;

      for (let cIdx = 0; cIdx < COLS.length; cIdx++) {
        // Merge last 3 columns into 1 cell showing "ELIMINATED" when athlete failed 3 consecutive Snatches or C&Js
        if (isEliminated && cIdx === lastThreeStartIdx) {
          const mergedW = COLS[lastThreeStartIdx].w + COLS[lastThreeStartIdx + 1].w + COLS[lastThreeStartIdx + 2].w;
          ops.push(`0.99 0.89 0.89 rg`);
          ops.push(`${cx + 2} ${rowBottom + 2} ${mergedW - 4} ${ROW_H - 4} re f`);
          const elimText = 'ELIMINATED';
          const estW = elimText.length * 4.5;
          const tx = cx + (mergedW - estW) / 2;
          ops.push(`0.6 0.09 0.09 rg`);
          ops.push(`BT /F2 8 Tf ${tx.toFixed(1)} ${(rowBottom + 6).toFixed(1)} Td (${elimText}) Tj ET`);
          break;
        }

        const col = COLS[cIdx];
        const cell = cells[cIdx];
        const txt = truncateText(cell.text, col.max);
        let textColor = [0.06, 0.09, 0.16];
        let isBold = Boolean(cell.bold);

        if (cell.kind === 'good') {
          ops.push(`0.86 0.99 0.91 rg`);
          ops.push(`${cx + 2} ${rowBottom + 2} ${col.w - 4} ${ROW_H - 4} re f`);
          textColor = [0.08, 0.33, 0.18];
          isBold = true;
        } else if (cell.kind === 'nolift') {
          ops.push(`0.99 0.89 0.89 rg`);
          ops.push(`${cx + 2} ${rowBottom + 2} ${col.w - 4} ${ROW_H - 4} re f`);
          textColor = [0.5, 0.11, 0.11];
          isBold = true;
        } else if (cell.kind === 'pending') {
          ops.push(`0.99 0.95 0.78 rg`);
          ops.push(`${cx + 2} ${rowBottom + 2} ${col.w - 4} ${ROW_H - 4} re f`);
          textColor = [0.47, 0.21, 0.06];
          isBold = true;
        } else if (cell.kind === 'passed') {
          ops.push(`0.89 0.91 0.94 rg`);
          ops.push(`${cx + 2} ${rowBottom + 2} ${col.w - 4} ${ROW_H - 4} re f`);
          textColor = [0.28, 0.33, 0.41];
          isBold = true;
        }

        const font = isBold ? '/F2' : '/F1';
        const estW = txt.length * 4.1;
        let tx = cx + 4;
        if (col.align === 'center') {
          tx = cx + Math.max(3, (col.w - estW) / 2);
        } else if (col.align === 'right') {
          tx = cx + Math.max(3, col.w - estW - 4);
        }

        ops.push(`${textColor[0]} ${textColor[1]} ${textColor[2]} rg`);
        ops.push(`BT ${font} 7.6 Tf ${tx.toFixed(1)} ${(rowBottom + 6).toFixed(1)} Td (${escapePdfText(txt)}) Tj ET`);
        cx += col.w;
      }

      curY = rowBottom;
    });

    ops.push(`0.45 0.5 0.58 rg`);
    ops.push(`BT /F1 8 Tf ${MARGIN_X} 16 Td (IronBoard Weightlifting Competition Manager) Tj ET`);
    ops.push(`BT /F1 8 Tf ${PAGE_W - MARGIN_X - 52} 16 Td (Page ${pageIdx + 1} of ${totalPages}) Tj ET`);

    pageStreams.push(ops.join('\n'));
  }

  return assemblePdfDocument(pageStreams, PAGE_W, PAGE_H, logoInfo);
}

function assemblePdfDocument(pageStreams, pageW, pageH, logoInfo) {
  // Objects:
  // 1: Catalog
  // 2: Pages
  // 3: Font Helvetica (/F1)
  // 4: Font Helvetica-Bold (/F2)
  // 5 (optional): Logo Image XObject (/Im1)
  // Remaining: Page & Content stream objects
  const objectChunks = []; // array of Uint8Array per object index (1-based)
  const pageObjNums = [];

  const strObj = (s) => encoder.encode(s);

  objectChunks[1] = strObj(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objectChunks[3] = strObj(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`);
  objectChunks[4] = strObj(`4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`);

  let nextId = 5;
  let xObjectRef = '';
  if (logoInfo) {
    const imgId = nextId++;
    const imgHeader = encoder.encode(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${logoInfo.width} /Height ${logoInfo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${logoInfo.bytes.length} >>\nstream\n`
    );
    const imgFooter = encoder.encode(`\nendstream\nendobj\n`);
    const combined = new Uint8Array(imgHeader.length + logoInfo.bytes.length + imgFooter.length);
    combined.set(imgHeader, 0);
    combined.set(logoInfo.bytes, imgHeader.length);
    combined.set(imgFooter, imgHeader.length + logoInfo.bytes.length);
    objectChunks[imgId] = combined;
    xObjectRef = ` /XObject << /Im1 ${imgId} 0 R >>`;
  }

  for (const stream of pageStreams) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjNums.push(pageId);

    const streamBytes = encoder.encode(stream);
    objectChunks[pageId] = strObj(
      `${pageId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xObjectRef} >> /Contents ${contentId} 0 R >>\n` +
        `endobj\n`
    );

    objectChunks[contentId] = strObj(
      `${contentId} 0 obj\n` +
        `<< /Length ${streamBytes.length} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  }

  objectChunks[2] = strObj(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`
  );

  const chunks = [];
  const offsets = [];
  let bytePos = 0;

  const pushBytes = (b) => {
    chunks.push(b);
    bytePos += b.length;
  };

  pushBytes(encoder.encode('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n'));

  for (let id = 1; id < nextId; id++) {
    offsets[id] = bytePos;
    pushBytes(objectChunks[id]);
  }

  const xrefPos = bytePos;
  pushBytes(encoder.encode(`xref\n0 ${nextId}\n`));
  pushBytes(encoder.encode(`0000000000 65535 f \n`));
  for (let id = 1; id < nextId; id++) {
    pushBytes(encoder.encode(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`));
  }

  pushBytes(
    encoder.encode(`trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`)
  );

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const result = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    result.set(c, pos);
    pos += c.length;
  }
  return result;
}
