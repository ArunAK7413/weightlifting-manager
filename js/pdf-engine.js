import { ATTEMPT_STATUS, getActiveDivisions } from './competition.js';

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
 * Generate a multi-page A4 Landscape PDF (842 x 595 pt) of the competition results.
 * Uses built-in Helvetica / Helvetica-Bold fonts with zero external dependencies.
 */
export function generateResultsPdfBytes(
  standings,
  competitionName = 'Weightlifting Competition',
  filterLabel = 'All Categories',
  enabledDivisions = null
) {
  const PAGE_W = 842;
  const PAGE_H = 595;
  const MARGIN_X = 24;
  const TABLE_W = PAGE_W - MARGIN_X * 2; // 794pt

  const activeDivs = getActiveDivisions(enabledDivisions);
  const divColW = 24;
  const totalDivW = activeDivs.length * divColW;
  const nameW = Math.max(76, 124 - Math.round(totalDivW * 0.6));
  const teamW = Math.max(58, 86 - (totalDivW - Math.round(totalDivW * 0.6)));

  const divCols = activeDivs.map((d) => ({
    label: d.short.replace(' ', ''),
    w: divColW,
    align: 'center',
    max: 4,
    divKey: d.key,
  }));

  // Columns summing to 794pt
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

  // Sort identically to scoreboard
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
  const TOP_Y = PAGE_H - 32;
  const TABLE_TOP_FIRST = TOP_Y - 58;
  const BOTTOM_MARGIN = 34;

  const rowsPerPage = Math.max(1, Math.floor((TABLE_TOP_FIRST - HEADER_ROW_H - BOTTOM_MARGIN) / ROW_H));
  const totalPages = Math.max(1, Math.ceil(sorted.length / rowsPerPage));
  const exportedStamp = new Date().toLocaleString();

  const pageStreams = [];

  for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
    const ops = [];
    const chunk = sorted.slice(pageIdx * rowsPerPage, (pageIdx + 1) * rowsPerPage);

    // Header Title
    ops.push(`0.06 0.09 0.16 rg`);
    ops.push(`BT /F2 15 Tf ${MARGIN_X} ${TOP_Y} Td (${escapePdfText(competitionName)}) Tj ET`);

    ops.push(`0.39 0.45 0.55 rg`);
    ops.push(
      `BT /F1 8.5 Tf ${MARGIN_X} ${TOP_Y - 16} Td (${escapePdfText(
        `Official Results Report | Filter: ${filterLabel} | Generated: ${exportedStamp}`
      )}) Tj ET`
    );

    // Legend pills (note: No Lift has red badge, NO strikethrough)
    const legendItems = [
      { label: 'Good Lift', bg: [0.86, 0.99, 0.91], fg: [0.08, 0.33, 0.18] },
      { label: 'No Lift', bg: [0.99, 0.89, 0.89], fg: [0.5, 0.11, 0.11] },
      { label: 'Pending', bg: [0.99, 0.95, 0.78], fg: [0.47, 0.21, 0.06] },
      { label: 'Pass', bg: [0.89, 0.91, 0.94], fg: [0.28, 0.33, 0.41] },
    ];
    let lx = MARGIN_X;
    const ly = TOP_Y - 35;
    for (const item of legendItems) {
      ops.push(`${item.bg[0]} ${item.bg[1]} ${item.bg[2]} rg`);
      ops.push(`${lx} ${ly - 3} 56 13 re f`);
      ops.push(`${item.fg[0]} ${item.fg[1]} ${item.fg[2]} rg`);
      ops.push(`BT /F2 7.5 Tf ${lx + 6} ${ly} Td (${escapePdfText(item.label)}) Tj ET`);
      lx += 62;
    }

    // Table Header Bar
    let curY = TABLE_TOP_FIRST;
    ops.push(`0.07 0.1 0.18 rg`);
    ops.push(`${MARGIN_X} ${curY - HEADER_ROW_H} ${TABLE_W} ${HEADER_ROW_H} re f`);

    let curX = MARGIN_X;
    ops.push(`1 1 1 rg`);
    for (const col of COLS) {
      const textX = col.align === 'right' ? curX + col.w - 4 - col.label.length * 4.2 : curX + 4;
      ops.push(`BT /F2 7.5 Tf ${textX.toFixed(1)} ${(curY - 14).toFixed(1)} Td (${escapePdfText(col.label)}) Tj ET`);
      curX += col.w;
    }

    curY -= HEADER_ROW_H;

    if (chunk.length === 0) {
      ops.push(`0.4 0.45 0.55 rg`);
      ops.push(`BT /F1 10 Tf ${MARGIN_X + 10} ${curY - 24} Td (No athletes match the current filter.) Tj ET`);
    }

    chunk.forEach((a, rowIdx) => {
      const rowBottom = curY - ROW_H;
      // Alternating row fill
      if (rowIdx % 2 === 1) {
        ops.push(`0.97 0.98 0.99 rg`);
        ops.push(`${MARGIN_X} ${rowBottom} ${TABLE_W} ${ROW_H} re f`);
      }

      // Bottom border line
      ops.push(`0.88 0.91 0.94 RG 0.5 w`);
      ops.push(`${MARGIN_X} ${rowBottom} m ${MARGIN_X + TABLE_W} ${rowBottom} l S`);

      const cells = [
        { text: a.rank ?? (a.bombedOut ? 'NM' : '-'), bold: true },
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
      cells.forEach((cell, cIdx) => {
        const col = COLS[cIdx];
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
        ops.push(`BT ${font} 7.8 Tf ${tx.toFixed(1)} ${(rowBottom + 6).toFixed(1)} Td (${escapePdfText(txt)}) Tj ET`);
        cx += col.w;
      });

      curY = rowBottom;
    });

    // Footer
    ops.push(`0.45 0.5 0.58 rg`);
    ops.push(
      `BT /F1 8 Tf ${MARGIN_X} 16 Td (IronBoard Weightlifting Competition Manager) Tj ET`
    );
    ops.push(
      `BT /F1 8 Tf ${PAGE_W - MARGIN_X - 52} 16 Td (Page ${pageIdx + 1} of ${totalPages}) Tj ET`
    );

    pageStreams.push(ops.join('\n'));
  }

  return assemblePdfDocument(pageStreams, PAGE_W, PAGE_H);
}

function assemblePdfDocument(pageStreams, pageW, pageH) {
  // Objects:
  // 1: Catalog
  // 2: Pages
  // 3: Font Helvetica (/F1)
  // 4: Font Helvetica-Bold (/F2)
  // 5..: Pairs of (Page obj, Content stream obj)
  const objects = [];
  const pageObjNums = [];

  objects[1] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  objects[3] = `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`;
  objects[4] = `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`;

  let nextId = 5;
  for (const stream of pageStreams) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjNums.push(pageId);

    const streamBytes = encoder.encode(stream);
    objects[pageId] =
      `${pageId} 0 obj\n` +
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\n` +
      `endobj\n`;

    objects[contentId] =
      `${contentId} 0 obj\n` +
      `<< /Length ${streamBytes.length} >>\nstream\n${stream}\nendstream\nendobj\n`;
  }

  objects[2] =
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`;

  const chunks = [];
  const offsets = [];
  let bytePos = 0;

  const pushStr = (s) => {
    const b = encoder.encode(s);
    chunks.push(b);
    bytePos += b.length;
  };

  pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

  for (let id = 1; id < nextId; id++) {
    offsets[id] = bytePos;
    pushStr(objects[id]);
  }

  const xrefPos = bytePos;
  pushStr(`xref\n0 ${nextId}\n`);
  pushStr(`0000000000 65535 f \n`);
  for (let id = 1; id < nextId; id++) {
    pushStr(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }

  pushStr(
    `trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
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
