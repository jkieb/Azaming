# Azaming

An Azan app, with every new prayer time a small Muazin audio starting.

Prayer times for Vienna, shown on a screen that stays on, with the adhan
played at each prayer. `public/` is a static site with no build step — what is
in the repository is what ships.

## The app

Built for a browser tab left open on a wall display. Browsers want one gesture
before a page may ever make a sound, so the display shows an **Azan aktivieren**
gate on the day it is set up and remembers the choice. If the browser blocks
sound after a reload, choose **Ton freigeben**. The app unlocks the player with
a silent clip. The recording starts at a prayer time or via **Probe abspielen**.
Choose **Probe abbrechen** to stop the preview.

- Clock (hours and minutes), Gregorian and Hijri date, the day's six times,
  and the next prayer with its time and the minutes left
- An enamel-style Vienna clock face, brass and dark green details, an
  eight-petal rosette, and an arch showing the next prayer
- Adhan at each prayer, per-prayer on/off, volume, and a test play in the
  settings
- Screen Wake Lock so the display does not sleep
- Works offline through a service worker once loaded

Times are handled in Europe/Vienna wall-clock seconds rather than `Date`
objects, so the adhan fires at the right moment regardless of how the display
machine's own timezone is set.

### Keeping the sound switched on

Sound is a state that has to be held, not a switch that is flipped once at
startup. Every mechanism below exists because it was the reason a display went
quiet, and each is covered by `npm run smoke`:

- **A reload used to end the day.** A browser restart, a crash, a reboot or a
  tab the OS reaped for memory put the page back behind the gate, where it
  waited for a person to walk past — so the only prayer that played was the one
  after somebody happened to click. The gate is now remembered in
  `localStorage`: an armed display starts itself and takes the audio permission
  again unprompted. Whether that succeeds is the browser's call — Chrome grants
  it to a page that plays sound day after day, and an installed app has it
  outright, but **iOS grants it to nobody** (see below). If it is refused, the display
  shows a **Ton freigeben** button.
- **Playback goes through an `<audio>` element first, Web Audio second.** That
  is the opposite of where this started, for three reasons. `decodeAudioData`
  holds the recording as uncompressed PCM for as long as the page lives — three
  minutes of stereo is some 67 MB, which on a small device is a good way to get
  the whole tab reaped, and a reaped tab is silence. On iOS a muted device
  silences Web Audio but not an element. And Web Audio is still the better
  instrument once it works, so it stays as the fallback — nothing is decoded
  unless that fallback is actually reached.
- **An inaudible keep-alive tone** (60 Hz, about −60 dBFS) runs for as long as
  the app does. A tab producing no sound is throttled to roughly one timer a
  minute and can be frozen outright; a tab that is producing sound is left alone
  by both. It also keeps the output device open instead of letting it be torn
  down and re-acquired around every prayer. It is well below anything audible in
  a room, and above the level a browser writes off as silence — lower it in
  `KEEPALIVE_LEVEL` only if a subwoofer somewhere picks it up, and know that too
  low means the throttling comes back.
- **A context that dies without saying so.** After a system sleep an
  `AudioContext` can come back reporting `running` while its clock stands still,
  accepting sources and dropping them unheard. The keep-alive tone doubles as
  the health probe: while the audio clock advances the device is demonstrably
  alive, and if it freezes for ten ticks the context is torn down and rebuilt.
  The decoded recording outlives it, so nothing has to be fetched at the moment
  it is needed.
- **A second path to the speakers.** An `<audio>` element is armed alongside the
  context and used if Web Audio cannot be revived at all.
- **A tick that never lands in the prayer minute.** The adhan follows the
  interval that has passed since the last tick rather than a tick arriving on
  time. A prayer noticed late still plays, up to `CATCH_UP_S` (5 minutes) after
  its time; past that it is skipped rather than called out of time.
- **Running past the loaded data.** Startup reads only the current month and the
  next one, so a display left running went quiet at the month after that even
  though the file was on the server. The data is re-read whenever the date
  changes.

The cost of the keep-alive is that the tab is permanently marked as playing
audio, which is exactly the point — that marking is what the browser reads
before deciding whether to throttle it.

### Reading what happened

Silence has no shape. A prayer that was switched off, one the frozen page
noticed too late, and one the browser refused to play all look identical the
next morning — and each needs a different fix. Working out which it was cost
more time here than any of the fixes did, so the display now keeps the answer:

- The status details in *Einstellungen* include **"Azan zuletzt …"**, remembered across reloads.
- *Einstellungen → Verlauf* lists what became of each prayer the app saw pass:
  `01.08. 13:20  Duhr — verworfen, zu spät bemerkt (14 min zu spät)`. The four
  outcomes are *gespielt*, *stumm geschaltet*, *verworfen* and *Ton war
  blockiert*, and they point at four different causes.
- A **refused screen wake lock is now reported** rather than swallowed. It used
  to fail in silence, which is the worst possible way for it to fail: a locked
  screen suspends the page, so the prayer passes unnoticed and is then dropped
  as too old to call — while the display looks perfectly healthy. iOS refuses
  the lock in Low Power Mode without a word, so the status in *Einstellungen* says
  *"Bildschirmsperre aktiv"* and the app keeps trying to take it back.

### iPad and iPhone

Safari on iOS is its own case, and the display this was written for is an iPad
(5th generation, 2 GB RAM, iPadOS 16 — the last it gets). Two platform rules
override most of the above:

- **A locked or backgrounded screen suspends the AudioContext**
  ([WebKit #237878](https://bugs.webkit.org/show_bug.cgi?id=237878)). No
  keep-alive tone prevents this. The keep-alive on iOS is therefore a looping
  near-silent `<audio>` element instead, since what iOS keeps alive is a media
  session — but the reliable answer is to stop the screen from locking at all.
- **There is no unattended autoplay to earn.** iOS has no engagement-based
  grant. If sound is blocked after a reload, choose **Ton freigeben**.

Settings that matter on the device, in order:

1. *Einstellungen → Anzeige & Helligkeit → Automatische Sperre → **Nie***, and
   leave it on the charger.
2. Not muted — on iOS a muted device silences Web Audio, which is one reason
   playback goes through the element first.
3. Add the page to the Home screen and launch it from there: its own process,
   less competition for the 2 GB, no Safari tab to reap.
4. Guided Access (*Geführter Zugriff*) to keep it in the foreground.

Even then, a browser tab on a 2 GB iPad is the hardest place to do this. If a
Raspberry Pi or an old laptop is available, a `systemd` timer playing the file
is drastically more robust — the display can keep showing the times either way.

### When the adhan does not play

The failure is silent by nature, so the app says what is wrong on screen rather
than leaving it to be inferred from a missed prayer. In order of what to check:

0. **Open *Einstellungen → Verlauf* first.** It names the cause outright, and
   the four entries below are the four things it can say.
1. **Ton freigeben is visible.** The button tries both audio output paths. If
   the message persists, check the browser's sound permissions for Azaming.
2. **"Bildschirmsperre aktiv".** The screen is free to sleep, and a sleeping
   screen means missed prayers. On iOS: Low Power Mode off, on the charger,
   auto-lock *Nie*.
3. **"Keine Daten für …".** The day is not in the loaded months. The app retries
   the fetch every minute and recovers on its own once the month is published.
4. **A slot says "stumm".** That prayer is switched off under *Einstellungen*.

One thing to know when shipping a fix: `public/sw.js` serves the app shell
cache-first, so a display that is already running keeps the `app.js` it cached
on its first visit. Bump `VERSION` in `sw.js` whenever a shell file changes, or
the fix never reaches the screen it was written for.

The adhan itself is `public/audio/adhan.mp3`. A separate Fajr recording is
optional — see [`public/audio/README.md`](public/audio/README.md). With no
recording at all the app still announces every prayer, using a synthesised
chime, and reports it in *Einstellungen*.

### Deployment

`.github/workflows/deploy.yml` publishes `public/` to GitHub Pages on every
change. The monthly data commit is pushed with `GITHUB_TOKEN`, which GitHub
does not let trigger other workflows, so `update-times.yml` starts the deploy
itself via `workflow_dispatch` after pushing. Set *Settings → Pages → Source* to
**GitHub Actions** once; there is nothing else to configure.

## Prayer time data

Times come from the IGGÖ (Islamische Glaubensgemeinschaft in Österreich), page
[Aktuelle Gebetszeiten](https://www.derislam.at/service/einheitliche-gebetszeiten/gebetszeiten/).
It is server-rendered HTML with one table per place and month, selected by
query string:

```
https://www.derislam.at/service/einheitliche-gebetszeiten/gebetszeiten/?location=wien&month=12
```

`location` accepts wien, graz, linz, salzburg, innsbruck, klagenfurt, bregenz,
eisenstadt and st-poelten. Times are local Vienna wall-clock and already
account for daylight saving.

The [IGGÖ method](https://www.derislam.at/service/einheitliche-gebetszeiten/islamischer-kalender-gebetszeiten/)
uses solar depression angles of 18° for Fajr and 16° for Isha, solar noon plus
five minutes for Dhuhr, and shadow length for Asr. It also specifies local
safety margins and a summer estimation rule for Fajr and Isha.

The public page has a month selector without a year parameter. The fetch
script checks the weekday on every row against the year it expects. It skips
future months when the site supplies no data or supplies dates for a different
year.

The earlier source, a Directus API at `directus.derislam.at`, no longer exists
(its hostname stopped resolving in DNS), which is what broke the November 2026
refresh.

### The monthly job

`.github/workflows/update-times.yml` runs on the 1st of each month and commits
to `public/data/`. It fetches a three-month window starting with the current
month. Existing future data supplies a buffer when a run fails.

Nothing is written unless it validates: a complete month, no duplicate dates,
and times in ascending order within each day. If validation fails the existing
files stay untouched and an issue is filed, because a broken source would
otherwise stay invisible until the buffer ran out.

Table columns are read by position and mapped through aliases, so a renamed
column fails loudly instead of writing nulls. The page's "selected place" is
checked too, so a layout change cannot silently store another city's times.

### Cloudflare

The site sits behind Cloudflare, which sometimes answers the first request on a
cold connection with 403. That is why `getHtml` retries before giving up — a
single 403 means nothing on its own. The client identifies honestly rather than
spoofing a browser user-agent, which Cloudflare detects through the TLS
fingerprint. If plain HTTP ever stops working entirely, the job falls back to
loading the same page in a real Chromium.

### Data format

`public/data/wien-YYYY-MM.json`:

```json
{
  "place": "Wien",
  "timezone": "Europe/Vienna",
  "month": "2026-08",
  "source": "https://www.derislam.at/service/einheitliche-gebetszeiten/gebetszeiten/",
  "fetchedAt": "2026-08-01T15:58:52.000Z",
  "days": [
    { "date": "2026-08-01", "fajr": "03:25", "sunrise": "05:23",
      "dhuhr": "13:06", "asr": "17:11", "maghrib": "20:39", "isha": "22:17" }
  ]
}
```

`public/data/index.json` lists the months currently on disk.

## Development

Run `npm install` and `npm run serve` to preview the app on port 3000.
The GitHub Codespaces configuration installs dependencies and forwards the
same port. To run browser tests in a fresh container, install Chromium once
with `npx playwright install --with-deps chromium`.

- `public/app.js` handles Vienna time, the prayer schedule, and the controls.
- `public/audio/player.js` handles audio permission, playback, and recovery.
- `public/data/` holds validated IGGÖ tables. Fetching and tests live in
  `scripts/`.

| Command | Purpose |
| --- | --- |
| `npm test` | Validation rules for the fetched data |
| `npm run smoke` | Drives the page in a browser on a controlled clock |
| `npm run serve` | Serve `public/` locally |
| `npm run fetch` | Pull months into `public/data/` (`--browser` to force Chromium) |
| `npm run discover` | Re-inspect a derislam.at page (links, forms, tables) if the source moves again |

`npm run smoke` fast-forwards a virtual clock to a prayer time and asserts the
adhan fires — set `CHROMIUM_PATH` to reuse a Chromium you already have.

`PLACE` and `MONTHS_AHEAD` configure the fetch; they default to `Wien` and `3`.
