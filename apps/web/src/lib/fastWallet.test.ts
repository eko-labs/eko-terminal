import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';

const {
  mockFetchParsed,
  mockSendTransaction,
  mockWriteContract,
  mockWaitForTransactionReceipt,
  mockGetBalance,
  mockGetGasPrice,
} = vi.hoisted(() => ({
  mockFetchParsed: vi.fn(),
  mockSendTransaction: vi.fn(),
  mockWriteContract: vi.fn(),
  mockWaitForTransactionReceipt: vi.fn(),
  mockGetBalance: vi.fn(),
  mockGetGasPrice: vi.fn(),
}));

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return {
    ...actual,
    fetchParsed: (...args: unknown[]) => mockFetchParsed(...args),
  };
});

vi.mock('viem', async () => {
  const actual = await vi.importActual<typeof import('viem')>('viem');
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      getBalance: mockGetBalance,
      getGasPrice: mockGetGasPrice,
      waitForTransactionReceipt: mockWaitForTransactionReceipt,
    })),
    createWalletClient: vi.fn(() => ({
      sendTransaction: mockSendTransaction,
      writeContract: mockWriteContract,
    })),
  };
});

import {
  FAST_WALLET_STORAGE_KEY,
  IDLE_LOCK_MS,
  exportPrivateKey,
  fastWalletApprovePermit2,
  fastWalletApproveToken,
  fastWalletSendTx,
  fastWalletSiweSignIn,
  fastWalletWithdrawEth,
  getUnlockedFastAccount,
  useFastWallet,
} from './fastWallet';
import { useApp } from '../store/app';
import { useShell } from '../store/shell';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (key: string) => map.get(key) ?? null,
      key: (index: number) => [...map.keys()][index] ?? null,
      removeItem: (key: string) => {
        map.delete(key);
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    } as Storage,
  };
}

let ls: ReturnType<typeof makeMemoryStorage>;
let ss: ReturnType<typeof makeMemoryStorage>;

beforeEach(() => {
  ls = makeMemoryStorage();
  ss = makeMemoryStorage();
  vi.stubGlobal('localStorage', ls.storage);
  vi.stubGlobal('sessionStorage', ss.storage);
  useFastWallet.getState().wipe();
  mockFetchParsed.mockReset();
  mockSendTransaction.mockReset();
  mockWriteContract.mockReset();
  mockWaitForTransactionReceipt.mockReset();
  mockGetBalance.mockReset();
  mockGetGasPrice.mockReset();
});

afterEach(() => {
  useFastWallet.getState().wipe();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fastWallet encrypted vault lifecycle & security invariants', () => {
  it('rejects PINs shorter than 8 trimmed characters on creation', async () => {
    await expect(useFastWallet.getState().create('1234567')).rejects.toThrow(/at least 8/i);
    await expect(useFastWallet.getState().create('  ab12  ')).rejects.toThrow(/at least 8/i);
    expect(ls.map.size).toBe(0);
    expect(getUnlockedFastAccount()).toBeNull();
  });

  it('encrypts into localStorage with zero plaintext private key leakage across storage and Zustand state', async () => {
    const pin = '9427-eko!';
    const address = await useFastWallet.getState().create(pin);

    expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(useFastWallet.getState().hasVault).toBe(true);
    expect(useFastWallet.getState().unlocked).toBe(true);
    expect(useFastWallet.getState().enabled).toBe(true);
    expect(useFastWallet.getState().address).toBe(address);
    expect(getUnlockedFastAccount()?.address).toBe(address);

    // Export key to compare against raw persisted storage and Zustand state
    const exportedPk = await exportPrivateKey(pin);
    expect(exportedPk).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(privateKeyToAccount(exportedPk).address).toBe(address);

    // Verify localStorage shape and ZERO plaintext key material
    const rawStored = ls.storage.getItem(FAST_WALLET_STORAGE_KEY);
    expect(rawStored).toBeTruthy();
    expect(rawStored!.toLowerCase()).not.toContain(exportedPk.toLowerCase());
    expect(rawStored!.toLowerCase()).not.toContain(exportedPk.slice(2).toLowerCase());

    const parsed = JSON.parse(rawStored!) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['address', 'ctB64', 'ivB64', 'saltB64', 'version']);
    expect(parsed.version).toBe(1);
    expect(parsed.address).toBe(address);

    // sessionStorage is never touched
    expect(ss.map.size).toBe(0);

    // Zustand serializable state contains zero secret material
    const serializedState = JSON.stringify(useFastWallet.getState()).toLowerCase();
    expect(serializedState).not.toContain(exportedPk.toLowerCase());
    expect(serializedState).not.toContain(exportedPk.slice(2).toLowerCase());
    expect(serializedState).not.toContain(pin);
  });

  it('locks immediately, rejects wrong PIN, unlocks exact same address on right PIN, and wipes cleanly', async () => {
    const pin = '7319-eko!';
    const address = await useFastWallet.getState().create(pin);
    const pk = await exportPrivateKey(pin);

    // Lock clears in-memory signer immediately
    useFastWallet.getState().lock();
    expect(getUnlockedFastAccount()).toBeNull();
    expect(useFastWallet.getState().unlocked).toBe(false);
    expect(useFastWallet.getState().enabled).toBe(false);
    expect(useFastWallet.getState().hasVault).toBe(true);
    expect(useFastWallet.getState().address).toBe(address);

    // Wrong PIN throws and stays locked
    await expect(useFastWallet.getState().unlock('0000')).rejects.toThrow(/Incorrect PIN/i);
    expect(getUnlockedFastAccount()).toBeNull();
    expect(useFastWallet.getState().unlocked).toBe(false);

    // exportPrivateKey rejects wrong PIN and succeeds with right PIN
    await expect(exportPrivateKey('0000')).rejects.toThrow(/Incorrect PIN/i);
    await expect(exportPrivateKey(pin)).resolves.toBe(pk);

    // Right PIN unlocks exact same address
    const unlockedAddr = await useFastWallet.getState().unlock(pin);
    expect(unlockedAddr).toBe(address);
    expect(useFastWallet.getState().unlocked).toBe(true);
    expect(getUnlockedFastAccount()?.address).toBe(address);

    // Wipe clears storage and memory
    useFastWallet.getState().wipe();
    expect(ls.storage.getItem(FAST_WALLET_STORAGE_KEY)).toBeNull();
    expect(getUnlockedFastAccount()).toBeNull();
    expect(useFastWallet.getState().hasVault).toBe(false);
    expect(useFastWallet.getState().address).toBeNull();
    expect(useFastWallet.getState().unlocked).toBe(false);
  });

  it('rejects tampered vault address via AES-GCM AAD verification', async () => {
    const pin = '4821-eko!';
    await useFastWallet.getState().create(pin);
    useFastWallet.getState().lock();

    const stored = JSON.parse(ls.storage.getItem(FAST_WALLET_STORAGE_KEY)!) as Record<string, unknown>;
    stored.address = '0x00000000000000000000000000000000000000aa';
    ls.storage.setItem(FAST_WALLET_STORAGE_KEY, JSON.stringify(stored));

    await expect(useFastWallet.getState().unlock(pin)).rejects.toThrow(/Incorrect PIN/i);
    expect(getUnlockedFastAccount()).toBeNull();
  });

  it('auto-locks after IDLE_LOCK_MS (30 minutes) and resets timer on activity', async () => {
    vi.useFakeTimers();
    await useFastWallet.getState().create('5555-eko!');
    expect(getUnlockedFastAccount()).not.toBeNull();

    // Advance 20 minutes and touch account — should stay unlocked
    vi.advanceTimersByTime(20 * 60_000);
    expect(getUnlockedFastAccount()).not.toBeNull();

    // Advance another 20 minutes (only 20m since touch) — still unlocked
    vi.advanceTimersByTime(20 * 60_000);
    expect(useFastWallet.getState().unlocked).toBe(true);

    // Advance past full IDLE_LOCK_MS without touching — auto-locks
    vi.advanceTimersByTime(IDLE_LOCK_MS);
    expect(useFastWallet.getState().unlocked).toBe(false);
    expect(getUnlockedFastAccount()).toBeNull();
  });
});

describe('fastWallet execution helpers', () => {
  const rpcUrl = 'https://rpc.example.invalid';
  const chainId = 4663;

  it('signs SIWE locally without wallet popups, refreshes session, and reconnects realtime', async () => {
    const address = await useFastWallet.getState().create('2468-eko!');
    const refreshSession = vi.fn().mockResolvedValue(undefined);
    const reconnect = vi.fn();
    vi.spyOn(useApp, 'getState').mockReturnValue({
      ...useApp.getState(),
      refreshSession,
    });
    useShell.setState({ realtime: { reconnect } as never });

    const now = new Date();
    const exp = new Date(now.getTime() + 5 * 60_000);
    mockFetchParsed
      .mockResolvedValueOnce({
        nonce: 'abc12345678',
        domain: 'app.eko.test',
        uri: 'https://app.eko.test',
        issuedAt: now.toISOString(),
        expirationTime: exp.toISOString(),
      })
      .mockResolvedValueOnce({ account: { id: 'demo-acct', wallet: address } });

    await fastWalletSiweSignIn(chainId);

    expect(mockFetchParsed).toHaveBeenCalledTimes(2);
    expect(mockFetchParsed.mock.calls[0]![0]).toBe('/auth/siwe/nonce');
    expect(mockFetchParsed.mock.calls[1]![0]).toBe('/auth/siwe/verify');
    const verifyBody = (mockFetchParsed.mock.calls[1]![2] as { body: { message: string; signature: string } }).body;
    expect(verifyBody.message).toContain(address);
    expect(verifyBody.message).toContain(`Chain ID: ${chainId}`);
    expect(verifyBody.signature).toMatch(/^0x[0-9a-fA-F]+$/);
    expect(refreshSession).toHaveBeenCalledOnce();
    expect(reconnect).toHaveBeenCalledOnce();

    useShell.setState({ realtime: null });
  });

  it('sends raw tx, ERC-20 approve, and Permit2 approve using the unlocked fast account', async () => {
    await useFastWallet.getState().create('1357-eko!');
    const txHash = ('0x' + 'ab'.repeat(32)) as Hex;
    mockSendTransaction.mockResolvedValueOnce(txHash);
    mockWriteContract.mockResolvedValue(txHash);
    mockWaitForTransactionReceipt.mockResolvedValue({ status: 'success' });

    const sendRes = await fastWalletSendTx(
      { to: '0x00000000000000000000000000000000000000bb' as Address, data: '0x1234' as Hex, value: '1000', chainId },
      rpcUrl,
    );
    expect(sendRes).toBe(txHash);

    const approveRes = await fastWalletApproveToken(
      {
        token: '0x00000000000000000000000000000000000000cc',
        spender: '0x00000000000000000000000000000000000000dd',
        amount: '500000',
      },
      chainId,
      rpcUrl,
    );
    expect(approveRes).toBe(txHash);

    const permitRes = await fastWalletApprovePermit2(
      {
        token: '0x00000000000000000000000000000000000000cc',
        spender: '0x00000000000000000000000000000000000000dd',
        amount: '500000',
        expiration: 1_900_000_000,
      },
      '0x00000000000000000000000000000000000000ee',
      chainId,
      rpcUrl,
    );
    expect(permitRes).toBe(txHash);
    expect(mockWaitForTransactionReceipt).toHaveBeenCalledTimes(2);
  });

  it('withdraws full ETH balance minus 21,000 gas with 20% headroom and throws if balance cannot cover gas', async () => {
    await useFastWallet.getState().create('8642-eko!');
    const dest = '0x00000000000000000000000000000000000000ff' as Address;
    const txHash = ('0x' + 'cd'.repeat(32)) as Hex;

    // Balance cannot cover gas
    mockGetBalance.mockResolvedValueOnce(10_000n * 1_000_000_000n);
    mockGetGasPrice.mockResolvedValueOnce(1_000_000_000n);
    await expect(fastWalletWithdrawEth(dest, chainId, rpcUrl)).rejects.toThrow(/gas/i);
    expect(mockSendTransaction).not.toHaveBeenCalled();

    // Sufficient balance: 1 ETH, gasPrice 1 gwei -> gasLimit 25,200 -> gasCost 25,200 gwei
    const oneEth = 1_000_000_000_000_000_000n;
    const gasPrice = 1_000_000_000n;
    mockGetBalance.mockResolvedValueOnce(oneEth);
    mockGetGasPrice.mockResolvedValueOnce(gasPrice);
    mockSendTransaction.mockResolvedValueOnce(txHash);

    const res = await fastWalletWithdrawEth(dest, chainId, rpcUrl);
    expect(res.hash).toBe(txHash);
    const expectedValue = oneEth - 25_200n * gasPrice;
    expect(mockSendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        to: dest,
        value: expectedValue,
        gas: 25_200n,
        gasPrice,
      }),
    );
    expect(res.amountEth).toBeCloseTo(Number(expectedValue) / 1e18, 12);
  });
});
