/**
 * Runs in ISOLATED world inside embedded YouTube and Twitch player iframes.
 * Forwards number keys (1-9, 0) and Escape (when Focus Mode is active) back to
 * the top Holodex multiview frame so hotkeys work even when an iframe has focus.
 */
(() => {
  const HOLODEX_ORIGIN = 'https://holodex.net';
  if (window.top === window.self) return;

  const ancestors = window.location.ancestorOrigins;
  if (ancestors && ancestors.length > 0 && ancestors[ancestors.length - 1] !== HOLODEX_ORIGIN) {
    return;
  }

  let enabled = true;
  let focusActive = false;

  chrome.storage.sync.get({ enabled: true }, (items) => {
    enabled = Boolean(items.enabled);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.enabled) {
      enabled = Boolean(changes.enabled.newValue);
    }
  });

  chrome.runtime.sendMessage({ type: 'HFE_GET_FOCUS_STATE' }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && typeof res.active === 'boolean') {
      focusActive = res.active;
    }
  });

  // Notify top frame once DOM is ready so newly mounted iframes sync if Focus Mode is active
  if (document.readyState === 'loading') {
    window.addEventListener(
      'DOMContentLoaded',
      () => {
        chrome.runtime.sendMessage({ type: 'HFE_IFRAME_READY' }).catch(() => {});
      },
      { once: true }
    );
  } else {
    chrome.runtime.sendMessage({ type: 'HFE_IFRAME_READY' }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'HFE_FOCUS_STATE_CHANGED') {
      focusActive = Boolean(message.active);
    }
  });

  function isEditableElement(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest('[contenteditable="true"]'));
  }

  window.addEventListener(
    'keydown',
    (event) => {
      if (!enabled) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      if (isEditableElement(event.target)) return;

      const isDigit = /^[0-9]$/.test(event.key);
      const isEscapeDuringFocus = event.key === 'Escape' && focusActive;

      if (!isDigit && !isEscapeDuringFocus) return;

      event.preventDefault();
      event.stopPropagation();

      chrome.runtime.sendMessage({
        type: 'HFE_IFRAME_KEY',
        key: event.key,
        code: event.code,
      }).catch(() => {});
    },
    true
  );
})();
