# HallMonitor

A web page that reads a Monty compost monitor over Bluetooth, in Chrome on Android or a Mac. It keeps every reading on the device you use, so each visit only fetches what is new.

- `index.html`: the page. `monty.js` talks to the device, `data.js` stores and dates readings, `sw.js` lets it open without signal.
- `test.html`: measures how a Monty responds.
- `MONTY-HANDOFF.md`: protocol notes and findings.

It only sends read commands. Bluetooth needs HTTPS, localhost or a local file. Readings are kept per browser and per address, so the phone and the Mac each have their own copy.

Tests use a simulated Monty and need Playwright:

```bash
node tests/app.js
```

```bash
node tests/test-page.js
```
