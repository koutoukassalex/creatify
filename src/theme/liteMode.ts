import { useSyncExternalStore } from 'react';
import { kvGet, kvSet } from '../data/db';
import { log } from '../data/applog';
import { getPerfFlags, setPerfFlagsQuiet, type PerfFlag } from '../debug/perfFlags';

const KEY = 'zyx.liteMode';
const PREV_KEY = 'zyx.litePrevPerf';
const LITE_OFF_FLAGS: PerfFlag[] = ['headerBlur', 'heroMask', 'frostBlur', 'alex', 'ambient'];

type SavedFlags = Partial<Record<PerfFlag, boolean>>;

let loaded = false;
let lite = false;
const subs = new Set<() => void>();

function load(): boolean {
  if (loaded) return lite;
  loaded = true;
  try {
    lite = kvGet<boolean>(KEY) === true;
    if (lite) {
      applyPerfOverride(true);
    }
  } catch {
    lite = false;
  }
  return lite;
}

function applyPerfOverride(on: boolean) {
  if (on) {
    const cur = getPerfFlags();
    const prev: SavedFlags = {};
    for (const k of LITE_OFF_FLAGS) prev[k] = cur[k];
    try {
      kvSet(PREV_KEY, prev);
    } catch {}
    setPerfFlagsQuiet({
      headerBlur: false,
      heroMask: false,
      frostBlur: false,
      alex: false,
      ambient: false,
    });
    try {
      const Img = require('expo-image') as typeof import('expo-image');
      void Img.Image?.clearMemoryCache?.().catch(() => {});
    } catch {}
  } else {
    let prev: SavedFlags | null = null;
    try {
      prev = kvGet<SavedFlags>(PREV_KEY);
    } catch {}
    setPerfFlagsQuiet({
      headerBlur: prev?.headerBlur ?? true,
      heroMask: prev?.heroMask ?? true,
      frostBlur: prev?.frostBlur ?? true,
      alex: prev?.alex ?? true,
      ambient: prev?.ambient ?? true,
    });
  }
}

export function isLiteMode(): boolean {
  return load();
}

export function setLiteMode(on: boolean) {
  const next = !!on;
  if (load() === next) return;
  lite = next;
  try {
    kvSet(KEY, next);
  } catch {}
  applyPerfOverride(next);
  log('ui', `lite mode: ${next ? 'ON (low-end RAM/GPU saving)' : 'OFF'}`);
  subs.forEach((cb) => cb());
}

export function useLiteMode(): boolean {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => load()
  );
}
