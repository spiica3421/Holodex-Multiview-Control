/**
 * Runs in MAIN world inside embedded YouTube and Twitch player iframes.
 * Controls player volume, mute state, and adaptive quality (1080p focused,
 * 480p grid, 144p-240p background) for Holodex Multiview Focus Mode.
 */
(() => {
  const HOLODEX_ORIGIN = 'https://holodex.net';
  if (window.top === window.self) return;

  const ancestors = window.location.ancestorOrigins;
  if (ancestors && ancestors.length > 0 && ancestors[ancestors.length - 1] !== HOLODEX_ORIGIN) {
    return;
  }

  const YOUTUBE_QUALITY_ORDER = [
    'highres',
    'hd2160',
    'hd1440',
    'hd1080',
    'hd720',
    'large',
    'medium',
    'small',
    'tiny',
  ];

  const FOCUS_UPGRADE_DELAY_MS = 5000;
  const LIVE_SYNC_COOLDOWN_MS = 20000;
  const LIVE_SYNC_POLL_MS = 4000;
  const LIVE_SYNC_BUFFER_TRIGGER_MS = 2000;

  let savedSnapshot = null;
  let activeTarget = null;
  let lastAppliedKey = null;
  let lastAppliedQualityKey = null;
  let pendingObserver = null;
  let startupRetryTimer = null;
  let focusUpgradeTimer = null;
  let focusRepinTimer = null;
  let focusedSinceAt = 0;
  let isFocusPinned = false;
  let pinnedTargetQuality = null;
  let repinCount = 0;
  let ytStateListenerAttached = false;
  let ytQualityListenerAttached = false;
  let pendingQualityRetry = false;
  let lastUserInteractionAt = 0;

  // Auto-sync to live edge state
  let autoSyncLive = true;
  let liveSyncThresholdSec = 10;
  let liveSyncTimer = null;
  let lastLiveSyncAt = 0;
  let bufferingSinceAt = 0;
  let userPaused = false;
  const observedLiveVideos = new WeakSet();

  // Bounded Twitch startup guard (never loops permanently)
  let twitchEnforceRemaining = 0;
  let twitchEnforceDeadline = 0;
  let isApplying = false;
  const observedTwitchVideos = new WeakSet();

  function clamp01(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) return 1;
    return Math.min(1, Math.max(0, value));
  }

  function clamp100(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) return 100;
    return Math.min(100, Math.max(0, Math.round(value)));
  }

  function getYouTubePlayer() {
    const el = document.getElementById('movie_player');
    if (el && typeof el.setVolume === 'function' && typeof el.getVolume === 'function') {
      return el;
    }
    return null;
  }

  function getVideoElements() {
    return Array.from(document.querySelectorAll('video'));
  }

  function hasReadyPlayer() {
    return Boolean(getYouTubePlayer() || getVideoElements().length > 0);
  }

  function readCurrentState() {
    const yt = getYouTubePlayer();
    if (yt) {
      const vol100 = clamp100(yt.getVolume());
      return {
        isYouTube: true,
        volume100: vol100,
        volume01: clamp01(vol100 / 100),
        muted: typeof yt.isMuted === 'function' ? Boolean(yt.isMuted()) : false,
      };
    }

    const video = getVideoElements()[0];
    if (video) {
      const vol01 = clamp01(video.volume);
      return {
        isYouTube: false,
        volume100: clamp100(vol01 * 100),
        volume01: vol01,
        muted: Boolean(video.muted),
      };
    }

    return { isYouTube: false, volume100: 100, volume01: 1, muted: false };
  }

  function safeUnmuteYouTube(yt) {
    if (typeof yt.isMuted === 'function' && !yt.isMuted()) return;
    if (typeof yt.unMute !== 'function') return;

    const video = getVideoElements()[0];
    const wasPlaying = Boolean(video && !video.paused);

    yt.unMute();

    if (wasPlaying) {
      const recoverIfPaused = () => {
        if (Date.now() - lastUserInteractionAt < 1500) return;
        if (video && video.paused) {
          // Chrome autoplay policy paused playback when unmuting without frame gesture.
          // Re-mute and resume so the stream does not freeze.
          if (typeof yt.mute === 'function') yt.mute();
          if (typeof yt.playVideo === 'function') {
            yt.playVideo();
          } else {
            video.play().catch(() => {});
          }
        }
      };
      setTimeout(recoverIfPaused, 120);
      setTimeout(recoverIfPaused, 450);
    }
  }

  function safeUnmuteVideo(video) {
    if (!video || !video.muted) return;
    const wasPlaying = !video.paused;
    video.muted = false;

    if (wasPlaying) {
      const recoverIfPaused = () => {
        if (Date.now() - lastUserInteractionAt < 1500) return;
        if (video.paused) {
          video.muted = true;
          video.play().catch(() => {});
        }
      };
      setTimeout(recoverIfPaused, 120);
      setTimeout(recoverIfPaused, 450);
    }
  }

  function attachTwitchVideoGuard(video) {
    if (!video || observedTwitchVideos.has(video)) return;
    observedTwitchVideos.add(video);

    video.addEventListener('volumechange', () => {
      if (isApplying || !activeTarget || activeTarget.role !== 'background') return;
      if (getYouTubePlayer()) return;
      if (twitchEnforceRemaining <= 0 || Date.now() > twitchEnforceDeadline) return;

      if (Math.abs(video.volume - activeTarget.volume01) > 0.02) {
        twitchEnforceRemaining -= 1;
        applyAudioState({
          volume100: activeTarget.volume100,
          volume01: activeTarget.volume01,
          muted: savedSnapshot ? savedSnapshot.muted : false,
          unmute: false,
        });
      }
    });
  }

  function resolveAvailableQuality(levels, targetQuality) {
    const clean = levels.filter((lvl) => YOUTUBE_QUALITY_ORDER.includes(lvl));
    if (clean.length === 0) return null;

    if (clean.includes(targetQuality)) return targetQuality;

    const targetIdx = YOUTUBE_QUALITY_ORDER.indexOf(targetQuality);
    if (targetIdx === -1) return clean[0];

    // Prefer highest available quality that does not exceed targetQuality
    for (let i = targetIdx; i < YOUTUBE_QUALITY_ORDER.length; i++) {
      if (clean.includes(YOUTUBE_QUALITY_ORDER[i])) {
        return YOUTUBE_QUALITY_ORDER[i];
      }
    }

    // Otherwise fall back to the lowest available above target
    return clean[clean.length - 1];
  }

  function attachYouTubeStateRetry(yt) {
    if (ytStateListenerAttached || !yt || typeof yt.addEventListener !== 'function') return;
    ytStateListenerAttached = true;

    try {
      yt.addEventListener('onStateChange', () => {
        if (!pendingQualityRetry || !activeTarget) return;
        const levels =
          typeof yt.getAvailableQualityLevels === 'function'
            ? yt.getAvailableQualityLevels()
            : [];
        if (Array.isArray(levels) && levels.some((lvl) => lvl && lvl !== 'auto')) {
          pendingQualityRetry = false;
          applyYouTubeQuality(yt, activeTarget.qualityMode, true);
        }
      });
    } catch {
      // Ignore if player rejects listener
    }
  }

  function clearFocusUpgradeTimer() {
    if (focusUpgradeTimer) {
      clearTimeout(focusUpgradeTimer);
      focusUpgradeTimer = null;
    }
    if (focusRepinTimer) {
      clearTimeout(focusRepinTimer);
      focusRepinTimer = null;
    }
  }

  function attachYouTubeQualityGuard(yt) {
    if (ytQualityListenerAttached || !yt || typeof yt.addEventListener !== 'function') return;
    ytQualityListenerAttached = true;

    try {
      yt.addEventListener('onPlaybackQualityChange', (newQuality) => {
        if (!isFocusPinned || !activeTarget || activeTarget.role !== 'focused') return;
        if (!pinnedTargetQuality || newQuality === pinnedTargetQuality) return;

        // If the user just clicked inside the player (e.g. gear menu), respect their choice
        if (Date.now() - lastUserInteractionAt < 4000) {
          isFocusPinned = false;
          return;
        }

        if (repinCount >= 5) return;

        if (focusRepinTimer) clearTimeout(focusRepinTimer);
        focusRepinTimer = setTimeout(() => {
          focusRepinTimer = null;
          if (!isFocusPinned || !activeTarget || activeTarget.role !== 'focused') return;
          const currentYt = getYouTubePlayer();
          if (!currentYt) return;

          const cur =
            typeof currentYt.getPlaybackQuality === 'function'
              ? currentYt.getPlaybackQuality()
              : null;
          if (cur !== pinnedTargetQuality) {
            repinCount += 1;
            applyYouTubeQuality(currentYt, activeTarget.qualityMode, true, true);
          }
        }, 1200);
      });
    } catch {
      // Ignore if player rejects listener
    }
  }

  function isLiveStream(yt, video) {
    if (yt && typeof yt.getVideoData === 'function') {
      try {
        const data = yt.getVideoData();
        if (data && typeof data.isLive === 'boolean') return data.isLive;
      } catch {
        // Fallback below
      }
    }
    if (video && video.duration === Infinity) return true;
    return false;
  }

  function getLiveEdgeSeconds(yt, video) {
    if (yt && typeof yt.getDuration === 'function') {
      const dur = yt.getDuration();
      if (typeof dur === 'number' && Number.isFinite(dur) && dur > 10) {
        return dur;
      }
    }
    if (video && video.seekable && video.seekable.length > 0) {
      const edge = video.seekable.end(video.seekable.length - 1);
      if (Number.isFinite(edge) && edge > 10) return edge;
    }
    return null;
  }

  function getCurrentPlaybackTime(yt, video) {
    if (yt && typeof yt.getCurrentTime === 'function') {
      const t = yt.getCurrentTime();
      if (typeof t === 'number' && Number.isFinite(t)) return t;
    }
    if (video && Number.isFinite(video.currentTime)) return video.currentTime;
    return null;
  }

  function jumpToLiveEdge(force = false, minBehindSec = null) {
    const yt = getYouTubePlayer();
    const video = getVideoElements()[0];
    if (!yt && !video) return false;
    if (!isLiveStream(yt, video)) return false;

    const now = Date.now();
    if (!force && now - lastLiveSyncAt < LIVE_SYNC_COOLDOWN_MS) return false;

    const playerState =
      yt && typeof yt.getPlayerState === 'function' ? yt.getPlayerState() : null;
    // Never seek while actively buffering — wait until playing resumes
    if (!force && (playerState === 3 || (video && video.readyState < 3 && !video.paused))) {
      return false;
    }

    const edge = getLiveEdgeSeconds(yt, video);
    const current = getCurrentPlaybackTime(yt, video);
    if (edge === null || current === null) return false;

    const behind = edge - current;
    if (behind < 0 || behind > 43200) return false;

    const threshold = minBehindSec !== null ? minBehindSec : liveSyncThresholdSec;
    if (!force && behind <= threshold) return false;

    const safeEdge = Math.max(0, edge - 2);
    lastLiveSyncAt = now;
    bufferingSinceAt = 0;

    try {
      if (yt) {
        if (typeof yt.seekTo === 'function') {
          yt.seekTo(safeEdge, true);
        }
        if (force && typeof yt.playVideo === 'function') {
          userPaused = false;
          yt.playVideo();
        }
      } else if (video) {
        video.currentTime = safeEdge;
        if (force && video.paused) {
          userPaused = false;
          video.play().catch(() => {});
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function attachLiveSyncVideoListeners(video) {
    if (!video || observedLiveVideos.has(video)) return;
    observedLiveVideos.add(video);

    video.addEventListener('pause', () => {
      if (Date.now() - lastUserInteractionAt < 2000) {
        userPaused = true;
      }
    });

    video.addEventListener('play', () => {
      userPaused = false;
    });

    video.addEventListener('waiting', () => {
      if (!bufferingSinceAt) bufferingSinceAt = Date.now();
    });

    video.addEventListener('playing', () => {
      const bufferedMs = bufferingSinceAt ? Date.now() - bufferingSinceAt : 0;
      bufferingSinceAt = 0;
      if (!autoSyncLive || userPaused) return;
      if (bufferedMs >= LIVE_SYNC_BUFFER_TRIGGER_MS) {
        // After recovering from a real buffer stall, snap back if >min(threshold, 8s) behind
        const afterBufferThreshold = Math.min(liveSyncThresholdSec, 8);
        jumpToLiveEdge(false, afterBufferThreshold);
      }
    });
  }

  function startLiveSyncMonitor() {
    if (liveSyncTimer) return;
    liveSyncTimer = setInterval(() => {
      if (!autoSyncLive) return;
      const yt = getYouTubePlayer();
      const video = getVideoElements()[0];
      if (!yt && !video) return;
      if (video) attachLiveSyncVideoListeners(video);
      if (!isLiveStream(yt, video) || userPaused) return;

      const playerState =
        yt && typeof yt.getPlayerState === 'function' ? yt.getPlayerState() : null;
      // Only check when smoothly playing (never interrupt active buffering)
      const isPlaying = playerState === 1 || (playerState === null && video && !video.paused && video.readyState >= 3);
      if (!isPlaying) return;

      jumpToLiveEdge(false, liveSyncThresholdSec);
    }, LIVE_SYNC_POLL_MS);
  }

  function applyYouTubeQuality(yt, qualityMode, force = false, pinExact = false) {
    if (!yt || !qualityMode) return;
    const cacheKey = `${qualityMode}|${pinExact}`;
    if (!force && cacheKey === lastAppliedQualityKey) return;

    const levels =
      typeof yt.getAvailableQualityLevels === 'function' ? yt.getAvailableQualityLevels() : [];
    const hasLevels = Array.isArray(levels) && levels.some((lvl) => lvl && lvl !== 'auto');

    if (!hasLevels) {
      pendingQualityRetry = true;
      attachYouTubeStateRetry(yt);
    } else {
      pendingQualityRetry = false;
      lastAppliedQualityKey = cacheKey;
    }

    try {
      if (qualityMode === 'auto') {
        if (hasLevels) {
          const clean = levels.filter((lvl) => YOUTUBE_QUALITY_ORDER.includes(lvl));
          if (clean.length > 0 && typeof yt.setPlaybackQualityRange === 'function') {
            yt.setPlaybackQualityRange(clean[clean.length - 1], clean[0]);
          }
        } else if (typeof yt.setPlaybackQualityRange === 'function') {
          yt.setPlaybackQualityRange('tiny', 'highres');
        }
        return;
      }

      if (qualityMode === 'bg_cap') {
        if (typeof yt.setPlaybackQualityRange === 'function') {
          yt.setPlaybackQualityRange('tiny', 'small');
        }
        return;
      }

      const target = hasLevels ? resolveAvailableQuality(levels, qualityMode) : qualityMode;
      if (!target) return;

      const currentQuality =
        typeof yt.getPlaybackQuality === 'function' ? yt.getPlaybackQuality() : null;

      if (pinExact) {
        // After dwelling on the focused stream for 5s, force-upgrade and keep pinned
        isFocusPinned = true;
        pinnedTargetQuality = target;
        attachYouTubeQualityGuard(yt);
        if (typeof yt.setPlaybackQualityRange === 'function') {
          yt.setPlaybackQualityRange(target, target);
        }
        if (currentQuality !== target && typeof yt.setPlaybackQuality === 'function') {
          yt.setPlaybackQuality(target);
        }
        return;
      }

      // Immediate unlock (before 5s dwell completes): allow ABR to climb without a hard flush
      const floor = ['tiny', 'small', 'medium', 'large'].includes(qualityMode)
        ? 'tiny'
        : 'small';

      if (typeof yt.setPlaybackQualityRange === 'function') {
        yt.setPlaybackQualityRange(floor, target);
      }
      if (currentQuality !== target && typeof yt.setPlaybackQuality === 'function') {
        yt.setPlaybackQuality(target);
      }
    } catch {
      // Ignore if player doesn't support quality APIs on this stream
    }
  }

  function applyAudioState({ volume100, volume01, muted, unmute }) {
    const target100 = clamp100(volume100);
    const target01 = clamp01(volume01);

    isApplying = true;
    try {
      const yt = getYouTubePlayer();
      if (yt) {
        if (Math.round(yt.getVolume()) !== target100) {
          yt.setVolume(target100);
        }

        if (unmute) {
          safeUnmuteYouTube(yt);
        } else if (muted === true) {
          if (typeof yt.isMuted !== 'function' || !yt.isMuted()) {
            if (typeof yt.mute === 'function') yt.mute();
          }
        } else if (muted === false) {
          safeUnmuteYouTube(yt);
        }
        return;
      }

      // Twitch / generic HTML5 video fallback
      for (const video of getVideoElements()) {
        attachTwitchVideoGuard(video);
        if (Math.abs(video.volume - target01) > 0.01) {
          video.volume = target01;
        }
        if (unmute) {
          safeUnmuteVideo(video);
        } else if (muted === true && !video.muted) {
          video.muted = true;
        } else if (muted === false && video.muted) {
          safeUnmuteVideo(video);
        }
      }
    } finally {
      setTimeout(() => {
        isApplying = false;
      }, 80);
    }
  }

  function applyActiveTarget(force = false) {
    if (!activeTarget) return false;
    if (!hasReadyPlayer()) return false;

    const yt = getYouTubePlayer();

    if (activeTarget.role === 'grid') {
      const key = `grid|${activeTarget.qualityMode}`;
      if (!force && key === lastAppliedKey) {
        return true;
      }
      lastAppliedKey = key;

      if (yt) {
        applyYouTubeQuality(yt, activeTarget.qualityMode, force);
      }
      return true;
    }

    if (savedSnapshot === null) {
      savedSnapshot = readCurrentState();
    }

    const desiredMuted =
      activeTarget.role === 'focused'
        ? !activeTarget.unmuteFocused && savedSnapshot.muted
        : savedSnapshot.muted;
    const key = `${activeTarget.role}|${activeTarget.volume100}|${activeTarget.unmuteFocused}|${desiredMuted}|${activeTarget.qualityMode}`;

    if (!force && key === lastAppliedKey) {
      return true;
    }
    lastAppliedKey = key;

    if (activeTarget.role === 'focused') {
      applyAudioState({
        volume100: activeTarget.volume100,
        volume01: activeTarget.volume01,
        muted: activeTarget.unmuteFocused ? false : savedSnapshot.muted,
        unmute: activeTarget.unmuteFocused,
      });
    } else {
      twitchEnforceRemaining = 2;
      twitchEnforceDeadline = Date.now() + 1800;
      applyAudioState({
        volume100: activeTarget.volume100,
        volume01: activeTarget.volume01,
        muted: savedSnapshot.muted,
        unmute: false,
      });
    }

    if (yt && activeTarget.qualityMode) {
      if (activeTarget.role === 'focused' && activeTarget.qualityMode !== 'auto') {
        const elapsed = focusedSinceAt ? Date.now() - focusedSinceAt : 0;
        const remaining = Math.max(0, FOCUS_UPGRADE_DELAY_MS - elapsed);

        // First unlock from any 240p background cap immediately
        applyYouTubeQuality(yt, activeTarget.qualityMode, force, remaining === 0);

        if (remaining > 0) {
          clearFocusUpgradeTimer();
          const expectedQuality = activeTarget.qualityMode;
          focusUpgradeTimer = setTimeout(() => {
            focusUpgradeTimer = null;
            if (!activeTarget || activeTarget.role !== 'focused') return;
            const currentYt = getYouTubePlayer();
            if (currentYt && activeTarget.qualityMode === expectedQuality) {
              applyYouTubeQuality(currentYt, expectedQuality, true, true);
            }
          }, remaining);
        }
      } else {
        clearFocusUpgradeTimer();
        applyYouTubeQuality(yt, activeTarget.qualityMode, force, false);
      }
    }

    return true;
  }

  function ensurePlayerReadyApply() {
    if (applyActiveTarget(false)) {
      disconnectPendingObserver();
      return;
    }

    if (!pendingObserver && document.documentElement) {
      pendingObserver = new MutationObserver(() => {
        if (!activeTarget) {
          disconnectPendingObserver();
          return;
        }
        if (applyActiveTarget(false)) {
          disconnectPendingObserver();
        }
      });
      pendingObserver.observe(document.documentElement, { childList: true, subtree: true });
    }

    if (!startupRetryTimer) {
      startupRetryTimer = setTimeout(() => {
        startupRetryTimer = null;
        if (activeTarget && applyActiveTarget(false)) {
          disconnectPendingObserver();
        }
      }, 600);
    }
  }

  function disconnectPendingObserver() {
    if (pendingObserver) {
      pendingObserver.disconnect();
      pendingObserver = null;
    }
    if (startupRetryTimer) {
      clearTimeout(startupRetryTimer);
      startupRetryTimer = null;
    }
  }

  window.addEventListener(
    'pointerdown',
    () => {
      lastUserInteractionAt = Date.now();
    },
    true
  );

  window.addEventListener('message', (event) => {
    if (event.origin !== HOLODEX_ORIGIN) return;

    let data = event.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }

    if (!data || data.__hfe !== true) return;

    if (data.type === 'SET_AUTO_SYNC_LIVE') {
      autoSyncLive = Boolean(data.enabled);
      if (typeof data.thresholdSec === 'number' && data.thresholdSec >= 5) {
        liveSyncThresholdSec = data.thresholdSec;
      }
      if (autoSyncLive) startLiveSyncMonitor();
      return;
    }

    if (data.type === 'SYNC_TO_LIVE') {
      jumpToLiveEdge(true, 0);
      return;
    }

    if (data.type === 'PLAY_NOW') {
      userPaused = false;
      bufferingSinceAt = 0;
      const yt = getYouTubePlayer();
      if (yt && typeof yt.playVideo === 'function') {
        try {
          yt.playVideo();
        } catch {
          // Ignore player errors
        }
      }
      for (const video of getVideoElements()) {
        if (video.paused) {
          video.play().catch(() => {
            video.muted = true;
            video.play().catch(() => {});
          });
        }
      }
      return;
    }

    if (data.type === 'PAUSE_NOW') {
      userPaused = true;
      bufferingSinceAt = 0;
      const yt = getYouTubePlayer();
      if (yt && typeof yt.pauseVideo === 'function') {
        try {
          yt.pauseVideo();
        } catch {
          // Ignore player errors
        }
      }
      for (const video of getVideoElements()) {
        if (!video.paused) {
          video.pause();
        }
      }
      return;
    }

    if (data.type === 'SET_QUALITY_NOW') {
      const mode = data.qualityMode || 'auto';
      focusedSinceAt = 0;
      isFocusPinned = false;
      pinnedTargetQuality = null;
      repinCount = 0;
      clearFocusUpgradeTimer();
      lastAppliedQualityKey = null;

      const yt = getYouTubePlayer();
      if (yt) {
        applyYouTubeQuality(yt, mode, true, false);
      }

      if (activeTarget) {
        activeTarget.qualityMode = mode;
      } else {
        activeTarget = { role: 'grid', qualityMode: mode };
      }
      return;
    }

    if (data.type === 'SET_FOCUS_AUDIO') {
      if (typeof data.autoSyncLive === 'boolean') {
        autoSyncLive = data.autoSyncLive;
      }
      if (typeof data.liveSyncThresholdSec === 'number' && data.liveSyncThresholdSec >= 5) {
        liveSyncThresholdSec = data.liveSyncThresholdSec;
      }
      if (savedSnapshot === null && hasReadyPlayer()) {
        savedSnapshot = readCurrentState();
      }

      const wasFocused = activeTarget && activeTarget.role === 'focused';
      const vol100 = clamp100(Number(data.volume));
      const nextRole = data.role === 'focused' ? 'focused' : 'background';

      if (nextRole === 'focused') {
        if (!wasFocused) {
          focusedSinceAt = Date.now();
          isFocusPinned = false;
          pinnedTargetQuality = null;
          repinCount = 0;
        }
      } else {
        focusedSinceAt = 0;
        isFocusPinned = false;
        pinnedTargetQuality = null;
        repinCount = 0;
        clearFocusUpgradeTimer();
      }

      activeTarget = {
        volume100: vol100,
        volume01: clamp01(vol100 / 100),
        role: nextRole,
        unmuteFocused: Boolean(data.unmuteFocused),
        qualityMode: data.qualityMode || (nextRole === 'focused' ? 'hd1080' : 'bg_cap'),
      };

      ensurePlayerReadyApply();
      if (autoSyncLive) startLiveSyncMonitor();
      return;
    }

    if (data.type === 'SET_GRID_QUALITY') {
      if (typeof data.autoSyncLive === 'boolean') {
        autoSyncLive = data.autoSyncLive;
      }
      if (typeof data.liveSyncThresholdSec === 'number' && data.liveSyncThresholdSec >= 5) {
        liveSyncThresholdSec = data.liveSyncThresholdSec;
      }
      focusedSinceAt = 0;
      isFocusPinned = false;
      pinnedTargetQuality = null;
      repinCount = 0;
      clearFocusUpgradeTimer();
      activeTarget = {
        role: 'grid',
        qualityMode: data.qualityMode || 'large',
      };
      ensurePlayerReadyApply();
      if (autoSyncLive) startLiveSyncMonitor();
      return;
    }

    if (data.type === 'RESTORE_AUDIO') {
      const snapshot = savedSnapshot;
      const nextQualityMode = data.qualityMode || 'auto';
      savedSnapshot = null;
      lastAppliedKey = null;
      lastAppliedQualityKey = null;
      focusedSinceAt = 0;
      isFocusPinned = false;
      pinnedTargetQuality = null;
      repinCount = 0;
      twitchEnforceRemaining = 0;
      clearFocusUpgradeTimer();

      if (snapshot) {
        applyAudioState({
          volume100: snapshot.volume100,
          volume01: snapshot.volume01,
          muted: snapshot.muted,
          unmute: !snapshot.muted,
        });
      }

      activeTarget = {
        role: 'grid',
        qualityMode: nextQualityMode,
      };
      ensurePlayerReadyApply();
    }
  });
})();
