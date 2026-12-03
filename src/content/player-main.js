/**
 * Runs in MAIN world inside embedded YouTube and Twitch player iframes.
 * Controls player volume and mute state for Holodex Multiview Focus Mode.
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
  let isApplying = false;
  let lastEnforceAt = 0;
  let observedVideos = new WeakSet();

  function clamp01(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) return 1;
    return Math.min(1, Math.max(0, value));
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

  function readCurrentState() {
    const yt = getYouTubePlayer();
    if (yt) {
      return {
        volume01: clamp01(yt.getVolume() / 100),
        muted: typeof yt.isMuted === 'function' ? Boolean(yt.isMuted()) : false,
      };
    }

    const video = getVideoElements()[0];
    if (video) {
      return {
        volume01: clamp01(video.volume),
        muted: Boolean(video.muted),
      };
    }

    return { volume01: 1, muted: false };
  }

  function applyState({ volume01, muted, unmute }) {
    const target01 = clamp01(volume01);
    const target100 = Math.round(target01 * 100);

    isApplying = true;
    try {
      const yt = getYouTubePlayer();
      if (yt) {
        yt.setVolume(target100);
        if (unmute && typeof yt.unMute === 'function') {
          yt.unMute();
        } else if (muted === true && typeof yt.mute === 'function') {
          yt.mute();
        } else if (muted === false && typeof yt.unMute === 'function') {
          yt.unMute();
        }
      }

      for (const video of getVideoElements()) {
        attachVideoListeners(video);
        video.volume = target01;
        if (unmute) {
          video.muted = false;
        } else if (typeof muted === 'boolean') {
          video.muted = muted;
        }
      }
    } finally {
      setTimeout(() => {
        isApplying = false;
      }, 60);
    }
  }

  function applyActiveTarget() {
    if (!activeTarget) return;

    if (activeTarget.role === 'focused') {
      applyState({
        volume01: activeTarget.volume01,
        unmute: activeTarget.unmuteFocused,
      });
    } else {
      const wasMuted = savedSnapshot ? savedSnapshot.muted : false;
      applyState({
        volume01: activeTarget.volume01,
        muted: wasMuted,
        unmute: false,
      });
    }
  }

  function attachVideoListeners(video) {
    if (!video || observedVideos.has(video)) return;
    observedVideos.add(video);

    const onReadyOrPlay = () => {
      if (activeTarget) applyActiveTarget();
    };

    video.addEventListener('loadedmetadata', onReadyOrPlay);
    video.addEventListener('playing', onReadyOrPlay);
    video.addEventListener('volumechange', () => {
      if (isApplying || !activeTarget || activeTarget.role !== 'background') return;
      const now = Date.now();
      if (now - lastEnforceAt < 120) return;
      if (Math.abs(video.volume - activeTarget.volume01) > 0.02) {
        lastEnforceAt = now;
        applyActiveTarget();
      }
    });
  }

  const observer = new MutationObserver(() => {
    for (const video of getVideoElements()) {
      attachVideoListeners(video);
    }
    if (activeTarget) {
      applyActiveTarget();
    }
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  for (const video of getVideoElements()) {
    attachVideoListeners(video);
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
      if (savedSnapshot === null) {
        savedSnapshot = readCurrentState();
      }

      activeTarget = {
        volume01: clamp01((Number(data.volume) || 0) / 100),
        role: data.role === 'focused' ? 'focused' : 'background',
        unmuteFocused: Boolean(data.unmuteFocused),
      };

      applyActiveTarget();
      return;
    }

    if (data.type === 'RESTORE_AUDIO') {
      const snapshot = savedSnapshot;
      activeTarget = null;
      savedSnapshot = null;

      if (snapshot) {
        applyState({
          volume01: snapshot.volume01,
          muted: snapshot.muted,
          unmute: !snapshot.muted,
        });
      }
    }
  });
})();
