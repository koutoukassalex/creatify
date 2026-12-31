import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';
import { log } from '../data/applog';

export type SpotifyWebReadyEvent = { deviceId: string };
export type SpotifyWebErrorEvent = { code: string; message: string };
export type SpotifyWebStateEvent = {
  paused: boolean;
  loading: boolean;
  positionMs: number;
  durationMs: number;
  trackUri: string;
  trackName: string;
  artistName: string;
  trackEnded: boolean;
};

type Sub = { remove: () => void };

interface NativeSpotifyWebView {
  isAvailable(): Promise<{ supported: boolean; widevine: boolean }>;
  initialize(token: string, deviceName: string): Promise<boolean>;
  updateToken(token: string): Promise<boolean>;
  activate(): Promise<boolean>;
  pause(): Promise<boolean>;
  resume(): Promise<boolean>;
  seek(positionMs: number): Promise<boolean>;
  setVolume(volume: number): Promise<boolean>;
  pollState(): Promise<boolean>;
  startLoopbackOAuth?(host: string, port: number, expectedPath: string, appRedirectUri: string): Promise<boolean>;
  stopLoopbackOAuth?(): Promise<boolean>;
  openOAuthModal?(authUrl: string, redirectUri: string, appRedirectUri: string): Promise<boolean>;
  closeOAuthModal?(): Promise<boolean>;
  destroy(): Promise<boolean>;
  addListener?: (event: string, listener: (payload: any) => void) => Sub;
}

const native =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<NativeSpotifyWebView>('SpotifyWebViewPlayer')
    : null;

export function hasSpotifyWebViewNative(): boolean {
  return !!native;
}

export async function getSpotifyWebViewCapability(): Promise<{ supported: boolean; widevine: boolean }> {
  if (!native) return { supported: false, widevine: false };
  try {
    return await native.isAvailable();
  } catch {
    return { supported: false, widevine: false };
  }
}

let activeDeviceId: string | null = null;
let lastErrorCode: string | null = null;
let initPromise: Promise<string | null> | null = null;
let attachedListeners = false;

const readyWaiters = new Set<(id: string | null) => void>();
const stateListeners = new Set<(state: SpotifyWebStateEvent) => void>();
const errorListeners = new Set<(err: SpotifyWebErrorEvent) => void>();

function ensureListeners() {
  if (!native || attachedListeners || typeof native.addListener !== 'function') return;
  attachedListeners = true;
  native.addListener('onSpotifyReady', (ev: SpotifyWebReadyEvent) => {
    activeDeviceId = ev.deviceId || null;
    lastErrorCode = null;
    log('music', `spotify webview ready: device ${activeDeviceId ? activeDeviceId.slice(0, 8) + '…' : 'none'}`);
    for (const cb of [...readyWaiters]) cb(activeDeviceId);
    readyWaiters.clear();
  });
  native.addListener('onSpotifyNotReady', () => {
    activeDeviceId = null;
    log('music', 'spotify webview not ready');
  });
  native.addListener('onSpotifyError', (ev: SpotifyWebErrorEvent) => {
    lastErrorCode = ev.code || 'unknown';
    log('error', `spotify webview error (${lastErrorCode}): ${ev.message}`);
    if (lastErrorCode === 'account_error' || lastErrorCode === 'initialization_error' || lastErrorCode === 'authentication_error') {
      for (const cb of [...readyWaiters]) cb(null);
      readyWaiters.clear();
    }
    for (const cb of errorListeners) cb(ev);
  });
  native.addListener('onSpotifyState', (ev: SpotifyWebStateEvent) => {
    for (const cb of stateListeners) cb(ev);
  });
}

export function onSpotifyWebState(cb: (state: SpotifyWebStateEvent) => void): () => void {
  ensureListeners();
  stateListeners.add(cb);
  return () => stateListeners.delete(cb);
}

export function onSpotifyWebError(cb: (err: SpotifyWebErrorEvent) => void): () => void {
  ensureListeners();
  errorListeners.add(cb);
  return () => errorListeners.delete(cb);
}

export function getActiveSpotifyDeviceId(): string | null {
  return activeDeviceId;
}

export function getLastSpotifyWebError(): string | null {
  return lastErrorCode;
}

/**
 * Boots the hidden 1x1 Android Widevine WebView with Spotify's official Web Playback SDK
 * and resolves with its registered Spotify Connect `device_id`, or `null` if unavailable.
 */
export async function ensureSpotifyWebPlayer(token: string, deviceName = 'ZYX Player (Android)'): Promise<string | null> {
  if (!native || !token) return null;
  ensureListeners();
  if (activeDeviceId) {
    await native.updateToken(token).catch(() => {});
    return activeDeviceId;
  }
  if (initPromise) return initPromise;

  initPromise = new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (id: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      readyWaiters.delete(finish);
      initPromise = null;
      resolve(id);
    };
    const timer = setTimeout(() => finish(activeDeviceId), 12000);
    readyWaiters.add(finish);
    native
      .initialize(token, deviceName)
      .catch((e) => {
        log('error', `spotify webview initialize failed: ${String(e)}`);
        finish(null);
      });
  });
  return initPromise;
}

export async function updateSpotifyWebToken(token: string): Promise<void> {
  if (!native || !token) return;
  await native.updateToken(token).catch(() => {});
}

export async function activateSpotifyWebPlayer(): Promise<void> {
  if (!native) return;
  await native.activate().catch(() => {});
}

export async function pauseSpotifyWebPlayer(): Promise<void> {
  if (!native) return;
  await native.pause().catch(() => {});
}

export async function resumeSpotifyWebPlayer(): Promise<void> {
  if (!native) return;
  await native.resume().catch(() => {});
}

export async function seekSpotifyWebPlayer(positionMs: number): Promise<void> {
  if (!native) return;
  await native.seek(positionMs).catch(() => {});
}

export async function setSpotifyWebVolume(volume: number): Promise<void> {
  if (!native) return;
  await native.setVolume(volume).catch(() => {});
}

export async function destroySpotifyWebPlayer(): Promise<void> {
  activeDeviceId = null;
  lastErrorCode = null;
  initPromise = null;
  if (!native) return;
  await native.destroy().catch(() => {});
}

export async function runSpotifyOAuthViaLoopback(
  authUrl: string,
  loopback: { host: string; port: number; path: string },
  appRedirectUri: string,
  launchBrowser: () => Promise<{ type?: string; url?: string }>,
): Promise<string | null> {
  const mod = native;
  const startLoopback = mod?.startLoopbackOAuth?.bind(mod);
  const stopLoopback = mod?.stopLoopbackOAuth?.bind(mod);
  const addListener = mod?.addListener?.bind(mod);
  if (!mod || !startLoopback || !addListener) {
    return null;
  }
  return new Promise<string | null>((resolve, reject) => {
    let settled = false;
    let sub: Sub | null = null;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      sub?.remove();
      void stopLoopback?.().catch(() => {});
      resolve(url);
    };
    sub = addListener('onSpotifyOAuthCallback', (ev: { url?: string; error?: string }) => {
      finish(ev?.url ?? null);
    });
    startLoopback(loopback.host, loopback.port, loopback.path, appRedirectUri)
      .then(() =>
        launchBrowser()
          .catch(() => ({ type: 'cancel' as const }))
          .then((res) => {
            if (settled) return;
            if (res?.type === 'success' && res.url) {
              finish(res.url);
              return;
            }
            // Brief grace window in case the local loopback socket delivers the callback just as Custom Tabs closes.
            setTimeout(() => {
              if (!settled) finish(null);
            }, 450);
          }),
      )
      .catch((e) => {
        if (!settled) {
          settled = true;
          sub?.remove();
          void stopLoopback?.().catch(() => {});
          reject(e);
        }
      });
  });
}

export async function runSpotifyOAuthInWebView(
  authUrl: string,
  redirectUri: string,
  appRedirectUri: string,
): Promise<{ url: string | null; unavailable?: boolean }> {
  const mod = native;
  const openModal = mod?.openOAuthModal?.bind(mod);
  const addListener = mod?.addListener?.bind(mod);
  if (!mod || !openModal || !addListener) {
    return { url: null, unavailable: true };
  }
  return new Promise<{ url: string | null; unavailable?: boolean }>((resolve) => {
    let settled = false;
    let sub: Sub | null = null;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      sub?.remove();
      resolve({ url });
    };
    sub = addListener('onSpotifyOAuthCallback', (ev: { url?: string; error?: string }) => {
      finish(ev?.url ?? null);
    });
    openModal(authUrl, redirectUri, appRedirectUri).catch((e) => {
      log('error', `spotify in-app OAuth failed: ${String(e)}`);
      finish(null);
    });
  });
}
