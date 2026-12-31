import { log } from '../data/applog';
import { cacheGet, cacheSet } from '../data/db';
import type { Track } from '../data/mock';
import { ytmusic } from './lazy';
import { matchTrack } from './spotifyImport';
import { playSpotifyUriOnDevice, SpotifyApiError } from './spotifyApi';
import { getSpotifyFallbackToYt, getSpotifySession, getValidSpotifyToken } from './spotifyAuth';
import {
  activateSpotifyWebPlayer,
  ensureSpotifyWebPlayer,
  getLastSpotifyWebError,
  hasSpotifyWebViewNative,
} from './spotifyWebPlayer';

const YT_MATCH_CACHE_KEY = 'zyx.spotifyYtMatches';
const YT_MATCH_TTL = 14 * 24 * 3600 * 1000;
const memoryMatches = new Map<string, string>();

export function isSpotifyTrack(t: Pick<Track, 'id' | 'source' | 'spotifyUri'>): boolean {
  return t.source === 'spotify' || !!t.spotifyUri || t.id.startsWith('sp:');
}

export function spotifyUriOf(t: Pick<Track, 'id' | 'spotifyUri'>): string | null {
  if (t.spotifyUri) return t.spotifyUri;
  if (t.id.startsWith('sp:')) return `spotify:track:${t.id.slice(3)}`;
  return null;
}

function getCachedYtId(spId: string): string | null {
  const mem = memoryMatches.get(spId);
  if (mem) return mem;
  const disk = cacheGet<Record<string, { ytId: string; at: number }>>(YT_MATCH_CACHE_KEY)?.value?.[spId];
  if (disk && Date.now() - disk.at < YT_MATCH_TTL) {
    memoryMatches.set(spId, disk.ytId);
    return disk.ytId;
  }
  return null;
}

function putCachedYtId(spId: string, ytId: string) {
  memoryMatches.set(spId, ytId);
  const all = cacheGet<Record<string, { ytId: string; at: number }>>(YT_MATCH_CACHE_KEY)?.value ?? {};
  all[spId] = { ytId, at: Date.now() };
  // Keep newest 400 matches
  const trimmed = Object.fromEntries(
    Object.entries(all)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 400)
  );
  cacheSet(YT_MATCH_CACHE_KEY, trimmed);
}

/**
 * Resolves a Spotify-sourced track to a playable YouTube Music videoId using ZYX's matcher.
 */
export async function resolveSpotifyToYtId(t: Track): Promise<string> {
  const cached = getCachedYtId(t.id);
  if (cached) return cached;
  const artists = t.artist
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  const matched = await matchTrack({
    title: t.title,
    artists,
    duration: t.duration || 0,
  });
  if (!matched) {
    throw Object.assign(new Error(`No matching stream found for "${t.title}"`), { unavailable: true });
  }
  putCachedYtId(t.id, matched.id);
  log('music', `spotify fallback match: "${t.title}" -> yt:${matched.id}`);
  return matched.id;
}

export async function resolveSpotifyFallbackAudioUrl(t: Track): Promise<{ ytId: string; url: string }> {
  const ytId = await resolveSpotifyToYtId(t);
  const info = await ytmusic().getAudio(ytId, undefined, true);
  return { ytId, url: info.url };
}

export type SpotifyPlaybackAttempt =
  | { mode: 'webview'; deviceId: string; spotifyUri: string }
  | { mode: 'fallback'; reason: string };

/**
 * Attempts to start a Spotify-sourced track inside the hidden Android Widevine WebView
 * (official Spotify Web Playback SDK). If unavailable (non-Android, Expo Go, Free account,
 * or SDK error), returns `{ mode: 'fallback', reason }` when fallback is enabled, or throws.
 */
export async function startSpotifyPlayback(t: Track, positionMs = 0): Promise<SpotifyPlaybackAttempt> {
  const uri = spotifyUriOf(t);
  if (!uri) {
    return { mode: 'fallback', reason: 'missing spotify uri' };
  }

  const session = getSpotifySession();
  const fallbackAllowed = getSpotifyFallbackToYt();

  if (!session) {
    if (fallbackAllowed) return { mode: 'fallback', reason: 'spotify not linked' };
    throw new Error('Link your Spotify account in Settings to play Spotify tracks.');
  }

  if (!hasSpotifyWebViewNative()) {
    if (fallbackAllowed) return { mode: 'fallback', reason: 'webview module unavailable on this platform/build' };
    throw new Error('Android Widevine WebView player requires a native Android dev/release build.');
  }

  if (session.apiError?.status === 403 || (session.user?.product && session.user.product !== 'premium')) {
    if (fallbackAllowed) {
      return {
        mode: 'fallback',
        reason:
          session.apiError?.status === 403
            ? 'spotify free / 403 web api -> youtube music'
            : `spotify account tier is ${session.user?.product}`,
      };
    }
    throw new Error('Spotify Web Playback SDK requires Spotify Premium.');
  }

  if (getLastSpotifyWebError() === 'account_error') {
    if (fallbackAllowed) return { mode: 'fallback', reason: 'spotify account_error (Premium required)' };
    throw new Error('Spotify Web Playback SDK requires Spotify Premium.');
  }

  try {
    const token = await getValidSpotifyToken();
    if (!token) {
      if (fallbackAllowed) return { mode: 'fallback', reason: 'spotify token expired' };
      throw new Error('Spotify session expired. Please sign in again.');
    }

    const deviceId = await ensureSpotifyWebPlayer(token);
    if (!deviceId) {
      const errCode = getLastSpotifyWebError() || 'webview_not_ready';
      if (fallbackAllowed) return { mode: 'fallback', reason: errCode };
      throw new Error(`Spotify WebView player unavailable (${errCode})`);
    }

    await activateSpotifyWebPlayer();
    await playSpotifyUriOnDevice(deviceId, uri, positionMs);
    log('music', `spotify widevine webview playing ${uri} on ${deviceId.slice(0, 8)}…`);
    return { mode: 'webview', deviceId, spotifyUri: uri };
  } catch (e) {
    const msg = e instanceof SpotifyApiError ? `${e.status} ${e.message}` : String((e as Error)?.message ?? e);
    log('music', `spotify webview play failed (${msg})`);
    if (fallbackAllowed) return { mode: 'fallback', reason: msg };
    throw e;
  }
}
