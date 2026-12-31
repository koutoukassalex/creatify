# Spotify Integration & Android Widevine WebView Setup

This project is based on **ZYX** (`henrywizzrd/zyx`) with an Orpheon-inspired first-boot **Link Music Account** step and Spotify-sourced playback support.

## How Spotify Playback Works
1. **First-Boot Link Account Screen (`src/screens/onboarding/LinkAccountStep.tsx`)**
   - Runs in the first-boot onboarding flow (`Welcome -> Language -> Link music account -> ZYX Sign-in -> Country / Age / Occupation`).
   - Lets you choose **Spotify**, **YouTube Music**, or **No external account** (changeable anytime in **Settings -> Music accounts**).
2. **Official Spotify OAuth 2.0 PKCE (`src/music/spotifyAuth.ts`)**
   - Authenticates via `https://accounts.spotify.com/authorize` with PKCE (`S256`) and stores tokens locally in SQLite `kv`.
   - Redirect URI: `zyx://spotify-callback` (or `zyx-beta://spotify-callback` / `zyx-lab://spotify-callback`).
3. **Android Widevine WebView Playback (`modules/spotify-webview-player` & `src/music/spotifyWebPlayer.ts`)**
   - Hosts a hidden 1×1 `android.webkit.WebView` attached to the active `Activity` window, running Spotify's official Web Playback SDK (`https://sdk.scdn.co/spotify-player.js`) with `PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID` granted for Widevine EME DRM.
   - Requires a native Android build (`npx expo run:android` or EAS build) and a **Spotify Premium** account.
4. **Automatic YouTube Music Fallback (`src/music/spotifyResolver.ts`)**
   - When Widevine WebView playback is unavailable (e.g., Spotify Free tier, iOS, Expo Go, or playback error) and **YouTube Music fallback for Spotify** is enabled in Settings, Spotify tracks are automatically matched and played through ZYX's YouTube Music + `expo-audio` engine.

## Configuring Your Spotify Developer App
1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and create an app.
2. Add the redirect URI:
   - `zyx://spotify-callback`
3. Copy your **Client ID** and either:
   - Enter it directly in the **Link music account** onboarding screen or **Settings -> Music accounts -> Spotify Client ID**, **or**
   - Set `"extra": { "spotifyClientId": "YOUR_CLIENT_ID" }` in `app.json` (or `EXPO_PUBLIC_SPOTIFY_CLIENT_ID` at build time).

## Building & Running
Install dependencies (requires Node.js 22+, JDK 17+, and Android SDK):

```bash
npm ci
npx tsc --noEmit
npx expo run:android
```
