/**
 * Runs in MAIN world inside embedded YouTube and Twitch player iframes.
 * Controls player volume, mute state, adaptive quality (YouTube only),
 * and safe live-edge sync (YouTube only — never touches Twitch currentTime/quality).
 */
(() => {
  const HOLODEX_ORIGIN = 'https://holodex.net';
  if (window.top === window.self) return;

  const ancestors = window.location.ancestorOrigins;
  if (ancestors && ancestors.length > 0 && ancestors[ancestors.length - 1] !== HOLODEX_ORIGIN) {
    return;
  }

  const IS_TWITCH =
    window.location.hostname === 'player.twitch.tv' ||
    window.location.hostname.endsWith('.twitch.tv');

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
  const LIVE_SYNC_COOLDOWN_MS = 45000;
  const LIVE_SYNC_POLL_MS = 6000;
  const LIVE_SYNC_BUFFER_TRIGGER_MS = 3000;
  const RESUME_POLL_MS = 3000;
  const RESUME_MIN_PAUSED_MS = 2000;
  const RESUME_COOLDOWN_MS = 8000;
  const RESUME_MAX_CONSECUTIVE = 3;

  let savedSnapshot = null;
  let activeTarget = null;
  let lastAppliedKey = null;
  let lastAppliedQualityKey = null;
  let pendingObserver = null;
  let startupRetryTimer = null;
  let focusUpgradeTimer = null;
  let focusRepinTimer = null;
  let unmuteRecoveryTimers = [];
  let focusedSinceAt = 0;
  let isFocusPinned = false;
  let pinnedTargetQuality = null;
  let manualMaxQuality = null;
  let manualPinnedExact = false;
  let repinCount = 0;
  let ytStateListenerAttached = false;
  let ytQualityListenerAttached = false;
  let pendingQualityRetry = false;
  let lastUserInteractionAt = 0;

  // Auto-resume unexpectedly paused live streams (YouTube & Twitch — never seeks/touches quality)
  let autoResumeLive = true;
  let resumeMonitorTimer = null;
  let unexpectedPausedSinceAt = 0;
  let lastResumeAttemptAt = 0;
  let resumeAttempts = 0;
  let lastPauseKeyAt = 0;
  const observedResumeVideos = new WeakSet();

  // Auto-sync to live edge state (YouTube live streams only)
  let autoSyncLive = true;
  let liveSyncThresholdSec = 15;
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
    if (IS_TWITCH) return null;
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

  function clearUnmuteRecoveryTimers() {
    for (const id of unmuteRecoveryTimers) {
      clearTimeout(id);
    }
    unmuteRecoveryTimers = [];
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

    clearUnmuteRecoveryTimers();
    yt.unMute();

    if (wasPlaying) {
      const recoverIfPaused = () => {
        if (!activeTarget || activeTarget.role !== 'focused') return;
        if (Date.now() - lastUserInteractionAt < 1500) return;
        // Only recover genuine autoplay pauses — don't mute during normal buffering (readyState < 2)
        if (video && video.paused && video.readyState >= 2) {
          if (typeof yt.mute === 'function') yt.mute();
          if (typeof yt.playVideo === 'function') {
            yt.playVideo();
          } else {
            video.play().catch(() => {});
          }
        }
      };
      unmuteRecoveryTimers.push(setTimeout(recoverIfPaused, 180));
      unmuteRecoveryTimers.push(setTimeout(recoverIfPaused, 550));
    }
  }

  function safeUnmuteVideo(video) {
    if (!video || !video.muted) return;
    const wasPlaying = !video.paused;

    clearUnmuteRecoveryTimers();
    video.muted = false;

    if (wasPlaying) {
      const recoverIfPaused = () => {
        if (!activeTarget || activeTarget.role !== 'focused') return;
        if (Date.now() - lastUserInteractionAt < 1500) return;
        if (video.paused && video.readyState >= 2) {
          video.muted = true;
          video.play().catch(() => {});
        }
      };
      unmuteRecoveryTimers.push(setTimeout(recoverIfPaused, 180));
      unmuteRecoveryTimers.push(setTimeout(recoverIfPaused, 550));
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

  function isQualityHigherThan(qualityA, qualityB) {
    const idxA = YOUTUBE_QUALITY_ORDER.indexOf(qualityA);
    const idxB = YOUTUBE_QUALITY_ORDER.indexOf(qualityB);
    if (idxA === -1 || idxB === -1) return false;
    return idxA < idxB;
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
          const pin = activeTarget.role === 'focused' ? isFocusPinned : manualPinnedExact;
          applyYouTubeQuality(yt, activeTarget.qualityMode, true, pin);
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
        // Guard 1: Keep manual ceiling/pin from reverting upward to highest quality
        if (manualMaxQuality && isQualityHigherThan(newQuality, manualMaxQuality)) {
          if (focusRepinTimer) clearTimeout(focusRepinTimer);
          focusRepinTimer = setTimeout(() => {
            focusRepinTimer = null;
            const currentYt = getYouTubePlayer();
            if (!currentYt || !manualMaxQuality) return;
            applyYouTubeQuality(currentYt, manualMaxQuality, true, manualPinnedExact);
          }, 800);
          return;
        }

        // Guard 2: Keep focused stream pinned at its target quality (only when playing smoothly)
        if (!isFocusPinned || !activeTarget || activeTarget.role !== 'focused') return;
        if (!pinnedTargetQuality || newQuality === pinnedTargetQuality) return;

        // Respect manual quality choices made inside the player gear menu
        if (Date.now() - lastUserInteractionAt < 4000) {
          isFocusPinned = false;
          manualMaxQuality = null;
          manualPinnedExact = false;
          return;
        }

        // If quality jumped higher than pinned target, always cap it back down
        const jumpedHigher = isQualityHigherThan(newQuality, pinnedTargetQuality);
        if (!jumpedHigher && repinCount >= 2) return;

        if (focusRepinTimer) clearTimeout(focusRepinTimer);
        focusRepinTimer = setTimeout(() => {
          focusRepinTimer = null;
          if (!isFocusPinned || !activeTarget || activeTarget.role !== 'focused') return;
          const currentYt = getYouTubePlayer();
          if (!currentYt) return;

          // Never fight ABR downward while the stream is actively buffering
          if (!jumpedHigher) {
            const state =
              typeof currentYt.getPlayerState === 'function' ? currentYt.getPlayerState() : null;
            const video = getVideoElements()[0];
            if (state !== 1 || (video && video.readyState < 3)) return;
          }

          const cur =
            typeof currentYt.getPlaybackQuality === 'function'
              ? currentYt.getPlaybackQuality()
              : null;
          if (cur !== pinnedTargetQuality) {
            if (!jumpedHigher) repinCount += 1;
            applyYouTubeQuality(currentYt, activeTarget.qualityMode, true, true);
          }
        }, 3000);
      });
    } catch {
      // Ignore if player rejects listener
    }
  }

  function isYouTubeLiveStream(yt) {
    if (!yt || typeof yt.getVideoData !== 'function') return false;
    try {
      const data = yt.getVideoData();
      return Boolean(data && data.isLive === true);
    } catch {
      return false;
    }
  }

  function getYouTubeLiveEdgeSeconds(yt) {
    if (!yt || typeof yt.getDuration !== 'function') return null;
    const dur = yt.getDuration();
    if (typeof dur === 'number' && Number.isFinite(dur) && dur > 10) {
      return dur;
    }
    return null;
  }

  function getYouTubeCurrentTime(yt) {
    if (!yt || typeof yt.getCurrentTime !== 'function') return null;
    const t = yt.getCurrentTime();
    if (typeof t === 'number' && Number.isFinite(t)) return t;
    return null;
  }

  function jumpToLiveEdge(force = false, minBehindSec = null) {
    // Never seek Twitch streams — mutating video.currentTime on Twitch MSE breaks buffering & A/V sync
    if (IS_TWITCH) {
      if (force) {
        for (const video of getVideoElements()) {
          if (video.paused) {
            userPaused = false;
            video.play().catch(() => {});
          }
        }
      }
      return false;
    }

    const yt = getYouTubePlayer();
    const video = getVideoElements()[0];
    if (!yt || !isYouTubeLiveStream(yt)) return false;

    const now = Date.now();
    if (!force && now - lastLiveSyncAt < LIVE_SYNC_COOLDOWN_MS) return false;

    const playerState =
      typeof yt.getPlayerState === 'function' ? yt.getPlayerState() : null;
    // Never seek while actively buffering — wait until playing resumes
    if (!force && (playerState === 3 || (video && video.readyState < 3 && !video.paused))) {
      return false;
    }

    const edge = getYouTubeLiveEdgeSeconds(yt);
    const current = getYouTubeCurrentTime(yt);
    if (edge === null || current === null) return false;

    const behind = edge - current;
    if (behind < 0 || behind > 43200) return false;

    const threshold = minBehindSec !== null ? minBehindSec : liveSyncThresholdSec;
    if (!force && behind <= threshold) return false;

    // Seek 2s inside the live edge so audio/video land on a valid ready segment
    const safeEdge = Math.max(0, edge - 2);
    lastLiveSyncAt = now;
    bufferingSinceAt = 0;

    try {
      if (typeof yt.seekTo === 'function') {
        yt.seekTo(safeEdge, true);
      }
      if (typeof yt.playVideo === 'function' && (!userPaused || force)) {
        userPaused = false;
        yt.playVideo();
      }
      return true;
    } catch {
      return false;
    }
  }

  function isLikelyUserPause() {
    const now = Date.now();
    return now - lastUserInteractionAt < 1500 || now - lastPauseKeyAt < 1500;
  }

  function isAnyLiveStream(yt, video) {
    if (IS_TWITCH) {
      return Boolean(video && (video.duration === Infinity || !Number.isFinite(video.duration)));
    }
    return isYouTubeLiveStream(yt);
  }

  function resumeStoppedStream(yt, video) {
    const now = Date.now();
    if (now - lastResumeAttemptAt < RESUME_COOLDOWN_MS) return;
    if (resumeAttempts >= RESUME_MAX_CONSECUTIVE) return;

    lastResumeAttemptAt = now;
    resumeAttempts += 1;

    try {
      if (yt && typeof yt.playVideo === 'function') {
        const state = typeof yt.getPlayerState === 'function' ? yt.getPlayerState() : null;
        if (state === 0) return; // Ended stream
        yt.playVideo();
        return;
      }

      if (video && video.paused && !video.ended) {
        video.play().catch(() => {
          // If browser blocks unmuted autoplay, retry muted so the video doesn't stay frozen
          video.muted = true;
          video.play().catch(() => {});
        });
      }
    } catch {
      // Ignore player errors
    }
  }

  function attachResumeVideoListeners(video) {
    if (!video || observedResumeVideos.has(video)) return;
    observedResumeVideos.add(video);

    video.addEventListener('pause', () => {
      if (isLikelyUserPause()) {
        userPaused = true;
        unexpectedPausedSinceAt = 0;
        return;
      }
      if (!unexpectedPausedSinceAt) {
        unexpectedPausedSinceAt = Date.now();
      }
    });

    video.addEventListener('play', () => {
      userPaused = false;
      unexpectedPausedSinceAt = 0;
    });

    video.addEventListener('playing', () => {
      userPaused = false;
      unexpectedPausedSinceAt = 0;
      resumeAttempts = 0;
    });
  }

  function startUnexpectedPauseMonitor() {
    if (resumeMonitorTimer) return;
    resumeMonitorTimer = setInterval(() => {
      if (!autoResumeLive) return;
      const yt = getYouTubePlayer();
      const video = getVideoElements()[0];
      if (!yt && !video) return;
      if (video) attachResumeVideoListeners(video);
      if (!isAnyLiveStream(yt, video)) return;
      if (userPaused) {
        unexpectedPausedSinceAt = 0;
        return;
      }

      const playerState =
        yt && typeof yt.getPlayerState === 'function' ? yt.getPlayerState() : null;
      if (playerState === 0 || (video && video.ended)) {
        unexpectedPausedSinceAt = 0;
        return;
      }

      const isPaused = playerState === 2 || Boolean(video && video.paused && video.readyState >= 2);
      if (!isPaused) {
        unexpectedPausedSinceAt = 0;
        if (playerState === 1 || (video && !video.paused)) {
          resumeAttempts = 0;
        }
        return;
      }

      // Skip if user just interacted inside the player
      if (Date.now() - lastUserInteractionAt < 2500 || Date.now() - lastPauseKeyAt < 2500) {
        return;
      }

      const now = Date.now();
      if (!unexpectedPausedSinceAt) {
        unexpectedPausedSinceAt = now;
        return;
      }

      if (now - unexpectedPausedSinceAt >= RESUME_MIN_PAUSED_MS) {
        resumeStoppedStream(yt, video);
      }
    }, RESUME_POLL_MS);
  }

  function attachLiveSyncVideoListeners(video) {
    if (IS_TWITCH || !video || observedLiveVideos.has(video)) return;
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
        jumpToLiveEdge(false, Math.max(10, liveSyncThresholdSec));
      }
    });
  }

  function startLiveSyncMonitor() {
    // Never run live-sync polling on Twitch iframes
    if (IS_TWITCH || liveSyncTimer) return;
    liveSyncTimer = setInterval(() => {
      if (!autoSyncLive) return;
      const yt = getYouTubePlayer();
      const video = getVideoElements()[0];
      if (!yt) return;
      if (video) attachLiveSyncVideoListeners(video);
      if (!isYouTubeLiveStream(yt) || userPaused) return;

      const playerState =
        typeof yt.getPlayerState === 'function' ? yt.getPlayerState() : null;
      // Only check when smoothly playing (never interrupt active buffering)
      const isPlaying = playerState === 1 && (!video || video.readyState >= 3);
      if (!isPlaying) return;

      jumpToLiveEdge(false, liveSyncThresholdSec);
    }, LIVE_SYNC_POLL_MS);
  }

  function applyYouTubeQuality(yt, qualityMode, force = false, pinExact = false) {
    if (IS_TWITCH || !yt || !qualityMode) return;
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
        manualMaxQuality = null;
        manualPinnedExact = false;
        isFocusPinned = false;
        pinnedTargetQuality = null;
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
        manualMaxQuality = null;
        manualPinnedExact = false;
        isFocusPinned = false;
        pinnedTargetQuality = null;
        if (typeof yt.setPlaybackQualityRange === 'function') {
          yt.setPlaybackQualityRange('tiny', 'small');
        }
        return;
      }

      const target = hasLevels ? resolveAvailableQuality(levels, qualityMode) : qualityMode;
      if (!target) return;

      attachYouTubeQualityGuard(yt);

      const currentQuality =
        typeof yt.getPlaybackQuality === 'function' ? yt.getPlaybackQuality() : null;

      if (pinExact) {
        if (activeTarget && activeTarget.role === 'focused') {
          isFocusPinned = true;
          pinnedTargetQuality = target;
        }
        if (typeof yt.setPlaybackQualityRange === 'function') {
          yt.setPlaybackQualityRange(target, target);
        }
        if (currentQuality !== target && typeof yt.setPlaybackQuality === 'function') {
          yt.setPlaybackQuality(target);
        }
        return;
      }

      // Raise floor immediately on focus so streams coming from bg_cap (240p) don't stay stuck at 240p
      let floor = 'tiny';
      if (activeTarget && activeTarget.role === 'focused') {
        floor =
          target === 'hd1080' || target === 'hd1440' || target === 'hd2160'
            ? 'hd720'
            : target === 'hd720'
            ? 'large'
            : 'tiny';
      }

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
        if (unmute) {
          safeUnmuteYouTube(yt);
        } else if (muted === true) {
          if (typeof yt.isMuted !== 'function' || !yt.isMuted()) {
            if (typeof yt.mute === 'function') yt.mute();
          }
        } else if (muted === false) {
          safeUnmuteYouTube(yt);
        }
        if (Math.round(yt.getVolume()) !== target100) {
          yt.setVolume(target100);
        }
        return;
      }

      // Twitch / generic HTML5 video
      for (const video of getVideoElements()) {
        attachTwitchVideoGuard(video);
        if (unmute) {
          safeUnmuteVideo(video);
        } else if (muted === true && !video.muted) {
          video.muted = true;
        } else if (muted === false && video.muted) {
          safeUnmuteVideo(video);
        }
        if (Math.abs(video.volume - target01) > 0.01) {
          video.volume = target01;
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
      const key = `grid|${activeTarget.qualityMode}|${Boolean(manualMaxQuality)}`;
      if (!force && key === lastAppliedKey) {
        return true;
      }
      lastAppliedKey = key;

      if (yt) {
        applyYouTubeQuality(yt, activeTarget.qualityMode, force, manualPinnedExact);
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
      clearUnmuteRecoveryTimers();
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
      // Respect explicit manual "Set all streams" lock while active
      if (manualMaxQuality && activeTarget.role !== 'background') {
        applyYouTubeQuality(yt, manualMaxQuality, force, manualPinnedExact);
        return true;
      }

      if (activeTarget.role === 'focused' && activeTarget.qualityMode !== 'auto') {
        const elapsed = focusedSinceAt ? Date.now() - focusedSinceAt : 0;
        const remaining = Math.max(0, FOCUS_UPGRADE_DELAY_MS - elapsed);

        // Immediately lift from 240p background cap to at least 480p/720p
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

  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === ' ' || event.key === 'k' || event.key === 'K') {
        lastPauseKeyAt = Date.now();
      }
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
      if (autoSyncLive && !IS_TWITCH) startLiveSyncMonitor();
      return;
    }

    if (data.type === 'SYNC_TO_LIVE') {
      jumpToLiveEdge(true, 0);
      return;
    }

    if (data.type === 'PLAY_NOW') {
      userPaused = false;
      unexpectedPausedSinceAt = 0;
      resumeAttempts = 0;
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
      unexpectedPausedSinceAt = 0;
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
      if (IS_TWITCH) return;
      const mode = data.qualityMode || 'auto';
      focusedSinceAt = 0;
      isFocusPinned = false;
      pinnedTargetQuality = null;
      repinCount = 0;
      clearFocusUpgradeTimer();
      lastAppliedQualityKey = null;

      if (mode === 'auto') {
        manualMaxQuality = null;
        manualPinnedExact = false;
      } else {
        manualMaxQuality = mode;
        manualPinnedExact = true;
      }

      const yt = getYouTubePlayer();
      if (yt) {
        applyYouTubeQuality(yt, mode, true, mode !== 'auto');
      }

      if (activeTarget) {
        activeTarget.qualityMode = mode;
      } else {
        activeTarget = { role: 'grid', qualityMode: mode };
      }
      return;
    }

    if (data.type === 'SET_FOCUS_AUDIO') {
      if (typeof data.autoResumeLive === 'boolean') {
        autoResumeLive = data.autoResumeLive;
      }
      if (typeof data.autoSyncLive === 'boolean') {
        autoSyncLive = data.autoSyncLive;
      }
      if (typeof data.liveSyncThresholdSec === 'number' && data.liveSyncThresholdSec >= 5) {
        liveSyncThresholdSec = data.liveSyncThresholdSec;
      }
      if (data.clearManualOverride) {
        manualMaxQuality = null;
        manualPinnedExact = false;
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
        clearUnmuteRecoveryTimers();
      }

      activeTarget = {
        volume100: vol100,
        volume01: clamp01(vol100 / 100),
        role: nextRole,
        unmuteFocused: Boolean(data.unmuteFocused),
        qualityMode: data.qualityMode || (nextRole === 'focused' ? 'hd1080' : 'bg_cap'),
      };

      ensurePlayerReadyApply();
      if (autoSyncLive && !IS_TWITCH) startLiveSyncMonitor();
      if (autoResumeLive) startUnexpectedPauseMonitor();
      return;
    }

    if (data.type === 'SET_GRID_QUALITY') {
      if (typeof data.autoResumeLive === 'boolean') {
        autoResumeLive = data.autoResumeLive;
      }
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
      clearUnmuteRecoveryTimers();

      if (data.clearManualOverride) {
        manualMaxQuality = null;
        manualPinnedExact = false;
      }

      activeTarget = {
        role: 'grid',
        qualityMode: manualMaxQuality || data.qualityMode || 'large',
      };
      ensurePlayerReadyApply();
      if (autoSyncLive && !IS_TWITCH) startLiveSyncMonitor();
      if (autoResumeLive) startUnexpectedPauseMonitor();
      return;
    }

    if (data.type === 'RESTORE_AUDIO') {
      const snapshot = savedSnapshot;
      const nextQualityMode = manualMaxQuality || data.qualityMode || 'auto';
      savedSnapshot = null;
      lastAppliedKey = null;
      lastAppliedQualityKey = null;
      focusedSinceAt = 0;
      isFocusPinned = false;
      pinnedTargetQuality = null;
      repinCount = 0;
      twitchEnforceRemaining = 0;
      clearFocusUpgradeTimer();
      clearUnmuteRecoveryTimers();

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
