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

const els = {
  enabled: document.getElementById('enabled'),
  focusedVolume: document.getElementById('focusedVolume'),
  focusedVolumeVal: document.getElementById('focusedVolumeVal'),
  duckVolume: document.getElementById('duckVolume'),
  duckVolumeVal: document.getElementById('duckVolumeVal'),
  adaptiveQuality: document.getElementById('adaptiveQuality'),
  qualitySelectGrid: document.getElementById('quality-select-grid'),
  focusQuality: document.getElementById('focusQuality'),
  gridQuality: document.getElementById('gridQuality'),
  lowerBgQuality: document.getElementById('lowerBgQuality'),
  useFullscreen: document.getElementById('useFullscreen'),
  unmuteFocused: document.getElementById('unmuteFocused'),
  autoResumeLive: document.getElementById('autoResumeLive'),
  autoSyncLive: document.getElementById('autoSyncLive'),
  liveSyncThresholdRow: document.getElementById('live-sync-threshold-row'),
  liveSyncThresholdSec: document.getElementById('liveSyncThresholdSec'),
  showBadges: document.getElementById('showBadges'),
  showHud: document.getElementById('showHud'),
  tabStatus: document.getElementById('tab-status'),
  quickSwitchCard: document.getElementById('quick-switch-card'),
  streamPills: document.getElementById('stream-pills'),
  playAllBtn: document.getElementById('play-all-btn'),
  pauseAllBtn: document.getElementById('pause-all-btn'),
  syncLiveBtn: document.getElementById('sync-live-btn'),
  exitFocusBtn: document.getElementById('exit-focus-btn'),
  presetBtns: Array.from(document.querySelectorAll('.preset-btn[data-duck]')),
  allQualityBtns: Array.from(document.querySelectorAll('.preset-btn[data-all-quality]')),
};

let activeTabId = null;

function updatePresetHighlight(duckVolume) {
  for (const btn of els.presetBtns) {
    btn.classList.toggle('active', Number(btn.dataset.duck) === Number(duckVolume));
  }
}

function renderSettings(settings) {
  els.enabled.checked = Boolean(settings.enabled);
  els.focusedVolume.value = settings.focusedVolume;
  els.focusedVolumeVal.textContent = `${settings.focusedVolume}%`;
  els.duckVolume.value = settings.duckVolume;
  els.duckVolumeVal.textContent = `${settings.duckVolume}%`;
  els.adaptiveQuality.checked = Boolean(settings.adaptiveQuality);
  els.qualitySelectGrid.classList.toggle('disabled', !settings.adaptiveQuality);
  els.focusQuality.value = settings.focusQuality || 'hd1080';
  els.gridQuality.value = settings.gridQuality || 'large';
  els.lowerBgQuality.checked = Boolean(settings.lowerBgQuality);
  els.useFullscreen.checked = Boolean(settings.useFullscreen);
  els.unmuteFocused.checked = Boolean(settings.unmuteFocused);
  els.autoResumeLive.checked = Boolean(settings.autoResumeLive);
  els.autoSyncLive.checked = Boolean(settings.autoSyncLive);
  els.liveSyncThresholdRow.classList.toggle('disabled', !settings.autoSyncLive);
  els.liveSyncThresholdSec.value = String(settings.liveSyncThresholdSec || 15);
  els.showBadges.checked = Boolean(settings.showBadges);
  els.showHud.checked = Boolean(settings.showHud);
  updatePresetHighlight(settings.duckVolume);
}

function saveSetting(patch) {
  chrome.storage.sync.set(patch);
}

function refreshTabStatus() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') {
      els.tabStatus.textContent = 'No active tab';
      return;
    }

    activeTabId = tab.id;
    const isHolodex = Boolean(tab.url && tab.url.startsWith('https://holodex.net/multiview'));
    if (!isHolodex) {
      els.tabStatus.textContent = 'Open holodex.net/multiview to use';
      els.quickSwitchCard.hidden = true;
      return;
    }

    chrome.tabs.sendMessage(tab.id, { type: 'HFE_GET_STATUS' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.isMultiview) {
        els.tabStatus.textContent = 'Reload Holodex tab if newly installed';
        els.quickSwitchCard.hidden = true;
        return;
      }

      const count = res.streamCount || 0;
      const focusedIndex = typeof res.focusedIndex === 'number' ? res.focusedIndex : -1;

      if (count === 0) {
        els.tabStatus.textContent = 'Multiview active • 0 streams';
        els.quickSwitchCard.hidden = true;
        return;
      }

      els.tabStatus.textContent =
        focusedIndex >= 0
          ? `Focusing stream #${focusedIndex + 1} of ${count}`
          : `${count} stream${count === 1 ? '' : 's'} detected`;

      els.quickSwitchCard.hidden = false;
      els.exitFocusBtn.hidden = focusedIndex < 0;
      els.streamPills.innerHTML = '';

      const max = Math.min(count, 9);
      for (let i = 0; i < max; i++) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `stream-pill${i === focusedIndex ? ' active' : ''}`;
        btn.textContent = String(i + 1);
        btn.addEventListener('click', () => {
          chrome.tabs.sendMessage(activeTabId, { type: 'HFE_FOCUS_INDEX', index: i }, () => {
            setTimeout(refreshTabStatus, 80);
          });
        });
        els.streamPills.appendChild(btn);
      }
    });
  });
}

chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
  renderSettings({ ...DEFAULT_SETTINGS, ...stored });
});

els.enabled.addEventListener('change', () => saveSetting({ enabled: els.enabled.checked }));

els.adaptiveQuality.addEventListener('change', () => {
  const checked = els.adaptiveQuality.checked;
  els.qualitySelectGrid.classList.toggle('disabled', !checked);
  saveSetting({ adaptiveQuality: checked });
});

els.focusQuality.addEventListener('change', () =>
  saveSetting({ focusQuality: els.focusQuality.value })
);
els.gridQuality.addEventListener('change', () =>
  saveSetting({ gridQuality: els.gridQuality.value })
);
els.lowerBgQuality.addEventListener('change', () =>
  saveSetting({ lowerBgQuality: els.lowerBgQuality.checked })
);
els.useFullscreen.addEventListener('change', () =>
  saveSetting({ useFullscreen: els.useFullscreen.checked })
);
els.unmuteFocused.addEventListener('change', () =>
  saveSetting({ unmuteFocused: els.unmuteFocused.checked })
);
els.autoResumeLive.addEventListener('change', () =>
  saveSetting({ autoResumeLive: els.autoResumeLive.checked })
);
els.autoSyncLive.addEventListener('change', () => {
  const checked = els.autoSyncLive.checked;
  els.liveSyncThresholdRow.classList.toggle('disabled', !checked);
  saveSetting({ autoSyncLive: checked });
});
els.liveSyncThresholdSec.addEventListener('change', () =>
  saveSetting({ liveSyncThresholdSec: Number(els.liveSyncThresholdSec.value) })
);
els.showBadges.addEventListener('change', () => saveSetting({ showBadges: els.showBadges.checked }));
els.showHud.addEventListener('change', () => saveSetting({ showHud: els.showHud.checked }));

els.focusedVolume.addEventListener('input', () => {
  const val = Number(els.focusedVolume.value);
  els.focusedVolumeVal.textContent = `${val}%`;
  saveSetting({ focusedVolume: val });
});

els.duckVolume.addEventListener('input', () => {
  const val = Number(els.duckVolume.value);
  els.duckVolumeVal.textContent = `${val}%`;
  updatePresetHighlight(val);
  saveSetting({ duckVolume: val });
});

for (const btn of els.presetBtns) {
  btn.addEventListener('click', () => {
    const val = Number(btn.dataset.duck);
    els.duckVolume.value = val;
    els.duckVolumeVal.textContent = `${val}%`;
    updatePresetHighlight(val);
    saveSetting({ duckVolume: val });
  });
}

for (const btn of els.allQualityBtns) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.allQuality;
    for (const b of els.allQualityBtns) {
      b.classList.toggle('active', b === btn);
    }
    if (typeof activeTabId !== 'number') {
      els.tabStatus.textContent = 'Open holodex.net/multiview to use';
      return;
    }
    chrome.tabs.sendMessage(
      activeTabId,
      { type: 'HFE_SET_ALL_QUALITY', qualityMode: mode },
      (res) => {
        if (chrome.runtime.lastError || !res) {
          els.tabStatus.textContent = 'Reload Holodex tab if newly installed';
          return;
        }
        els.tabStatus.textContent = `Set ${res.count} stream${res.count === 1 ? '' : 's'} to ${btn.textContent}`;
      }
    );
  });
}

els.playAllBtn.addEventListener('click', () => {
  if (typeof activeTabId !== 'number') return;
  chrome.tabs.sendMessage(activeTabId, { type: 'HFE_PLAY_ALL' }, (res) => {
    if (chrome.runtime.lastError || !res) {
      els.tabStatus.textContent = 'Reload Holodex tab if newly installed';
      return;
    }
    els.tabStatus.textContent = `Playing ${res.count} stream${res.count === 1 ? '' : 's'}`;
  });
});

els.pauseAllBtn.addEventListener('click', () => {
  if (typeof activeTabId !== 'number') return;
  chrome.tabs.sendMessage(activeTabId, { type: 'HFE_PAUSE_ALL' }, (res) => {
    if (chrome.runtime.lastError || !res) {
      els.tabStatus.textContent = 'Reload Holodex tab if newly installed';
      return;
    }
    els.tabStatus.textContent = `Paused ${res.count} stream${res.count === 1 ? '' : 's'}`;
  });
});

els.syncLiveBtn.addEventListener('click', () => {
  if (typeof activeTabId !== 'number') return;
  chrome.tabs.sendMessage(activeTabId, { type: 'HFE_SYNC_ALL_LIVE' }, (res) => {
    if (chrome.runtime.lastError || !res) {
      els.tabStatus.textContent = 'Reload Holodex tab if newly installed';
      return;
    }
    els.tabStatus.textContent = `Synced ${res.count} stream${res.count === 1 ? '' : 's'} to live`;
  });
});

els.exitFocusBtn.addEventListener('click', () => {
  if (typeof activeTabId !== 'number') return;
  chrome.tabs.sendMessage(activeTabId, { type: 'HFE_EXIT_FOCUS' }, () => {
    setTimeout(refreshTabStatus, 80);
  });
});

refreshTabStatus();
