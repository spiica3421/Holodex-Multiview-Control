/**
 * Background service worker for Holodex Multiview Focus.
 * Relays keyboard events and iframe-ready notifications from embedded
 * YouTube/Twitch iframes to the top Holodex multiview frame, and tracks
 * per-tab focus mode state.
 */

const tabFocusState = new Map();

function isHolodexMultiviewUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.origin === 'https://holodex.net' && parsed.pathname.startsWith('/multiview');
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number') return;

  if (message?.type === 'HFE_SET_FOCUS_STATE') {
    const active = Boolean(message.active);
    tabFocusState.set(tabId, active);
    chrome.tabs.sendMessage(tabId, {
      type: 'HFE_FOCUS_STATE_CHANGED',
      active,
    }).catch(() => {});
    return;
  }

  if (message?.type === 'HFE_GET_FOCUS_STATE') {
    sendResponse({ active: Boolean(tabFocusState.get(tabId)) });
    return;
  }

  if (message?.type === 'HFE_IFRAME_READY') {
    if (!isHolodexMultiviewUrl(sender.tab?.url)) return;
    if (tabFocusState.get(tabId)) {
      chrome.tabs.sendMessage(
        tabId,
        { type: 'HFE_SYNC_AUDIO' },
        { frameId: 0 }
      ).catch(() => {});
    }
    return;
  }

  if (message?.type === 'HFE_IFRAME_KEY') {
    if (!isHolodexMultiviewUrl(sender.tab?.url)) return;
    chrome.tabs.sendMessage(
      tabId,
      {
        type: 'HFE_FORWARD_KEY',
        key: message.key,
        code: message.code,
      },
      { frameId: 0 }
    ).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabFocusState.delete(tabId);
});
