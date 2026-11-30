import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { CoinAvatar } from './CoinAvatar';

// Exercise the real error handler with the repo's lightweight hook harness (no DOM dependency).
const hooks = vi.hoisted(() => ({ state: null as { value?: string } | null }));
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  return { ...actual, useState: (initial?: string) => {
    const state = hooks.state;
    return state ? [state.value, (value: string) => { state.value = value; }] : actual.useState(initial);
  } };
});
afterEach(() => { hooks.state = null; });
const image = 'https://cdn.dexscreener.com/cms/images/token.png';

describe('CoinAvatar', () => {
  it('renders a decorative CDN image with fixed dimensions and private, asynchronous loading', () => {
    const html = render(<CoinAvatar symbol="TKN" imageUrl={image} />);
    for (const attr of [`src="${image}"`, 'alt=""', 'loading="lazy"', 'decoding="async"', 'referrerPolicy="no-referrer"', 'width="24"', 'height="24"', 'aria-hidden="true"', 'width:24px;height:24px']) expect(html).toContain(attr);
    expect(render(<CoinAvatar symbol="TKN" imageUrl={image} size={32} />)).toContain('width="32" height="32"');
    expect(render(<CoinAvatar symbol="TKN" imageUrl="https://CDN.DEXSCREENER.COM:443/a.png" />)).toContain('src="https://cdn.dexscreener.com/a.png"');
  });

  it.each([undefined, '', 'not a URL', 'javascript:alert(1)', 'data:image/png;base64,AA==',
    'http://cdn.dexscreener.com/a.png', '//cdn.dexscreener.com/a.png', 'https://tracker.example/a.png',
    'https://cdn.dexscreener.com.evil.example/a.png', 'https://cdn.dexscreener.com@evil.example/a.png',
    'https://evil.example/?url=https://cdn.dexscreener.com/a.png',
    'https://demo-account' + '@cdn.dexscreener.com/a.png', 'https://cdn.dexscreener.com:8443/a.png',
  ])('uses a monogram without an image request for %s', imageUrl => {
    const html = render(<CoinAvatar symbol="$tkn" imageUrl={imageUrl} />);
    expect(html).not.toContain('<img'); expect(html).toContain('>TK</span>');
    expect(html).toContain('width:24px;height:24px');
  });

  it.each([['a', 'A'], ['  $eko ', 'EK'], ['币', '币'], ['', '?'], ['$$🚀', '?'], ['\u202eab', 'AB']])('derives a compact monogram from %s', (symbol, expected) => {
    expect(render(<CoinAvatar symbol={symbol} />)).toContain(`>${expected}</span>`);
  });

  it('removes a failed image without resizing, and loads a replacement URL', () => {
    hooks.state = {};
    const before = CoinAvatar({ symbol: 'TKN', imageUrl: image, size: 32 });
    const img = before.props.children as ReactElement<{ onError: () => void }>;
    expect(img.type).toBe('img'); img.props.onError();
    const after = CoinAvatar({ symbol: 'TKN', imageUrl: image, size: 32 });
    expect(after.props.children).toBe('TK'); expect(after.props.style).toEqual(before.props.style);
    expect(render(after)).not.toContain('<img');
    const replacement = CoinAvatar({ symbol: 'TKN', imageUrl: `${image}?v=2`, size: 32 });
    expect((replacement.props.children as ReactElement<{ src: string }>).props.src).toBe(`${image}?v=2`);
  });
});
