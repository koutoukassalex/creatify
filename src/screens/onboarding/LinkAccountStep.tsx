// First-boot "Link your music account" step (Orpheon-style AccountChoiceScreen adapted to ZYX's Dot UI):
// lets the user pick Spotify (OAuth PKCE + Android Widevine WebView playback), YouTube Music (built-in), or None.
import React, { useState } from 'react';
import { Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, { FadeIn, FadeInDown } from 'react-native-reanimated';
import { Text, TextInput } from '../../components/T';
import { useT } from '../../i18n';
import {
  DEFAULT_SPOTIFY_REDIRECT_URI,
  getMusicAccountChoice,
  getSpotifyClientId,
  getSpotifyInAppAuth,
  getSpotifyRedirectUri,
  MusicAccountChoice,
  setLinkAccountSeen,
  setMusicAccountChoice,
  setSpotifyClientId,
  setSpotifyInAppAuth,
  setSpotifyRedirectUri,
  signInWithSpotify,
  signOutSpotify,
  SPOTIFY_LOOPBACK_REDIRECT_URI,
  useSpotifySession,
} from '../../music/spotifyAuth';
import { Cta, FlowTop } from './Flow';
import { DotChoice, DotPill, DotTitle, DotTray, dotText, EASE_OUT, useDot } from './kit';
import { useWelcomeScale, WelcomeFrame } from './Onboarding';

export function LinkAccountStep({
  onNext,
  onBack,
  preview,
}: {
  onNext: () => void;
  onBack?: () => void;
  preview?: boolean;
}) {
  const t = useT();
  const d = useDot();
  const scale = useWelcomeScale();
  const session = useSpotifySession();

  const [choice, setChoice] = useState<MusicAccountChoice>(() => (session ? 'spotify' : getMusicAccountChoice()));
  const [clientId, setClientId] = useState(() => getSpotifyClientId());
  const [redirectUri, setRedirectUri] = useState(() => getSpotifyRedirectUri());
  const [inAppAuth, setInAppAuth] = useState(() => getSpotifyInAppAuth());
  const [showConfig, setShowConfig] = useState(() => !getSpotifyClientId());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);

  const activeRedirectUri = redirectUri.trim() || DEFAULT_SPOTIFY_REDIRECT_URI;

  const copyRedirect = () => {
    try {
      const Clipboard = require('expo-clipboard') as typeof import('expo-clipboard');
      void Clipboard.setStringAsync(activeRedirectUri);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 1800);
    } catch {}
  };

  const linkSpotify = async (): Promise<boolean> => {
    if (preview) {
      setError(null);
      return true;
    }
    const id = clientId.trim();
    if (!id) {
      setShowConfig(true);
      setError(t('spotify.needClientId'));
      return false;
    }
    setSpotifyClientId(id);
    setSpotifyRedirectUri(activeRedirectUri);
    setSpotifyInAppAuth(inAppAuth);
    setError(null);
    setBusy(true);
    const res = await signInWithSpotify(id, { redirectUri: activeRedirectUri, inApp: inAppAuth });
    setBusy(false);
    if (res.ok) {
      setChoice('spotify');
      return true;
    }
    if (res.error === 'missingClientId') setError(t('spotify.needClientId'));
    else if (res.error === 'cancelled') {
      setShowConfig(true);
      setError(t('spotify.cancelled'));
    } else if (res.error === 'network') setError(t('auth.network'));
    else {
      setShowConfig(true);
      setError(res.detail ? `${t('spotify.failed')}: ${res.detail}` : t('spotify.failed'));
    }
    return false;
  };

  const proceed = async () => {
    if (busy) return;
    if (!preview && choice === 'spotify' && !session) {
      const ok = await linkSpotify();
      if (!ok) return;
    }
    if (!preview) {
      setMusicAccountChoice(choice);
      setLinkAccountSeen(true);
    }
    onNext();
  };

  const skip = () => {
    if (!preview) {
      setMusicAccountChoice(session ? 'spotify' : 'ytmusic');
      setLinkAccountSeen(true);
    }
    onNext();
  };

  const spotifySub = session?.user
    ? t('flow.link.spotifySignedIn', {
        name: session.user.displayName,
        tier: session.user.product === 'premium' ? 'Premium' : 'Free',
      })
    : t('flow.link.spotifyDetail');

  return (
    <WelcomeFrame>
      <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1 }}>
        <Animated.View entering={FadeInDown.duration(360).easing(EASE_OUT)} style={{ flex: 1 }}>
          <FlowTop at={1} onBack={onBack} onSkip={skip} />
          <DotTitle size={42 * scale}>{t('flow.link.title')}</DotTitle>
          <Text style={[styles.sub, dotText(14), { color: d.t2 }]}>{t('flow.link.sub')}</Text>

          <DotTray>
            <DotChoice
              lead="SP"
              title="Spotify"
              sub={spotifySub}
              on={choice === 'spotify'}
              onPress={() => {
                setChoice('spotify');
                setError(null);
              }}
            />
            <DotChoice
              lead="YT"
              title="YouTube Music"
              sub={t('flow.link.ytmDetail')}
              on={choice === 'ytmusic'}
              onPress={() => {
                setChoice('ytmusic');
                setError(null);
              }}
            />
            <DotChoice
              lead="—"
              title={t('flow.link.none')}
              sub={t('flow.link.noneDetail')}
              on={choice === 'none'}
              onPress={() => {
                setChoice('none');
                setError(null);
              }}
            />
          </DotTray>

          {choice === 'spotify' && (
            <Animated.View entering={FadeIn.duration(220)} style={[styles.panel, d.well]}>
              {session ? (
                <View style={{ gap: 10 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <View style={[styles.badge, { backgroundColor: '#1DB954' }]}>
                      <Ionicons name="musical-notes" size={16} color="#000000" />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={[dotText(15, true), { color: d.ink }]}>
                        {session.user?.displayName || 'Spotify'}
                      </Text>
                      <Text numberOfLines={2} style={[dotText(12.5), { color: session.apiError ? d.red : d.t2 }]}>
                        {session.apiError
                          ? `HTTP ${session.apiError.status}: ${session.apiError.message}`
                          : session.user?.product === 'premium'
                          ? t('spotify.tierPremium')
                          : t('spotify.tierFree')}
                      </Text>
                    </View>
                    <Pressable
                      onPress={() => !preview && void signOutSpotify()}
                      hitSlop={8}
                      accessibilityRole="button"
                      style={[styles.smallBtn, d.up]}
                    >
                      <Text style={[dotText(12.5, true), { color: d.red }]}>{t('spotify.unlink')}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={{ gap: 10 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text style={[dotText(13, true), { color: d.ink }]}>{t('spotify.connectTitle')}</Text>
                    <Pressable onPress={() => setShowConfig((v) => !v)} hitSlop={8}>
                      <Text style={[dotText(12.5), { color: d.t2, textDecorationLine: 'underline' }]}>
                        {showConfig ? t('spotify.hideSetup') : t('spotify.clientIdLabel')}
                      </Text>
                    </Pressable>
                  </View>

                  {showConfig && (
                    <View style={{ gap: 8 }}>
                      <View style={[styles.field, d.up]}>
                        <Ionicons name="key-outline" size={17} color={d.t2} />
                        <TextInput
                          value={clientId}
                          onChangeText={(v) => {
                            setClientId(v.trim());
                            setError(null);
                          }}
                          placeholder={t('spotify.clientIdPlaceholder')}
                          placeholderTextColor={d.t2}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={[styles.input, dotText(14), { color: d.ink }]}
                        />
                      </View>
                      <View style={[styles.field, d.up]}>
                        <Ionicons name="link-outline" size={17} color={d.t2} />
                        <TextInput
                          value={redirectUri}
                          onChangeText={(v) => {
                            setRedirectUri(v.trim());
                            setError(null);
                          }}
                          placeholder={t('spotify.redirectUriPlaceholder')}
                          placeholderTextColor={d.t2}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={[styles.input, dotText(13), { color: d.ink }]}
                        />
                      </View>
                      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                        {[DEFAULT_SPOTIFY_REDIRECT_URI, SPOTIFY_LOOPBACK_REDIRECT_URI].map((preset) => {
                          const active = activeRedirectUri === preset;
                          return (
                            <Pressable
                              key={preset}
                              onPress={() => {
                                setRedirectUri(preset);
                                setError(null);
                              }}
                              style={[styles.presetBtn, d.up, active && { borderWidth: 1, borderColor: '#1DB954' }]}
                            >
                              <Text style={[dotText(11.5, active), { color: active ? d.ink : d.t2 }]}>{preset}</Text>
                            </Pressable>
                          );
                        })}
                      </View>
                      {Platform.OS === 'android' && (
                        <Pressable
                          onPress={() => {
                            const next = !inAppAuth;
                            setInAppAuth(next);
                            setSpotifyInAppAuth(next);
                          }}
                          style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2 }}
                        >
                          <Ionicons
                            name={inAppAuth ? 'checkmark-circle' : 'ellipse-outline'}
                            size={18}
                            color={inAppAuth ? '#1DB954' : d.t2}
                          />
                          <Text style={[dotText(12.5), { color: d.ink, flex: 1 }]}>{t('spotify.inAppAuth')}</Text>
                        </Pressable>
                      )}
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <Pressable onPress={copyRedirect} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                          <Ionicons name={copiedUri ? 'checkmark-circle' : 'copy-outline'} size={15} color={d.t2} />
                          <Text numberOfLines={1} style={[dotText(12), { color: d.t2, flex: 1 }]}>
                            {copiedUri ? t('spotify.uriCopied') : `${t('spotify.redirectUri')}: ${activeRedirectUri}`}
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => void Linking.openURL('https://developer.spotify.com/dashboard').catch(() => {})}
                          hitSlop={6}
                        >
                          <Text style={[dotText(12, true), { color: '#1DB954', textDecorationLine: 'underline' }]}>
                            {t('spotify.openDashboard')}
                          </Text>
                        </Pressable>
                      </View>
                      <Text style={[dotText(11.5), { color: d.t2, lineHeight: 16 }]}>{t('spotify.redirectHint')}</Text>
                    </View>
                  )}

                  <DotPill
                    label={busy ? '…' : t('spotify.linkBtn')}
                    disabled={busy}
                    onPress={() => void linkSpotify()}
                    icon={<Ionicons name="link" size={18} color={d.ink} />}
                  />
                </View>
              )}
            </Animated.View>
          )}

          {error && <Text style={[dotText(13.5, true), { color: d.red, marginTop: 12 }]}>{error}</Text>}
        </Animated.View>

        <View style={{ marginTop: 18 }}>
          <Cta
            label={choice === 'spotify' && !session && !preview ? t('spotify.linkAndContinue') : t('auth.continue')}
            onPress={() => void proceed()}
            busy={busy}
          />
        </View>
      </ScrollView>
    </WelcomeFrame>
  );
}

const styles = StyleSheet.create({
  sub: { lineHeight: 20, marginTop: 10, marginBottom: 18 },
  panel: { marginTop: 14, borderRadius: 22, borderCurve: 'continuous', padding: 14 },
  badge: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  smallBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 14, borderCurve: 'continuous' },
  field: { height: 46, borderRadius: 14, borderCurve: 'continuous', flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12 },
  presetBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 12, borderCurve: 'continuous' },
  input: { flex: 1, paddingVertical: 0 },
});
