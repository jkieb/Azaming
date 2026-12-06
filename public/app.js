/* Vienna clock, prayer schedule, and display controls. */

import { createAudioPlayer } from './audio/player.js';

const PRAYERS = [
  { key: 'fajr', label: 'Fadjr', azan: true },
  { key: 'sunrise', label: 'Shuruk', azan: false },
  { key: 'dhuhr', label: 'Duhr', azan: true },
  { key: 'asr', label: 'Assr', azan: true },
  { key: 'maghrib', label: 'Maghrib', azan: true },
  { key: 'isha', label: 'Ishaa', azan: true },
];

const AZAN_KEYS = PRAYERS.filter((p) => p.azan).map((p) => p.key);

/** How long after a prayer time a slot still reads as the current prayer. */
const FIRE_WINDOW_S = 60;

/**
 * How late the adhan may still start. A tick is not guaranteed to land in the
 * prayer minute - a hidden tab is throttled to roughly one timer a minute, and
 * a display that sleeps stops ticking entirely - so a prayer is played as soon
 * as the app notices it was crossed, up to this much later. Past that the
 * moment has passed and it is skipped rather than played out of time.
 */
const CATCH_UP_S = 300;

const SETTINGS_KEY = 'azaming.settings.v1';

/** Set once the gate has been passed, so a reload never lands back on it. */
const ARMED_KEY = 'azaming.armed.v1';

/** Survives reloads, so the status bar can answer "did it play at all?". */
const LAST_PLAYED_KEY = 'azaming.lastPlayed.v1';

/** The record of what became of each prayer. See logEvent(). */
const LOG_KEY = 'azaming.log.v1';
const LOG_MAX = 30;

const el = (id) => document.getElementById(id);

// ---------------------------------------------------------------- time

const viennaParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Vienna',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Current Vienna wall clock: ISO date plus seconds since local midnight. */
function viennaNow() {
  const p = Object.fromEntries(
    viennaParts.formatToParts(new Date()).map(({ type, value }) => [type, value]),
  );
  const h = Number(p.hour) % 24;
  const m = Number(p.minute);
  const s = Number(p.second);
  return { date: `${p.year}-${p.month}-${p.day}`, h, m, s, sec: h * 3600 + m * 60 + s };
}

const toSeconds = (hm) => {
  const [h, m] = hm.split(':').map(Number);
  return h * 3600 + m * 60;
};

const two = (n) => String(n).padStart(2, '0');

/**
 * "in 2 Std. 14 Min." - whole minutes, rounded up, so the countdown never
 * reads "in 0 Min." while the prayer is still ahead.
 */
function formatDuration(total) {
  const mins = Math.max(1, Math.ceil(total / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (!h) return `in ${m} Min.`;
  return m ? `in ${h} Std. ${m} Min.` : `in ${h} Std.`;
}

/** "2026-08-01" -> "2026-08-02", without touching the host timezone. */
function nextDate(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const longDate = new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

let hijriDate = null;
try {
  hijriDate = new Intl.DateTimeFormat('de-AT-u-ca-islamic-umalqura', {
    timeZone: 'Europe/Vienna',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
} catch {
  // Older engines lack the Islamic calendar; the Hijri line just stays empty.
}

// ---------------------------------------------------------------- data

/** date string -> {fajr, sunrise, ...}. Filled from the monthly JSON files. */
const days = new Map();
let dataMeta = { place: 'Wien', months: [] };

async function loadJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return res.json();
}

/**
 * Loads the month containing today plus the next one, so the countdown past
 * the last Isha of a month still has a Fajr to point at.
 */
async function loadData() {
  const index = await loadJson('data/index.json');
  dataMeta = index;

  const today = viennaNow().date;
  const slugFor = (iso) => {
    const base = index.place.toLowerCase().replace(/[^a-z]/g, '');
    return `${base}-${iso.slice(0, 7)}`;
  };

  const [year, month] = today.split('-').map(Number);
  const following = month === 12 ? `${year + 1}-01` : `${year}-${two(month + 1)}`;

  const wanted = [slugFor(today), `${index.place.toLowerCase().replace(/[^a-z]/g, '')}-${following}`];
  const available = wanted.filter((slug) => index.months.includes(slug));

  const loaded = await Promise.allSettled(available.map((slug) => loadJson(`data/${slug}.json`)));
  for (const result of loaded) {
    if (result.status !== 'fulfilled') continue;
    for (const day of result.value.days) days.set(day.date, day);
  }

  if (!days.has(today)) {
    throw new Error(`keine Gebetszeiten für ${today} vorhanden`);
  }
}

let loading = false;
let lastAttempt = 0;

/**
 * The display is meant to run for months, and startup only ever loads the
 * current month and the one after it - so the data has to be picked up again
 * as the clock moves on, or the app runs out of days and goes quiet while the
 * later months sit unread on the server.
 */
function ensureData(now, force = false) {
  if (loading) return;
  if (days.has(now.date) && !force) return;
  if (Date.now() - lastAttempt < 60_000) return;

  loading = true;
  lastAttempt = Date.now();
  loadData()
    .catch(() => {
      // Offline or a gap in the published data: the next attempt is a minute
      // away, and the status bar already says what is missing.
    })
    .finally(() => {
      loading = false;
      showStatus();
    });
}

// ---------------------------------------------------------------- audio

let lastPlayed = null;
const audio = createAudioPlayer({ onStatusChange: showStatus, onPlayed: recordPlayback });

function recordPlayback() {
  const now = viennaNow();
  lastPlayed = `${now.date} ${two(now.h)}:${two(now.m)}`;
  try {
    localStorage.setItem(LAST_PLAYED_KEY, lastPlayed);
  } catch {
    // The running session still shows the last playback.
  }
}

/**
 * Tells the OS what is playing, so a lock screen or a media key acts on the
 * adhan rather than on whatever the device last played.
 */
function describeMedia() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Azan',
      artist: 'Azaming',
      album: dataMeta.place ?? 'Wien',
    });
  } catch {
    // Optional decoration; nothing depends on it.
  }
}

// ---------------------------------------------------------------- settings

const defaults = { enabled: [...AZAN_KEYS], volume: 0.8, wakeLock: true };

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') };
  } catch {
    return { ...defaults };
  }
}

let settings = loadSettings();

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Private mode or a full quota: settings just do not persist.
  }
}

// ---------------------------------------------------------------- wake lock

/*
 * The wake lock is not a nicety here, it is the difference between a display
 * that announces every prayer and one that announces the evening prayer.
 * A locked screen suspends the page - on iOS entirely - so the prayer passes
 * unnoticed and is then dropped as too old to still be called.
 *
 * Which is why a refused lock may no longer be swallowed. The OS is free to
 * say no - Low Power Mode on iOS does exactly that, quietly - and a display
 * that looks healthy while its screen is about to sleep is the failure this
 * whole file is trying to make impossible.
 */

let wakeLockSentinel = null;
let wakeLockProblem = null;
let wakeLockAttempt = 0;

async function applyWakeLock() {
  if (!('wakeLock' in navigator)) {
    wakeLockProblem = settings.wakeLock ? 'vom Browser nicht unterstützt' : null;
    return;
  }

  if (!settings.wakeLock) {
    wakeLockProblem = null;
    if (wakeLockSentinel) {
      await wakeLockSentinel.release().catch(() => {});
      wakeLockSentinel = null;
    }
    showStatus();
    return;
  }

  if (wakeLockSentinel || document.visibilityState !== 'visible') return;

  wakeLockAttempt = Date.now();
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockProblem = null;
    // Released by the OS when the tab is hidden or power gets tight; the retry
    // in render() takes it back rather than leaving the screen free to sleep.
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
      wakeLockProblem = 'vom System aufgehoben';
      showStatus();
    });
  } catch (err) {
    wakeLockSentinel = null;
    wakeLockProblem =
      err?.name === 'NotAllowedError' ? 'vom System verweigert (Stromsparmodus?)' : 'nicht möglich';
  }
  showStatus();
}

/** True while the screen is demonstrably being held awake. */
const screenHeld = () => Boolean(wakeLockSentinel);

/** Retried on a slow cadence: a refusal now is often granted after a charge. */
function retryWakeLock() {
  if (!settings.wakeLock || screenHeld()) return;
  if (Date.now() - wakeLockAttempt < 30_000) return;
  applyWakeLock();
}

// The lock is dropped whenever the tab is hidden and has to be taken again.
document.addEventListener('visibilitychange', applyWakeLock);

// ---------------------------------------------------------------- log

/*
 * What became of every prayer the app saw pass. Silence has no shape: it looks
 * the same whether the prayer was switched off, whether the page was frozen and
 * noticed too late, or whether the sound was refused. Each of those needs a
 * different fix, and working out which one it was after the fact cost more time
 * here than any of the fixes did. So the display keeps the answer instead.
 */

let eventLog = [];

/** `date:key:outcome` of what has already been recorded, so ticks do not repeat it. */
const logged = new Set();

const LABELS = Object.fromEntries(PRAYERS.map((p) => [p.key, p.label]));

function loadLog() {
  try {
    const stored = JSON.parse(localStorage.getItem(LOG_KEY) ?? '[]');
    if (Array.isArray(stored)) eventLog = stored.slice(0, LOG_MAX);
  } catch {
    // Unreadable or absent; the log starts empty and fills from here.
  }
}

/** "4 h 12 min", for saying how late something was noticed. */
function formatLate(seconds) {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

function logEvent(id, key, outcome, detail = '') {
  const mark = `${id}:${outcome}`;
  if (logged.has(mark)) return;
  logged.add(mark);

  const now = viennaNow();
  eventLog.unshift({
    at: `${now.date.slice(8)}.${now.date.slice(5, 7)}. ${two(now.h)}:${two(now.m)}`,
    prayer: LABELS[key] ?? key,
    outcome,
    detail,
  });
  eventLog = eventLog.slice(0, LOG_MAX);
  try {
    localStorage.setItem(LOG_KEY, JSON.stringify(eventLog));
  } catch {
    // Not persisted; the running session still shows it.
  }
  renderLog();
}

function renderLog() {
  const list = el('log');
  if (!list) return;
  list.replaceChildren();
  if (!eventLog.length) {
    const empty = document.createElement('li');
    empty.className = 'log-empty';
    empty.textContent = 'Noch nichts aufgezeichnet.';
    list.append(empty);
    return;
  }
  for (const entry of eventLog) {
    const item = document.createElement('li');
    item.className = `log-line is-${entry.outcome}`;
    item.textContent =
      `${entry.at}  ${entry.prayer} — ${LOG_TEXT[entry.outcome] ?? entry.outcome}` +
      (entry.detail ? ` (${entry.detail})` : '');
    list.append(item);
  }
}

const LOG_TEXT = {
  played: 'gespielt',
  muted: 'stumm geschaltet',
  late: 'verworfen, zu spät bemerkt',
  blocked: 'Ton war blockiert',
};

// ---------------------------------------------------------------- rendering

const slots = new Map();

function buildSlots() {
  const container = el('times');
  container.replaceChildren();
  for (const prayer of PRAYERS) {
    const slot = document.createElement('div');
    slot.className = `slot${prayer.azan ? '' : ' is-marker'}`;
    slot.innerHTML =
      `<div class="slot-name">${prayer.label}</div>` +
      '<div class="slot-time">--:--</div>' +
      '<div class="slot-meta"></div>';
    container.append(slot);
    slots.set(prayer.key, slot);
  }
}

function buildSettingsUi() {
  const toggles = el('prayer-toggles');
  toggles.replaceChildren();
  for (const prayer of PRAYERS.filter((p) => p.azan)) {
    const label = document.createElement('label');
    label.className = 'toggle';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = settings.enabled.includes(prayer.key);
    box.addEventListener('change', () => {
      settings.enabled = box.checked
        ? [...new Set([...settings.enabled, prayer.key])]
        : settings.enabled.filter((k) => k !== prayer.key);
      saveSettings();
    });
    label.append(box, Object.assign(document.createElement('span'), { textContent: prayer.label }));
    toggles.append(label);
  }

  const volume = el('volume');
  const out = el('volume-out');
  volume.value = String(Math.round(settings.volume * 100));
  out.textContent = `${volume.value}%`;
  volume.addEventListener('input', () => {
    settings.volume = Number(volume.value) / 100;
    out.textContent = `${volume.value}%`;
    saveSettings();
  });

  const wake = el('wakelock');
  wake.checked = settings.wakeLock;
  wake.disabled = !('wakeLock' in navigator);
  wake.addEventListener('change', () => {
    settings.wakeLock = wake.checked;
    saveSettings();
    applyWakeLock();
  });
}

/** Takes one message or several parts, which are set apart by a small star. */
function setStatus(parts, kind = '') {
  const node = el('status');
  // The spaces between parts are dropped by the flex layout but keep the text
  // readable as words when copied or read aloud.
  const spans = [parts]
    .flat()
    .filter(Boolean)
    .map((text) => Object.assign(document.createElement('span'), { className: 'status-part', textContent: text }));
  node.replaceChildren(...spans.flatMap((span, i) => (i ? [' ', span] : [span])));
  node.className = `status${kind ? ` is-${kind}` : ''}`;
}

const monthName = new Intl.DateTimeFormat('de-AT', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayName = new Intl.DateTimeFormat('de-AT', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** "wien-2026-12" -> "Dezember 2026" */
function formatMonth(slug) {
  const ym = /(\d{4})-(\d{2})$/.exec(slug ?? '');
  return ym ? monthName.format(new Date(Date.UTC(+ym[1], +ym[2] - 1, 1))) : 'unbekannt';
}

/** "2026-08-01 13:06" -> "heute um 13:06" / "gestern um 13:06" / "am 1. August um 13:06" */
function formatPlayed(stamp) {
  const [date, time] = String(stamp).split(' ');
  if (!time) return stamp;
  const today = viennaNow().date;
  if (date === today) return `heute um ${time}`;
  if (nextDate(date) === today) return `gestern um ${time}`;
  return `am ${dayName.format(new Date(`${date}T12:00:00Z`))} um ${time}`;
}

/**
 * The next prayer, which may be tomorrow's Fajr. Sunrise is skipped: it marks
 * the end of Fajr rather than a prayer of its own.
 */
function findNext(today, now) {
  for (const prayer of PRAYERS) {
    if (!prayer.azan) continue;
    const at = toSeconds(today[prayer.key]);
    if (at > now.sec) return { prayer, in: at - now.sec };
  }
  const tomorrow = days.get(nextDate(now.date));
  if (!tomorrow) return null;
  // Off by an hour on the two DST nights; only the display is affected, since
  // firing compares same-day wall clock at the moment it happens.
  return { prayer: PRAYERS[0], in: 86400 - now.sec + toSeconds(tomorrow.fajr) };
}

let renderedDate = null;
let dataProblem = null;

/** `date:key` of every prayer already dealt with, played or deliberately skipped. */
const fired = new Set();

/** Crossed but not yet audible, kept so a blocked context is retried. */
const pending = new Map();

/** Vienna wall clock at the previous tick, which may be far in the past. */
let lastTick = null;

function render() {
  const now = viennaNow();

  // Before anything can be due: a context that has died is rebuilt here, so a
  // prayer in this same tick plays into an output that was just proved alive.
  audio.check();
  retryWakeLock();
  el('alarm').hidden = audio.live();

  const clock = el('clock');
  clock.textContent = `${two(now.h)}:${two(now.m)}`;
  clock.dateTime = clock.textContent;

  const rolledOver = now.date !== renderedDate;
  if (rolledOver) {
    renderedDate = now.date;
    const asDate = new Date(`${now.date}T12:00:00Z`);
    el('date').textContent = longDate.format(asDate);
    el('hijri').textContent = hijriDate ? hijriDate.format(asDate) : '';
  }

  // A new day may need a month this session has never loaded.
  ensureData(now, rolledOver);

  const today = days.get(now.date);
  if (!today) {
    dataProblem = `Keine Daten für ${now.date} — wird erneut geladen.`;
    showStatus();
    return;
  }
  if (dataProblem) {
    dataProblem = null;
    showStatus();
  }

  const next = findNext(today, now);
  el('next-name').textContent = next ? next.prayer.label : '—';
  el('countdown').textContent = next ? formatDuration(next.in) : '--';
  el('next-at').textContent = next
    ? `um ${next.in < 86400 - now.sec ? today[next.prayer.key] : days.get(nextDate(now.date)).fajr}`
    : '';

  for (const prayer of PRAYERS) {
    const slot = slots.get(prayer.key);
    const at = toSeconds(today[prayer.key]);
    slot.querySelector('.slot-time').textContent = today[prayer.key];
    slot.classList.toggle('is-next', next?.prayer.key === prayer.key && next.in < 86400 - now.sec);
    slot.classList.toggle('is-past', at + FIRE_WINDOW_S < now.sec);

    const muted = prayer.azan && !settings.enabled.includes(prayer.key);
    slot.querySelector('.slot-meta').textContent = prayer.azan
      ? muted
        ? 'stumm'
        : ''
      : 'Ende Fadjr';
  }

  fireDue(today, now);
}

/**
 * Queues every prayer crossed since the previous tick. Firing on the interval
 * that has passed rather than on a tick landing inside the prayer minute is
 * what makes this survive a throttled background tab or a display that sleeps.
 */
function fireDue(today, now) {
  const previous = lastTick;
  lastTick = { date: now.date, sec: now.sec };

  // First tick after startup: only the current second, so opening the page
  // never replays a prayer that is already over. After a date change the whole
  // day is in scope - a machine that wakes at 03:26 has to notice a 03:25 Fajr
  // - and the catch-up limit below decides what is still worth playing.
  const since = previous === null ? now.sec - 1 : previous.date === now.date ? previous.sec : -1;

  for (const prayer of PRAYERS) {
    if (!prayer.azan) continue;

    const at = toSeconds(today[prayer.key]);
    const id = `${now.date}:${prayer.key}`;
    if (fired.has(id) || pending.has(id)) continue;
    if (at <= since || at > now.sec) continue;

    // A prayer switched off is dealt with, not pending - but it is recorded,
    // because "nothing happened" is exactly what needs explaining afterwards.
    if (!settings.enabled.includes(prayer.key)) {
      fired.add(id);
      logEvent(id, prayer.key, 'muted');
      continue;
    }

    pending.set(id, { key: prayer.key, at });
  }

  playPending(now);
}

let playing = false;

function playPending(now) {
  for (const [id, due] of pending) {
    if (now.sec - due.at <= CATCH_UP_S) continue;
    // Too late to still be the call to this prayer.
    pending.delete(id);
    fired.add(id);
    logEvent(id, due.key, 'late', `${formatLate(now.sec - due.at)} zu spät`);
  }

  const [id, due] = pending.entries().next().value ?? [];
  if (!id || playing) return;

  const slot = slots.get(due.key);
  playing = true;
  audio
    .play(due.key === 'fajr' ? 'fajr' : 'normal', settings.volume, {
      onEnd: () => {
        slot.classList.remove('is-firing');
        updatePreviewButton();
      },
    })
    .then((started) => {
      if (!started) {
        // Left pending and retried on the next tick, but recorded now: this is
        // the state that ends in a dropped prayer if nobody touches the screen.
        logEvent(id, due.key, 'blocked');
        return;
      }
      pending.delete(id);
      fired.add(id);
      logEvent(id, due.key, 'played');
      slot.classList.add('is-firing');
    })
    .catch(() => {})
    .finally(() => {
      playing = false;
      showStatus();
    });
  updatePreviewButton();
}

// ---------------------------------------------------------------- startup

/**
 * Everything that can keep the adhan from being heard is reported here, most
 * pressing first. A wall display has nobody watching a console, so a fault that
 * only shows up as silence at the next prayer has to be visible before then.
 */
function showStatus() {
  const source = 'Quelle: IGGÖ (derislam.at)';
  const range = `Zeiten bis ${formatMonth(dataMeta.months?.at(-1))}`;

  // The morning after a silent prayer, this is the only question worth
  // answering, and it cannot be reconstructed from anything else on screen.
  const last = lastPlayed ? `Azan zuletzt ${formatPlayed(lastPlayed)}` : 'Azan noch nie gespielt';

  const live = audio.live();
  el('alarm').hidden = live;

  if (!live) {
    setStatus(['Ton ist blockiert — bitte „Ton freigeben“ wählen.', last], 'error');
    return;
  }
  if (dataProblem) {
    setStatus(dataProblem, 'error');
    return;
  }
  // Only the regular adhan decides whether we are on the stand-in chime; a
  // missing Fajr recording just means Fajr reuses the regular one, which is
  // not worth a word on the wall.
  if (!audio.available.normal) {
    setStatus('Ersatzton aktiv — keine Azan-Aufnahme in public/audio/.', 'warn');
    return;
  }

  // The screen going to sleep is not a cosmetic problem: a suspended page does
  // not notice a prayer, and by the time it wakes the moment has passed. So a
  // lock the system refused is said out loud rather than silently accepted.
  const asleep = settings.wakeLock && !screenHeld();
  const wake = asleep ? `Bildschirmsperre aktiv — ${wakeLockProblem ?? 'noch nicht aktiv'}` : '';

  setStatus([source, range, wake, last], asleep ? 'warn' : '');
}

async function start() {
  buildSlots();
  buildSettingsUi();

  try {
    lastPlayed = localStorage.getItem(LAST_PLAYED_KEY);
  } catch {
    // Private mode: the line just reads "noch nie gespielt" until one plays.
  }
  loadLog();
  renderLog();

  try {
    await loadData();
  } catch (err) {
    // Not fatal any more: render keeps retrying, so a display that is switched
    // on before the month's data is published recovers on its own.
    dataProblem = `Gebetszeiten konnten nicht geladen werden: ${err.message}`;
  }

  await audio.preload();
  describeMedia();
  showStatus();
  applyWakeLock();

  render();
  setInterval(render, 1000);
}

/**
 * Whether this display has ever been through the gate. Remembering it is what
 * turns the gate from a thing that blocks every reload into a thing that is
 * seen once, on the day the display is set up.
 */
function wasArmed() {
  try {
    return localStorage.getItem(ARMED_KEY) === '1';
  } catch {
    return false;
  }
}

function boot() {
  el('gate').hidden = true;
  el('app').hidden = false;
  try {
    audio.arm();
  } catch {
    // Continue anyway: the times are still worth showing without sound.
  }
  start();
}

el('alarm').addEventListener('click', () => audio.arm());

// Coming back to the tab is the other moment worth re-checking: both the wake
// lock and the audio context are dropped while it is hidden.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') audio.resume();
});

el('enable').addEventListener('click', () => {
  try {
    localStorage.setItem(ARMED_KEY, '1');
  } catch {
    // Private mode: the gate comes back on the next load, nothing else breaks.
  }
  boot();
});

// The display was armed on some earlier visit, so it starts itself. If the
// browser refuses to play unprompted the banner says so - which is still far
// better than a page sitting behind a button nobody is there to press.
if (wasArmed()) boot();

function updatePreviewButton() {
  const button = el('test');
  button.textContent = audio.previewing ? 'Probe abbrechen' : 'Probe abspielen';
  button.classList.toggle('is-previewing', audio.previewing);
  button.disabled = audio.prayerPlaying;
}

el('test').addEventListener('click', () => {
  if (audio.previewing) audio.stopPreview();
  else audio.play('normal', settings.volume, { preview: true, onEnd: updatePreviewButton }).then(showStatus);
  updatePreviewButton();
});

el('settings-toggle').addEventListener('click', (event) => {
  const panel = el('settings');
  panel.hidden = !panel.hidden;
  if (panel.hidden) audio.stopPreview();
  event.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {
      // Offline support is a bonus; the app works without it.
    });
  });
}
