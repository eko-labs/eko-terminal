import { readFileSync } from 'node:fs';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { useFastWallet } from '../../lib/fastWallet';
import { FastWalletBar } from './FastWalletBar';

const SAMPLE_ADDR = '0x1234567890abcdef1234567890abcdef1234abcd' as Address;
const MAIN_WALLET = '0x00000000000000000000000000000000000000aa' as Address;

const BANNED_COPY = [
  /\baudited\b/i,
  /\btrustless\b/i,
  /\bautomated burn\b/i,
  /\bownerless\b/i,
  /\bguaranteed\b/i,
  /\bwin rate\b/i,
  /\brug-proof\b/i,
  /\bsafe\b/i,
  /\bprotects your robinhood account\b/i,
  /\bsignalos\b/i,
];

function assertNoForbiddenCopy(text: string) {
  for (const pattern of BANNED_COPY) {
    expect(text).not.toMatch(pattern);
  }
}

beforeEach(() => {
  useFastWallet.setState({
    hasVault: false,
    address: null,
    unlocked: false,
    enabled: false,
    balanceEth: null,
    busy: false,
    error: null,
  });
});

afterEach(() => {
  useFastWallet.setState({
    hasVault: false,
    address: null,
    unlocked: false,
    enabled: false,
    balanceEth: null,
    busy: false,
    error: null,
  });
});

describe('FastWalletBar SSR states & claims compliance', () => {
  it('renders a single unobtrusive row when no vault exists (collapsed)', () => {
    const html = render(<FastWalletBar />);
    expect(html).toContain('Fast wallet (1-click)');
    expect(html).toContain('Set up');
    expect(html).not.toContain('Create fast wallet');
    expect(html).not.toContain('Unlock');
    assertNoForbiddenCopy(html);
  });

  it('renders PIN creation form and plain-language note when setup is expanded', () => {
    const html = render(<FastWalletBar defaultSetupOpen />);
    expect(html).toContain('Encrypted locally in this browser. EKO never sees your key. Fund with small trench amounts only.');
    expect(html).toContain('PIN (4+ characters)');
    expect(html).toContain('Create fast wallet');
    assertNoForbiddenCopy(html);
  });

  it('renders locked state with truncated address and inline PIN unlock form', () => {
    useFastWallet.setState({
      hasVault: true,
      address: SAMPLE_ADDR,
      unlocked: false,
      enabled: false,
      balanceEth: null,
      busy: false,
      error: null,
    });
    const html = render(<FastWalletBar />);
    expect(html).toContain('Fast wallet');
    expect(html).toContain('0x1234…abcd');
    expect(html).toContain('Locked');
    expect(html).toContain('Unlock');
    expect(html).toContain('type="password"');
    assertNoForbiddenCopy(html);
  });

  it('renders unlocked state with 1-click switch, ETH balance, copy address, Lock, and Manage', () => {
    useFastWallet.setState({
      hasVault: true,
      address: SAMPLE_ADDR,
      unlocked: true,
      enabled: true,
      balanceEth: 0.125,
      busy: false,
      error: null,
    });
    const html = render(<FastWalletBar nativeSymbol="ETH" />);
    expect(html).toContain('Use Fast Wallet (1-click)');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('0.125 ETH');
    expect(html).toContain('0x1234…abcd');
    expect(html).toContain('Lock');
    expect(html).toContain('Manage');
    assertNoForbiddenCopy(html);
  });

  it('renders Manage disclosure with Withdraw all ETH prefilled from mainWallet, Export key, and Delete wallet', () => {
    useFastWallet.setState({
      hasVault: true,
      address: SAMPLE_ADDR,
      unlocked: true,
      enabled: true,
      balanceEth: 0.05,
      busy: false,
      error: null,
    });
    const html = render(<FastWalletBar mainWallet={MAIN_WALLET} nativeSymbol="ETH" defaultManageOpen />);
    expect(html).toContain('Withdraw all ETH');
    expect(html).toContain(MAIN_WALLET);
    expect(html).toContain('Export key');
    expect(html).toContain('Re-enter PIN');
    expect(html).toContain('Delete wallet');
    assertNoForbiddenCopy(html);
  });

  it('contains zero forbidden claims or retired brand strings in component source', () => {
    const src = readFileSync(new URL('./FastWalletBar.tsx', import.meta.url), 'utf8');
    assertNoForbiddenCopy(src);
  });
});
