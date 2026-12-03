# Holodex Multiview Focus

A Chrome / Edge (Manifest V3) extension for [`https://holodex.net/multiview`](https://holodex.net/multiview) that adds multicam keyboard focus mode with automatic background audio ducking.

## Features

- **Instant Stream Spotlight (`1`–`9`)**: Press `1` through `9` to highlight that numbered video stream to full screen while keeping other streams alive in the background.
- **Audio Ducking (`100%` / `50%`)**: Automatically sets the highlighted stream to `100%` (unmuted) and reduces background streams to `50%` (customizable in the popup). Restores original stream volumes when you exit Focus Mode.
- **Works Even After Clicking a Video**: Captures `1`–`9`, `0`, and `Esc` inside embedded YouTube and Twitch iframes so YouTube doesn't seek the video instead of switching focus.
- **Toggle / Exit (`0`, `Esc`, or press same number)**: Press the active stream number again, `0`, or `Esc` to return to the multiview grid.
- **Subtle Corner Badges & Auto-Hiding HUD**: Number badges (`1`–`9`) show which key maps to each stream, and a floating top pill lets you switch or exit with your mouse.

## How to Install (Chrome / Edge)

1. Open `chrome://extensions` (or `edge://extensions` in Microsoft Edge).
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select this folder:
   `C:\Users\USER\.gemini\antigravity\scratch\holodex-multiview-focus-extension`
5. Open (or reload) `https://holodex.net/multiview`, add your streams, and press `1`–`9`.

## Popup Settings

Click the extension icon in your browser toolbar to configure:
- **Highlighted Stream Volume** (default `100%`)
- **Background Streams Volume** (default `50%`, with `0%` / `25%` / `50%` / `75%` presets)
- **Browser fullscreen on focus** (enabled by default)
- **Auto-unmute highlighted stream** (enabled by default)
- **Show stream badges (1–9)** and **Show floating Focus HUD**
