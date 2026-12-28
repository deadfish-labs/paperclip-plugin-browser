# Security

This plugin runs a browser that stays signed in to websites, on the same machine as Paperclip. Please treat a weakness in it as serious.

## Reporting

Please do not open a public issue for a weakness. Use the repository's private "Report a vulnerability" form (the Security tab), and say what you saw and how to see it again.

## What the plugin relies on

- **Paperclip's own protection.** The plugin has no login. Whoever can reach Paperclip's page and API can use the browser with its logins.
- **Chromium's sandbox.** It stays on unless the operator switches it off in the settings.
- **File permissions.** The profile folder is created for its owner only.

## What it does on purpose

- It controls Chromium over a pipe, never over a TCP debugging port.
- While a person signs in by hand, Chromium runs with no pipe and no port at all. It still carries the mark that keeps it out of Paperclip's own API.
- It opens only `http` and `https` addresses from the address bar.
- It keeps one profile folder per company.

## Known limits

- Everyone who can open the Browser page can use it. There are no roles yet.
- A page the browser opens is rendered on the Paperclip machine. A page that breaks out of Chromium's sandbox reaches that machine.
