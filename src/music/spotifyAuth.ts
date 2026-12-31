import { useMemo } from 'react';
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';
import { log } from '../data/applog';
import { kvGet, kvSet, useDbVersion } from '../data/db';
import { destroySpotifyWebPlayer } from './spotifyWebPlayer';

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
};

const CHOICE_KEY = 'zyx.musicAccountChoice';
const SEEN_KEY = 'zyx.musicAccountSeen';
const CLIENT_KEY = 'zyx.spotifyClientId';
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

function spotifyRedirectUri(): string {
  let id = '';
  try {
    id = (require('expo-application') as typeof import('expo-application')).applicationId ?? '';
  } catch {}
  const scheme = id.endsWith('.zyx.lab') ? 'zyx-lab' : id.endsWith('.zyx.beta') ? 'zyx-beta' : 'zyx';
  return `${scheme}://spotify-callback`;
}

export const SPOTIFY_REDIRECT_URI = spotifyRedirectUri();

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

async function fetchProfile(accessToken: string): Promise<SpotifyUser | undefined> {
  try {
    const res = await fetch('https://api.spotify.com/v1/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as {
      id?: string;
      display_name?: string;
      email?: string;
      product?: string;
      images?: { url?: string }[];
    };
    if (!j.id) return undefined;
    return {
      id: j.id,
      displayName: j.display_name || j.id,
      email: j.email,
      product: j.product,
      avatar: j.images?.[0]?.url,
    };
  } catch {
    return undefined;
  }
}

export type SpotifySignInResult =
  | { ok: true; session: SpotifySession }
  | { ok: false; error: 'missingClientId' | 'cancelled' | 'network' | 'rejected'; detail?: string };

export async function signInWithSpotify(customClientId?: string): Promise<SpotifySignInResult> {
  const clientId = (customClientId ?? getSpotifyClientId()).trim();
  if (!clientId) return { ok: false, error: 'missingClientId' };
  if (customClientId && customClientId.trim()) setSpotifyClientId(customClientId.trim());

  const verifier = randomVerifier(64);
  const challenge = makeCodeChallenge(verifier);
  const state = randomVerifier(24);
  const authUrl =
    'https://accounts.spotify.com/authorize?' +
    encodeForm({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: SPOTIFY_REDIRECT_URI,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      state,
      scope: SCOPES,
      show_dialog: 'true',
    });

  try {
    const WebBrowser = require('expo-web-browser') as typeof import('expo-web-browser');
    const res = await WebBrowser.openAuthSessionAsync(authUrl, SPOTIFY_REDIRECT_URI);
    if (res.type !== 'success' || !res.url) return { ok: false, error: 'cancelled' };

    const parsed = new URL(res.url);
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
        redirect_uri: SPOTIFY_REDIRECT_URI,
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

    const user = await fetchProfile(tokData.access_token);
    const session: SpotifySession = {
      accessToken: tokData.access_token,
      refreshToken: tokData.refresh_token,
      expiresAt: Date.now() + (tokData.expires_in ?? 3600) * 1000,
      clientId,
      user,
    };
    kvSet(SESSION_KEY, session);
    setMusicAccountChoice('spotify');
    log('ui', `spotify linked: ${user?.displayName ?? 'account'} (${user?.product ?? 'unknown'})`);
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

export async function signOutSpotify() {
  await destroySpotifyWebPlayer().catch(() => {});
  kvSet(SESSION_KEY, null);
  if (getMusicAccountChoice() === 'spotify') setMusicAccountChoice('ytmusic');
  log('ui', 'spotify unlinked');
}
