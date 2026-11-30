import { useState } from 'react';

function safeImageUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'cdn.dexscreener.com' && !url.username && !url.password && !url.port) return url.href;
  } catch { /* Unavailable artwork uses the monogram. */ }
  return undefined;
}

export function CoinAvatar({ symbol, imageUrl, size = 24 }: { symbol: string; imageUrl?: string; size?: number }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const safeUrl = safeImageUrl(imageUrl);
  const monogram = Array.from(symbol.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 2).join('') || '?';
  return <span className="coin-avatar" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * .42) }}>
    {safeUrl && safeUrl !== failedUrl
      ? <img key={safeUrl} src={safeUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" width={size} height={size} onError={() => setFailedUrl(safeUrl)} />
      : monogram}
  </span>;
}
