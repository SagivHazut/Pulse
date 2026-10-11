import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  BackHandler,
  Platform,
  StyleSheet,
  View,
  type AppStateStatus,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';

import { MockAdOverlay } from './components/ads/MockAdOverlay';
import { ToastHost } from './components/ui/Toast';
import { useTheme } from './hooks/useTheme';
import { initAds } from './services/ads';
import {
  consoleAnalyticsProvider,
  registerAnalyticsProvider,
  track,
} from './services/analytics';
import { initAudio, startMusic, stopMusic } from './services/audio';
import { setHapticsEnabled } from './services/haptics';
import { hydrateStorage } from './services/storage';
import { applyDemoSeed } from './services/storage/demoSeed';
import { getPlayerData } from './services/storage/playerData';
import { GameScreen } from './screens/GameScreen';
import { HomeScreen } from './screens/HomeScreen';
import { PrivacyScreen } from './screens/PrivacyScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { SplashScreen } from './screens/SplashScreen';
import { ThemesScreen } from './screens/ThemesScreen';
import { useGameStore } from './stores/useGameStore';
import { useMonetizationStore } from './stores/useMonetizationStore';
import { usePlayerStore } from './stores/usePlayerStore';
import { useRouterStore } from './stores/useRouterStore';
import { useSettingsStore } from './stores/useSettingsStore';

/**
 * App root.
 *
 * Boot order matters: storage first (everything else reads the player record),
 * then audio and haptics with the player's saved toggles, then — once the splash
 * is gone — ads, which are fire-and-forget, because the game must be fully
 * playable offline and an ad SDK that never initialises should cost nobody a frame.
 */
export default function App() {
  const [ready, setReady] = useState(false);
  const [splashDone, setSplashDone] = useState(false);
  /**
   * Stable, so the splash's minimum-duration timer is armed once at mount. An
   * inline arrow changed identity when boot finished, which tore the timer down
   * and started a fresh one — making the splash last boot time *plus* its
   * minimum, instead of overlapping it as intended.
   */
  const handleSplashDone = useCallback(() => setSplashDone(true), []);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        await hydrateStorage();
      } catch {
        // Storage is optional; the game runs from memory if it fails.
      }
      if (cancelled) return;

      // Dev-only, and before the stores read anything, so a seeded profile is
      // what the first paint shows rather than a zeroed one.
      applyDemoSeed();

      const data = getPlayerData();

      usePlayerStore.getState().hydrate();
      useSettingsStore.getState().hydrate();
      useMonetizationStore.getState().hydrate();
      setHapticsEnabled(data.hapticsEnabled);

      registerAnalyticsProvider(consoleAnalyticsProvider);
      track('app_open', {
        high_score_classic: data.highScores.classic,
        high_score_pulse: data.highScores.pulse,
        games: data.totalGames,
      });

      try {
        await initAudio({
          soundEnabled: data.soundEnabled,
          musicEnabled: data.musicEnabled,
        });
        startMusic();
      } catch {
        // Audio is a nicety, never a blocker.
      }

      if (!cancelled) setReady(true);
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Ads start once the home screen is up, not during boot. On iOS this is where
   * the tracking prompt appears (see initAds), and a system alert over the splash
   * reads as the app asking before it has even shown itself. Not awaited: ads
   * must never hold up play.
   */
  useEffect(() => {
    if (ready && splashDone) void initAds();
  }, [ready, splashDone]);

  if (!ready || !splashDone) {
    return (
      <SafeAreaProvider>
        <GestureHandlerRootView style={styles.root}>
          <ThemedStatusBar />
          <SplashScreen onDone={handleSplashDone} />
        </GestureHandlerRootView>
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <GestureHandlerRootView style={styles.root}>
        <ThemedStatusBar />
        <RootNavigator />
      </GestureHandlerRootView>
    </SafeAreaProvider>
  );
}

function ThemedStatusBar() {
  const theme = useTheme();
  return <StatusBar style={theme.mode === 'dark' ? 'light' : 'dark'} />;
}

function RootNavigator() {
  const route = useRouterStore((s) => s.route);
  const go = useRouterStore((s) => s.go);
  const theme = useTheme();

  /**
   * Nothing here subscribes to game or toast state. The navigator renders the
   * active screen, and GameScreen takes no props, so any re-render here is a
   * full re-render of the game. Subscribing to `status` did exactly that twice
   * per line clear — it flips to 'clearing' and back — and a toast did it twice
   * more, in the frames where the clear animation was trying to run.
   */
  const appState = useRef<AppStateStatus>(AppState.currentState);

  // Splash hands off to home; the router starts on 'splash' so nothing flashes.
  useEffect(() => {
    if (route === 'splash') go('home');
  }, [route, go]);

  /**
   * Land the turn, snapshot the run and pause music whenever the app leaves the
   * foreground.
   *
   * `settleNow` rather than `persist`: mid-clear the status is 'clearing', which
   * `persist` skips, and Android freezes JS timers from onHostPause — so the
   * clear's second beat (or the game-over delay) could not run until the app came
   * back. A process killed in between lost that turn, or handed the player a free
   * undo of the move that ended their run.
   */
  const handleAppState = useCallback(
    (next: AppStateStatus) => {
      const wasActive = appState.current === 'active';
      appState.current = next;

      if (wasActive && next.match(/inactive|background/)) {
        useGameStore.getState().settleNow();
        stopMusic();
      } else if (!wasActive && next === 'active') {
        startMusic();
      }
    },
    [],
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', handleAppState);
    return () => sub.remove();
  }, [handleAppState]);

  /**
   * Android hardware / gesture back.
   *
   * This app uses a tiny custom router rather than React Navigation, so nothing
   * handles the system back button for free — without this, pressing back
   * anywhere would close the app outright, including mid-run.
   *
   * Screens with an on-screen back arrow — Settings, Privacy, Themes — go where
   * that arrow goes. Settings can be opened mid-run from the HUD, and always
   * going Home there dropped the player out of the run they were checking a
   * setting in.
   *
   * Everywhere else (the board) returns Home, which is safe: the pending turn is
   * landed first and the run is snapshotted, so it is offered again as CONTINUE
   * rather than lost — and a game over still waiting out its delay is banked
   * before Home reads the save, rather than deleting it behind a CONTINUE button.
   *
   * From Home we return false and let the OS close the app, which is the
   * behaviour Android users expect.
   */
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const { route, back } = useRouterStore.getState();
      if (route === 'home') return false;
      if (route === 'settings' || route === 'privacy' || route === 'themes') {
        back();
        return true;
      }
      useGameStore.getState().settleNow();
      go('home');
      return true;
    });
    return () => sub.remove();
  }, [go]);

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.background }]}>
      {route === 'game' ? (
        <GameScreen />
      ) : route === 'themes' ? (
        <ThemesScreen />
      ) : route === 'settings' ? (
        <SettingsScreen />
      ) : route === 'privacy' ? (
        <PrivacyScreen />
      ) : (
        <HomeScreen />
      )}

      <ToastHost />
      {/* Renders only when the mock provider presents an ad — never in release. */}
      <MockAdOverlay />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
