import { useEffect, useMemo, useState } from 'react';
import { getConnection, sendTransaction } from 'wagmi/actions';
import { useConnection } from 'wagmi';
import type { Address, Hex } from 'viem';
import type { TradeOrder } from '@eko/shared';
import { usePublishTradeAdapter, type TradeAdapter } from './TradeContext';
import { GuardedTradeFlow, TradeFlowError } from '../../lib/tradeFlow';
import { guardedTradeClient, guardedOrderHistory } from '../../lib/guardedTradeClient';
import { approveExactPermit2, approveExactToken } from '../../lib/trade';
import { wagmiConfig, walletChainId } from '../../lib/wallet';
import { serverNow } from '../../lib/clock';
import { useOnboarding } from '../../store/onboarding';
import { useShell } from '../../store/shell';
import { track } from '../../lib/telemetry';
import { TRADE_COPY as C } from '../../copy/trade';
import { BUILD_CHAIN_ID } from '../../lib/chain';
import { deploymentMismatch } from '../../lib/deployment';
import { useApp } from '../../store/app';
import { useWalletVerification, verifyWallet } from '../../lib/walletVerification';
import { WALLET_COPY } from '../../copy/wallet';
import { BUILD_NETWORK } from '../../lib/deployment';
import {
  fastWalletApprovePermit2,
  fastWalletApproveToken,
  fastWalletSendTx,
  fastWalletSiweSignIn,
  useFastWallet,
} from '../../lib/fastWallet';

function activeFastWallet() {
  const f = useFastWallet.getState();
  return f.enabled && f.unlocked && f.address ? f.address : null;
}
function fastRpcUrl() {
  return useShell.getState().config?.chain?.publicRpcUrl ?? BUILD_NETWORK.publicRpcUrl;
}
function current() {
  const fast = activeFastWallet();
  const connection = getConnection(wagmiConfig), shell = useShell.getState();
  const wallet = fast
    ? { address: fast, chainId: BUILD_CHAIN_ID }
    : connection.address ? { address: connection.address, chainId: connection.chainId } : null;
  return { wallet, accountId: shell.me?.account.id ?? null, verifiedWallet: shell.me?.account.wallet ?? null, config: shell.config };
}
export function WalletTradeProvider() {
  const connection = useConnection(), me = useShell(s => s.me), realtime = useShell(s => s.realtime), wsState = useShell(s => s.wsState);
  const fastEnabled = useFastWallet(s => s.enabled), fastUnlocked = useFastWallet(s => s.unlocked), fastAddress = useFastWallet(s => s.address);
  const fastActive = fastEnabled && fastUnlocked && !!fastAddress;
  const activeAddress = fastActive ? fastAddress! : connection.address;
  const activeChainId = fastActive ? BUILD_CHAIN_ID : connection.chainId;
  const sessionWallet = useApp(s => s.account?.walletAddress);
  const mismatch = useShell(s => deploymentMismatch(s.config));
  const { pending, failure } = useWalletVerification();
  const [fastVerifying, setFastVerifying] = useState(false);
  const [fastVerifyError, setFastVerifyError] = useState<string | null>(null);
  const identity = `${me?.account.id ?? ''}:${me?.account.wallet ?? ''}:${fastActive ? 'fast:' : ''}${activeAddress ?? ''}:${activeChainId ?? ''}`;
  const [feedback, setFeedback] = useState<{ identity: string; message: string; order?: TradeOrder } | null>(null);
  const flow = useMemo(() => new GuardedTradeFlow({
    current, client: guardedTradeClient, storage: localStorage, now: serverNow,
    approve: (step, account, check) => {
      if (activeFastWallet()) {
        check();
        const rpc = fastRpcUrl();
        return step.kind === 'permit2'
          ? fastWalletApprovePermit2(step, current().config?.trading.permit2 ?? '', BUILD_CHAIN_ID, rpc)
          : fastWalletApproveToken(step, BUILD_CHAIN_ID, rpc);
      }
      return step.kind === 'permit2'
        ? approveExactPermit2(step, current().config?.trading.permit2 ?? '', BUILD_CHAIN_ID, account, check)
        : approveExactToken(step, BUILD_CHAIN_ID, account, check);
    },
    send: async (tx, account, check) => {
      check();
      if (activeFastWallet()) {
        return fastWalletSendTx({ to: tx.to as Address, data: tx.data as Hex, value: String(tx.value), chainId: tx.chainId }, fastRpcUrl());
      }
      return sendTransaction(wagmiConfig, { account: account as Address, to: tx.to as Address, data: tx.data as Hex, value: BigInt(tx.value), chainId: walletChainId(tx.chainId) });
    },
    onPhase: (_phase, message) => { if (identity === liveIdentity()) setFeedback({ identity, message }); },
    onOrder: order => { if (identity === liveIdentity()) { setFeedback({ identity, order, message: C.statuses[order.status] }); if (order.status === 'confirmed' && useOnboarding.getState().owner === me?.account.id) useOnboarding.getState().markStep('guarded_trade'); } },
    mismatch: () => track('ui.trade.calldata_mismatch', 1),
  }), [identity]);
  function liveIdentity() {
    const f = activeFastWallet(), c = getConnection(wagmiConfig), m = useShell.getState().me;
    const addr = f ?? c.address ?? '', cid = f ? BUILD_CHAIN_ID : (c.chainId ?? '');
    return `${m?.account.id ?? ''}:${m?.account.wallet ?? ''}:${f ? 'fast:' : ''}${addr}:${cid}`;
  }
  useEffect(() => {
    let active = true;
    const recover = () => flow.recover().catch(error => {
      if (active && error instanceof TradeFlowError && identity === liveIdentity()) setFeedback({ identity, message: error.message });
    });
    if (activeChainId === BUILD_CHAIN_ID && me?.account.wallet?.toLowerCase() === activeAddress?.toLowerCase()) void recover();
    return () => { active = false; flow.clear(); };
  }, [flow, wsState]);
  useEffect(() => {
    if (!realtime || !me?.account.wallet || activeChainId !== BUILD_CHAIN_ID || me.account.wallet.toLowerCase() !== activeAddress?.toLowerCase()) return;
    const receive = (order: TradeOrder) => {
      if (identity !== liveIdentity()) return;
      try { flow.reconcile(order); }
      catch (error) { if (error instanceof TradeFlowError) { track('ui.trade.calldata_mismatch', 1); setFeedback({ identity, message: error.message }); } }
    };
    return realtime.subscribe('orders', event => { receive(event.data); }, async () => {
      const { rows } = await guardedOrderHistory(); rows.forEach(receive); await flow.recover();
    });
  }, [realtime, flow, identity]);
  // Belt-and-suspenders: if an order is submitted and a WS push is missed during reconnect, poll its
  // server receipt every 2.5s until it reaches a terminal state so the TradePanel never hangs on "Submitted".
  const pendingOrderId = feedback?.identity === identity && feedback.order?.status === 'submitted' ? feedback.order.id : null;
  useEffect(() => {
    if (!pendingOrderId) return;
    let cancelled = false;
    let ticks = 0;
    const poll = async () => {
      if (cancelled || ticks++ >= 30) return;
      try {
        const order = await guardedTradeClient.detail(pendingOrderId);
        if (cancelled || identity !== liveIdentity()) return;
        flow.reconcile(order);
      } catch { /* next poll or WS push retries */ }
    };
    const timer = window.setInterval(() => void poll(), 1000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [pendingOrderId, flow, identity]);
  const verifyFast = async () => {
    setFastVerifying(true); setFastVerifyError(null);
    try { await fastWalletSiweSignIn(BUILD_CHAIN_ID); }
    catch (err) { setFastVerifyError(err instanceof Error ? err.message : 'Fast wallet sign-in failed.'); }
    finally { setFastVerifying(false); }
  };
  const adapter = useMemo<TradeAdapter>(() => ({
    wallet: activeAddress ? { address: activeAddress, chainId: activeChainId } : null,
    identity, feedback: feedback?.identity === identity ? feedback : undefined,
    execute: h => flow.execute(h),
    verification: activeAddress && activeAddress.toLowerCase() !== sessionWallet && !mismatch ? (
      fastActive
        ? { pending: fastVerifying, message: fastVerifying ? WALLET_COPY.verifying : fastVerifyError, verify: () => void verifyFast() }
        : { pending: !!pending, message: pending === activeAddress.toLowerCase() ? WALLET_COPY.verifying : failure?.address === activeAddress.toLowerCase() ? failure.message : null, verify: () => void verifyWallet(activeAddress) }
    ) : undefined,
  }), [activeAddress, activeChainId, fastActive, fastVerifying, fastVerifyError, identity, feedback, flow, sessionWallet, mismatch, pending, failure]);
  usePublishTradeAdapter(adapter);
  return null;
}
