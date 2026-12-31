import { useMemo } from 'react';
import { Linking, Platform } from 'react-native';
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';
import { log } from '../data/applog';
import { kvGet, kvSet, useDbVersion } from '../data/db';
import {
  destroySpotifyWebPlayer,
  hasSpotifyWebViewNative,
  runSpotifyOAuthInWebView,
  runSpotifyOAuthViaLoopback,
} from './spotifyWebPlayer';

export type MusicAccountChoice = 'spotify' | 'ytmusic' | 'none';

export type SpotifyUser = {
  id: string;
  displayName: string;
  email?: string;
  product?: string; // 'premium' | 'free' | 'open'
  avatar?: string;
};

export type SpotifySession = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  clientId: string;
  user?: SpotifyUser;
  apiError?: { status: number; message: string };
};

const CHOICE_KEY = 'zyx.musicAccountChoice';
const SEEN_KEY = 'zyx.musicAccountSeen';
const CLIENT_KEY = 'zyx.spotifyClientId';
const REDIRECT_KEY = 'zyx.spotifyRedirectUri';
const IN_APP_AUTH_KEY = 'zyx.spotifyInAppAuth';
const SESSION_KEY = 'zyx.spotifySession';
const FALLBACK_KEY = 'zyx.spotifyFallbackToYt';

const SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-library-read',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-read-recently-played',
].join(' ');

function spotifyAppScheme(): string {
  let id = '';
  try {
    id = (require('expo-application') as typeof import('expo-application')).applicationId ?? '';
  } catch {}
  return id.endsWith('.zyx.lab') ? 'zyx-lab' : id.endsWith('.zyx.beta') ? 'zyx-beta' : 'zyx';
}

const APP_SCHEME = spotifyAppScheme();
export const DEFAULT_SPOTIFY_REDIRECT_URI = `${APP_SCHEME}://spotify-callback`;
export const SPOTIFY_LOOPBACK_REDIRECT_URI = 'http://127.0.0.1:8888/callback';
export const SPOTIFY_REDIRECT_URI = DEFAULT_SPOTIFY_REDIRECT_URI;

function defaultEnvClientId(): string {
  try {
    const envId = (process.env as Record<string, string | undefined>)?.EXPO_PUBLIC_SPOTIFY_CLIENT_ID;
    if (envId && envId.trim()) return envId.trim();
  } catch {}
  try {
    const C = (require('expo-constants') as typeof import('expo-constants')).default;
    const extraId = (C.expoConfig?.extra as { spotifyClientId?: string } | undefined)?.spotifyClientId;
    if (extraId && extraId.trim()) return extraId.trim();
  } catch {}
  return '';
}

function defaultEnvRedirectUri(): string {
  try {
    const envUri = (process.env as Record<string, string | undefined>)?.EXPO_PUBLIC_SPOTIFY_REDIRECT_URI;
    if (envUri && envUri.trim()) return envUri.trim();
  } catch {}
  try {
    const C = (require('expo-constants') as typeof import('expo-constants')).default;
    const extraUri = (C.expoConfig?.extra as { spotifyRedirectUri?: string } | undefined)?.spotifyRedirectUri;
    if (extraUri && extraUri.trim()) return extraUri.trim();
  } catch {}
  return DEFAULT_SPOTIFY_REDIRECT_URI;
}

export function getSpotifyClientId(): string {
  const stored = kvGet<string>(CLIENT_KEY);
  return stored && stored.trim() ? stored.trim() : defaultEnvClientId();
}

export function setSpotifyClientId(id: string) {
  kvSet(CLIENT_KEY, id.trim());
}

export function useSpotifyClientId(): string {
  const v = useDbVersion();
  return useMemo(() => getSpotifyClientId(), [v]);
}

export function getSpotifyRedirectUri(): string {
  const stored = kvGet<string>(REDIRECT_KEY);
  return stored && stored.trim() ? stored.trim() : defaultEnvRedirectUri();
}

export function setSpotifyRedirectUri(uri: string) {
  kvSet(REDIRECT_KEY, uri.trim());
}

export function useSpotifyRedirectUri(): string {
  const v = useDbVersion();
  return useMemo(() => getSpotifyRedirectUri(), [v]);
}

export function getSpotifyInAppAuth(): boolean {
  const v = kvGet<boolean>(IN_APP_AUTH_KEY);
  return v === null ? false : v;
}

export function setSpotifyInAppAuth(on: boolean) {
  kvSet(IN_APP_AUTH_KEY, on);
}

export function useSpotifyInAppAuth(): boolean {
  const v = useDbVersion();
  return useMemo(() => getSpotifyInAppAuth(), [v]);
}

export function getMusicAccountChoice(): MusicAccountChoice {
  return kvGet<MusicAccountChoice>(CHOICE_KEY) ?? 'ytmusic';
}

export function setMusicAccountChoice(choice: MusicAccountChoice) {
  kvSet(CHOICE_KEY, choice);
}

export function useMusicAccountChoice(): MusicAccountChoice {
  const v = useDbVersion();
  return useMemo(() => getMusicAccountChoice(), [v]);
}

export function hasSeenLinkAccount(): boolean {
  return kvGet<boolean>(SEEN_KEY) === true;
}

export function setLinkAccountSeen(seen = true) {
  kvSet(SEEN_KEY, seen);
}

export function getSpotifyFallbackToYt(): boolean {
  const v = kvGet<boolean>(FALLBACK_KEY);
  return v === null ? true : v;
}

export function setSpotifyFallbackToYt(on: boolean) {
  kvSet(FALLBACK_KEY, on);
}

export function useSpotifyFallbackToYt(): boolean {
  const v = useDbVersion();
  return useMemo(() => getSpotifyFallbackToYt(), [v]);
}

export function getSpotifySession(): SpotifySession | null {
  return kvGet<SpotifySession>(SESSION_KEY);
}

export function useSpotifySession(): SpotifySession | null {
  const v = useDbVersion();
  return useMemo(() => getSpotifySession(), [v]);
}

// ---- PKCE helpers ----
const PKCE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

function randomVerifier(length = 64): string {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < length; i++) out += PKCE_CHARS[bytes[i] % PKCE_CHARS.length];
  return out;
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(n >> 18) & 63];
    out += B64_CHARS[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64_CHARS[(n >> 6) & 63] : '';
    out += i + 2 < bytes.length ? B64_CHARS[n & 63] : '';
  }
  return out.replace(/\+/g, '-').replace(/\//g, '_');
}

function makeCodeChallenge(verifier: string): string {
  return base64UrlEncode(sha256(utf8ToBytes(verifier)));
}

function encodeForm(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

async function fetchProfile(
  accessToken: string,
): Promise<{ user?: SpotifyUser; status: number; errorMessage?: string }> {
  try {
    const res = await fetch('https://api.spotify.com/v1/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = '';
      try {
        const err = JSON.parse(text) as { error?: { message?: string } };
        msg = err?.error?.message || '';
      } catch {}
      if (!msg) msg = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return { status: res.status, errorMessage: msg || `HTTP ${res.status}` };
    }
    const j = JSON.parse(text) as {
      id?: string;
      display_name?: string;
      email?: string;
      product?: string;
      images?: { url?: string }[];
    };
    if (!j.id) return { status: 200 };
    return {
      status: 200,
      user: {
        id: j.id,
        displayName: j.display_name || j.id,
        email: j.email,
        product: j.product,
        avatar: j.images?.[0]?.url,
      },
    };
  } catch (e) {
    return { status: 0, errorMessage: String((e as Error)?.message ?? e) };
  }
}

export type SpotifySignInResult =
  | { ok: true; session: SpotifySession }
  | { ok: false; error: 'missingClientId' | 'cancelled' | 'network' | 'rejected'; detail?: string };

function parseLoopbackRedirect(uri: string): { host: string; port: number; path: string } | null {
  const m = uri.match(/^http:\/\/(127\.0\.0\.1|\[::1\]):(\d+)(\/[^?#]*)?(?:\?[^#]*)?$/i);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { host: m[1], port, path: m[3] || '/' };
}

function isOwnSchemeRedirect(uri: string): boolean {
  const low = uri.toLowerCase();
  return low.startsWith(`${APP_SCHEME}://`) || low.startsWith('zyx://');
}

async function openSystemBrowserAuth(authUrl: string, browserReturnUri: string, redirectPrefix: string): Promise<string | null> {
  const WebBrowser = require('expo-web-browser') as typeof import('expo-web-browser');
  return new Promise<string | null>((resolve) => {
    let settled = false;
    let sub: { remove: () => void } | null = null;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      sub?.remove();
      resolve(url);
    };
    const matches = (u: string) =>
      u.startsWith(redirectPrefix) || u.startsWith(browserReturnUri) || u.startsWith(`${APP_SCHEME}://`);
    sub = Linking.addEventListener('url', ({ url }) => {
      if (url && matches(url)) finish(url);
    });
    WebBrowser.openAuthSessionAsync(authUrl, browserReturnUri)
      .then((res) => {
        if (settled) return;
        if (res.type === 'success' && res.url) {
          finish(res.url);
          return;
        }
        setTimeout(() => {
          if (!settled) finish(null);
        }, 400);
      })
      .catch(() => finish(null));
  });
}

export async function signInWithSpotify(
  customClientId?: string,
  options?: { redirectUri?: string; inApp?: boolean },
): Promise<SpotifySignInResult> {
  const clientId = (customClientId ?? getSpotifyClientId()).trim();
  if (!clientId) return { ok: false, error: 'missingClientId' };
  if (customClientId && customClientId.trim()) setSpotifyClientId(customClientId.trim());

  const redirectUri = (options?.redirectUri ?? getSpotifyRedirectUri()).trim() || DEFAULT_SPOTIFY_REDIRECT_URI;
  if (options?.redirectUri !== undefined) setSpotifyRedirectUri(redirectUri);

  const verifier = randomVerifier(64);
  const challenge = makeCodeChallenge(verifier);
  const state = randomVerifier(24);
  const authUrl =
    'https://accounts.spotify.com/authorize?' +
    encodeForm({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state,
      scope: SCOPES,
      show_dialog: 'true',
    });

  try {
    const canInApp = Platform.OS === 'android' && hasSpotifyWebViewNative();
    const loopback = parseLoopbackRedirect(redirectUri);
    const ownScheme = isOwnSchemeRedirect(redirectUri);
    const wantInApp = options?.inApp ?? getSpotifyInAppAuth();

    let callbackUrl: string | null = null;
    if (canInApp && (wantInApp || (!ownScheme && !loopback))) {
      const r = await runSpotifyOAuthInWebView(authUrl, redirectUri, DEFAULT_SPOTIFY_REDIRECT_URI);
      callbackUrl = r.url;
    } else if (canInApp && loopback) {
      const WebBrowser = require('expo-web-browser') as typeof import('expo-web-browser');
      try {
        callbackUrl = await runSpotifyOAuthViaLoopback(authUrl, loopback, DEFAULT_SPOTIFY_REDIRECT_URI, () =>
          WebBrowser.openAuthSessionAsync(authUrl, DEFAULT_SPOTIFY_REDIRECT_URI),
        );
      } catch (e) {
        log('music', `spotify loopback bind failed, using in-app OAuth: ${String(e)}`);
        const r = await runSpotifyOAuthInWebView(authUrl, redirectUri, DEFAULT_SPOTIFY_REDIRECT_URI);
        callbackUrl = r.url;
      }
    } else {
      callbackUrl = await openSystemBrowserAuth(authUrl, redirectUri, redirectUri);
    }

    if (!callbackUrl) return { ok: false, error: 'cancelled' };

    const parsed = new URL(callbackUrl);
    const err = parsed.searchParams.get('error');
    if (err) return { ok: false, error: 'rejected', detail: err };

    const returnedState = parsed.searchParams.get('state');
    if (returnedState !== state) return { ok: false, error: 'rejected', detail: 'state mismatch' };

    const code = parsed.searchParams.get('code');
    if (!code) return { ok: false, error: 'rejected', detail: 'missing authorization code' };

    const tokRes = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: encodeForm({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });

    const tokData = (await tokRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!tokRes.ok || !tokData.access_token) {
      return {
        ok: false,
        error: 'rejected',
        detail: tokData.error_description || tokData.error || `HTTP ${tokRes.status}`,
      };
    }

    const prof = await fetchProfile(tokData.access_token);
    const session: SpotifySession = {
      accessToken: tokData.access_token,
      refreshToken: tokData.refresh_token,
      expiresAt: Date.now() + (tokData.expires_in ?? 3600) * 1000,
      clientId,
      user: prof.user,
      apiError: prof.status >= 400 ? { status: prof.status, message: prof.errorMessage || `HTTP ${prof.status}` } : undefined,
    };
    kvSet(SESSION_KEY, session);
    setMusicAccountChoice('spotify');
    if (session.apiError) {
      log('error', `spotify linked, but /me returned ${session.apiError.status}: ${session.apiError.message}`);
    } else {
      log('ui', `spotify linked: ${prof.user?.displayName ?? 'account'} (${prof.user?.product ?? 'unknown'})`);
    }
    return { ok: true, session };
  } catch (e) {
    log('error', `spotify sign-in failed: ${String(e)}`);
    return { ok: false, error: 'network', detail: String((e as Error)?.message ?? e) };
  }
}

let refreshInflight: Promise<string | null> | null = null;

export async function refreshSpotifyToken(): Promise<string | null> {
  if (refreshInflight) return refreshInflight;
  const current = getSpotifySession();
  if (!current?.refreshToken || !current.clientId) return null;

  refreshInflight = (async () => {
    try {
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: encodeForm({
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken!,
          client_id: current.clientId,
        }),
      });
      if (!res.ok) return null;
      const j = (await res.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!j.access_token) return null;
      const next: SpotifySession = {
        ...current,
        accessToken: j.access_token,
        refreshToken: j.refresh_token || current.refreshToken,
        expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000,
      };
      kvSet(SESSION_KEY, next);
      return next.accessToken;
    } catch {
      return null;
    } finally {
      refreshInflight = null;
    }
  })();

  return refreshInflight;
}

export async function getValidSpotifyToken(forceRefresh = false): Promise<string | null> {
  const s = getSpotifySession();
  if (!s) return null;
  if (!forceRefresh && s.accessToken && s.expiresAt - Date.now() > 60_000) {
    return s.accessToken;
  }
  const refreshed = await refreshSpotifyToken();
  return refreshed ?? (s.expiresAt > Date.now() ? s.accessToken : null);
}

export async function testSpotifyApiConnection(): Promise<{ ok: boolean; status: number; message: string }> {
  const token = await getValidSpotifyToken(true);
  if (!token) return { ok: false, status: 401, message: 'Not signed in' };
  const prof = await fetchProfile(token);
  const current = getSpotifySession();
  if (current) {
    kvSet(SESSION_KEY, {
      ...current,
      user: prof.user ?? current.user,
      apiError: prof.status >= 400 ? { status: prof.status, message: prof.errorMessage || `HTTP ${prof.status}` } : undefined,
    });
  }
  if (prof.status >= 400 || prof.status === 0) {
    return { ok: false, status: prof.status, message: prof.errorMessage || `HTTP ${prof.status}` };
  }
  try {
    const sRes = await fetch('https://api.spotify.com/v1/search?q=test&type=track&limit=1', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    if (!sRes.ok) {
      const t = await sRes.text();
      let msg = '';
      try {
        msg = (JSON.parse(t) as { error?: { message?: string } })?.error?.message || '';
      } catch {}
      if (!msg) msg = t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return { ok: false, status: sRes.status, message: msg || `Search HTTP ${sRes.status}` };
    }
  } catch (e) {
    return { ok: false, status: 0, message: String((e as Error)?.message ?? e) };
  }
  return {
    ok: true,
    status: 200,
    message: `${prof.user?.displayName || 'Spotify'} (${prof.user?.product || 'unknown'})`,
  };
}

export async function signOutSpotify() {
  await destroySpotifyWebPlayer().catch(() => {});
  kvSet(SESSION_KEY, null);
  if (getMusicAccountChoice() === 'spotify') setMusicAccountChoice('ytmusic');
  log('ui', 'spotify unlinked');
}
