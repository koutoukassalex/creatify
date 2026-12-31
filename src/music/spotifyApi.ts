import { log } from '../data/applog';
import type { Track } from '../data/mock';
import { getValidSpotifyToken } from './spotifyAuth';
import { fetchSpotifyList, resolveLink } from './spotifyImport';

export class SpotifyApiError extends Error {
  status: number;
  code?: string;
  premiumRequired: boolean;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.premiumRequired = status === 403 && /premium/i.test(`${code ?? ''} ${message}`);
  }
}

export type SpotifyCollectionCard = {
  id: string;
  kind: 'playlist' | 'album';
  title: string;
  subtitle: string;
  thumb?: string;
  count?: number;
  source?: 'spotify' | 'yt';
};

export function parseSpotifyTrackRef(text: string): string | null {
  const m = text.match(/(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)track[/:]([A-Za-z0-9]{10,40})/i);
  return m ? m[1] : null;
}

export async function fetchSpotifyTrackPublic(trackId: string): Promise<Track | null> {
  // Try Spotify's official public embed page first (includes duration_ms + artist + cover), then public oEmbed
  try {
    const res = await fetch(`https://open.spotify.com/embed/track/${encodeURIComponent(trackId)}`, {
      headers: { Accept: 'text/html' },
    });
    if (res.ok) {
      const html = await res.text();
      const raw = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
      if (raw) {
        const j = JSON.parse(raw) as any;
        const entity = j?.props?.pageProps?.state?.data?.entity;
        const title = typeof entity?.name === 'string' ? entity.name : typeof entity?.title === 'string' ? entity.title : '';
        if (title) {
          const artistsList = Array.isArray(entity?.artists)
            ? entity.artists.map((a: any) => a?.name).filter(Boolean).join(', ')
            : '';
          const artist = artistsList || (typeof entity?.subtitle === 'string' ? entity.subtitle : '') || 'Spotify';
          const imgs = entity?.coverArt?.sources ?? entity?.visualIdentity?.image ?? [];
          const thumb = Array.isArray(imgs) ? imgs[0]?.url : undefined;
          const durMs = typeof entity?.duration === 'number' ? entity.duration : 0;
          return {
            id: `sp:${trackId}`,
            title,
            artist,
            duration: Math.round(durMs / 1000),
            thumb,
            color: '#1DB954',
            source: 'spotify',
            spotifyUri: `spotify:track:${trackId}`,
          };
        }
      }
    }
  } catch {}

  try {
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${trackId}`)}`;
    const res = await fetch(oembedUrl);
    if (!res.ok) return null;
    const j = (await res.json()) as { title?: string; thumbnail_url?: string };
    if (!j?.title) return null;
    return {
      id: `sp:${trackId}`,
      title: j.title,
      artist: 'Spotify',
      duration: 0,
      thumb: j.thumbnail_url,
      color: '#1DB954',
      source: 'spotify',
      spotifyUri: `spotify:track:${trackId}`,
    };
  } catch {
    return null;
  }
}

export async function resolveSpotifyLinkPublic(
  rawText: string
): Promise<{ tracks: Track[]; albums: SpotifyCollectionCard[]; playlists: SpotifyCollectionCard[] } | null> {
  const trackId = parseSpotifyTrackRef(rawText);
  if (trackId) {
    const t = await fetchSpotifyTrackPublic(trackId);
    if (t) return { tracks: [t], albums: [], playlists: [] };
  }
  const ref = await resolveLink(rawText.trim()).catch(() => null);
  if (!ref) return null;
  const list = await fetchSpotifyList(rawText.trim()).catch(() => null);
  if (!list) return null;
  const tracks: Track[] = list.tracks.map((st, idx) => ({
    id: st.id ? `sp:${st.id}` : `sp:emb:${list.id}:${idx}`,
    title: st.title,
    artist: st.artists.join(', ') || list.name,
    album: list.kind === 'album' ? list.name : undefined,
    duration: st.duration || 0,
    thumb: st.thumb || list.cover,
    color: '#1DB954',
    source: 'spotify',
    spotifyUri: st.uri || (st.id ? `spotify:track:${st.id}` : undefined),
  }));
  const card: SpotifyCollectionCard = {
    id: list.id,
    kind: list.kind,
    title: list.name,
    subtitle: `${tracks.length} tracks · Spotify`,
    thumb: list.cover,
    count: tracks.length,
    source: 'spotify',
  };
  return {
    tracks,
    albums: list.kind === 'album' ? [card] : [],
    playlists: list.kind === 'playlist' ? [card] : [],
  };
}

type RawImage = { url?: string; width?: number | null };
type RawArtist = { id?: string; name?: string };
type RawAlbum = { id?: string; name?: string; images?: RawImage[]; artists?: RawArtist[] };
type RawTrack = {
  id?: string | null;
  uri?: string;
  name?: string;
  duration_ms?: number;
  type?: string;
  is_local?: boolean;
  artists?: RawArtist[];
  album?: RawAlbum;
};

function bestImage(images?: RawImage[]): string | undefined {
  if (!images || !images.length) return undefined;
  return images[0]?.url ?? images[images.length - 1]?.url;
}

function mapSpotifyTrack(t: RawTrack, fallbackAlbum?: { name?: string; thumb?: string }): Track | null {
  if (!t?.id || !t.name || t.is_local || (t.type && t.type !== 'track')) return null;
  const artist = (t.artists ?? []).map((a) => a.name ?? '').filter(Boolean).join(', ') || 'Spotify';
  return {
    id: `sp:${t.id}`,
    title: t.name,
    artist,
    album: t.album?.name ?? fallbackAlbum?.name,
    duration: Math.round((t.duration_ms ?? 0) / 1000),
    thumb: bestImage(t.album?.images) ?? fallbackAlbum?.thumb,
    color: '#1DB954',
    source: 'spotify',
    spotifyUri: t.uri || `spotify:track:${t.id}`,
  };
}

async function spFetch<T>(pathOrUrl: string, init: RequestInit = {}): Promise<T> {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `https://api.spotify.com/v1${pathOrUrl}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getValidSpotifyToken(attempt > 0);
    if (!token) throw new SpotifyApiError('Spotify account not linked', 401, 'NOT_SIGNED_IN');
    const res = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });
    if (res.status === 401 && attempt === 0) continue;
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    type SpotifyErrorEnvelope = { error?: { status?: number; message?: string; reason?: string } };
    let parsed: SpotifyErrorEnvelope | null = null;
    try {
      parsed = text ? (JSON.parse(text) as SpotifyErrorEnvelope) : null;
    } catch {}
    if (!res.ok) {
      const rawText = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const msg = parsed?.error?.message || rawText.slice(0, 220) || `Spotify API HTTP ${res.status}`;
      const reason = parsed?.error?.reason;
      log('error', `spotify api ${res.status} (${url.replace('https://api.spotify.com/v1', '')}): ${msg}`);
      throw new SpotifyApiError(msg, res.status, reason);
    }
    return (parsed ?? {}) as T;
  }
  throw new SpotifyApiError('Spotify authentication expired', 401, 'UNAUTHORIZED');
}

export async function fetchMySpotifyPlaylists(limit = 30): Promise<SpotifyCollectionCard[]> {
  const data = await spFetch<{
    items?: {
      id?: string;
      name?: string;
      owner?: { display_name?: string };
      images?: RawImage[];
      tracks?: { total?: number };
      items?: { total?: number };
    }[];
  }>(`/me/playlists?limit=${Math.min(50, limit)}`);
  return (data.items ?? [])
    .filter((p) => p?.id && p.name)
    .map((p) => ({
      id: p.id!,
      kind: 'playlist' as const,
      title: p.name!,
      subtitle: p.owner?.display_name || 'Spotify',
      thumb: bestImage(p.images),
      count: p.items?.total ?? p.tracks?.total,
    }));
}

export async function fetchMySpotifyAlbums(limit = 30): Promise<SpotifyCollectionCard[]> {
  const data = await spFetch<{
    items?: {
      album?: RawAlbum & { total_tracks?: number };
    }[];
  }>(`/me/albums?limit=${Math.min(50, limit)}`);
  return (data.items ?? [])
    .map((it) => it.album)
    .filter((a): a is RawAlbum & { total_tracks?: number } => !!a?.id && !!a.name)
    .map((a) => ({
      id: a.id!,
      kind: 'album' as const,
      title: a.name!,
      subtitle: (a.artists ?? []).map((ar) => ar.name).filter(Boolean).join(', ') || 'Album',
      thumb: bestImage(a.images),
      count: a.total_tracks,
    }));
}

type PlaylistEntry = { track?: RawTrack | null; item?: RawTrack | null };

export async function fetchMySpotifyLikedTracks(maxTracks = 200): Promise<Track[]> {
  const out: Track[] = [];
  let url: string | null = '/me/tracks?limit=50';
  while (url && out.length < maxTracks) {
    const page: { items?: PlaylistEntry[]; next?: string | null } = await spFetch(url);
    for (const entry of page.items ?? []) {
      const raw = entry.item ?? entry.track;
      const mapped = raw ? mapSpotifyTrack(raw) : null;
      if (mapped) out.push(mapped);
    }
    url = page.next ?? null;
  }
  return out;
}

export async function fetchSpotifyPlaylistCollection(
  playlistId: string,
  maxTracks = 250
): Promise<{ title: string; subtitle: string; thumb?: string; description?: string; tracks: Track[] }> {
  const meta = await spFetch<{
    name?: string;
    description?: string;
    images?: RawImage[];
    owner?: { display_name?: string };
    tracks?: { items?: PlaylistEntry[]; next?: string | null };
    items?: { items?: PlaylistEntry[]; next?: string | null };
  }>(`/playlists/${encodeURIComponent(playlistId)}`);

  const container = meta.items ?? meta.tracks;
  const tracks: Track[] = [];
  for (const entry of container?.items ?? []) {
    const raw = entry.item ?? entry.track;
    const mapped = raw ? mapSpotifyTrack(raw) : null;
    if (mapped) tracks.push(mapped);
  }
  let nextUrl: string | null = container?.next ?? null;
  if (!container) {
    nextUrl = `/playlists/${encodeURIComponent(playlistId)}/items?limit=50`;
  }
  while (nextUrl && tracks.length < maxTracks) {
    const page: { items?: PlaylistEntry[]; next?: string | null } = await spFetch(nextUrl);
    for (const entry of page.items ?? []) {
      const raw = entry.item ?? entry.track;
      const mapped = raw ? mapSpotifyTrack(raw) : null;
      if (mapped) tracks.push(mapped);
    }
    nextUrl = page.next ?? null;
  }

  return {
    title: meta.name || 'Spotify Playlist',
    subtitle: meta.owner?.display_name || 'Spotify',
    thumb: bestImage(meta.images),
    description: meta.description,
    tracks,
  };
}

export async function fetchSpotifyAlbumCollection(
  albumId: string
): Promise<{ title: string; subtitle: string; thumb?: string; tracks: Track[] }> {
  const meta = await spFetch<
    RawAlbum & {
      tracks?: { items?: RawTrack[]; next?: string | null };
    }
  >(`/albums/${encodeURIComponent(albumId)}`);

  const thumb = bestImage(meta.images);
  const albumTitle = meta.name || 'Spotify Album';
  const tracks: Track[] = [];
  for (const item of meta.tracks?.items ?? []) {
    const mapped = mapSpotifyTrack(item, { name: albumTitle, thumb });
    if (mapped) tracks.push(mapped);
  }
  let nextUrl = meta.tracks?.next ?? null;
  while (nextUrl && tracks.length < 200) {
    const page: { items?: RawTrack[]; next?: string | null } = await spFetch(nextUrl);
    for (const item of page.items ?? []) {
      const mapped = mapSpotifyTrack(item, { name: albumTitle, thumb });
      if (mapped) tracks.push(mapped);
    }
    nextUrl = page.next ?? null;
  }

  return {
    title: albumTitle,
    subtitle: (meta.artists ?? []).map((a) => a.name).filter(Boolean).join(', ') || 'Spotify',
    thumb,
    tracks,
  };
}

export async function searchSpotifyCatalog(
  query: string,
  limit = 10
): Promise<{ tracks: Track[]; albums: SpotifyCollectionCard[]; playlists: SpotifyCollectionCard[] }> {
  const trimmed = query.trim().slice(0, 200);
  if (!trimmed) return { tracks: [], albums: [], playlists: [] };
  const q = encodeURIComponent(trimmed);
  // Spotify Web API (Feb 2026+) caps GET /search limit at 10
  const safeLimit = Math.min(10, Math.max(1, limit));

  type SearchPayload = {
    tracks?: { items?: (RawTrack | null)[] };
    albums?: { items?: ((RawAlbum & { total_tracks?: number }) | null)[] };
    playlists?: {
      items?: ({
        id?: string;
        name?: string;
        owner?: { display_name?: string };
        images?: RawImage[];
        tracks?: { total?: number };
        items?: { total?: number };
      } | null)[];
    };
  };

  let data: SearchPayload;
  try {
    data = await spFetch<SearchPayload>(`/search?q=${q}&type=track,album,playlist&limit=${safeLimit}`);
  } catch (e) {
    if (e instanceof SpotifyApiError && (e.status === 400 || e.status === 403)) {
      try {
        data = await spFetch<SearchPayload>(`/search?q=${q}&type=track&limit=${Math.min(5, safeLimit)}`);
      } catch (inner) {
        if (inner instanceof SpotifyApiError && inner.status === 403 && !e.message.startsWith('Spotify API HTTP') && inner.message.startsWith('Spotify API HTTP')) {
          throw e;
        }
        throw inner;
      }
    } else {
      throw e;
    }
  }

  const tracks = (data.tracks?.items ?? [])
    .map((t) => (t ? mapSpotifyTrack(t) : null))
    .filter((x): x is Track => !!x);

  const albums = (data.albums?.items ?? [])
    .filter((a): a is RawAlbum & { total_tracks?: number } => !!a?.id && !!a.name)
    .map((a) => ({
      id: a.id!,
      kind: 'album' as const,
      title: a.name!,
      subtitle: (a.artists ?? []).map((ar) => ar.name).filter(Boolean).join(', ') || 'Album',
      thumb: bestImage(a.images),
      count: a.total_tracks,
    }));

  const playlists = (data.playlists?.items ?? [])
    .filter(
      (
        p
      ): p is {
        id: string;
        name: string;
        owner?: { display_name?: string };
        images?: RawImage[];
        tracks?: { total?: number };
        items?: { total?: number };
      } => !!p?.id && !!p.name
    )
    .map((p) => ({
      id: p.id,
      kind: 'playlist' as const,
      title: p.name,
      subtitle: p.owner?.display_name || 'Spotify',
      thumb: bestImage(p.images),
      count: p.items?.total ?? p.tracks?.total,
    }));

  return { tracks, albums, playlists };
}

export async function playSpotifyUriOnDevice(deviceId: string, spotifyUri: string, positionMs = 0): Promise<void> {
  try {
    await spFetch(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
      method: 'PUT',
      body: JSON.stringify({
        uris: [spotifyUri],
        position_ms: Math.max(0, Math.round(positionMs)),
      }),
    });
  } catch (e) {
    if (e instanceof SpotifyApiError && e.status === 404) {
      // Try transferring playback to our Web Playback SDK device once, then retry play
      log('music', `spotify play: device ${deviceId.slice(0, 8)} not active yet, transferring playback`);
      await spFetch('/me/player', {
        method: 'PUT',
        body: JSON.stringify({ device_ids: [deviceId], play: false }),
      });
      await new Promise((r) => setTimeout(r, 350));
      await spFetch(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          uris: [spotifyUri],
          position_ms: Math.max(0, Math.round(positionMs)),
        }),
      });
      return;
    }
    throw e;
  }
}
