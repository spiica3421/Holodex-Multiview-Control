/**
 * Runs in MAIN world inside embedded YouTube and Twitch player iframes.
 * Controls player volume and mute state for Holodex Multiview Focus Mode
 * without polling or fighting YouTube's internal volume curve.
 */
(() => {
  const HOLODEX_ORIGIN = 'https://holodex.net';
  if (window.top === window.self) return;

  const ancestors = window.location.ancestorOrigins;
  if (ancestors && ancestors.length > 0 && ancestors[ancestors.length - 1] !== HOLODEX_ORIGIN) {
    return;
  }

  let savedSnapshot = null;
  let activeTarget = null;
  let lastAppliedKey = null;
  let pendingObserver = null;
  let loadedListenerAttached = false;
  let qualityCapped = false;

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
      setTimeout(() => {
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
      }, 120);
    }
  }

  function safeUnmuteVideo(video) {
    if (!video || !video.muted) return;
    const wasPlaying = !video.paused;
    video.muted = false;

    if (wasPlaying) {
      setTimeout(() => {
        if (video.paused) {
          video.muted = true;
          video.play().catch(() => {});
        }
      }, 120);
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
        applyState({
          volume100: activeTarget.volume100,
          volume01: activeTarget.volume01,
          muted: savedSnapshot ? savedSnapshot.muted : false,
          unmute: false,
        });
      }
    });
  }

  function applyYouTubeQualityCap(yt, shouldCap) {
    if (!yt || typeof yt.setPlaybackQualityRange !== 'function') return;
    if (shouldCap) {
      if (qualityCapped) return;
      try {
        yt.setPlaybackQualityRange('tiny', 'small');
        qualityCapped = true;
      } catch {
        // Ignore if player doesn't support quality range on this stream
      }
      return;
    }

    if (!qualityCapped) return;
    qualityCapped = false;
    try {
      const levels =
        typeof yt.getAvailableQualityLevels === 'function' ? yt.getAvailableQualityLevels() : [];
      if (Array.isArray(levels) && levels.length > 0) {
        const filtered = levels.filter((lvl) => lvl && lvl !== 'auto');
        if (filtered.length > 0) {
          yt.setPlaybackQualityRange(filtered[filtered.length - 1], filtered[0]);
          return;
        }
      }
      yt.setPlaybackQualityRange('tiny', 'highres');
    } catch {
      // Ignore quality restore failures
    }
  }

  function applyState({ volume100, volume01, muted, unmute, capQuality }) {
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

        if (typeof capQuality === 'boolean') {
          applyYouTubeQualityCap(yt, capQuality);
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

    if (savedSnapshot === null) {
      savedSnapshot = readCurrentState();
    }

    const desiredMuted =
      activeTarget.role === 'focused'
        ? !activeTarget.unmuteFocused && savedSnapshot.muted
        : savedSnapshot.muted;
    const key = `${activeTarget.role}|${activeTarget.volume100}|${activeTarget.unmuteFocused}|${desiredMuted}|${activeTarget.lowerBgQuality}`;

    if (!force && key === lastAppliedKey) {
      return true;
    }
    lastAppliedKey = key;

    if (activeTarget.role === 'focused') {
      applyState({
        volume100: activeTarget.volume100,
        volume01: activeTarget.volume01,
        muted: activeTarget.unmuteFocused ? false : savedSnapshot.muted,
        unmute: activeTarget.unmuteFocused,
        capQuality: false,
      });
    } else {
      twitchEnforceRemaining = 2;
      twitchEnforceDeadline = Date.now() + 1800;
      applyState({
        volume100: activeTarget.volume100,
        volume01: activeTarget.volume01,
        muted: savedSnapshot.muted,
        unmute: false,
        capQuality: activeTarget.lowerBgQuality,
      });
    }

    return true;
  }

  function ensurePlayerReadyApply() {
    if (applyActiveTarget(false)) {
      disconnectPendingObserver();
      return;
    }

    if (!loadedListenerAttached) {
      loadedListenerAttached = true;
      document.addEventListener(
        'loadedmetadata',
        () => {
          if (activeTarget) applyActiveTarget(true);
        },
        true
      );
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
  }

  function disconnectPendingObserver() {
    if (pendingObserver) {
      pendingObserver.disconnect();
      pendingObserver = null;
    }
  }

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

    if (data.type === 'SET_FOCUS_AUDIO') {
      if (savedSnapshot === null && hasReadyPlayer()) {
        savedSnapshot = readCurrentState();
      }

      const vol100 = clamp100(Number(data.volume));
      activeTarget = {
        volume100: vol100,
        volume01: clamp01(vol100 / 100),
        role: data.role === 'focused' ? 'focused' : 'background',
        unmuteFocused: Boolean(data.unmuteFocused),
        lowerBgQuality: data.lowerBgQuality !== false,
      };

      ensurePlayerReadyApply();
      return;
    }

    if (data.type === 'RESTORE_AUDIO') {
      const snapshot = savedSnapshot;
      activeTarget = null;
      savedSnapshot = null;
      lastAppliedKey = null;
      twitchEnforceRemaining = 0;
      disconnectPendingObserver();

      if (snapshot) {
        applyState({
          volume100: snapshot.volume100,
          volume01: snapshot.volume01,
          muted: snapshot.muted,
          unmute: !snapshot.muted,
          capQuality: false,
        });
      } else {
        const yt = getYouTubePlayer();
        if (yt) applyYouTubeQualityCap(yt, false);
      }
    }
  });
})();
