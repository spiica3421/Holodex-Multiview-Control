/**
 * Top-frame controller for https://holodex.net/multiview
 * Handles stream cell numbering, keyboard shortcuts (1-9, 0, Esc),
 * fullscreen spotlight CSS toggling, floating HUD, adaptive video quality,
 * and idempotent audio ducking.
 */
(() => {
  const DEFAULT_SETTINGS = {
    enabled: true,
    duckVolume: 50,
    focusedVolume: 100,
    useFullscreen: true,
    showBadges: true,
    showHud: true,
    unmuteFocused: true,
    lowerBgQuality: true,
    adaptiveQuality: true,
    focusQuality: 'hd1080',
    gridQuality: 'large',
    autoSyncLive: true,
    autoResumeLive: true,
    liveSyncThresholdSec: 15,
  };

  const VIDEO_IFRAME_SELECTOR = [
    '.mv-frame iframe',
    'iframe[src*="youtube.com/embed"]',
    'iframe[src*="youtube-nocookie.com/embed"]',
    'iframe[src*="player.twitch.tv"]',
  ].join(', ');

  let settings = { ...DEFAULT_SETTINGS };
  let focusedCell = null;
  let enteredFullscreenByFocus = false;
  let hudHideTimer = null;
  let toastTimer = null;
  let refreshDebounceTimer = null;
  let lastPathname = location.pathname;
  let iframeStateSignatures = new WeakMap();
  let lastCellListSignature = '';
  let manualAllQualityOverride = null;

  function isMultiviewPage() {
    return location.pathname.startsWith('/multiview');
  }

  function loadSettings() {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
      settings = { ...DEFAULT_SETTINGS, ...stored };
      syncFocusStateToUI();
    });
  }

  function parseGridCoords(item) {
    let top = parseFloat(item.style.top);
    let left = parseFloat(item.style.left);

    if (Number.isNaN(top) || Number.isNaN(left)) {
      const transform = item.style.transform || '';
      const match = transform.match(/translate3d\(\s*([-\d.]+)px,\s*([-\d.]+)px/);
      if (match) {
        left = parseFloat(match[1]);
        top = parseFloat(match[2]);
      }
    }

    if (Number.isNaN(top) || Number.isNaN(left)) {
      const rect = item.getBoundingClientRect();
      top = rect.top;
      left = rect.left;
    }

    return { top, left };
  }

  function isChatIframe(iframe) {
    if (!iframe) return false;
    const src = iframe.getAttribute('src') || '';
    if (src.includes('live_chat') || src.includes('/chat')) return true;
    return Boolean(iframe.closest('.watch-live-chat, .embedded-chat'));
  }

  function getCellIframe(cell) {
    if (!cell) return null;
    const mvIframe = cell.querySelector('.mv-frame iframe');
    if (mvIframe && !isChatIframe(mvIframe)) return mvIframe;

    const candidates = cell.querySelectorAll(VIDEO_IFRAME_SELECTOR);
    for (const iframe of candidates) {
      if (!isChatIframe(iframe)) return iframe;
    }
    return null;
  }

  function getVideoCells() {
    const items = Array.from(document.querySelectorAll('.vue-grid-layout .vue-grid-item'));
    const videoItems = items.filter((item) => {
      if (item.querySelector('.watch-live-chat, .embedded-chat')) return false;
      return Boolean(getCellIframe(item));
    });

    videoItems.sort((a, b) => {
      const posA = parseGridCoords(a);
      const posB = parseGridCoords(b);
      const rowA = Math.round(posA.top / 24);
      const rowB = Math.round(posB.top / 24);
      if (rowA !== rowB) return rowA - rowB;
      return posA.left - posB.left;
    });

    return videoItems;
  }

  function isIframeStillAboutBlank(iframe) {
    try {
      // Cross-origin iframes (youtube.com, player.twitch.tv) throw SecurityError when reading location.href.
      // If reading it succeeds, the iframe is still at about:blank (holodex.net origin) and not ready yet.
      return Boolean(iframe.contentWindow && iframe.contentWindow.location.href === 'about:blank');
    } catch {
      return false;
    }
  }

  function postMessageToIframe(iframe, payload) {
    if (!iframe || !iframe.contentWindow) return false;
    if (isIframeStillAboutBlank(iframe)) return false;

    let targetOrigin = '*';
    try {
      if (iframe.src && iframe.src.startsWith('http')) {
        targetOrigin = new URL(iframe.src).origin;
      }
    } catch {
      targetOrigin = '*';
    }

    try {
      iframe.contentWindow.postMessage(
        JSON.stringify({ __hfe: true, ...payload }),
        targetOrigin
      );
      return true;
    } catch {
      return false;
    }
  }

  function getGridQualityMode() {
    if (manualAllQualityOverride) return manualAllQualityOverride;
    if (!settings.enabled || !settings.adaptiveQuality) return 'auto';
    return settings.gridQuality || 'large';
  }

  function getFocusQualityMode() {
    if (manualAllQualityOverride) return manualAllQualityOverride;
    if (!settings.adaptiveQuality) return 'auto';
    return settings.focusQuality || 'hd1080';
  }

  function getBackgroundQualityMode() {
    if (settings.lowerBgQuality) return 'bg_cap';
    return getGridQualityMode();
  }

  function isTwitchIframe(iframe) {
    if (!iframe) return false;
    const src = iframe.getAttribute('src') || '';
    return src.includes('player.twitch.tv');
  }

  function applyStateToAllPlayers(force = false) {
    if (!isMultiviewPage()) return;
    const cells = getVideoCells();

    for (const cell of cells) {
      const iframe = getCellIframe(cell);
      if (!iframe) continue;

      let payload;
      if (focusedCell && settings.enabled) {
        const isFocused = cell === focusedCell;
        payload = isFocused
          ? {
              type: 'SET_FOCUS_AUDIO',
              role: 'focused',
              volume: settings.focusedVolume,
              unmuteFocused: settings.unmuteFocused,
              qualityMode: getFocusQualityMode(),
              autoSyncLive: settings.autoSyncLive,
              autoResumeLive: settings.autoResumeLive,
              liveSyncThresholdSec: Number(settings.liveSyncThresholdSec) || 15,
              clearManualOverride: !manualAllQualityOverride,
            }
          : {
              type: 'SET_FOCUS_AUDIO',
              role: 'background',
              volume: settings.duckVolume,
              unmuteFocused: false,
              qualityMode: getBackgroundQualityMode(),
              autoSyncLive: settings.autoSyncLive,
              autoResumeLive: settings.autoResumeLive,
              liveSyncThresholdSec: Number(settings.liveSyncThresholdSec) || 15,
            };
      } else {
        payload = {
          type: 'SET_GRID_QUALITY',
          qualityMode: getGridQualityMode(),
          autoSyncLive: settings.autoSyncLive,
          autoResumeLive: settings.autoResumeLive,
          liveSyncThresholdSec: Number(settings.liveSyncThresholdSec) || 15,
          clearManualOverride: !manualAllQualityOverride,
        };
      }

      const sig = JSON.stringify([payload, iframe.src]);
      if (!force && iframeStateSignatures.get(iframe) === sig) {
        continue;
      }

      if (postMessageToIframe(iframe, payload)) {
        iframeStateSignatures.set(iframe, sig);
      } else {
        iframe.addEventListener(
          'load',
          () => {
            applyStateToAllPlayers(false);
          },
          { once: true }
        );
      }
    }
  }

  function restoreAudioAllCells() {
    iframeStateSignatures = new WeakMap();
    const gridQualityMode = getGridQualityMode();
    const cells = getVideoCells();
    for (const cell of cells) {
      const iframe = getCellIframe(cell);
      if (iframe) {
        postMessageToIframe(iframe, {
          type: 'RESTORE_AUDIO',
          qualityMode: gridQualityMode,
        });
      }
    }
  }

  function notifyFocusState(active) {
    chrome.runtime.sendMessage({ type: 'HFE_SET_FOCUS_STATE', active }).catch(() => {});
  }

  function updateBadges() {
    const existingBadges = document.querySelectorAll('.hfe-cell-badge');
    const active = settings.enabled && settings.showBadges && isMultiviewPage() && !focusedCell;

    if (!active) {
      existingBadges.forEach((b) => b.remove());
      return;
    }

    const cells = getVideoCells();
    const validSet = new Set(cells);

    existingBadges.forEach((badge) => {
      if (!validSet.has(badge.parentElement)) {
        badge.remove();
      }
    });

    cells.forEach((cell, idx) => {
      const num = idx + 1;
      let badge = cell.querySelector(':scope > .hfe-cell-badge');
      if (num > 9) {
        if (badge) badge.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement('div');
        badge.className = 'hfe-cell-badge';
        cell.appendChild(badge);
      }
      const label = String(num);
      if (badge.textContent !== label) {
        badge.textContent = label;
      }
    });
  }

  function ensureHud() {
    let hud = document.getElementById('hfe-focus-hud');
    if (hud) return hud;

    hud = document.createElement('div');
    hud.id = 'hfe-focus-hud';
    hud.addEventListener('mouseenter', () => {
      clearTimeout(hudHideTimer);
      hud.classList.add('hfe-hud-visible');
    });
    hud.addEventListener('mouseleave', () => {
      scheduleHudHide();
    });

    document.body.appendChild(hud);
    return hud;
  }

  function formatQualityLabel(mode) {
    const labels = {
      hd2160: '4K',
      hd1440: '1440p',
      hd1080: '1080p',
      hd720: '720p',
      large: '480p',
      medium: '360p',
      small: '240p',
      tiny: '144p',
      auto: 'Auto',
    };
    return labels[mode] || 'Auto';
  }

  function renderHud() {
    const hud = document.getElementById('hfe-focus-hud');
    if (!focusedCell || !settings.showHud) {
      if (hud) hud.classList.remove('hfe-hud-visible');
      return;
    }

    const el = ensureHud();
    const cells = getVideoCells();
    const activeIndex = cells.indexOf(focusedCell);
    const activeNum = activeIndex >= 0 ? activeIndex + 1 : '?';

    el.innerHTML = '';

    const tag = document.createElement('span');
    tag.className = 'hfe-hud-tag';
    tag.textContent = `Focus #${activeNum}`;
    el.appendChild(tag);

    const meta = document.createElement('span');
    meta.className = 'hfe-hud-meta';
    const qLabel = settings.adaptiveQuality ? ` • ${formatQualityLabel(settings.focusQuality)}` : '';
    meta.textContent = `Bg ${settings.duckVolume}%${qLabel}`;
    el.appendChild(meta);

    const pills = document.createElement('div');
    pills.className = 'hfe-hud-pills';

    const maxPills = Math.min(cells.length, 9);
    for (let i = 0; i < maxPills; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `hfe-hud-btn${i === activeIndex ? ' hfe-active' : ''}`;
      btn.textContent = String(i + 1);
      btn.title = `Focus stream #${i + 1}`;
      btn.addEventListener('click', (e) => {
        e.currentTarget.blur();
        focusCellByIndex(i);
      });
      pills.appendChild(btn);
    }
    el.appendChild(pills);

    const liveBtn = document.createElement('button');
    liveBtn.type = 'button';
    liveBtn.className = 'hfe-hud-btn';
    liveBtn.textContent = 'Go Live';
    liveBtn.title = 'Jump focused stream to the newest live edge';
    liveBtn.addEventListener('click', (e) => {
      e.currentTarget.blur();
      const iframe = getCellIframe(focusedCell);
      if (!iframe) return;
      if (isTwitchIframe(iframe)) {
        showToast('Live sync is YouTube-only (protects Twitch playback)');
        return;
      }
      postMessageToIframe(iframe, { type: 'SYNC_TO_LIVE' });
    });
    el.appendChild(liveBtn);

    if (!document.fullscreenElement) {
      const fsBtn = document.createElement('button');
      fsBtn.type = 'button';
      fsBtn.className = 'hfe-hud-btn';
      fsBtn.textContent = 'Fullscreen';
      fsBtn.addEventListener('click', (e) => {
        e.currentTarget.blur();
        enterBrowserFullscreen();
      });
      el.appendChild(fsBtn);
    }

    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'hfe-hud-btn hfe-exit';
    exitBtn.textContent = 'Exit (Esc)';
    exitBtn.addEventListener('click', (e) => {
      e.currentTarget.blur();
      exitFocusMode({ exitFs: true });
    });
    el.appendChild(exitBtn);
  }

  function scheduleHudHide() {
    clearTimeout(hudHideTimer);
    if (!focusedCell || !settings.showHud) return;
    hudHideTimer = setTimeout(() => {
      const hud = document.getElementById('hfe-focus-hud');
      if (hud && !hud.matches(':hover')) {
        hud.classList.remove('hfe-hud-visible');
      }
    }, 2400);
  }

  function showHudTemporary() {
    if (!focusedCell || !settings.showHud) return;
    renderHud();
    const hud = ensureHud();
    hud.classList.add('hfe-hud-visible');
    scheduleHudHide();
  }

  function showToast(message) {
    let toast = document.getElementById('hfe-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'hfe-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('hfe-toast-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('hfe-toast-visible');
    }, 1600);
  }

  function enterBrowserFullscreen() {
    if (document.fullscreenElement) return;
    const target = document.documentElement;
    if (target && typeof target.requestFullscreen === 'function') {
      target
        .requestFullscreen()
        .then(() => {
          enteredFullscreenByFocus = true;
          renderHud();
        })
        .catch(() => {
          // Fullscreen may be blocked if triggered via cross-origin iframe message;
          // viewport-filling CSS spotlight remains active.
        });
    }
  }

  function focusCellByIndex(idx) {
    if (!settings.enabled || !isMultiviewPage()) return;

    const cells = getVideoCells();
    if (cells.length === 0) {
      showToast('No video streams in multiview');
      return;
    }

    if (idx < 0 || idx >= cells.length) {
      showToast(`No stream #${idx + 1} (only ${cells.length} active)`);
      return;
    }

    const targetCell = cells[idx];
    if (focusedCell === targetCell) {
      exitFocusMode({ exitFs: true });
      return;
    }

    if (settings.useFullscreen && !document.fullscreenElement) {
      enterBrowserFullscreen();
    }

    if (focusedCell) {
      focusedCell.classList.remove('hfe-focus-target');
    }

    focusedCell = targetCell;
    focusedCell.classList.add('hfe-focus-target');
    document.documentElement.classList.add('hfe-focus-active');

    updateBadges();
    notifyFocusState(true);
    applyStateToAllPlayers(false);
    showHudTemporary();
  }

  function exitFocusMode({ exitFs = true } = {}) {
    if (!focusedCell) return;

    focusedCell.classList.remove('hfe-focus-target');
    focusedCell = null;
    document.documentElement.classList.remove('hfe-focus-active');

    clearTimeout(hudHideTimer);
    const hud = document.getElementById('hfe-focus-hud');
    if (hud) hud.classList.remove('hfe-hud-visible');

    restoreAudioAllCells();
    notifyFocusState(false);
    updateBadges();

    const shouldExitFs = exitFs && enteredFullscreenByFocus && Boolean(document.fullscreenElement);
    enteredFullscreenByFocus = false;
    if (shouldExitFs) {
      document.exitFullscreen().catch(() => {});
    }
  }

  function syncFocusStateToUI() {
    if (!settings.enabled || !isMultiviewPage()) {
      exitFocusMode({ exitFs: true });
      updateBadges();
      applyStateToAllPlayers(true);
      return;
    }

    if (focusedCell && !focusedCell.isConnected) {
      exitFocusMode({ exitFs: true });
      return;
    }

    updateBadges();
    applyStateToAllPlayers(true);
    if (focusedCell) {
      renderHud();
    }
  }

  function handleKeyInput(key) {
    if (!settings.enabled || !isMultiviewPage()) return false;

    if (key === 'Escape' || key === '0') {
      if (focusedCell) {
        exitFocusMode({ exitFs: true });
        return true;
      }
      return false;
    }

    if (/^[1-9]$/.test(key)) {
      const idx = parseInt(key, 10) - 1;
      focusCellByIndex(idx);
      return true;
    }

    return false;
  }

  function isEditableElement(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest('[contenteditable="true"]'));
  }

  function hasActiveDialog() {
    return Boolean(document.querySelector('.v-dialog--active'));
  }

  window.addEventListener(
    'keydown',
    (event) => {
      if (!settings.enabled || !isMultiviewPage()) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      if (isEditableElement(event.target) || hasActiveDialog()) return;

      const handled = handleKeyInput(event.key);
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true
  );

  window.addEventListener('mousemove', (event) => {
    if (!focusedCell || !settings.showHud) return;
    if (event.clientY <= 72) {
      showHudTemporary();
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && focusedCell && enteredFullscreenByFocus) {
      enteredFullscreenByFocus = false;
      exitFocusMode({ exitFs: false });
    } else if (focusedCell) {
      renderHud();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'HFE_FORWARD_KEY') {
      if (!hasActiveDialog()) {
        handleKeyInput(message.key);
      }
      return;
    }

    if (message?.type === 'HFE_SYNC_PLAYERS' || message?.type === 'HFE_SYNC_AUDIO') {
      applyStateToAllPlayers(false);
      return;
    }

    if (message?.type === 'HFE_GET_STATUS') {
      const cells = isMultiviewPage() ? getVideoCells() : [];
      const focusedIndex = focusedCell ? cells.indexOf(focusedCell) : -1;
      sendResponse({
        isMultiview: isMultiviewPage(),
        streamCount: cells.length,
        focusedIndex,
      });
      return;
    }

    if (message?.type === 'HFE_FOCUS_INDEX') {
      focusCellByIndex(Number(message.index));
      return;
    }

    if (message?.type === 'HFE_PLAY_ALL') {
      const cells = isMultiviewPage() ? getVideoCells() : [];
      let sent = 0;
      for (const cell of cells) {
        const iframe = getCellIframe(cell);
        if (iframe && postMessageToIframe(iframe, { type: 'PLAY_NOW' })) {
          sent += 1;
        }
      }
      showToast(
        sent > 0 ? `Playing ${sent} stream${sent === 1 ? '' : 's'}` : 'No active video streams'
      );
      sendResponse({ count: sent });
      return;
    }

    if (message?.type === 'HFE_PAUSE_ALL') {
      const cells = isMultiviewPage() ? getVideoCells() : [];
      let sent = 0;
      for (const cell of cells) {
        const iframe = getCellIframe(cell);
        if (iframe && postMessageToIframe(iframe, { type: 'PAUSE_NOW' })) {
          sent += 1;
        }
      }
      showToast(
        sent > 0 ? `Paused ${sent} stream${sent === 1 ? '' : 's'}` : 'No active video streams'
      );
      sendResponse({ count: sent });
      return;
    }

    if (message?.type === 'HFE_SYNC_ALL_LIVE') {
      const cells = isMultiviewPage() ? getVideoCells() : [];
      let sent = 0;
      for (const cell of cells) {
        const iframe = getCellIframe(cell);
        if (!iframe || isTwitchIframe(iframe)) continue;
        if (postMessageToIframe(iframe, { type: 'SYNC_TO_LIVE' })) {
          sent += 1;
        }
      }
      showToast(
        sent > 0
          ? `Synced ${sent} YouTube stream${sent === 1 ? '' : 's'} to live`
          : 'No YouTube streams to sync'
      );
      sendResponse({ count: sent });
      return;
    }

    if (message?.type === 'HFE_SET_ALL_QUALITY') {
      const mode = message.qualityMode || 'auto';
      manualAllQualityOverride = mode === 'auto' ? null : mode;
      iframeStateSignatures = new WeakMap();

      const cells = isMultiviewPage() ? getVideoCells() : [];
      let sent = 0;
      for (const cell of cells) {
        const iframe = getCellIframe(cell);
        if (!iframe || isTwitchIframe(iframe)) continue;
        if (postMessageToIframe(iframe, { type: 'SET_QUALITY_NOW', qualityMode: mode })) {
          sent += 1;
        }
      }
      showToast(
        sent > 0
          ? `Set ${sent} YouTube stream${sent === 1 ? '' : 's'} → ${formatQualityLabel(mode)}`
          : 'No YouTube streams active'
      );
      sendResponse({ count: sent, qualityMode: mode });
      return;
    }

    if (message?.type === 'HFE_EXIT_FOCUS') {
      exitFocusMode({ exitFs: true });
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.adaptiveQuality || changes.focusQuality || changes.gridQuality) {
      manualAllQualityOverride = null;
    }
    for (const [key, change] of Object.entries(changes)) {
      if (key in DEFAULT_SETTINGS) {
        settings[key] = change.newValue;
      }
    }
    syncFocusStateToUI();
  });

  function isExtensionNode(node) {
    if (!(node instanceof Element)) return false;
    return Boolean(
      node.closest('#hfe-focus-hud, #hfe-toast, .hfe-cell-badge') ||
        node.classList.contains('hfe-cell-badge')
    );
  }

  function scheduleRefresh() {
    clearTimeout(refreshDebounceTimer);
    refreshDebounceTimer = setTimeout(() => {
      if (location.pathname !== lastPathname) {
        lastPathname = location.pathname;
        syncFocusStateToUI();
        return;
      }
      if (!isMultiviewPage()) return;

      if (focusedCell && !focusedCell.isConnected) {
        exitFocusMode({ exitFs: true });
        return;
      }

      const cells = getVideoCells();
      const signature = cells
        .map((cell, i) => {
          const iframe = getCellIframe(cell);
          return `${i}:${iframe ? iframe.src : ''}`;
        })
        .join('|');

      if (signature !== lastCellListSignature) {
        lastCellListSignature = signature;
        updateBadges();
        applyStateToAllPlayers(false);
        if (focusedCell) {
          renderHud();
        }
      }
    }, 250);
  }

  const domObserver = new MutationObserver((mutations) => {
    const hasRelevantMutation = mutations.some((m) => !isExtensionNode(m.target));
    if (hasRelevantMutation) {
      scheduleRefresh();
    }
  });

  if (document.body) {
    domObserver.observe(document.body, { childList: true, subtree: true });
  }

  window.addEventListener('popstate', scheduleRefresh);
  window.addEventListener('hashchange', scheduleRefresh);
  window.addEventListener('beforeunload', () => {
    if (focusedCell) {
      restoreAudioAllCells();
      notifyFocusState(false);
    }
  });

  loadSettings();
})();
