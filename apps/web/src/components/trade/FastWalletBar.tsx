import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { isAddress, type Address, type Hex } from 'viem';
import { BUILD_CHAIN_ID } from '../../lib/chain';
import { BUILD_NETWORK } from '../../lib/deployment';
import {
  exportPrivateKey,
  fastWalletWithdrawEth,
  MIN_PIN_LENGTH,
  useFastWallet,
} from '../../lib/fastWallet';
import { IconBolt, IconCheck, IconCopy, IconLock } from '../icons';
import './fast-wallet.css';

export interface FastWalletBarProps {
  /** Connected main wallet address; pre-fills the Withdraw all destination. */
  mainWallet?: string;
  /** Chain ID for balance reads and ETH withdrawal (defaults to this build's chain). */
  chainId?: number;
  /** RPC URL for balance reads and ETH withdrawal (defaults to this build's public RPC). */
  rpcUrl?: string;
  /** Native asset symbol (defaults to this build's native symbol, e.g. ETH). */
  nativeSymbol?: string;
  /** Optional callback invoked when the 1-click toggle changes. */
  onToggle?: (enabled: boolean) => void;
  /** Initial expanded state for the setup drawer (defaults to false). */
  defaultSetupOpen?: boolean;
  /** Initial expanded state for the Manage drawer (defaults to false). */
  defaultManageOpen?: boolean;
}

function shortAddress(address: string): string {
  return address.length > 10 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

function formatEthBalance(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (value < 0.0001) return '<0.0001';
  return value.toFixed(value >= 1 ? 4 : 5).replace(/\.?0+$/, '');
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* clipboard blocked */
  }
  return false;
}

export function FastWalletBar({
  mainWallet,
  chainId = BUILD_CHAIN_ID,
  rpcUrl = BUILD_NETWORK.publicRpcUrl,
  nativeSymbol = BUILD_NETWORK.nativeSymbol,
  onToggle,
  defaultSetupOpen = false,
  defaultManageOpen = false,
}: FastWalletBarProps) {
  const {
    hasVault,
    address,
    unlocked,
    enabled,
    balanceEth,
    busy,
    error,
    create,
    unlock,
    lock,
    setEnabled,
    wipe,
    refreshBalance,
  } = useSyncExternalStore(useFastWallet.subscribe, useFastWallet.getState, useFastWallet.getState);

  const [setupOpen, setSetupOpen] = useState(defaultSetupOpen);
  const [manageOpen, setManageOpen] = useState(defaultManageOpen);

  // Setup PIN form state
  const [setupPin, setSetupPin] = useState('');
  const [setupConfirm, setSetupConfirm] = useState('');
  const [setupError, setSetupError] = useState<string | null>(null);

  // Unlock PIN form state
  const [unlockPin, setUnlockPin] = useState('');

  // Copy feedback
  const [copiedAddr, setCopiedAddr] = useState(false);

  // Withdraw state
  const [withdrawTo, setWithdrawTo] = useState(mainWallet ?? '');
  const [withdrawDirty, setWithdrawDirty] = useState(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [withdrawResult, setWithdrawResult] = useState<string | null>(null);

  // Export key state
  const [exportPin, setExportPin] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<Hex | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  // Delete two-click confirmation state
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Keep withdraw destination synced to connected main wallet unless user edited it.
  useEffect(() => {
    if (!withdrawDirty && mainWallet) {
      setWithdrawTo(mainWallet);
    }
  }, [mainWallet, withdrawDirty]);

  // Refresh live native balance whenever fast wallet is unlocked.
  useEffect(() => {
    if (!unlocked || !address) return;
    void refreshBalance(rpcUrl);
  }, [unlocked, address, rpcUrl, refreshBalance]);

  // Clear sensitive transient UI state whenever wallet locks or Manage collapses.
  useEffect(() => {
    if (!unlocked || !manageOpen) {
      setRevealedKey(null);
      setExportPin('');
      setExportError(null);
      setCopiedKey(false);
      setConfirmDelete(false);
    }
  }, [unlocked, manageOpen]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setSetupError(null);
    const trimmed = setupPin.trim();
    if (trimmed.length < MIN_PIN_LENGTH) {
      setSetupError(`PIN must be at least ${MIN_PIN_LENGTH} characters.`);
      return;
    }
    if (setupConfirm.trim() !== trimmed) {
      setSetupError('PINs do not match.');
      return;
    }
    try {
      await create(trimmed);
      setSetupPin('');
      setSetupConfirm('');
      setSetupOpen(false);
      onToggle?.(true);
    } catch (err) {
      setSetupError(err instanceof Error ? err.message : 'Could not create fast wallet.');
    }
  };

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = unlockPin.trim();
    if (trimmed.length < 4) return;
    try {
      await unlock(trimmed);
      setUnlockPin('');
      onToggle?.(true);
    } catch {
      // Store already populates `error`.
    }
  };

  const handleToggle = () => {
    const next = !enabled;
    setEnabled(next);
    onToggle?.(next);
  };

  const handleLock = () => {
    setRevealedKey(null);
    setManageOpen(false);
    setConfirmDelete(false);
    lock();
    onToggle?.(false);
  };

  const handleCopyAddress = async () => {
    if (!address) return;
    const ok = await copyText(address);
    if (ok) {
      setCopiedAddr(true);
      setTimeout(() => setCopiedAddr(false), 1800);
    }
  };

  const handleWithdraw = async (e: FormEvent) => {
    e.preventDefault();
    setWithdrawError(null);
    setWithdrawResult(null);
    const dest = withdrawTo.trim();
    if (!isAddress(dest)) {
      setWithdrawError('Enter a valid 0x destination address.');
      return;
    }
    setWithdrawBusy(true);
    try {
      const { hash, amountEth } = await fastWalletWithdrawEth(dest as Address, chainId, rpcUrl);
      setWithdrawResult(`Sent ${formatEthBalance(amountEth)} ${nativeSymbol} (${shortAddress(hash)})`);
      void refreshBalance(rpcUrl);
    } catch (err) {
      setWithdrawError(err instanceof Error ? err.message : 'Withdrawal failed.');
    } finally {
      setWithdrawBusy(false);
    }
  };

  const handleExport = async (e: FormEvent) => {
    e.preventDefault();
    setExportError(null);
    const trimmed = exportPin.trim();
    if (trimmed.length < 4) {
      setExportError('Enter your PIN (4+ characters).');
      return;
    }
    setExportBusy(true);
    try {
      const pk = await exportPrivateKey(trimmed);
      setRevealedKey(pk);
      setExportPin('');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Incorrect PIN.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleCopyKey = async () => {
    if (!revealedKey) return;
    const ok = await copyText(revealedKey);
    if (ok) {
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 1800);
    }
  };

  const handleDelete = () => {
    setRevealedKey(null);
    setExportPin('');
    setUnlockPin('');
    setSetupPin('');
    setSetupConfirm('');
    setWithdrawResult(null);
    setWithdrawError(null);
    setConfirmDelete(false);
    setManageOpen(false);
    setSetupOpen(false);
    wipe();
    onToggle?.(false);
  };

  // State 1: No vault exists yet.
  if (!hasVault) {
    return (
      <section className="fwb" aria-label="Fast wallet">
        <div className="fwb-row">
          <span className="fwb-title">
            <IconBolt size={13} />
            <span>Fast wallet (1-click)</span>
          </span>
          <button
            type="button"
            className="fwb-btn"
            aria-expanded={setupOpen}
            onClick={() => {
              setSetupOpen(open => !open);
              setSetupError(null);
            }}
          >
            {setupOpen ? 'Cancel' : 'Set up'}
          </button>
        </div>

        {setupOpen && (
          <form className="fwb-drawer" onSubmit={e => void handleCreate(e)}>
            <p className="fwb-note">
              Encrypted locally in this browser. EKO never sees your key. Fund with small trench amounts only.
            </p>
            <input
              type="password"
              className="fwb-input"
              autoComplete="new-password"
              minLength={4}
              placeholder={`PIN (${MIN_PIN_LENGTH}+ characters)`}
              aria-label="Choose a PIN"
              value={setupPin}
              onChange={e => setSetupPin(e.target.value)}
              disabled={busy}
            />
            <input
              type="password"
              className="fwb-input"
              autoComplete="new-password"
              minLength={4}
              placeholder="Confirm PIN"
              aria-label="Confirm PIN"
              value={setupConfirm}
              onChange={e => setSetupConfirm(e.target.value)}
              disabled={busy}
            />
            <button
              type="submit"
              className="fwb-btn fwb-btn-primary"
              disabled={busy || setupPin.trim().length < 4}
            >
              {busy ? 'Encrypting…' : 'Create fast wallet'}
            </button>
            {(setupError ?? error) && (
              <p className="fwb-err" role="alert">
                {setupError ?? error}
              </p>
            )}
          </form>
        )}
      </section>
    );
  }

  // State 2: Vault exists & locked.
  if (!unlocked) {
    return (
      <section className="fwb" aria-label="Fast wallet">
        <div className="fwb-row">
          <span className="fwb-title">
            <IconLock size={12} />
            <span>
              Fast wallet · <span className="fwb-addr-inline">{address ? shortAddress(address) : '—'}</span> · Locked
            </span>
          </span>
        </div>

        <form className="fwb-inline-form" onSubmit={e => void handleUnlock(e)}>
          <input
            type="password"
            className="fwb-input"
            autoComplete="current-password"
            minLength={4}
            placeholder="PIN"
            aria-label="Fast wallet PIN"
            value={unlockPin}
            onChange={e => setUnlockPin(e.target.value)}
            disabled={busy}
          />
          <button
            type="submit"
            className="fwb-btn fwb-btn-primary"
            disabled={busy || unlockPin.trim().length < 4}
          >
            {busy ? 'Unlocking…' : 'Unlock'}
          </button>
        </form>

        {error && (
          <p className="fwb-err" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }

  // State 3: Vault exists & unlocked.
  return (
    <section className={`fwb${enabled ? ' fwb-active' : ''}`} aria-label="Fast wallet">
      <div className="fwb-row">
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          className="fwb-switch"
          onClick={handleToggle}
        >
          <IconBolt size={12} />
          <span>Use Fast Wallet (1-click)</span>
          <span className="fwb-switch-pill">{enabled ? 'On' : 'Off'}</span>
        </button>

        <div className="fwb-actions">
          <button type="button" className="fwb-btn" onClick={handleLock}>
            Lock
          </button>
          <button
            type="button"
            className="fwb-btn"
            aria-expanded={manageOpen}
            onClick={() => setManageOpen(open => !open)}
          >
            {manageOpen ? 'Done' : 'Manage'}
          </button>
        </div>
      </div>

      <div className="fwb-meta">
        <span className="fwb-bal">
          {balanceEth !== null ? `${formatEthBalance(balanceEth)} ${nativeSymbol}` : `— ${nativeSymbol}`}
        </span>
        {address && (
          <button
            type="button"
            className="fwb-copy"
            title="Copy fast wallet address to fund it"
            onClick={() => void handleCopyAddress()}
          >
            {copiedAddr ? <IconCheck size={11} /> : <IconCopy size={11} />}
            <span>{copiedAddr ? 'Copied' : shortAddress(address)}</span>
          </button>
        )}
      </div>

      {manageOpen && (
        <div className="fwb-drawer">
          {/* Withdraw all ETH */}
          <form className="fwb-section" onSubmit={e => void handleWithdraw(e)}>
            <span className="fwb-label">Withdraw all {nativeSymbol}</span>
            <div className="fwb-inline-form">
              <input
                type="text"
                className="fwb-input"
                placeholder="0x… destination address"
                aria-label="Withdrawal destination address"
                value={withdrawTo}
                onChange={e => {
                  setWithdrawDirty(true);
                  setWithdrawTo(e.target.value);
                }}
                disabled={withdrawBusy}
              />
              <button
                type="submit"
                className="fwb-btn fwb-btn-primary"
                disabled={withdrawBusy || withdrawTo.trim().length === 0}
              >
                {withdrawBusy ? 'Sending…' : 'Withdraw all'}
              </button>
            </div>
            {withdrawError && (
              <p className="fwb-err" role="alert">
                {withdrawError}
              </p>
            )}
            {withdrawResult && (
              <p className="fwb-ok" role="status">
                {withdrawResult}
              </p>
            )}
          </form>

          {/* Export private key */}
          <div className="fwb-section">
            <span className="fwb-label">Export key</span>
            {revealedKey ? (
              <div className="fwb-key-box">
                <code className="fwb-key-code">{revealedKey}</code>
                <div className="fwb-actions">
                  <button type="button" className="fwb-btn" onClick={() => void handleCopyKey()}>
                    {copiedKey ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    type="button"
                    className="fwb-btn"
                    onClick={() => {
                      setRevealedKey(null);
                      setCopiedKey(false);
                    }}
                  >
                    Hide
                  </button>
                </div>
              </div>
            ) : (
              <form className="fwb-inline-form" onSubmit={e => void handleExport(e)}>
                <input
                  type="password"
                  className="fwb-input"
                  autoComplete="current-password"
                  minLength={4}
                  placeholder="Re-enter PIN"
                  aria-label="PIN to export key"
                  value={exportPin}
                  onChange={e => setExportPin(e.target.value)}
                  disabled={exportBusy}
                />
                <button
                  type="submit"
                  className="fwb-btn"
                  disabled={exportBusy || exportPin.trim().length < 4}
                >
                  {exportBusy ? 'Checking…' : 'Reveal'}
                </button>
              </form>
            )}
            {exportError && (
              <p className="fwb-err" role="alert">
                {exportError}
              </p>
            )}
          </div>

          {/* Delete wallet */}
          <div className="fwb-section">
            <span className="fwb-label">Delete wallet</span>
            {confirmDelete ? (
              <div className="fwb-confirm">
                <p>Make sure you withdrew or backed up your key first.</p>
                <div className="fwb-actions">
                  <button type="button" className="fwb-btn fwb-btn-danger" onClick={handleDelete}>
                    Confirm delete
                  </button>
                  <button type="button" className="fwb-btn" onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  className="fwb-btn fwb-btn-danger"
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete wallet
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
