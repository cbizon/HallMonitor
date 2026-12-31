# Monty compost monitor: replacement phone page

## Goal

Replace the slow official app with a web page that runs in Chrome on Android (and on a Mac for testing). It talks to the Monty directly over Web Bluetooth.

The core problem is sync. The user only walks to the compost occasionally, and a full download takes so long that they leave or lose the connection. The page must make a short visit enough.

Built: `index.html` (the page) and `test.html` (device tests). See "Results from the device" below, which overrides earlier sections where they differ.

## Inputs

- Vendor repo (MIT): https://github.com/gtls64/MontyHome-Hackers-Guide
  - `web-tool.html`: history download. Confirmed working by the user from a Mac in Chrome.
  - `real-time-web-dashboard/real-time-dashboard.html`: live readings.
  - `README.md`: command list. It omits `;QM`.
- `download.csv`: the user's full export from `web-tool.html`, 3,505 records.

The vendor published the protocol and samples only. The app, firmware and compost-advice model are not available.

## Protocol

Source for each item is the vendor repo unless marked otherwise.

- Nordic UART-style service: `6e400001-b5a3-f393-e0a9-e50e24dcca9e`
- Write characteristic: `6e400002-b5a3-f393-e0a9-e50e24dcca9e`
- Notify characteristic: `6e400003-b5a3-f393-e0a9-e50e24dcca9e`
- Commands are ASCII, terminated by `\r\n`. No login or key appears in the vendor code.
- Sample device name: `MONTY` followed by hex characters.

| Command | Meaning |
|---|---|
| `;QA` | Index range of all stored data. Reply starts `;RA`, then `start,end` |
| `;QP` | Index of pending data (semantics not documented further) |
| `;QR` | One record by index; NACK if not found (argument format not shown) |
| `;QM a,b` | Record(s) by index. `web-tool.html` only ever sends `;QM i,i` |
| `;QT` `;QH` `;QO` `;QC` `;QL` | Temperature, humidity, TVOC, CO2, battery |
| `;QS` `;QU` `;QV` | Status, unique ID, firmware version |
| `;CR` | Reboot |
| `;CF` | Factory reset. NEVER SEND |

Parsing notes:

- Live replies look like `;RT 2619`. Temperature and humidity are hundredths (26.19 C).
- History replies are a 3-character prefix followed by JSON, ending in `\r\n`.
- `web-tool.html` joins all notifications and then splits on `\r\n`, so assume one record can span several notifications. Buffer accordingly.
- Do not poll live values in a loop. The vendor dashboard sends `;CR` after every cycle, for an unexplained reason. The newest stored record is at most about 15 minutes old.

## What the CSV shows

- Indices 12411 to 16050: 3,640 slots, 3,505 present, 135 missing (3.7%) in 22 gaps. The largest gaps are 14021-14060 (40) and 15849-15891 (43). Loss in transfer is likely but unproven; re-requesting them would settle it.
- One record per 900 s, so 96 per day.
- `time_s` is seconds since power-on, not a date. It resets on restart.

| Stretch | Indices | Notes |
|---|---|---|
| 1 | 12411-14433 | 21.1 days captured; uptime 69.3 days at the end; battery 9% to 0% |
| 2 | 14434-15645 | 12.6 days; first 10 h on the charger |
| 3 | 15646-16036 | 4.1 days; first 10 h on the charger; last record is all zeros |
| 4 | 16037-16050 | Current when exported on 2026-12-31; device indoors |

Data quality:

- `si7021_*` is always 0 or missing. Ignore it.
- `bme680_gas_adc` is stuck at 12917167 from index 15646 onward (356 records). Treat BME680 gas as failed.
- Some records have missing fields, exported as `undefined`. Treat as null.
- Record 16036 is all zeros. Discard records with zero pressure.
- Temperatures while charging, and just after, are inflated (up to about 40 C). Mark or exclude them.
- Battery 0% is not empty: it logged for a further 8.4 days.
- Battery drain was about 3%/day in stretch 2 and 8.5%/day in stretch 3. Cause unknown.
- CSV columns are mislabelled. There are two `si7021_rh` columns; the second repeats the first, apparently in place of the SHTC3 humidity. Keep the raw JSON when syncing.

## Proposed design

1. Store every record in IndexedDB as soon as it arrives, keyed by index, with the raw JSON.
2. On connect, send `;QA` and compute the indices not already stored. Fetch those only, newest first.
3. Wait for replies instead of firing on a timer. Retry timeouts, and stop retrying an index after a few failed syncs.
4. On disconnect, reconnect and continue. Hold a screen wake lock during sync.
5. Import `download.csv`, so the phone never repeats the full download.
6. Estimate dates for the current stretch: power-on time is between `now - time_s - 900 s` and `now - time_s` for the newest record. Narrow that range across syncs. Show older stretches as "day N", never as invented dates.
7. Chart temperature and humidity per stretch, with charging periods marked. Offer F and C. Export a corrected CSV.

Do not present compost advice as more certain than the sensors allow. Gas values are weak evidence.

## Test first, on the real device

1. Does `;QM 16000,16009` return ten records? If it does, batches may be much faster than single requests. The two-argument form suggests it, but this is untested.
2. How many records per second arrive when each request waits for its reply?
3. Do the missing indices come back when requested again?
4. Which service or name does it advertise? `web-tool.html` uses `acceptAllDevices`, so a filtered picker is unproven for this unit.

## Results from the device

One run of `test.html` on 2026-12-31, from a Mac in Chrome, firmware `00030004`. Android and weak signal are untested.

- One request at a time: 40 of 40 timed requests arrived, median 90 ms, about 5 notifications each.
- Four overlapping requests: 16 of 20 arrived, and slower. Do not overlap.
- `;QM a,b` does return more than one record, but in the one two-record try the start of the second was lost. Larger batches were not tried. The page asks for one at a time.
- All 135 missing and all 6 incomplete records came back complete, so they had been lost in transfer.
- A picker filtered by the name prefix `MONTY` works. The service filter was not tried.
- Record replies start `;RR`. The device itself sends `si7021_rh` twice, both 0, so the raw JSON holds no SHTC3 humidity.

Decisions since: the user does not need the old records, so there is no CSV import, and the first sync fetches only the current run.

## Hosting

Web Bluetooth needs a secure context: HTTPS, or localhost for testing. GitHub Pages would suit the phone. Add a service worker so the page opens without signal near the compost. Safari does not support Web Bluetooth.

Keep `download.csv` out of a public repo unless the user chooses to publish it.

## Working with this user

- Flag overclaiming, and separate tested facts from inference.
- Give shell commands with no inline `#` comments.
