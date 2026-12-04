import { guardInertText } from '@eko/shared';

export type ProofCardVerdict = 'danger' | 'monitor' | 'clear' | 'pending' | 'info' | null | undefined;
export type ProofCardTone = 'danger' | 'monitor' | 'accent' | 'default' | 'muted';

export interface ProofCardInput {
  address: string;
  symbol?: string | null;
  name?: string | null;
  verdict?: ProofCardVerdict;
  reason?: string | null;
  block?: number | null;
  exitCost1kPct?: number | null;
  sellRefused?: boolean | null;
  insidersDumpUsd100?: number | null;
  liquidityUsd?: number | null;
  top10Pct?: number | null;
  score?: number | null;
  smartBuyers?: number | null;
}

export interface ProofCardTile {
  label: string;
  value: string;
  tone: ProofCardTone;
}

export interface ProofCardModel {
  width: 1200;
  height: 630;
  isDanger: boolean;
  palette: {
    ground: string;
    surface: string;
    tileBg: string;
    border: string;
    accent: string;
    dither: string;
    badgeBg: string;
    badgeBorder: string;
    badgeText: string;
  };
  chainLine: string;
  blockText: string | null;
  symbolText: string;
  nameText: string | null;
  addressShort: string;
  verdictLabel: 'DANGER' | 'MONITOR' | 'NO FLAGS' | 'INFO' | 'CHECKING';
  verdictTone: ProofCardTone;
  reasonText: string;
  tiles: [ProofCardTile, ProofCardTile, ProofCardTile, ProofCardTile];
  urlText: string;
  disclaimerText: string;
  filename: string;
}

const DISCLAIMER_TEXT = 'Block-stamped pre-trade check · Not financial advice · Built on Robinhood Chain (not affiliated)';

function cleanText(raw?: string | null): string {
  if (!raw) return '';
  return guardInertText(raw).replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function shortAddress(address: string): string {
  const clean = cleanText(address);
  if (!clean) return '0x—';
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

function isFiniteNonNegative(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function formatUsdCompact(value: number): string {
  if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (value >= 1000) return `$${Math.round(value / 1000)}K`;
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function formatDumpDollars(usd100: number): string {
  if (usd100 <= 0) return '$0';
  if (usd100 < 1) return '<$1';
  return `$${Math.round(usd100)}`;
}

function formatExitPct(pct: number): string {
  return `${(Math.round(pct * 10) / 10).toFixed(1)}%`;
}

function fallbackReason(verdict: ProofCardModel['verdictLabel'], sellRefused: boolean): string {
  if (sellRefused) return 'Sell simulation failed at this block.';
  switch (verdict) {
    case 'DANGER':
      return 'High-risk condition matched at this block.';
    case 'MONITOR':
      return 'Warning signs matched — review evidence before trading.';
    case 'NO FLAGS':
      return 'Checks completed at this block found no active flags.';
    case 'INFO':
      return 'Informational note recorded at this block.';
    case 'CHECKING':
      return 'Pre-trade checks are still running for this coin.';
  }
}

export function buildProofCardModel(input: ProofCardInput): ProofCardModel {
  const addressShort = shortAddress(input.address);
  const rawSymbol = cleanText(input.symbol).replace(/^\$+/, '');
  const symbolBase = rawSymbol ? truncateText(rawSymbol, 16) : addressShort;
  const symbolText = rawSymbol ? `$${symbolBase}` : symbolBase;

  const rawName = cleanText(input.name);
  const nameText = rawName && rawName.toLowerCase() !== rawSymbol.toLowerCase() ? truncateText(rawName, 30) : null;

  const blockNum = isFiniteNonNegative(input.block) && input.block > 0 ? Math.floor(input.block) : null;
  const blockText = blockNum !== null ? `BLOCK #${blockNum.toLocaleString('en-US')}` : null;
  const chainLine = blockText ? `ROBINHOOD CHAIN · ${blockText}` : 'ROBINHOOD CHAIN';

  const sellRefused = input.sellRefused === true;
  const isDanger = input.verdict === 'danger';

  let verdictLabel: ProofCardModel['verdictLabel'];
  let verdictTone: ProofCardTone;
  let badgeBg: string;
  let badgeBorder: string;
  let badgeText: string;

  switch (input.verdict) {
    case 'danger':
      verdictLabel = 'DANGER';
      verdictTone = 'danger';
      badgeBg = 'rgba(240, 140, 126, 0.14)';
      badgeBorder = '#6b3a36';
      badgeText = '#f08c7e';
      break;
    case 'monitor':
      verdictLabel = 'MONITOR';
      verdictTone = 'monitor';
      badgeBg = 'rgba(232, 207, 160, 0.13)';
      badgeBorder = '#5c4e36';
      badgeText = '#e8cfa0';
      break;
    case 'clear':
      verdictLabel = 'NO FLAGS';
      verdictTone = 'accent';
      badgeBg = 'rgba(143, 202, 240, 0.13)';
      badgeBorder = '#274c66';
      badgeText = '#8fcaf0';
      break;
    case 'info':
      verdictLabel = 'INFO';
      verdictTone = 'default';
      badgeBg = 'rgba(185, 202, 214, 0.10)';
      badgeBorder = '#2b3e4d';
      badgeText = '#b9cad6';
      break;
    default:
      verdictLabel = 'CHECKING';
      verdictTone = 'muted';
      badgeBg = 'rgba(185, 202, 214, 0.08)';
      badgeBorder = '#253644';
      badgeText = '#94a9b8';
      break;
  }

  const rawReason = cleanText(input.reason);
  const reasonText = truncateText(rawReason || fallbackReason(verdictLabel, sellRefused), 96);

  // Tile 1: EXIT AT $1K
  const exitTile: ProofCardTile = sellRefused
    ? { label: 'EXIT AT $1K', value: 'Sell refused', tone: 'danger' }
    : isFiniteNonNegative(input.exitCost1kPct)
      ? {
          label: 'EXIT AT $1K',
          value: formatExitPct(input.exitCost1kPct),
          tone: input.exitCost1kPct > 30 ? 'danger' : input.exitCost1kPct > 10 ? 'monitor' : 'accent',
        }
      : { label: 'EXIT AT $1K', value: '—', tone: 'muted' };

  // Tile 2: IF INSIDERS DUMP ($100 -> $X) else LIQUIDITY
  const dumpOrLiquidityTile: ProofCardTile = isFiniteNonNegative(input.insidersDumpUsd100)
    ? {
        label: 'IF INSIDERS DUMP',
        value: `$100 → ${formatDumpDollars(input.insidersDumpUsd100)}`,
        tone: input.insidersDumpUsd100 < 50 ? 'danger' : input.insidersDumpUsd100 < 80 ? 'monitor' : 'accent',
      }
    : isFiniteNonNegative(input.liquidityUsd)
      ? {
          label: 'LIQUIDITY',
          value: formatUsdCompact(input.liquidityUsd),
          tone: input.liquidityUsd < 1000 ? 'danger' : input.liquidityUsd < 10000 ? 'monitor' : 'default',
        }
      : { label: 'LIQUIDITY', value: '—', tone: 'muted' };

  // Tile 3: TOP 10 HOLD
  const top10Tile: ProofCardTile = isFiniteNonNegative(input.top10Pct)
    ? {
        label: 'TOP 10 HOLD',
        value: `${Math.round(input.top10Pct)}%`,
        tone: input.top10Pct > 50 ? 'danger' : input.top10Pct > 25 ? 'monitor' : 'accent',
      }
    : { label: 'TOP 10 HOLD', value: '—', tone: 'muted' };

  // Tile 4: REPEAT BUYERS if smartBuyers > 0 else EKO SCORE
  const scoreOrBuyersTile: ProofCardTile =
    isFiniteNonNegative(input.smartBuyers) && input.smartBuyers > 0
      ? {
          label: 'REPEAT BUYERS',
          value: String(Math.round(input.smartBuyers)),
          tone: 'accent',
        }
      : isFiniteNonNegative(input.score)
        ? (() => {
            const clamped = Math.max(0, Math.min(100, Math.round(input.score)));
            return {
              label: 'EKO SCORE',
              value: `${clamped} / 100`,
              tone: clamped <= 39 ? 'danger' : clamped <= 69 ? 'monitor' : 'accent',
            };
          })()
        : { label: 'EKO SCORE', value: '—', tone: 'muted' };

  const fileSlug =
    rawSymbol
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'coin';
  const blockSlug = blockNum !== null ? String(blockNum) : 'latest';

  return {
    width: 1200,
    height: 630,
    isDanger,
    palette: {
      ground: '#050709',
      surface: '#0b0f14',
      tileBg: '#070b10',
      border: isDanger ? '#5a3431' : '#1b3446',
      accent: isDanger ? '#f08c7e' : '#8fcaf0',
      dither: isDanger ? 'rgba(240, 140, 126, 0.28)' : 'rgba(143, 202, 240, 0.26)',
      badgeBg,
      badgeBorder,
      badgeText,
    },
    chainLine,
    blockText,
    symbolText,
    nameText,
    addressShort,
    verdictLabel,
    verdictTone,
    reasonText,
    tiles: [exitTile, dumpOrLiquidityTile, top10Tile, scoreOrBuyersTile],
    urlText: `ekoterminal.com/coin/${addressShort}`,
    disclaimerText: DISCLAIMER_TEXT,
    filename: `eko-${fileSlug}-block-${blockSlug}.png`,
  };
}

function toneColor(tone: ProofCardTone): string {
  switch (tone) {
    case 'danger':
      return '#f08c7e';
    case 'monitor':
      return '#e8cfa0';
    case 'accent':
      return '#8fcaf0';
    case 'default':
      return '#e8f2f8';
    case 'muted':
      return '#5c7182';
  }
}

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${text.slice(0, mid).trimEnd()}…`).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo).trimEnd()}…` : '…';
}

function drawEchoMark(ctx: CanvasRenderingContext2D, cx: number, cy: number, color: string): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  const radii = [14, 8.5, 3];
  for (const r of radii) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.28, Math.PI * 1.72);
    ctx.stroke();
  }
  ctx.restore();
}

const FONT_DISPLAY = 'Syne, Geist, "Helvetica Neue", Helvetica, Arial, sans-serif';
const FONT_SANS = 'Geist, "Helvetica Neue", Helvetica, Arial, sans-serif';
const FONT_MONO = '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export async function renderProofCardBlob(model: ProofCardModel): Promise<Blob> {
  if (typeof document === 'undefined') {
    throw new Error('Canvas rendering requires a browser document.');
  }
  if (document.fonts?.ready) {
    await Promise.race([document.fonts.ready, new Promise<void>((resolve) => window.setTimeout(resolve, 150))]);
  }

  const canvas = document.createElement('canvas');
  canvas.width = model.width;
  canvas.height = model.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');

  const { width, height, palette } = model;

  // 1. Deep charcoal/black ground
  ctx.fillStyle = palette.ground;
  ctx.fillRect(0, 0, width, height);

  // Subtle ambient phosphor wash behind top edge
  const ambient = ctx.createRadialGradient(width * 0.18, 40, 10, width * 0.18, 40, 620);
  ambient.addColorStop(0, model.isDanger ? 'rgba(240, 140, 126, 0.08)' : 'rgba(143, 202, 240, 0.08)');
  ambient.addColorStop(1, 'rgba(5, 7, 9, 0)');
  ctx.fillStyle = ambient;
  ctx.fillRect(0, 0, width, height);

  // 2. Framed card container
  const cardX = 36;
  const cardY = 32;
  const cardW = width - cardX * 2;
  const cardH = height - cardY * 2;
  const headerH = 92;
  const footerH = 64;

  ctx.save();
  roundedRectPath(ctx, cardX, cardY, cardW, cardH, 4);
  ctx.fillStyle = palette.surface;
  ctx.fill();
  ctx.clip();

  // Subtle top highlight wash inside card
  const topWash = ctx.createLinearGradient(0, cardY, 0, cardY + 210);
  topWash.addColorStop(0, model.isDanger ? 'rgba(240, 140, 126, 0.06)' : 'rgba(143, 202, 240, 0.05)');
  topWash.addColorStop(1, 'rgba(11, 15, 20, 0)');
  ctx.fillStyle = topWash;
  ctx.fillRect(cardX, cardY, cardW, 210);

  // 3. 4x4 subtle phosphor dot dithering across the header band
  ctx.fillStyle = palette.dither;
  ctx.beginPath();
  for (let y = cardY + 2; y < cardY + headerH; y += 4) {
    for (let x = cardX + 2; x < cardX + cardW; x += 4) {
      ctx.rect(x, y, 1.35, 1.35);
    }
  }
  ctx.fill();

  // Header bottom hairline
  ctx.fillStyle = '#15232e';
  ctx.fillRect(cardX, cardY + headerH, cardW, 1);

  // Footer band plate
  const footerY = cardY + cardH - footerH;
  ctx.fillStyle = palette.tileBg;
  ctx.fillRect(cardX, footerY, cardW, footerH);
  ctx.fillStyle = '#15232e';
  ctx.fillRect(cardX, footerY, cardW, 1);

  ctx.restore();

  // 1px outer card border
  roundedRectPath(ctx, cardX + 0.5, cardY + 0.5, cardW - 1, cardH - 1, 4);
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // 1px top inset sheen
  ctx.fillStyle = model.isDanger ? 'rgba(240, 140, 126, 0.18)' : 'rgba(143, 202, 240, 0.15)';
  ctx.fillRect(cardX + 1, cardY + 1, cardW - 2, 1);

  // 28x3px top-left accent corner notch
  ctx.fillStyle = palette.accent;
  ctx.fillRect(cardX, cardY, 28, 3);

  // 4. Top row: EKO brand mark + ROBINHOOD CHAIN · BLOCK #...
  const padX = cardX + 36;
  const rightEdge = cardX + cardW - 36;
  const headerMidY = cardY + headerH / 2;

  drawEchoMark(ctx, padX + 16, headerMidY, palette.accent);

  ctx.fillStyle = '#e8f2f8';
  ctx.font = `600 26px ${FONT_DISPLAY}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText('EKO', padX + 42, headerMidY + 1);

  // Hairline separator after brand mark
  ctx.fillStyle = '#253644';
  ctx.fillRect(padX + 114, headerMidY - 10, 1, 20);

  ctx.fillStyle = '#8599aa';
  ctx.font = `500 13px ${FONT_MONO}`;
  ctx.fillText('PRE-TRADE PROOF', padX + 128, headerMidY + 1);

  ctx.fillStyle = '#b9cad6';
  ctx.font = `500 15px ${FONT_MONO}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.chainLine, rightEdge, headerMidY + 1);

  // 5. Hero row: $SYMBOL + short address + Verdict badge + top reason line
  const heroTopY = cardY + headerH + 34;

  // Measure verdict badge first so symbol knows its max width
  ctx.font = `600 17px ${FONT_MONO}`;
  const badgeTextWidth = ctx.measureText(model.verdictLabel).width;
  const badgeH = 44;
  const badgeW = Math.max(138, Math.ceil(badgeTextWidth + 52));
  const badgeX = rightEdge - badgeW;
  const badgeY = heroTopY + 8;

  // Draw verdict badge
  roundedRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 3);
  ctx.fillStyle = palette.badgeBg;
  ctx.fill();
  ctx.strokeStyle = palette.badgeBorder;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Status dot inside verdict badge
  ctx.fillStyle = palette.badgeText;
  ctx.beginPath();
  ctx.arc(badgeX + 20, badgeY + badgeH / 2, 4.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = palette.badgeText;
  ctx.font = `600 17px ${FONT_MONO}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(model.verdictLabel, badgeX + 34, badgeY + badgeH / 2 + 1);

  // Draw $SYMBOL (auto-scale down if long)
  const symbolMaxW = badgeX - padX - 28;
  let symbolSize = 62;
  ctx.font = `600 ${symbolSize}px ${FONT_DISPLAY}`;
  while (symbolSize > 36 && ctx.measureText(model.symbolText).width > symbolMaxW) {
    symbolSize -= 4;
    ctx.font = `600 ${symbolSize}px ${FONT_DISPLAY}`;
  }
  const fittedSymbol = fitText(ctx, model.symbolText, symbolMaxW);
  ctx.fillStyle = '#e8f2f8';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const symbolBaselineY = heroTopY + 54;
  ctx.fillText(fittedSymbol, padX, symbolBaselineY);

  // Short contract address pill + optional token name
  const subRowY = symbolBaselineY + 26;
  ctx.font = `500 15px ${FONT_MONO}`;
  const addrW = Math.ceil(ctx.measureText(model.addressShort).width + 20);
  roundedRectPath(ctx, padX, subRowY - 14, addrW, 28, 2);
  ctx.fillStyle = palette.tileBg;
  ctx.fill();
  ctx.strokeStyle = '#192a37';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = '#94a9b8';
  ctx.textBaseline = 'middle';
  ctx.fillText(model.addressShort, padX + 10, subRowY + 0.5);

  if (model.nameText) {
    ctx.fillStyle = '#8599aa';
    ctx.font = `400 16px ${FONT_SANS}`;
    const nameX = padX + addrW + 14;
    const maxNameW = Math.max(60, rightEdge - nameX);
    ctx.fillText(fitText(ctx, model.nameText, maxNameW), nameX, subRowY + 0.5);
  }

  // Top reason line
  const reasonY = subRowY + 42;
  ctx.fillStyle = model.isDanger ? '#f2cfc9' : '#b9cad6';
  ctx.font = `400 22px ${FONT_SANS}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, model.reasonText, rightEdge - padX), padX, reasonY);

  // 6. 4-tile metric strip
  const stripX = padX;
  const stripY = cardY + 324;
  const stripW = rightEdge - padX;
  const stripH = 148;
  const tileW = stripW / 4;

  roundedRectPath(ctx, stripX, stripY, stripW, stripH, 3);
  ctx.fillStyle = palette.tileBg;
  ctx.fill();
  ctx.strokeStyle = '#15232e';
  ctx.lineWidth = 1;
  ctx.stroke();

  model.tiles.forEach((tile, index) => {
    const tx = stripX + index * tileW;
    if (index > 0) {
      ctx.fillStyle = '#15232e';
      ctx.fillRect(Math.round(tx), stripY + 1, 1, stripH - 2);
    }

    // Small top-left accent notch per active tile
    if (tile.tone !== 'muted') {
      ctx.fillStyle = toneColor(tile.tone);
      ctx.fillRect(tx + 24, stripY + 22, 16, 2);
    }

    // Tile label
    ctx.fillStyle = '#8599aa';
    ctx.font = `500 13px ${FONT_MONO}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(tile.label, tx + 24, stripY + 36);

    // Tile value (auto-fit width)
    const maxValW = tileW - 44;
    let valSize = 34;
    ctx.font = `500 ${valSize}px ${FONT_MONO}`;
    while (valSize > 22 && ctx.measureText(tile.value).width > maxValW) {
      valSize -= 2;
      ctx.font = `500 ${valSize}px ${FONT_MONO}`;
    }
    ctx.fillStyle = toneColor(tile.tone);
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(fitText(ctx, tile.value, maxValW), tx + 24, stripY + 114);
  });

  // 7. Footer strip
  const footerMidY = footerY + footerH / 2;
  ctx.fillStyle = palette.accent;
  ctx.font = `500 15px ${FONT_MONO}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(model.urlText, padX, footerMidY + 1);

  ctx.fillStyle = '#8599aa';
  ctx.font = `400 13.5px ${FONT_SANS}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.disclaimerText, rightEdge, footerMidY + 1);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode proof card PNG.'));
    }, 'image/png');
  });
}

function triggerPngDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export async function copyOrDownloadProofCard(input: ProofCardInput): Promise<'copied' | 'downloaded'> {
  const model = buildProofCardModel(input);
  const blob = await renderProofCardBlob(model);

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return 'copied';
    } catch {
      // Clipboard image write is unavailable or denied; fall back to PNG download.
    }
  }

  triggerPngDownload(blob, model.filename);
  return 'downloaded';
}
