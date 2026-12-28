# Security

This plugin runs a browser that stays signed in to websites, on the same machine as Paperclip. Please treat a weakness in it as serious.

## Reporting

Please do not open a public issue for a weakness. Use the repository's private "Report a vulnerability" form (the Security tab), and say what you saw and how to see it again.

## What the plugin relies on

- **Paperclip's own protection.** The plugin has no login. Whoever can reach Paperclip's page and API can use the browser with its logins.
- **Chromium's sandbox.** It stays on unless the operator switches it off in the settings.
- **File permissions.** The profile folder is created for its owner only.

## What it does on purpose

- It starts Chromium with a debugging port on 127.0.0.1 and attaches to it. The port has no password, so every program on the same machine can use the browser and its logins. Nothing outside the machine can reach the port.
- The agents' `open` tool takes only `http` and `https` addresses. The browser's own address bar opens what any browser opens, also files on the machine that Paperclip's user can read.
- It keeps one profile folder per company.

## Known limits

- Everyone who can open the Browser page can use it. There are no roles yet.
- A page the browser opens is rendered on the Paperclip machine. A page that breaks out of Chromium's sandbox reaches that machine.
