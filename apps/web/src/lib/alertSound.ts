import { create } from 'zustand';

export const ALERT_SOUND_KEY = 'eko.alertSound';

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

function readInitial(): boolean {
  try { return storage()?.getItem(ALERT_SOUND_KEY) === '1'; } catch { return false; }
}

function writeValue(v: boolean) {
  try { storage()?.setItem(ALERT_SOUND_KEY, v ? '1' : '0'); } catch { /* ignore private storage */ }
}

let sharedCtx: AudioContext | null = null;
const lastPlayed = new Map<string, number>();

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    if (!sharedCtx || sharedCtx.state === 'closed') sharedCtx = new Ctor();
    if (sharedCtx.state === 'suspended') void sharedCtx.resume().catch(() => undefined);
    return sharedCtx;
  } catch {
    return null;
  }
}

function playTone(ctx: AudioContext, freq: number, startSec: number, durationSec: number, peakGain: number) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, startSec);
  gain.gain.setValueAtTime(0.0001, startSec);
  gain.gain.linearRampToValueAtTime(peakGain, startSec + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startSec + durationSec);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startSec);
  osc.stop(startSec + durationSec + 0.02);
}

/** Soft single confirmation tick played only when the user explicitly toggles sound ON. */
export function playConfirmTick(): boolean {
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    playTone(ctx, 587.33, ctx.currentTime, 0.09, 0.06);
    return true;
  } catch {
    return false;
  }
}

/** Distinct 2-tone descending synth chime for Danger flips on watched or open coins (pure Web Audio, zero assets). */
export function playDangerChime(): boolean {
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    const now = ctx.currentTime;
    playTone(ctx, 659.25, now, 0.14, 0.11);
    playTone(ctx, 440.0, now + 0.15, 0.19, 0.12);
    return true;
  } catch {
    return false;
  }
}

/** Plays the Danger chime only when opt-in audio is enabled, deduplicated per key over `cooldownMs`. */
export function maybePlayDangerChime(key: string, cooldownMs = 30_000, nowMs = Date.now()): boolean {
  if (!useAlertSound.getState().enabled) return false;
  const k = key.toLowerCase();
  const prev = lastPlayed.get(k);
  if (prev !== undefined && nowMs - prev < cooldownMs) return false;
  lastPlayed.set(k, nowMs);
  if (lastPlayed.size > 200) {
    const oldest = lastPlayed.keys().next().value;
    if (oldest !== undefined) lastPlayed.delete(oldest);
  }
  return playDangerChime();
}

/** Test-only helper to reset deduplication history between unit tests. */
export function resetAlertSoundCooldowns() {
  lastPlayed.clear();
}

interface AlertSoundState {
  enabled: boolean;
  setEnabled(v: boolean): void;
  toggle(): void;
}

/** Opt-in Danger alert sound preference — muted by default until the trader enables it. */
export const useAlertSound = create<AlertSoundState>((set, get) => ({
  enabled: readInitial(),
  setEnabled(v) {
    writeValue(v);
    set({ enabled: v });
    if (v) playConfirmTick();
  },
  toggle() {
    const next = !get().enabled;
    writeValue(next);
    set({ enabled: next });
    if (next) playConfirmTick();
  },
}));
