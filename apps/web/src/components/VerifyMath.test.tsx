import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explorerAddress, explorerBlock } from '../lib/coinLinks';
import { SELL_CHECK_SOURCE } from '../pages/trust/scoreboardModel';
import { VerifyMath, type VerifyMathProps } from './VerifyMath';

const hooks = vi.hoisted(() => ({ state: null as { value: unknown } | null }));
// Use the real click handler with controlled hook state, as in settings.test.tsx.
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  return { ...actual, useState: (initial: unknown) => {
    const state = hooks.state;
    return state ? [state.value, (next: unknown) => { state.value = next; }] : actual.useState(initial);
  } };
});
afterEach(() => { hooks.state = null; vi.unstubAllGlobals(); });
const sample: VerifyMathProps = { address: `0x${'ab'.repeat(20)}`, block: 123456, checkedAt: '2026-11-28T16:30:00.000Z',
  poolId: `0x${'cd'.repeat(32)}`, launchpad: 'Pangea', sellStatus: 'sellable', exit1kPct: 8.25, quoteSymbol: 'ETH' };
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
function harness() {
  const state = { value: null as unknown };
  const view = (props = sample) => {
    hooks.state = state;
    try { return VerifyMath(props); } finally { hooks.state = null; }
  };
  const click = () => (elements(view()).find(el => el.type === 'button')!.props.onClick as () => Promise<void>)();
  return { view, click };
}

describe('Verify the math', () => {
  it('starts collapsed and exposes the pinned check with explorer and source links', () => {
    const html = render(<VerifyMath {...sample} />);
    expect(html).toContain('<details class="verify-math"><summary>Verify the math</summary>');
    expect(html).not.toMatch(/\bopen=/);
    expect(html).toContain(`href="${explorerBlock(sample.block!)}"`);
    expect(html).toContain('123,456'); expect(html).toContain(sample.checkedAt);
    expect(html).toContain(`href="${explorerAddress(sample.address)}"`);
    expect(html).toContain(sample.poolId); expect(html).toContain('Pangea'); expect(html).toContain('ETH');
    expect(html).toContain('$1,000 simulated round trip: 8.25% exit cost');
    expect(html).toContain(`href="${SELL_CHECK_SOURCE}"`);
    expect(html).toContain('Copy check details');
  });
  it('prioritizes a refused sell and never invents an unmeasured exit cost', () => {
    const refused = render(<VerifyMath {...sample} sellStatus="refused" />);
    expect(refused).toContain('Simulated sell failed / returned under 5%');
    expect(refused).not.toContain('8.25% exit cost');
    const missing = render(<VerifyMath address={sample.address} />);
    expect(missing).toContain('Not recorded'); expect(missing).toContain('Sell check not recorded');
    expect(missing).not.toContain('Pool ID'); expect(missing).not.toContain('/block/'); expect(missing).not.toContain('0% exit cost');
    expect(render(<VerifyMath address={sample.address} sellStatus="sellable" />)).toContain('$1,000 exit cost not recorded');
    expect(render(<VerifyMath address={sample.address} exit1kPct={0} />)).toContain('0% exit cost');
  });
  it('renders token and pool text inertly and does not link invalid addresses or blocks', () => {
    const html = render(<VerifyMath address="javascript:alert(1)" block={-1} poolId="<script>sample</script>" />);
    expect(html).not.toContain('href="javascript:'); expect(html).not.toContain('/block/-1');
    expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('<script>');
  });
  it('copies the full check and shows feedback only after the clipboard write succeeds', async () => {
    let finish!: () => void;
    const writeText = vi.fn((_text: string) => new Promise<void>(resolve => { finish = resolve; }));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const ui = harness(), copying = ui.click();
    expect(render(ui.view())).not.toContain('>Copied</button>');
    expect(JSON.parse(writeText.mock.calls[0]![0])).toEqual({ block: sample.block, checkedAt: sample.checkedAt, token: sample.address,
      poolId: sample.poolId, launchpad: 'Pangea', quoteSymbol: 'ETH', result: '$1,000 simulated round trip: 8.25% exit cost', simulationSource: SELL_CHECK_SOURCE });
    finish(); await copying;
    expect(render(ui.view())).toContain('>Copied</button>');
    expect(render(ui.view())).toContain('Check details copied.');
    expect(render(ui.view({ ...sample, block: 123457 }))).not.toContain('>Copied</button>');
  });
  it.each(['denied', 'unavailable'])('reports %s clipboard access without claiming a copy', async failure => {
    vi.stubGlobal('navigator', failure === 'denied' ? { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } } : {});
    const ui = harness(); await ui.click();
    expect(render(ui.view())).toContain('Could not copy.');
    expect(render(ui.view())).not.toContain('>Copied</button>');
  });
});
