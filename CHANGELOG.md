# Changelog

## 0.2.1

- A still picture that could not be taken after a tab switch is tried again, and is no longer shown as an error of the browser.

## 0.2.0

- Tools for agents: `open`, `read`, `act`, `tabs`, `close`. Nobody gets them by installing the plugin; they are given to chosen agents under Connectors.
- Each agent works in its own tab, behind the tab that people look at.
- The browser starts by itself when an agent needs it.
- The browser is started with the mark of an agent's run, so that it has no free use of Paperclip's own API.
- This version asks for one more permission (`connectors.provide`). An installed plugin must be removed and installed again; its settings and the logins stay.

## 0.1.1

- The Browser entry is now in the left menu of Paperclip's newer sidebar too, under Inbox.
- The button in the top bar shows only while no sidebar has the entry.

## 0.1.0

First version: the live view.

- A Browser page per company, a button in the top bar and an entry in the classic sidebar.
- One Chromium per company with its own profile folder. Logins survive a stop and a start.
- The live picture, sent only while somebody watches.
- Clicks, the wheel, keys, typed text, pasted text and text from input methods are replayed in the remote browser.
- Tabs: open, switch, close. A page that opens its own window comes to the front.
- Settings: profile folder, page size, picture quality, pictures per second, with or without a window.

Not in this version: tools for agents, rules for who may use the browser, files, copy out of the remote browser.
