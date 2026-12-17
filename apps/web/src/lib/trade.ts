import { erc20Abi, type Address, type Hex } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { getConnection, sendTransaction, signMessage, switchChain, waitForTransactionReceipt, writeContract } from 'wagmi/actions';
import { MeSchema, SIWE_STATEMENT, SiweNonceSchema, type Order, type Quote } from '@eko/shared';
import { api, fetchParsed } from './api';
import { wagmiConfig, walletChainId, type SupportedChainId } from './wallet';
import { useApp } from '../store/app';
import { useShell } from '../store/shell';
import { capturedReferral, clearReferral } from './referral';
import { rememberPending, forgetPending } from './pendingReports';
import { BUILD_CHAIN_ID } from './chain';
import { isUserRejection, newIdempotencyKey } from './tradeKeys';
export { isUserRejection, newIdempotencyKey };
export { flushPendingReports } from './pendingReports';


/**
 * Sign-In With Ethereum: binds the wallet to this account so on-chain orders are attributable. Always signs for this
 * build's chain (the server verifies the same one); the argument is the wallet's current chain and is not trusted.
 * A deployment whose server reports another chain refuses before the wallet is asked anything.
 */
export async function siweSignIn(_chainId: number = BUILD_CHAIN_ID, expectedAddress?: string) {
  const walletChanged = 'Wallet changed — sign in again or switch back.';
  await ensureChain(walletChainId(BUILD_CHAIN_ID));
  const conn = getConnection(wagmiConfig);
  if (!conn.address) throw new Error('Connect a wallet first');
  const address = conn.address.toLowerCase();
  if (expectedAddress && address !== expectedAddress.toLowerCase()) throw new Error(walletChanged);
  const stillConnected = () => {
    const current = getConnection(wagmiConfig);
    return current.address?.toLowerCase() === address && current.chainId === BUILD_CHAIN_ID;
  };
  const { nonce, domain, uri, issuedAt, expirationTime } = await fetchParsed('/auth/siwe/nonce', SiweNonceSchema, { method: 'POST' });
  const message = createSiweMessage({
    domain,
    address: conn.address,
    statement: SIWE_STATEMENT,
    uri,
    version: '1',
    chainId: BUILD_CHAIN_ID,
    nonce,
    issuedAt: new Date(issuedAt),
    expirationTime: new Date(expirationTime),
  });
  if (!stillConnected()) throw new Error(walletChanged);
  const signature = await signMessage(wagmiConfig, { message, account: conn.address });
  if (!stillConnected()) throw new Error(walletChanged);
  const ref = capturedReferral();
  const verifiedMe = await fetchParsed('/auth/siwe/verify', MeSchema, { body: { message, signature, ...(ref ? { ref } : {}) } });
  clearReferral();
  useShell.setState?.({ me: verifiedMe });
  if (verifiedMe?.account) {
    useApp.setState?.({
      account: {
        id: verifiedMe.account.id,
        kind: verifiedMe.account.wallet ? 'wallet' : 'guest',
        walletAddress: verifiedMe.account.wallet?.toLowerCase() ?? null,
        displayName: null,
        role: 'user',
      },
    });
  }
  // Fire refreshSession before reconnect (preserving ordering) without stalling the wallet verification spinner.
  const sessionSync = Promise.resolve(useApp.getState().refreshSession()).catch(() => undefined);
  useShell.getState().realtime?.reconnect();
  void sessionSync;
  return useShell.getState().me ?? verifiedMe;
}

export async function ensureChain(chainId: number) {
  const conn = getConnection(wagmiConfig);
  if (conn.chainId !== chainId) await switchChain(wagmiConfig, { chainId: chainId as SupportedChainId });
}

/** Exact-amount ERC-20 approval (no unlimited allowances), waits for confirmation. */
export async function approveToken(q: Quote): Promise<Hex> {
  if (!q.tx?.approval) throw new Error('No approval needed');
  return approveExactToken(q.tx.approval, q.tx.chainId);
}

/** Shared exact ERC-20 primitive; guarded callers pin the account and revalidate immediately before signing. */
export async function approveExactToken(step: { token: string; spender: string; amount: string }, chainId: number = BUILD_CHAIN_ID, account?: string, check?: () => void): Promise<Hex> {
  const { token, spender, amount } = step;
  const target = walletChainId(chainId);
  check?.();
  const hash = await writeContract(wagmiConfig, {
    address: token as Address, abi: erc20Abi, functionName: 'approve',
    args: [spender as Address, BigInt(amount)], chainId: target,
    ...(account ? { account: account as Address } : {}),
  });
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: target, checkReplacement: false, pollingInterval: 250 });
  if (receipt.status !== 'success') throw new Error('Approval transaction reverted');
  // Brief settle so load-balanced RPC replicas index the newly mined allowance before the server re-quotes.
  await new Promise((r) => setTimeout(r, 350));
  return hash;
}

const permit2Abi = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', outputs: [], inputs: [{ type: 'address', name: 'token' },
  { type: 'address', name: 'spender' }, { type: 'uint160', name: 'amount' }, { type: 'uint48', name: 'expiration' }] }] as const;
/** Exact, expiring Permit2 allowance (Uniswap v4 sells); guarded callers validated the step, the router and Permit2. */
export async function approveExactPermit2(step: { token: string; spender: string; amount: string; expiration?: number }, permit2: string, chainId: number = BUILD_CHAIN_ID, account?: string, check?: () => void): Promise<Hex> {
  if (step.expiration === undefined) throw new Error('Permit2 approval needs an expiration');
  const target = walletChainId(chainId);
  check?.();
  const hash = await writeContract(wagmiConfig, {
    address: permit2 as Address, abi: permit2Abi, functionName: 'approve',
    args: [step.token as Address, step.spender as Address, BigInt(step.amount), step.expiration], chainId: target,
    ...(account ? { account: account as Address } : {}),
  });
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: target, checkReplacement: false, pollingInterval: 250 });
  if (receipt.status !== 'success') throw new Error('Approval transaction reverted');
  // Brief settle so load-balanced RPC replicas index the newly mined allowance before the server re-quotes.
  await new Promise((r) => setTimeout(r, 350));
  return hash;
}


/**
 * Wallet signs and broadcasts the server-built swap. The order is marked SUBMITTED on hash —
 * confirmation comes only from the server's receipt reconciliation.
 */
export async function signAndSubmit(order: Order, tx: NonNullable<Quote['tx']>): Promise<{ order: Order }> {
  const t0 = performance.now(), chainId = walletChainId(tx.chainId);
  let hash: Hex;
  try {
    hash = await sendTransaction(wagmiConfig, {
      to: tx.swap.to as Address,
      data: tx.swap.data as Hex,
      value: BigInt(tx.swap.value),
      chainId,
    });
  } catch (err) {
    const rejected = isUserRejection(err);
    await api(`/api/orders/${order.id}/rejected`, {
      body: {
        code: rejected ? 'user_rejected' : 'wallet_error',
        message: rejected ? 'Rejected in wallet' : ((err as { shortMessage?: string }).shortMessage ?? (err as Error).message ?? 'Wallet error').slice(0, 280),
      },
    }).catch(() => undefined);
    throw err;
  }
  rememberPending(order.id, hash);
  const r = await api<{ order: Order }>(`/api/orders/${order.id}/submitted`, { body: { txHash: hash, walletMs: performance.now() - t0 } });
  forgetPending(order.id);
  return r;
}
