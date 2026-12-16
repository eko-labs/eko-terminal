import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { coinElsewhere, coinLarpcheck, coinXSearch, safeExternalUrl } from './coinLinks';
import { CoinSocials, resolveCoinSocialLinks } from '../components/CoinSocials';

const coin = '0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351';

describe('open a coin elsewhere', () => {
  it('sends a graduated Robinhood coin to DexScreener on the robinhood chain id', () => {
    expect(coinElsewhere(coin, 'graduated', 'robinhood')).toEqual({ label: 'DexScreener', href: `https://dexscreener.com/robinhood/${coin}` });
  });
  it('sends a Robinhood curve coin, or one whose stage is not checked, to the explorer token page', () => {
    for (const stage of ['curve', 'unknown', undefined]) {
      expect(coinElsewhere(coin, stage, 'robinhood')).toEqual({ label: 'Explorer', href: `https://robinhoodchain.blockscout.com/token/${coin}` });
    }
  });
  it('uses the build network explorer on Elysium, graduated or not', () => {
    for (const stage of ['graduated', 'curve']) {
      expect(coinElsewhere(coin, stage, 'elysium')).toEqual({ label: 'Explorer', href: `https://elysium.kinetiq.xyz/explorer/token/${coin}` });
    }
  });
  it('makes no link from anything but a well-formed address', () => {
    for (const bad of ['0x123', `${coin}/../x`, 'javascript:alert(1)', `${coin}?q=1`]) {
      expect(coinElsewhere(bad, 'graduated', 'robinhood')).toBeNull();
      expect(coinXSearch(bad)).toBeNull();
    }
  });
  it('builds 1-click X CA search and Larpcheck links and sanitizes third-party URLs', () => {
    expect(coinXSearch(coin)).toEqual({ label: 'Search X', href: `https://x.com/search?q=${coin}` });
    expect(coinLarpcheck()).toEqual({ label: 'Larpcheck', href: 'https://larpcheck.app' });
    expect(safeExternalUrl('https://x.com/sample_coin')).toBe('https://x.com/sample_coin');
    for (const bad of ['http://x.com/demo', 'javascript:alert(1)', 'https://127.0.0.1/', 'https://demo-account' + '@example.org/', 'https://example.org:8443/']) {
      expect(safeExternalUrl(bad)).toBeNull();
    }
  });
  it('resolves DexScreener socials into clean labels and renders CoinSocials links', () => {
    const resolved = resolveCoinSocialLinks({
      socials: [
        { type: 'twitter', url: 'https://x.com/sample_coin' },
        { type: 'telegram', url: 'https://t.me/sample_coin' },
        { type: 'discord', url: 'javascript:alert(1)' },
      ],
      websites: [
        { label: 'Docs', url: 'https://docs.example.org' },
        { label: 'Website', url: 'https://example.org' },
        { label: 'Extra', url: 'https://extra.example.org' },
      ],
    });
    expect(resolved.map(r => r.label)).toEqual(['X', 'TG', 'Docs', 'Web']);

    const fullHtml = renderToStaticMarkup(createElement(CoinSocials, { address: coin, variant: 'full' }));
    expect(fullHtml).toContain(`href="https://x.com/search?q=${coin}"`);
    expect(fullHtml).toContain('href="https://larpcheck.app"');
    const simpleHtml = renderToStaticMarkup(createElement(CoinSocials, { address: coin, variant: 'simple' }));
    expect(simpleHtml).toContain('sv-tr-socials');
    expect(simpleHtml).toContain('>Search X<');
    expect(simpleHtml).toContain('>Larpcheck<');
  });
});
