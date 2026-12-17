import { create } from 'zustand';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatEther,
  isAddress,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from 'viem';
import { http } from 'wagmi';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { MeSchema, SIWE_STATEMENT, SiweNonceSchema } from '@eko/shared';
import { fetchParsed } from './api';
import { BUILD_CHAIN_ID } from './chain';
import { BUILD_NETWORK } from './deployment';
import { capturedReferral, clearReferral } from './referral';
import { useApp } from '../store/app';
import { useShell } from '../store/shell';

/** localStorage key holding ONLY the AES-GCM encrypted burner vault (never plaintext keys). */
export const FAST_WALLET_STORAGE_KEY = 'eko.fastWallet.enc.v1';

/** Idle auto-lock timeout: 30 minutes of inactivity clears the decrypted account from memory. */
export const IDLE_LOCK_MS = 30 * 60_000;

const PBKDF2_ITERATIONS = 250_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
/** Minimum passphrase/PIN length for newly created fast-wallet vaults (resists offline GPU brute-force). */
export const MIN_PIN_LENGTH = 8;
/** Legacy floor for unlocking vaults created prior to the 8-character minimum so existing users are never locked out. */
const LEGACY_UNLOCK_MIN_LENGTH = 4;
const ETH_TRANSFER_GAS = 21_000n;
const GAS_HEADROOM_NUM = 120n;
const GAS_HEADROOM_DEN = 100n;
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

const permit2Abi = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    outputs: [],
    inputs: [
      { type: 'address', name: 'token' },
      { type: 'address', name: 'spender' },
      { type: 'uint160', name: 'amount' },
      { type: 'uint48', name: 'expiration' },
    ],
  },
] as const;

export interface EncryptedFastWallet {
  version: 1;
  address: Address;
  saltB64: string;
  ivB64: string;
  ctB64: string;
}

export interface FastWalletPublicState {
  hasVault: boolean;
  address: Address | null;
  unlocked: boolean;
  enabled: boolean;
  balanceEth: number | null;
  busy: boolean;
  error: string | null;
}

export interface FastWalletStore extends FastWalletPublicState {
  create: (pin: string) => Promise<Address>;
  unlock: (pin: string) => Promise<Address>;
  lock: () => void;
  setEnabled: (on: boolean) => void;
  wipe: () => void;
  refreshBalance: (rpcUrl: string) => Promise<number | null>;
}

// Unexported module-level closure state: decrypted signer NEVER enters Zustand, localStorage, or sessionStorage.
let unlockedAccount: PrivateKeyAccount | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is unavailable in this browser context.');
  return subtle;
}

function getStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function normalizePin(pin: string, minLength: number = MIN_PIN_LENGTH): string {
  const trimmed = pin.trim();
  if (trimmed.length < minLength) {
    throw new Error(`PIN must be at least ${minLength} characters.`);
  }
  return trimmed;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function buildVaultAad(address: Address): Uint8Array<ArrayBuffer> {
  return toArrayBufferView(new TextEncoder().encode(`${FAST_WALLET_STORAGE_KEY}:${address.toLowerCase()}`));
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function touchIdleTimer(): void {
  clearIdleTimer();
  if (!unlockedAccount) return;
  idleTimer = setTimeout(() => {
    useFastWallet.getState().lock();
  }, IDLE_LOCK_MS);
  if (typeof idleTimer === 'object' && idleTimer !== null && 'unref' in idleTimer) {
    (idleTimer as { unref?: () => void }).unref?.();
  }
}

function isEncryptedVault(value: unknown): value is EncryptedFastWallet {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    typeof v.address === 'string' &&
    isAddress(v.address) &&
    typeof v.saltB64 === 'string' &&
    v.saltB64.length > 0 &&
    typeof v.ivB64 === 'string' &&
    v.ivB64.length > 0 &&
    typeof v.ctB64 === 'string' &&
    v.ctB64.length > 0
  );
}

function readVault(): EncryptedFastWallet | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(FAST_WALLET_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isEncryptedVault(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeVault(vault: EncryptedFastWallet): void {
  const storage = getStorage();
  if (!storage) throw new Error('Browser storage is unavailable.');
  const payload: EncryptedFastWallet = {
    version: 1,
    address: vault.address,
    saltB64: vault.saltB64,
    ivB64: vault.ivB64,
    ctB64: vault.ctB64,
  };
  storage.setItem(FAST_WALLET_STORAGE_KEY, JSON.stringify(payload));
}

function removeVault(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(FAST_WALLET_STORAGE_KEY);
  } catch {
    /* ignore storage cleanup failures */
  }
}

async function deriveAesKey(
  pin: string,
  salt: Uint8Array<ArrayBuffer>,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const pinBytes = toArrayBufferView(new TextEncoder().encode(pin));
  try {
    const baseKey = await subtle.importKey('raw', pinBytes, 'PBKDF2', false, ['deriveKey']);
    return await subtle.deriveKey(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt,
        iterations: PBKDF2_ITERATIONS,
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage],
    );
  } finally {
    pinBytes.fill(0);
  }
}

async function encryptPrivateKey(privateKey: Hex, address: Address, pin: string): Promise<EncryptedFastWallet> {
  const subtle = getSubtle();
  const salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  const key = await deriveAesKey(pin, salt, 'encrypt');
  const plainBytes = toArrayBufferView(new TextEncoder().encode(privateKey));
  try {
    const ciphertext = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: buildVaultAad(address),
      },
      key,
      plainBytes,
    );
    return {
      version: 1,
      address,
      saltB64: bytesToBase64(salt),
      ivB64: bytesToBase64(iv),
      ctB64: bytesToBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    plainBytes.fill(0);
  }
}

async function decryptPrivateKey(vault: EncryptedFastWallet, pin: string): Promise<Hex> {
  const subtle = getSubtle();
  const salt = base64ToBytes(vault.saltB64);
  const iv = base64ToBytes(vault.ivB64);
  const ct = base64ToBytes(vault.ctB64);

  const key = await deriveAesKey(pin, salt, 'decrypt');
  let decryptedBytes: Uint8Array | null = null;
  try {
    const plainBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: buildVaultAad(vault.address),
      },
      key,
      ct,
    );
    decryptedBytes = new Uint8Array(plainBuffer);
    const decoded = new TextDecoder().decode(decryptedBytes);
    if (!PRIVATE_KEY_RE.test(decoded)) {
      throw new Error('Stored fast wallet data is invalid.');
    }
    const pk = decoded as Hex;
    const derived = privateKeyToAccount(pk);
    if (derived.address.toLowerCase() !== vault.address.toLowerCase()) {
      throw new Error('Stored fast wallet address mismatch.');
    }
    return pk;
  } catch (err) {
    if (err instanceof Error && (err.message.includes('invalid') || err.message.includes('mismatch'))) {
      throw err;
    }
    throw new Error('Incorrect PIN.');
  } finally {
    decryptedBytes?.fill(0);
  }
}

function makeFastChain(chainId: number, rpcUrl: string) {
  const isBuild = chainId === BUILD_CHAIN_ID;
  const nativeSymbol = isBuild ? BUILD_NETWORK.nativeSymbol : 'ETH';
  return defineChain({
    id: chainId,
    name: isBuild ? BUILD_NETWORK.name : `Chain ${chainId}`,
    nativeCurrency: {
      name: nativeSymbol === 'ETH' ? 'Ether' : nativeSymbol,
      symbol: nativeSymbol,
      decimals: 18,
    },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const initialVault = readVault();

/**
 * Zustand store for public fast-wallet metadata and vault actions.
 * NEVER stores private keys, PINs, or PrivateKeyAccount instances.
 */
export const useFastWallet = create<FastWalletStore>((set, get) => ({
  hasVault: Boolean(initialVault),
  address: initialVault?.address ?? null,
  unlocked: false,
  enabled: false,
  balanceEth: null,
  busy: false,
  error: null,

  async create(pin: string): Promise<Address> {
    set({ busy: true, error: null });
    try {
      const normalized = normalizePin(pin, MIN_PIN_LENGTH);
      const pk = generatePrivateKey();
      const account = privateKeyToAccount(pk);
      const vault = await encryptPrivateKey(pk, account.address, normalized);
      writeVault(vault);
      unlockedAccount = account;
      touchIdleTimer();
      set({
        hasVault: true,
        address: account.address,
        unlocked: true,
        enabled: true,
        balanceEth: null,
        busy: false,
        error: null,
      });
      return account.address;
    } catch (err) {
      const message = errorMessage(err, 'Could not create fast wallet.');
      set({ busy: false, error: message });
      throw new Error(message);
    }
  },

  async unlock(pin: string): Promise<Address> {
    set({ busy: true, error: null });
    try {
      const normalized = normalizePin(pin, LEGACY_UNLOCK_MIN_LENGTH);
      const vault = readVault();
      if (!vault) {
        set({ hasVault: false, address: null, unlocked: false, enabled: false });
        throw new Error('No fast wallet found in this browser.');
      }
      const pk = await decryptPrivateKey(vault, normalized);
      const account = privateKeyToAccount(pk);
      unlockedAccount = account;
      touchIdleTimer();
      set({
        hasVault: true,
        address: account.address,
        unlocked: true,
        enabled: true,
        busy: false,
        error: null,
      });
      return account.address;
    } catch (err) {
      const message = errorMessage(err, 'Could not unlock fast wallet.');
      set({ busy: false, error: message });
      throw new Error(message);
    }
  },

  lock(): void {
    unlockedAccount = null;
    clearIdleTimer();
    const vault = readVault();
    set({
      hasVault: Boolean(vault),
      address: vault?.address ?? get().address,
      unlocked: false,
      enabled: false,
      error: null,
    });
  },

  setEnabled(on: boolean): void {
    if (!on) {
      set({ enabled: false });
      return;
    }
    if (!unlockedAccount || !get().unlocked) {
      set({ enabled: false, error: 'Unlock your fast wallet first.' });
      return;
    }
    touchIdleTimer();
    set({ enabled: true, error: null });
  },

  wipe(): void {
    unlockedAccount = null;
    clearIdleTimer();
    removeVault();
    set({
      hasVault: false,
      address: null,
      unlocked: false,
      enabled: false,
      balanceEth: null,
      busy: false,
      error: null,
    });
  },

  async refreshBalance(rpcUrl: string): Promise<number | null> {
    const address = get().address ?? readVault()?.address ?? null;
    if (!address) {
      set({ balanceEth: null });
      return null;
    }
    try {
      const publicClient = createPublicClient({ transport: http(rpcUrl) });
      const wei = await publicClient.getBalance({ address });
      const eth = Number(formatEther(wei));
      if (get().address?.toLowerCase() === address.toLowerCase()) {
        set({ balanceEth: Number.isFinite(eth) ? eth : null });
      }
      return Number.isFinite(eth) ? eth : null;
    } catch {
      return null;
    }
  },
}));

/**
 * Re-verifies the user's PIN directly against the encrypted vault in storage before returning the raw private key.
 * Never returns a key without re-authenticating the PIN.
 */
export async function exportPrivateKey(pin: string): Promise<Hex> {
  const normalized = normalizePin(pin, LEGACY_UNLOCK_MIN_LENGTH);
  const vault = readVault();
  if (!vault) throw new Error('No fast wallet found in this browser.');
  const pk = await decryptPrivateKey(vault, normalized);
  if (unlockedAccount) touchIdleTimer();
  return pk;
}

/**
 * Returns the currently unlocked in-memory PrivateKeyAccount and resets the idle auto-lock timer.
 * Returns null if the fast wallet is locked or not created.
 */
export function getUnlockedFastAccount(): PrivateKeyAccount | null {
  if (!unlockedAccount) return null;
  touchIdleTimer();
  return unlockedAccount;
}

/**
 * Sign-In With Ethereum using the in-memory fast wallet signer (zero wallet popups).
 * Mirrors apps/web/src/lib/trade.ts SIWE flow.
 */
export async function fastWalletSiweSignIn(chainId: number = BUILD_CHAIN_ID): Promise<void> {
  const account = getUnlockedFastAccount();
  if (!account) throw new Error('Unlock your fast wallet first.');

  const { nonce, domain, uri, issuedAt, expirationTime } = await fetchParsed(
    '/auth/siwe/nonce',
    SiweNonceSchema,
    { method: 'POST' },
  );

  const message = createSiweMessage({
    domain,
    address: account.address,
    statement: SIWE_STATEMENT,
    uri,
    version: '1',
    chainId,
    nonce,
    issuedAt: new Date(issuedAt),
    expirationTime: new Date(expirationTime),
  });

  const signature = await account.signMessage({ message });

  const current = getUnlockedFastAccount();
  if (!current || current.address.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error('Fast wallet was locked before sign-in completed.');
  }

  const ref = capturedReferral();
  const verifiedMe = await fetchParsed('/auth/siwe/verify', MeSchema, {
    body: { message, signature, ...(ref ? { ref } : {}) },
  });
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
  const sessionSync = Promise.resolve(useApp.getState().refreshSession()).catch(() => undefined);
  useShell.getState().realtime?.reconnect();
  void sessionSync;
}

/** Sends a raw transaction signed locally by the unlocked fast wallet. */
export async function fastWalletSendTx(
  tx: { to: Address; data: Hex; value: string; chainId: number },
  rpcUrl: string,
): Promise<Hex> {
  const account = getUnlockedFastAccount();
  if (!account) throw new Error('Unlock your fast wallet first.');

  const chain = makeFastChain(tx.chainId, rpcUrl);
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) });
  return walletClient.sendTransaction({
    account,
    chain,
    to: tx.to,
    data: tx.data,
    value: BigInt(tx.value),
  });
}

/** Signs and broadcasts an exact ERC-20 approval and waits for confirmation. */
export async function fastWalletApproveToken(
  step: { token: string; spender: string; amount: string },
  chainId: number,
  rpcUrl: string,
): Promise<Hex> {
  const account = getUnlockedFastAccount();
  if (!account) throw new Error('Unlock your fast wallet first.');

  const chain = makeFastChain(chainId, rpcUrl);
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });

  const hash = await walletClient.writeContract({
    account,
    chain,
    address: step.token as Address,
    abi: erc20Abi,
    functionName: 'approve',
    args: [step.spender as Address, BigInt(step.amount)],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash, checkReplacement: false, pollingInterval: 250 });
  if (receipt.status !== 'success') throw new Error('Approval transaction reverted.');
  // Brief settle so load-balanced RPC replicas index the newly mined allowance before the server re-quotes.
  await new Promise((r) => setTimeout(r, 350));
  return hash;
}

/** Signs and broadcasts an exact, expiring Permit2 approval and waits for confirmation. */
export async function fastWalletApprovePermit2(
  step: { token: string; spender: string; amount: string; expiration?: number },
  permit2: string,
  chainId: number,
  rpcUrl: string,
): Promise<Hex> {
  if (step.expiration === undefined) throw new Error('Permit2 approval needs an expiration.');
  const account = getUnlockedFastAccount();
  if (!account) throw new Error('Unlock your fast wallet first.');

  const chain = makeFastChain(chainId, rpcUrl);
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });

  const hash = await walletClient.writeContract({
    account,
    chain,
    address: permit2 as Address,
    abi: permit2Abi,
    functionName: 'approve',
    args: [step.token as Address, step.spender as Address, BigInt(step.amount), step.expiration],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash, checkReplacement: false, pollingInterval: 250 });
  if (receipt.status !== 'success') throw new Error('Approval transaction reverted.');
  // Brief settle so load-balanced RPC replicas index the newly mined allowance before the server re-quotes.
  await new Promise((r) => setTimeout(r, 350));
  return hash;
}

/**
 * Sweeps the full native ETH balance (minus 21,000 gas with 20% headroom) to a destination address.
 * Throws a clear error if the balance cannot cover gas.
 */
export async function fastWalletWithdrawEth(
  to: Address,
  chainId: number,
  rpcUrl: string,
): Promise<{ hash: Hex; amountEth: number }> {
  if (!isAddress(to)) throw new Error('Enter a valid destination address.');
  const account = getUnlockedFastAccount();
  if (!account) throw new Error('Unlock your fast wallet first.');

  const chain = makeFastChain(chainId, rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) });

  const [balance, gasPrice] = await Promise.all([
    publicClient.getBalance({ address: account.address }),
    publicClient.getGasPrice(),
  ]);

  const gasLimit = (ETH_TRANSFER_GAS * GAS_HEADROOM_NUM) / GAS_HEADROOM_DEN;
  const gasCost = gasLimit * gasPrice;
  if (balance <= gasCost) {
    throw new Error('Balance is too low to cover network gas.');
  }

  const value = balance - gasCost;
  const hash = await walletClient.sendTransaction({
    account,
    chain,
    to,
    value,
    gas: gasLimit,
    gasPrice,
  });

  return { hash, amountEth: Number(formatEther(value)) };
}
