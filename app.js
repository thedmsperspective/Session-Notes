import { db, uid, STORES } from './db.js';
import * as C from './calendar.js';
import { openInkEditor, renderThumb } from './ink.js';
import { initSync, suiteNow } from './sync.js';
import * as W from './weather.js';
import * as H from './health.js';
import * as T from './downtime.js';
import * as TT from './training.js';
import * as PF from './partyfund.js';
import * as O from './outbreaks.js';

const APP_VERSION = '2.0.0';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fmtReal = iso => { if (!iso) return ''; const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); };
const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const state = {
  campaigns: [], pcs: [], sessions: [], ink: [], locations: [], weather: [], diseases: [], cases: [], outbreaks: [], training: [], trades: [], cards: [], slides: [], loot: [],
  campaignId: null, view: 'session', sessionId: null, calMonth: null, calDay: null, query: '',
};

// ---------- data helpers
const campaign = () => state.campaigns.find(c => c.id === state.campaignId);
const now = () => campaign().current;
const livePcs = () => state.pcs.filter(p => p.campaignId === state.campaignId && !p.deleted).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
const activePcs = () => livePcs().filter(p => p.active !== false);
// Absent players' characters sit out the clock: no survival changes, meals or party-wide rests while they're away.
const openSessionNow = () => { const s = state.sessions.filter(x => x.campaignId === state.campaignId && !x.deleted).sort((a, b) => b.number - a.number)[0]; return s && s.endAt == null ? s : null; };
const isAbsent = id => (openSessionNow()?.absent || []).includes(id);
const presentPcs = () => activePcs().filter(p => !isAbsent(p.id));
const campaignSessions = () => state.sessions.filter(s => s.campaignId === state.campaignId && !s.deleted).sort((a, b) => b.number - a.number || b.createdAt - a.createdAt);
const latestSession = () => campaignSessions()[0];
const inkFor = s => (s.inkIds || []).map(id => state.ink.find(i => i.id === id)).filter(i => i && !i.deleted);
const liveLocations = () => state.locations.filter(l => !l.deleted);
const locById = id => state.locations.find(l => l.id === id && !l.deleted);
const hereLoc = () => locById(campaign().locationId);

// ---------- weather records (one per campaign, location and day)
const wxId = (locId, epoch) => `${state.campaignId}:${locId}:${epoch}`;
const wxIndex = new Map();
function indexWeather() { wxIndex.clear(); for (const w of state.weather) wxIndex.set(w.id, w); }
let wxToSave = [];
let wxSaveT;
function queueWx(rec) { wxToSave.push(rec); clearTimeout(wxSaveT); wxSaveT = setTimeout(() => { const l = wxToSave; wxToSave = []; db.putMany('weather', l); }, 300); }

// Returns the weather for a location and day, rolling it (and any days in between, so streaks carry) if needed.
// Weather runs in fixed 14-day blocks: the first day of a block is a fresh roll and each later day builds on the one before.
// That way every device works out exactly the same weather for a day, whatever it has or hasn't rolled before.
const WX_V = 2, BLOCK = 14;
const wxUsable = r => r && (r.manual || r.rerolls || r.v === WX_V);
function weatherFor(loc, epoch) {
  if (!loc) return null;
  const hit = wxIndex.get(wxId(loc.id, epoch));
  if (wxUsable(hit)) return hit;
  const blockStart = epoch - (((epoch % BLOCK) + BLOCK) % BLOCK);
  let prev = null, rec;
  for (let e = blockStart; e <= epoch; e++) {
    const have = wxIndex.get(wxId(loc.id, e));
    if (wxUsable(have)) { prev = have; rec = have; continue; }
    rec = { ...W.rollDay(loc, e, prev), id: wxId(loc.id, e), campaignId: state.campaignId, locationId: loc.id, v: WX_V, updatedAt: 1 };
    const i = state.weather.findIndex(x => x.id === rec.id); if (i >= 0) state.weather[i] = rec; else state.weather.push(rec);
    wxIndex.set(rec.id, rec); queueWx(rec);
    prev = rec;
  }
  return rec;
}
// After a day's weather is changed by hand, later rolled days in that block are worked out again from it.
function dropLaterWeather(locId, epoch, campaignId = state.campaignId) {
  const end = epoch - (((epoch % BLOCK) + BLOCK) % BLOCK) + BLOCK;
  for (const w of state.weather) {
    if (w.campaignId === campaignId && w.locationId === locId && w.epoch > epoch && w.epoch < end && !w.manual && !w.rerolls) { w.v = 0; wxIndex.set(w.id, w); }
  }
}
const todayWx = () => weatherFor(hereLoc(), Math.floor(now() / C.DAY));
// The day's weather hour by hour (yesterday and tomorrow decide whether a storm runs over midnight).
function hoursFor(loc, epoch) {
  const w = weatherFor(loc, epoch); if (!w) return null;
  return W.hourly(loc, w, weatherFor(loc, epoch - 1), weatherFor(loc, epoch + 1));
}
// The weather right now where the party is.
function wxNow() {
  const loc = hereLoc(); if (!loc) return null;
  const t = now(), ep = Math.floor(t / C.DAY), w = weatherFor(loc, ep), hrs = hoursFor(loc, ep);
  return { w, hrs, cur: W.at(hrs, w, t - ep * C.DAY), hour: Math.floor((t - ep * C.DAY) / 60) };
}

// ---------- health helpers
const liveDiseases = () => state.diseases.filter(d => !d.deleted).sort((a, b) => a.name.localeCompare(b.name));
const disById = id => state.diseases.find(d => d.id === id);
const OPEN_STATES = ['incubating', 'sick', 'declining'];
const openCases = pcId => state.cases.filter(c => c.campaignId === state.campaignId && !c.deleted && OPEN_STATES.includes(c.state) && (!pcId || c.pcId === pcId));
const activeOutbreaksAt = locId => state.outbreaks.filter(o => o.campaignId === state.campaignId && o.locationId === locId && O.isActive(o, now()));
const randomOutbreaksOn = () => campaign().randomOutbreaks !== false;
const dueCases = () => openCases().filter(c => c.state !== 'declining' && c.dueAt <= now());
function surv(p) {
  if (!p.survival) p.survival = H.defaultSurvival();
  const d = H.defaultSurvival();
  p.survival.exhausting = { ...d.exhausting, ...(p.survival.exhausting || {}) };
  p.survival.gear = { ...d.gear, ...(p.survival.gear || {}) };
  return p.survival;
}
const survivalOn = () => campaign().survivalOn !== false;
const diseasesOn = () => campaign().diseasesOn !== false;
const trainingOn = () => campaign().trainingOn !== false;
// The Training Rules' tables (activities, trainer quirks, scenes): the DM's own, kept with the campaign in their data
const ttables = () => campaign()?.trainingTables || null;
const brokerOn = () => campaign().brokerOn !== false;
// The item broker's name (a campaign setting): who finds buyers and sellers for magic items
const broker = () => campaign()?.brokerName || 'The broker';
const brokerShort = () => broker().split(' ')[0];
const supplies = () => campaign().supplies || 'plentiful';
function doublingFor(p) {
  const out = { hunger: false, thirst: false, fatigue: false };
  for (const c of openCases(p.id)) { if (c.state === 'incubating') continue; const d = H.rateDoubling(disById(c.diseaseId), c.stage); for (const k in out) out[k] ||= d[k]; }
  return out;
}
function tempNow(p) {
  const loc = hereLoc(); if (!loc) return null;
  const { cur } = wxNow();
  return { air: cur.temp, ...H.tempStage(cur.temp, surv(p).gear, !!campaign().sheltered, cur.wind) };
}
function refreshFlags(p) {
  const sv = surv(p); let changed = false;
  for (const k of ['hunger', 'thirst', 'fatigue']) { sv[k] = Math.max(0, Math.min(6, sv[k])); if (sv[k] >= 5 && !sv.exhausting[k]) { sv.exhausting[k] = true; changed = true; } }
  const tn = tempNow(p);
  if (tn && tn.stage >= 5 && !sv.exhausting.temp) { sv.exhausting.temp = true; changed = true; }
  return changed;
}
function conditionExhaustion(p) {
  const sv = surv(p), tn = tempNow(p);
  const plus = Math.min(3, Object.values(sv.exhausting).filter(Boolean).length);
  const zeros = ['hunger', 'thirst', 'fatigue'].filter(k => sv[k] === 0).length + (tn && tn.stage === 0 ? 1 : 0);
  return { plus, zeros };
}
// A rest clears exhaustion from any condition that's back to stage 4 or better.
function restClear(p) {
  const sv = surv(p), tn = tempNow(p);
  for (const k of ['hunger', 'thirst', 'fatigue']) if (sv[k] <= 4) sv.exhausting[k] = false;
  if (!tn || tn.stage <= 4) sv.exhausting.temp = false;
}

// Moving the clock: dawn, noon and dusk change hunger, thirst and fatigue (Darker Dungeons).
async function applyClock(t0, t1, { longRest = false } = {}) {
  const pcs = presentPcs();
  const c = campaign();
  const msgs = [];
  if (survivalOn() && pcs.length) {
    const delta = t1 - t0, scarce = supplies() === 'scarce';
    if (delta >= C.DAY) {
      // Whole days passing: assume normal days of meals and sleep. Scarce supplies get used up.
      const days = Math.floor(delta / C.DAY);
      if (scarce) for (const p of pcs) {
        const sv = surv(p), need = 2 * days, f = Math.min(sv.food, need), w = Math.min(sv.water, need);
        sv.food -= f; sv.water -= w; sv.hunger += need - f; sv.thirst += need - w;
        if (need - f || need - w) msgs.push(`${p.name} ran short`);
      }
    } else if (delta > 0) {
      const marks = H.marksBetween(t0, t1);
      for (const m of marks) for (const p of pcs) {
        const sv = surv(p), dbl = doublingFor(p);
        sv.fatigue += m.fatigue * (dbl.fatigue ? 2 : 1);
        // With plenty of food and water they eat and drink as normal; only a disease's extra need shows.
        sv.hunger += m.hunger * (dbl.hunger ? 2 : 1) - (scarce ? 0 : m.hunger);
        sv.thirst += m.thirst * (dbl.thirst ? 2 : 1) - (scarce ? 0 : m.thirst);
      }
      const meal = [...marks].reverse().find(m => m.name !== 'noon');
      if (scarce && meal) c.mealPending = meal.name;
    } else if (delta < 0 && delta > -2 * C.DAY) {
      for (const m of H.marksBetween(t1, t0)) for (const p of pcs) {
        const sv = surv(p), dbl = doublingFor(p);
        sv.fatigue -= m.fatigue * (dbl.fatigue ? 2 : 1);
        sv.hunger -= m.hunger * (dbl.hunger ? 2 : 1) - (supplies() === 'scarce' ? 0 : m.hunger);
        sv.thirst -= m.thirst * (dbl.thirst ? 2 : 1) - (supplies() === 'scarce' ? 0 : m.thirst);
      }
    }
    for (const p of pcs) {
      const sv = surv(p);
      if (longRest) sv.fatigue -= 3;
      refreshFlags(p);
      if (longRest) restClear(p);
    }
    for (const p of pcs) await save('pcs', p);
  }
  if (t1 > t0) addOutbreakDays(t0, t1);
  await processCases();
  await processDowntime();
  await rollOutbreaks();
  return msgs;
}

// ---------- downtime helpers
const pcName = id => (id === 'party' ? 'The party' : state.pcs.find(p => p.id === id)?.name || '?');
const campaignTraining = () => state.training.filter(t => t.campaignId === state.campaignId && !t.deleted);
const campaignTrades = () => state.trades.filter(t => t.campaignId === state.campaignId && !t.deleted);
const campaignCards = () => state.cards.filter(c => c.campaignId === state.campaignId && !c.deleted);
async function processDowntime() {
  for (const t of campaignTraining()) {
    if (t.state !== 'active') continue;
    const st = T.trainingStatus(t, now());
    if (st.done >= st.total) {
      t.state = 'complete'; t.completedAt = st.finishAt; t.showcaseDue = true; await save('training', t);
      const p = state.pcs.find(x => x.id === t.pcId);
      if (p) {
        p.learned = [...(p.learned || []), { at: st.finishAt, text: `${t.what} (${T.KINDS[t.kind].label})`, trainId: t.id }];
        // a trainer who saw them through a full training period becomes a contact
        if (t.trainer !== 'none' && !t.partyMember && t.trainerName) p.contacts = [...(p.contacts || []).filter(x => x.trainId !== t.id), { id: uid(), name: t.trainerName, place: t.trainerPlace || '', quirk: t.quirk || '', what: t.what, at: st.finishAt, trainId: t.id }];
        await save('pcs', p);
      }
      toast(`${p?.name || 'Someone'} finished training: ${t.what}.`);
    }
  }
}

// ---------- random outbreaks (homebrew)
async function rollOutbreaks() {
  const c = campaign(), cur = O.weekOf(now());
  if (!randomOutbreaksOn()) { if (c.obWeek !== cur) { c.obWeek = cur; await save('campaigns', c); } return; }
  let from = c.obWeek == null ? cur - 3 : c.obWeek + 1;
  if (from > cur) return;
  from = Math.max(from, cur - 12); // a big jump only rolls the last 12 weeks
  const have = new Set(state.outbreaks.map(o => o.id)), add = [];
  for (let w = from; w <= cur; w++) {
    for (const loc of liveLocations()) {
      const busy = state.outbreaks.concat(add).some(o => o.campaignId === c.id && o.locationId === loc.id && !o.deleted && !o.endedAt && o.startAt <= (w + 1) * O.WEEK && (!o.endAt || o.endAt > w * O.WEEK));
      if (busy) continue;
      const rec = O.rollWeek(c.id, loc, w, state.diseases, c.outbreakFreq || 'normal');
      if (rec && !have.has(rec.id)) add.push({ ...rec, createdAt: Date.now(), updatedAt: 1 });
    }
  }
  if (add.length) { await db.putMany('outbreaks', add); state.outbreaks.push(...add); }
  c.obWeek = cur; await save('campaigns', c);
}

// Days spent somewhere with an outbreak add up into one exposure prompt.
function addOutbreakDays(t0, t1) {
  const c = campaign(), d0 = Math.floor(t0 / C.DAY), d1 = Math.floor(t1 / C.DAY);
  if (d1 <= d0 || !c.locationId) return;
  for (const o of state.outbreaks.filter(o => o.campaignId === c.id && o.locationId === c.locationId && !o.deleted && !o.endedAt)) {
    let days = 0;
    for (let d = d0 + 1; d <= d1; d++) { const t = d * C.DAY; if (o.startAt <= t && (!o.endAt || t < o.endAt)) days++; }
    if (!days) continue;
    const p = (c.obPrompts || []).find(x => x.outbreakId === o.id);
    if (p) p.days += days; else c.obPrompts = [...(c.obPrompts || []), { outbreakId: o.id, days }];
  }
}

function obPromptHTML() {
  const c = campaign(), pcs = presentPcs();
  return (c.obPrompts || []).map(p => {
    const o = state.outbreaks.find(x => x.id === p.outbreakId), d = o && disById(o.diseaseId);
    if (!o || !d) return '';
    const pct = Math.round(O.exposureChance(o.severity || 'spreading', p.days) * 100);
    return `<div class="meal ob-prompt" data-obp="${o.id}">
      <b>Exposure roll: ${esc(d.name)} in ${esc(locById(o.locationId)?.name || '?')}</b>
      <p class="small">The party has spent ${p.days} day${p.days > 1 ? 's' : ''} there during the outbreak (${esc(O.SEVERITY[o.severity || 'spreading'].label.toLowerCase())}). Roll a d100 for each PC: <b>${pct} or lower</b> means they were exposed. Tick anyone who was.</p>
      <div class="check-grid">${pcs.map(pc => `<label class="check small"><input type="checkbox" data-obpc="${pc.id}"> ${esc(pc.name)}</label>`).join('')}</div>
      <div class="row left"><button class="btn primary small" data-act="obp-log">Log exposures</button><button class="btn small" data-act="obp-none">No one was exposed</button></div>
      <p class="muted small">Exposure odds are homebrew: ${Math.round(O.SEVERITY.few.daily * 100)}% a day for a few cases, ${Math.round(O.SEVERITY.spreading.daily * 100)}% spreading, ${Math.round(O.SEVERITY.epidemic.daily * 100)}% in an epidemic.</p>
    </div>`;
  }).join('');
}

// Diseases in decline get better on their own each period (Darker Dungeons: automatic success).
async function processCases() {
  for (const cs of openCases()) {
    if (cs.state !== 'declining') continue;
    const d = disById(cs.diseaseId); let changed = false;
    while (cs.state === 'declining' && cs.dueAt <= now()) {
      cs.stage -= 1; changed = true;
      cs.log.push({ at: cs.dueAt, kind: 'decline', result: 'auto', stage: cs.stage });
      if (cs.stage <= 0) { cs.state = 'cured'; cs.curedAt = cs.dueAt; break; }
      cs.dueAt += H.incubationMins(d);
    }
    if (changed) await save('cases', cs);
  }
}

async function save(store, rec) {
  rec.updatedAt = Date.now();
  if (store !== 'campaigns' && rec.campaignId) {
    const c = state.campaigns.find(x => x.id === rec.campaignId);
    if (c?.seed && state.campaignId) { c.seed = false; c.updatedAt = Date.now(); await db.put('campaigns', c); }
  }
  const list = state[store === 'campaigns' ? 'campaigns' : store];
  const i = list.findIndex(r => r.id === rec.id);
  if (i >= 0) list[i] = rec; else list.push(rec);
  await db.put(store, rec);
  if (store === 'pcs' || store === 'cases' || store === 'diseases' || store === 'slides' || store === 'loot') publishSoon();
  if (store === 'campaigns') campaignsChanged();
  return rec;
}

const pending = new Map();
function saveSoon(store, rec, ms = 600) {
  const p = pending.get(rec.id); if (p) clearTimeout(p.t);
  pending.set(rec.id, { store, rec, t: setTimeout(() => { pending.delete(rec.id); save(store, rec); }, ms) });
}
function flushSaves() {
  for (const [id, p] of pending) { clearTimeout(p.t); save(p.store, p.rec); }
  pending.clear();
}

// ---------- first run
// A new user starts with one empty campaign, rules as written: the optional systems (survival, diseases, outbreaks,
// training, the item broker) start off, and the calendar is the default until they set their own.
async function seed() {
  const cid = uid();
  // `seed: true` marks the untouched starter campaign, so loading a backup on a new device replaces it instead of duplicating it.
  const c = { id: cid, name: 'My campaign', current: C.toMinutes({ year: 1, month: 0, day: 1, hour: 8 }), createdAt: Date.now(), seed: true, locationId: null, ...OPTIONAL_OFF };
  await save('campaigns', c);
  await db.setMeta('campaignId', cid);
}
// The optional systems, off (a new user's first campaign). Older campaigns without these keep them on.
const OPTIONAL_OFF = { survivalOn: false, randomOutbreaks: false, diseasesOn: false, trainingOn: false, brokerOn: false };
const OPTIONAL_KEYS = Object.keys(OPTIONAL_OFF);

function newPc(fields) {
  return { id: uid(), campaignId: state.campaignId, name: '', ancestry: '', classes: '', player: '', maxHp: null, ac: null, pp: null, pi: null,
    active: true, deaths: [], favor: { spent: false }, order: livePcs().length, createdAt: Date.now(), ...fields };
}

async function load() {
  const lists = await Promise.all(STORES.map(s => db.all(s)));
  STORES.forEach((s, i) => { state[s] = lists[i]; });
  const { campaigns } = state;
  // A brand-new library starts with the built-in diseases (an existing one keeps its own; they sync like any record)
  if (!state.diseases.length) {
    const addD = H.SEED_DISEASES.map(d => ({ ...d, stages: d.stages.slice(), updatedAt: 0 }));
    if (addD.length) { await db.putMany('diseases', addD); state.diseases.push(...addD); }
  }
  if (!campaigns.filter(c => !c.deleted).length) { await seed(); }
  // A brand-new list of places starts with the built-in ones (fixed ids and updatedAt 0, so devices agree and any edit wins)
  if (!state.locations.length) {
    const add = W.SEED_LOCATIONS.map(l => ({ ...l, override: l.override ? { ...l.override } : null, updatedAt: 0 }));
    if (add.length) { await db.putMany('locations', add); state.locations.push(...add); }
  }
  state.campaignId = (await db.getMeta('campaignId')) || state.campaigns[0].id;
  if (!campaign() || campaign().deleted) {
    // The campaign this device was on was combined into another (or deleted): move to one that's still here.
    state.campaignId = (state.campaigns.find(c => !c.deleted && c.name === campaign()?.name) || state.campaigns.find(c => !c.deleted)).id;
    await db.setMeta('campaignId', state.campaignId);
    state.sessionId = null;
  }
  const c = campaign();
  if (c.locationId === undefined) { c.locationId = null; await save('campaigns', c); }
  await keepSettingInData();
  applyCalendar();
}
// Each campaign keeps its own calendar, and each place how crowded it is, in your synced data rather than in the
// app's code. Campaigns and places made before that get what the code used to say, once.
async function keepSettingInData() {
  const known = (await db.getMeta('calendars')) || {};
  let learned = false;
  for (const c of state.campaigns) {
    if (c.deleted || c.seed) continue;
    // a device on an older version can save the campaign without its calendar: put back the one this device knew
    if (!c.calendar) { c.calendar = known[c.id] || C.calendarData(); await save('campaigns', c); }
    if (JSON.stringify(known[c.id]) !== JSON.stringify(c.calendar)) { known[c.id] = c.calendar; learned = true; }
  }
  if (learned) await db.setMeta('calendars', known);
  for (const l of state.locations) if (!l.deleted && !l.pop) { l.pop = O.popOf(l); await save('locations', l); }
}
// Use the current campaign's calendar everywhere (dates, months, moons, seasons, weather)
function applyCalendar() { C.setCalendar(campaign()?.calendar); }

// ---------- theme
function applyTheme(t) {
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.dataset.theme = t; else delete root.dataset.theme;
  const dark = t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  root.dataset.themeResolved = dark ? 'dark' : 'light';
  document.querySelectorAll('#themeSeg button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.theme === (t || 'system'))));
}
let themePref = 'system';
try { themePref = localStorage.getItem('sn-theme') || 'system'; } catch (_) {}
applyTheme(themePref);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(themePref));

// ---------- moons
function moonSVG(moon, epoch, size = 18) {
  const { frac, name } = C.moonPhase(moon, epoch);
  const r = 8, cx = 10, cy = 10, k = Math.cos(2 * Math.PI * frac), rx = Math.abs(k) * r;
  let d;
  if (frac <= 0.5) d = `M${cx},${cy - r} A${r},${r} 0 0 1 ${cx},${cy + r} A${rx},${r} 0 0 ${k > 0 ? 0 : 1} ${cx},${cy - r}Z`;
  else d = `M${cx},${cy - r} A${r},${r} 0 0 0 ${cx},${cy + r} A${rx},${r} 0 0 ${k > 0 ? 1 : 0} ${cx},${cy - r}Z`;
  return `<svg class="moon" viewBox="0 0 20 20" width="${size}" height="${size}" role="img" aria-label="${esc(moon.name)}: ${name}"><title>${esc(moon.name)}: ${name}</title><circle cx="10" cy="10" r="8" class="moon-dark"/><path d="${d}" fill="${moon.color}"/><circle cx="10" cy="10" r="8" class="moon-rim"/></svg>`;
}

// ---------- header
function renderHeader() {
  const t = now(), d = C.fromMinutes(t);
  $('#campaignBtn').textContent = campaign().name;
  $('#clockDate').textContent = C.fmtDate(t);
  $('#clockTime').textContent = `${C.fmtTime(t)} · ${C.seasonOf(d.month, d.day)}`;
  $('#clockMoons').innerHTML = C.CAL.moons.map(m => moonSVG(m, d.epoch, 20)).join('');
  const loc = hereLoc(), wn = loc ? wxNow() : null;
  $('#wxBtn').innerHTML = wn
    ? `${W.iconSVG(W.weatherIcon(wn.cur), 24)}<span class="wx-chip-text"><b>${W.fmtF(wn.cur.temp)} <small>${esc(W.describe(wn.cur).split(',')[0])}</small></b><span>${esc(loc.name)} · ${W.fmtF(wn.w.low)} / ${W.fmtF(wn.w.high)}</span></span>`
    : `${W.iconSVG('cloud', 24)}<span class="wx-chip-text"><b>Weather</b><span>Pick a location</span></span>`;
  $('#wxBtn').setAttribute('aria-label', wn ? `${loc.name} now: ${W.describe(wn.cur)}, ${W.fmtF(wn.cur.temp)}. Today ${W.fmtF(wn.w.low)} to ${W.fmtF(wn.w.high)}. Open World.` : 'Pick a location for weather');
  document.querySelectorAll('.tabs [data-view]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.view === state.view)));
}

// ---------- date picker (month/day/year/time)
function pickerHTML(id, t) {
  const d = C.fromMinutes(t);
  return `<div class="picker" id="${id}">
    <label class="field"><span>Day</span><input type="number" inputmode="numeric" data-k="day" min="1" max="30" value="${d.day}"></label>
    <label class="field grow"><span>Month</span><select data-k="month">${C.CAL.months.map((m, i) => `<option value="${i}" ${i === d.month ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
    <label class="field"><span>Year (CR)</span><input type="number" inputmode="numeric" data-k="year" min="1" value="${d.year}"></label>
    <label class="field"><span>Time</span><input type="time" data-k="time" value="${String(d.hour).padStart(2, '0')}:${String(d.minute).padStart(2, '0')}"></label>
  </div>`;
}
function readPicker(id) {
  const el = document.getElementById(id);
  const v = k => el.querySelector(`[data-k="${k}"]`).value;
  const month = +v('month');
  const day = Math.min(Math.max(1, +v('day') || 1), C.CAL.months[month].length);
  const [hour, minute] = (v('time') || '00:00').split(':').map(Number);
  return C.toMinutes({ year: Math.max(1, +v('year') || 1), month, day, hour, minute });
}

// ---------- views
function render() {
  applyCalendar();
  renderHeader();
  const v = $('#view');
  // Keep your place: hold the page's height while it's rebuilt, then put the scroll back where it was
  const y = window.scrollY;
  v.style.minHeight = `${v.offsetHeight}px`;
  if (state.view === 'session') v.innerHTML = holidayBanner() + viewSession();
  if (state.view === 'party') v.innerHTML = viewParty();
  if (state.view === 'calendar') v.innerHTML = holidayBanner() + viewCalendar();
  if (state.view === 'history') v.innerHTML = viewHistory();
  if (state.view === 'arcs') v.innerHTML = viewArcs();
  if (state.view === 'slides') v.innerHTML = viewSlides();
  if (state.view === 'loot') v.innerHTML = viewLoot();
  if (state.view === 'world') v.innerHTML = viewWorld();
  afterRender();
  v.style.minHeight = '';
  if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y);
}

function afterRender() {
  document.querySelectorAll('.wx-hours').forEach(el => { const c = el.querySelector('.wx-hr.cur'); if (c) el.scrollLeft = Math.max(0, c.offsetLeft - el.offsetLeft - 8); });
  document.querySelectorAll('textarea.grow').forEach(autoGrow);
  document.querySelectorAll('canvas[data-ink]').forEach(cv => {
    const page = state.ink.find(i => i.id === cv.dataset.ink);
    renderThumb(cv, page?.strokes);
  });
}

function autoGrow(t) { t.style.height = 'auto'; t.style.height = Math.max(t.scrollHeight + 2, +t.dataset.min || 0) + 'px'; }

function favorBadge(p) {
  return p.favor?.spent
    ? `<span class="badge spent" title="Spent ${p.favor.at != null ? esc(C.fmtShort(p.favor.at)) : ''}">Spent</span>`
    : `<span class="badge avail">Available</span>`;
}

// ---------- weather card (Session and World tabs)
function wxCard({ big = false } = {}) {
  const loc = hereLoc();
  if (!loc) return `<section class="card wx-card empty"><div><h2>Weather</h2><p class="muted">Choose where the party is to get the day's weather.</p></div><button class="btn primary" data-act="pick-loc">Choose a location</button></section>`;
  const t = now(), ep = Math.floor(t / C.DAY), dl = W.daylight(loc, ep), ec = W.effectiveClimate(loc);
  const { w, hrs, cur, hour } = wxNow();
  const mins = t - ep * C.DAY, isDay = mins >= dl.rise && mins < dl.set;
  const fx = W.effects(w, loc, hrs, hour);
  const tl = W.timeline(hrs);
  return `<section class="card wx-card ${big ? 'big' : ''}">
    <div class="wx-main">
      <div class="wx-glyph">${W.iconSVG(W.weatherIcon(cur), big ? 64 : 48)}</div>
      <div class="wx-text">
        <div class="wx-loc"><button class="link-btn wx-locname" data-act="pick-loc" title="Change location">${esc(loc.name)}</button>${ec.overrideName ? `<span class="badge rime">${esc(ec.overrideName)}</span>` : ''}</div>
        <div class="wx-now"><b>${W.fmtF(cur.temp)}</b> <span>${esc(W.describe(cur))}</span> <span class="muted small">at ${esc(C.fmtTime(t))}</span></div>
        <div class="wx-temps">Today: low <b>${W.fmtF(w.low)}</b> · high <b>${W.fmtF(w.high)}</b> <span class="muted">· ${W.feelsLike(w)}</span></div>
        <div class="wx-desc"><span class="muted">Forecast:</span> ${esc(W.describe(w))}${w.manual ? ' <span class="badge">Set by you</span>' : w.held ? ' <span class="muted small">(same as yesterday)</span>' : ''}${tl ? `<div class="wx-tl">${esc(tl)}</div>` : ''}</div>
        <div class="wx-sun muted small">${dl.twilight ? `Perpetual twilight: the sun never fully rises` : `Sunrise ${W.fmtClock(dl.rise)} · Sunset ${W.fmtClock(dl.set)} · ${dl.hours.toFixed(1)} hours of daylight · ${isDay ? 'Daytime now' : 'Dark now'}`}</div>
      </div>
      <div class="wx-btns">
        <button class="btn small" data-act="pick-loc">Change location</button>
        ${big ? `<button class="btn small" data-act="wx-reroll">Reroll today</button><button class="btn small" data-act="wx-set">Set today's weather</button>` : `<button class="btn small" data-act="goto-world">Weather tools</button>`}
      </div>
    </div>
    ${hourStrip(hrs, hour)}
    ${fx.length ? `<div class="wx-fx">${fx.map(f => `<details class="fx fx-${f.id}${f.now ? ' now' : ''}"><summary>${esc(f.name)}${f.now && f.id !== 'twilight' ? ' <span class="badge now">Now</span>' : ''}</summary><p>${esc(f.text)} <span class="muted">(${esc(f.src)})</span></p></details>`).join('')}</div>` : ''}
  </section>`;
}
// Hour-by-hour strip, starting at the current hour and running to midnight (earlier hours scroll back).
function hourStrip(hrs, hour) {
  const short = h => { const x = h % 12 || 12; return `${x} ${h < 12 ? 'AM' : 'PM'}`; };
  return `<div class="wx-hours" role="list" aria-label="Today hour by hour" data-now="${hour}">${hrs.map(x => `<div class="wx-hr${x.hour === hour ? ' cur' : x.hour < hour ? ' past' : ''}${x.precip ? ' wet' : ''}" role="listitem" title="${esc(short(x.hour))}: ${esc(W.describe(x))}, ${W.fmtF(x.temp)}">
      <span class="hr-t">${x.hour === hour ? 'Now' : short(x.hour)}</span>
      ${W.iconSVG(W.weatherIcon(x), 22)}
      <b>${W.fmtF(x.temp)}</b>
      <span class="hr-p">${x.precip ? (x.precip === 2 ? 'Heavy ' : '') + x.precipType : x.wind === 2 ? 'Windy' : x.fog ? 'Fog' : '&nbsp;'}</span>
    </div>`).join('')}</div>`;
}

// ---------- survival card (Session tab)
const condLevel = n => (n <= 1 ? 'good' : n === 2 ? 'ok' : n === 3 ? 'mild' : n === 4 ? 'warn' : 'bad');
function condCell(p, k) {
  const sv = surv(p), cond = H.CONDITIONS.find(c => c.id === k), n = sv[k];
  return `<div class="cond lv-${condLevel(n)}" data-k="${k}">
    <button class="cond-btn" data-act="cond-dec" aria-label="Better ${cond.name.toLowerCase()} for ${esc(p.name)}">−</button>
    <span class="cond-name">${cond.stages[n]}${sv.exhausting[k] ? ' <b class="ex" title="Causing exhaustion until a rest">+1</b>' : ''}</span>
    <button class="cond-btn" data-act="cond-inc" aria-label="Worse ${cond.name.toLowerCase()} for ${esc(p.name)}">+</button>
  </div>`;
}
function survivalCard() {
  if (!survivalOn()) return '';
  const pcs = presentPcs(), c = campaign(), scarce = supplies() === 'scarce';
  for (const p of pcs) if (refreshFlags(p)) saveSoon('pcs', p, 200);
  const meal = scarce && c.mealPending ? `<div class="meal">
      <b>${c.mealPending === 'dawn' ? 'Breakfast' : 'Supper'} time: who's eating and drinking?</b>
      <div class="meal-grid">${pcs.map(p => { const sv = surv(p); return `<div class="meal-pc"><span>${esc(p.name)}</span>
        <label class="check small"><input type="checkbox" data-meal="food" data-pc="${p.id}" ${sv.food > 0 ? 'checked' : 'disabled'}> Food (${sv.food})</label>
        <label class="check small"><input type="checkbox" data-meal="water" data-pc="${p.id}" ${sv.water > 0 ? 'checked' : 'disabled'}> Water (${sv.water})</label></div>`; }).join('')}</div>
      <div class="row left"><button class="btn primary small" data-act="meal-eat">Eat and drink</button><button class="btn small" data-act="meal-skip">Skip this meal</button></div>
    </div>` : '';
  const rows = pcs.map(p => {
    const sv = surv(p), tn = tempNow(p), ex = conditionExhaustion(p);
    const best = Math.min(sv.hunger, sv.thirst, sv.fatigue, tn ? tn.stage : 6);
    const tempCell = tn ? `<div class="cond lv-${condLevel(tn.stage)} temp"><span class="cond-name">${tn.side === 'cold' ? '❄ ' : tn.side === 'hot' ? '☀ ' : ''}${H.CONDITIONS[3].stages[tn.stage]}${sv.exhausting.temp ? ' <b class="ex" title="Causing exhaustion until a rest">+1</b>' : ''}</span>
        <button class="cond-btn gear" data-act="gear" aria-label="Gear and protection for ${esc(p.name)}" title="Gear and protection">⚙</button></div>` : '<span class="muted small">Pick a location</span>';
    return `<tr data-pc="${p.id}">
      <th scope="row"><span class="pc-name">${esc(p.name)}</span></th>
      <td data-label="Hunger">${condCell(p, 'hunger')}</td><td data-label="Thirst">${condCell(p, 'thirst')}</td><td data-label="Fatigue">${condCell(p, 'fatigue')}</td><td data-label="Temperature">${tempCell}</td>
      <td class="exh" data-label="Exhaustion" title="Stage 5–6 conditions add 1 each (up to 3); top-stage conditions take 1 away">${ex.plus - ex.zeros > 0 ? `<b>+${ex.plus - ex.zeros}</b>` : '<span class="muted">0</span>'}${ex.plus && ex.zeros ? `<span class="muted small"> (+${ex.plus} −${ex.zeros})</span>` : ''}</td>
      <td data-label=""><button class="btn small" data-act="stamina">Stamina ${H.STAMINA_DC[best] ? `DC ${H.STAMINA_DC[best]}` : ''}</button></td>
      ${scarce ? `<td class="rations" data-label="Rations"><span>Food <button class="mini-btn" data-act="ration" data-r="food" data-d="-1">−</button><b>${sv.food}</b><button class="mini-btn" data-act="ration" data-r="food" data-d="1">+</button></span>
        <span>Water <button class="mini-btn" data-act="ration" data-r="water" data-d="-1">−</button><b>${sv.water}</b><button class="mini-btn" data-act="ration" data-r="water" data-d="1">+</button></span></td>` : ''}
    </tr>`;
  }).join('');
  return `<section class="card surv-card" id="sec-survival">
    <div class="card-head"><h2>Survival</h2>
      <div class="seg small-seg" role="radiogroup" aria-label="Supplies">
        <button type="button" role="radio" data-act="supplies" data-v="plentiful" aria-checked="${!scarce}">Plentiful supplies</button>
        <button type="button" role="radio" data-act="supplies" data-v="scarce" aria-checked="${scarce}">Scarce supplies</button>
      </div>
      <label class="check small shelter"><input type="checkbox" data-act-change="sheltered" ${c.sheltered ? 'checked' : ''}> Indoors or sheltered</label>
    </div>
    ${meal}
    ${activePcs().some(p => isAbsent(p.id)) ? `<p class="muted small">Sitting out while their player is absent: ${esc(activePcs().filter(p => isAbsent(p.id)).map(p => p.name).join(', '))}.</p>` : ''}
    <div class="table-wrap"><table class="surv">
      <thead><tr><th>PC</th><th>Hunger</th><th>Thirst</th><th>Fatigue</th><th>Temperature</th><th>Exhaustion</th><th></th>${scarce ? '<th>Rations</th>' : ''}</tr></thead>
      <tbody>${rows || '<tr><td colspan="8" class="muted">No active characters.</td></tr>'}</tbody>
    </table></div>
    <div class="surv-actions">
      <button class="btn small" data-act="sleep-good">Good night's sleep (−3 fatigue)</button>
      <button class="btn small" data-act="sleep-bad">Disturbed sleep (−1 fatigue)</button>
      <button class="btn small" data-act="short-rest">Short rest</button>
      ${scarce ? '<button class="btn small" data-act="ration-all">Give everyone rations</button>' : ''}
    </div>
    <p class="muted small">Darker Dungeons: dawn +1 hunger and thirst, noon +1 fatigue, dusk +1 to all three; stage 5–6 adds a level of exhaustion (up to 3) until it's better and they rest.${scarce ? '' : ' Plentiful supplies: they eat and drink as normal, so hunger and thirst only move for a disease or if you change them.'} Temperature comes from today's weather and the time of day <span class="flag">(homebrew conversion)</span>.</p>
  </section>`;
}

// ---------- disease card (Session tab)
function caseLine(cs) {
  const d = disById(cs.diseaseId), pc = state.pcs.find(p => p.id === cs.pcId);
  const due = cs.state !== 'declining' && cs.dueAt <= now();
  let status;
  if (cs.state === 'incubating') status = `Incubating · Infection check ${due ? 'due now' : `on ${C.fmtShort(cs.dueAt)}`}`;
  else if (cs.state === 'sick') status = `Stage ${cs.stage} of 4 · Escalation check ${due ? 'due now' : `on ${C.fmtShort(cs.dueAt)}`}`;
  else status = `Getting better · stage ${cs.stage} · improves again ${C.fmtShort(cs.dueAt)}`;
  let contagious = '';
  if (cs.state !== 'incubating' && d.transmission) {
    if (cs.stage >= 4) contagious = 'Always contagious';
    else { const share = H.CONTAGIOUS[cs.stage]; contagious = `Contagious below ${share * 100}% HP${pc?.maxHp ? ` (under ${Math.ceil(pc.maxHp * share)} HP)` : ''}`; }
  }
  const effects = cs.state === 'incubating' ? [] : H.activeEffects(d, cs.stage);
  return `<li class="case ${due ? 'due' : ''} st-${cs.state}" data-case="${cs.id}">
    <div class="case-top"><div><b>${esc(pc?.name || '?')}</b>: ${esc(d?.name || 'Unknown disease')} <span class="muted small">(DC ${d?.dc}, ${esc(d?.transmission || '')})</span></div>
      ${due ? '<span class="badge due-badge">Check due</span>' : ''}${cs.state !== 'incubating' || cs.revealed ? '<span class="badge">On their sheet</span>' : ''}</div>
    <div class="case-status">${esc(status)}${cs.bedRest ? ' · <b>bed rest: advantage on the next check</b>' : ''}${cs.disadvantage && cs.state === 'incubating' ? ' · infection check at disadvantage' : ''}</div>
    ${effects.length ? `<ul class="case-fx">${effects.map((e, i) => `<li><span class="muted">Stage ${i + 1}:</span> ${esc(e)}</li>`).join('')}</ul>` : ''}
    ${contagious ? `<div class="muted small">${esc(contagious)} · Diagnosis: Medicine (Wisdom or Intelligence) DC ${H.RARITY_DC[d.rarity] || 10}</div>` : ''}
    <div class="case-btns">
      ${due ? `<button class="btn small primary" data-act="case-check">${cs.state === 'incubating' ? 'Roll infection check' : 'Roll escalation check'}</button>` : ''}
      ${cs.state === 'sick' ? `<button class="btn small" data-act="case-bedrest">${cs.bedRest ? 'Cancel bed rest' : 'Bed rest or first aid'}</button>` : ''}
      ${cs.state !== 'incubating' ? `<button class="btn small" data-act="case-magic">Treated with magic</button>` : ''}
      ${cs.state === 'declining' ? `<button class="btn small" data-act="case-relapse">Exposed again</button>` : ''}
      ${cs.state !== 'incubating' && cs.stage >= 4 ? `<button class="btn small danger-text" data-act="case-died">They died</button>` : ''}
      ${cs.state === 'incubating' ? `<button class="btn small" data-act="case-reveal" title="Shows the disease's name on the player's character sheet before symptoms start. Once symptoms start it shows there on its own.">${cs.revealed ? 'Hide from their sheet' : 'Reveal on their sheet'}</button>` : ''}
      <button class="link-btn" data-act="case-remove">Remove</button>
    </div>
  </li>`;
}
function diseaseCard() {
  const list = openCases().sort((a, b) => a.dueAt - b.dueAt);
  const loc = hereLoc();
  const ob = loc ? activeOutbreaksAt(loc.id) : [];
  return `<section class="card dis-card" id="sec-diseases">
    <div class="card-head"><h2>Diseases</h2><span class="muted small">Darker Dungeons rules</span><button class="btn small push" data-act="exposure">Log an exposure</button></div>
    ${ob.map(o => `<p class="outbreak">Going around in ${esc(loc.name)}: <b>${esc(disById(o.diseaseId)?.name || '?')}</b>${o.severity ? ` (${esc(O.SEVERITY[o.severity].label.toLowerCase())})` : ''} since ${esc(C.fmtShort(o.startAt))}${o.note ? ` · ${esc(o.note)}` : ''}</p>`).join('')}
    ${obPromptHTML()}
    ${list.length ? `<ul class="case-list">${list.map(caseLine).join('')}</ul>` : '<p class="muted">No one is sick.</p>'}
  </section>`;
}

function diseaseSummary(pcId) {
  const cs = openCases(pcId);
  if (!cs.length) return '<span class="muted">—</span>';
  return cs.map(c => { const d = disById(c.diseaseId); const due = c.state !== 'declining' && c.dueAt <= now();
    return `<span class="dis-chip ${due ? 'due' : ''}">${esc(d?.name || '?')}${c.state === 'incubating' ? ' (incubating)' : c.state === 'declining' ? ` (better, ${c.stage})` : ` (${c.stage})`}</span>`; }).join(' ');
}

function worldDiseases() {
  const lib = liveDiseases();
  const t = now();
  const over = o => !O.isActive(o, t);
  const obs = state.outbreaks.filter(o => o.campaignId === state.campaignId && !o.deleted && o.startAt <= t && (!over(o) || (o.endedAt || o.endAt || 0) > t - 4 * O.WEEK))
    .sort((a, b) => (over(a) ? 1 : 0) - (over(b) ? 1 : 0) || b.startAt - a.startAt);
  return `<section class="card">
      <div class="card-head"><h2>Outbreaks</h2><span class="muted small">Diseases going around a place. The Session tab shows them when the party is there, and asks for exposure rolls.</span><button class="btn small push" data-act="outbreak-new">Start an outbreak</button></div>
      ${obs.length ? `<ul class="ob-list">${obs.map(o => `<li data-ob="${o.id}" class="${over(o) ? 'ended' : ''}"><span><b>${esc(disById(o.diseaseId)?.name || '?')}</b> in ${esc(locById(o.locationId)?.name || '?')}${o.severity ? ` · ${esc(O.SEVERITY[o.severity].label)}` : ''} · since ${esc(C.fmtShort(o.startAt))}${over(o) ? ` · over ${esc(C.fmtShort(o.endedAt || o.endAt))}` : o.endAt ? ` · <span class="muted">likely over around ${esc(C.fmtShort(o.endAt))}</span>` : ''}${o.random ? ' <span class="badge">Rolled</span>' : ''}${o.note ? ` · ${esc(o.note)}` : ''}</span>
        ${over(o) ? '<button class="link-btn" data-act="outbreak-del">Remove</button>' : '<button class="btn small" data-act="outbreak-end">It\'s over</button>'}</li>`).join('')}</ul>` : '<p class="muted">No outbreaks.</p>'}
      <p class="muted small">${randomOutbreaksOn() ? `Outbreaks also start on their own (${esc(O.FREQ[campaign().outbreakFreq || 'normal'].label.toLowerCase())}), more in crowded cities, with the season and climate deciding which diseases. <span class="flag">Homebrew</span>: Darker Dungeons has no rules for this. Change it in Settings.` : 'Random outbreaks are off. Turn them on in Settings.'}</p>
    </section>
    <section class="card">
      <div class="card-head"><h2>Disease library</h2><span class="muted small">Darker Dungeons is third-party, not one of your WotC books.</span><button class="btn small push" data-act="disease-new">Create a disease</button></div>
      <div class="dis-lib">${lib.map(d => `<details class="dis-item" data-dis="${d.id}"><summary><b>${esc(d.name)}</b> <span class="muted small">${esc(d.rarity)} · DC ${d.dc} · ${H.fmtIncubation(d.incubation)} · ${esc(d.transmission)}</span> <span class="badge ${d.source === 'Homebrew' ? 'spent' : ''}">${esc(d.source)}</span></summary>
        ${txt(d.description)}
        <ol class="dis-stages">${d.stages.map((st, i) => `<li>${esc(st)}${stageFxLine(d, i)}</li>`).join('')}</ol>
        <p><b>Cured:</b> ${esc(d.cured)}</p>
        <div class="row left"><button class="btn small" data-act="disease-edit">Edit</button></div>
      </details>`).join('')}</div>
    </section>`;
}

// ---------- training card
function trainingCard() {
  const list = campaignTraining();
  const active = list.filter(t => t.state === 'active').sort((a, b) => T.trainingStatus(a, now()).finishAt - T.trainingStatus(b, now()).finishAt);
  const done = list.filter(t => t.state === 'complete').sort((a, b) => b.completedAt - a.completedAt);
  // finished, waiting on the optional showcase roll (training from before the Training Rules isn't asked)
  const waiting = done.filter(t => t.showcaseDue && !t.showcase && !t.showcaseSkipped);
  const row = t => {
    const st = T.trainingStatus(t, now()), left = st.total - st.done, sc = TT.scenes(t, st.frac);
    return `<li class="train" data-train="${t.id}">
      <div class="train-top"><b>${esc(pcName(t.pcId))}</b>: ${esc(t.what)}${t.activity ? `: <i>${esc(t.activity)}</i>` : ''} <span class="muted small">(${T.KINDS[t.kind].label}, ${esc(t.ability)} ${t.mod >= 0 ? '+' : ''}${t.mod})</span>
        ${st.paused ? '<span class="badge">Paused</span>' : ''}${sc.owed ? `<span class="badge due-badge">Training scene due</span>` : ''}</div>
      <div class="bar" role="progressbar" aria-valuenow="${Math.round(st.frac * 100)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${(st.frac * 100).toFixed(1)}%"></i></div>
      <div class="train-meta small">${C.fmtSpan(left)} left · finishes ${esc(C.fmtShort(st.finishAt))}${st.paused ? ' if resumed now' : ''} · ${T.KINDS[t.kind].hours} hours a day · ${esc(T.TRAINERS[t.trainer].label)}${t.trainerName ? ` (${esc(t.trainerName)})` : ''} · ${t.costPerDay ? `${T.fmtGp(t.costPerDay)} a day, ${T.fmtGp(t.costPerDay * t.days)} in all` : 'no fee'}</div>
      ${t.trainerName && (t.trainerPlace || t.quirk) ? `<div class="train-meta small">${esc(t.trainerName)}${t.trainerPlace ? ` in ${esc(t.trainerPlace)}` : ''}${t.quirk ? `: ${esc(t.quirk)}` : ''}</div>` : ''}
      ${(t.scenes || []).length ? `<ul class="scene-list small">${t.scenes.map(x => `<li><b>Week ${x.week}</b> ${esc(x.text)}${x.note ? ` <span class="muted">· ${esc(x.note)}</span>` : ''}</li>`).join('')}</ul>` : ''}
      <div class="case-btns"><button class="btn small" data-act="train-edit">Edit</button><button class="btn small" data-act="train-pause">${st.paused ? 'Resume' : 'Pause'}</button><button class="btn small" data-act="train-scene">Training scene (${sc.had} of ${sc.n})</button><button class="link-btn" data-act="train-remove">Remove</button></div>
    </li>`;
  };
  return `<section class="card" id="sec-training">
    <div class="card-head"><h2>Downtime training</h2><span class="muted small">Table rule</span><button class="btn small push" data-act="train-new">Start training</button></div>
    ${active.length ? `<ul class="train-list">${active.map(row).join('')}</ul>` : '<p class="muted">No one is training.</p>'}
    ${waiting.length ? `<ul class="train-list">${waiting.map(t => `<li class="train" data-train="${t.id}"><div class="train-top"><b>${esc(pcName(t.pcId))}</b> finished ${esc(t.what)} <span class="badge due-badge">Showcase roll</span></div>
      <div class="train-meta small">Optional, upside only: they roll ${esc(t.check || 'the activity\'s check')} with their bonus from before the training.</div>
      <div class="case-btns"><button class="btn small primary" data-act="train-showcase">Enter the roll</button><button class="link-btn" data-act="train-noshow">Skip it</button></div></li>`).join('')}</ul>` : ''}
    ${done.length ? `<details class="done-list"><summary>Finished (${done.length})</summary><ul>${done.map(t => `<li>${esc(pcName(t.pcId))}: ${esc(t.what)} <span class="muted small">· ${esc(C.fmtShort(t.completedAt))}${t.showcase ? ` · showcase ${t.showcase.total}${t.showcase.nat20 ? ' (natural 20)' : ''}: ${esc(t.showcase.text)}${t.showcase.move ? ` (“${esc(t.showcase.move)}”)` : ''}` : ''}</span></li>`).join('')}</ul></details>` : ''}
  </section>`;
}

// ---------- the item broker's card
function tradeLine(t) {
  const ready = t.state === 'searching' && t.dueAt <= now();
  const buy = t.kind === 'buy';
  const m = t.math, up = m.timing === 'upfront';
  const money = m.advance != null // requests made before the fee choice existed
    ? `Offer ${T.fmtGp(m.offer)} − ${esc(brokerShort())}'s 20% (${T.fmtGp(m.fee)}) − advance already paid (${T.fmtGp(m.advance)}) = <b>${T.fmtGp(m.payout)} to pay out</b>`
    : buy ? (up ? `${feeSettleText(m, true)} <b>${T.fmtGp(m.dueOnDelivery)}</b> due on delivery (${T.fmtGp(m.total)} in all).`
                : `${T.fmtGp(m.price)} + ${esc(brokerShort())}'s 20% (${T.fmtGp(m.fee)}) = <b>${T.fmtGp(m.total)}</b> due on delivery.`)
    : (up ? `${feeSettleText(m, false)} ${esc(brokerShort())} pays them <b>${T.fmtGp(m.onDelivery)}</b> on delivery (${T.fmtGp(m.payout)} after the fee).`
          : `Offer ${T.fmtGp(m.offer)} − ${esc(brokerShort())}'s 20% (${T.fmtGp(m.fee)}) = <b>${T.fmtGp(m.payout)}</b> paid out on delivery.`);
  return `<li class="trade ${ready ? 'due' : ''}" data-trade="${t.id}">
    <div class="case-top"><div><span class="badge ${buy ? 'rime' : 'avail'}">${buy ? 'Buying' : 'Selling'}</span> <b>${esc(t.item)}</b> <span class="muted small">(${esc(t.rarity)}, base ${T.fmtGp(t.base)}) for ${esc(pcName(t.pcId))}</span></div>
      ${ready ? `<span class="badge due-badge">${esc(brokerShort())} has news</span>` : ''}</div>
    <div class="case-status">${ready ? `${buy ? 'He found a seller' : 'He found a buyer'}: ${esc(t.band)} at ${t.pct}%.` : `Searching · ${buy ? 'seller' : 'buyer'} found ${esc(C.fmtShort(t.dueAt))} (${C.fmtSpan(Math.max(0, t.dueAt - now()))} from now). He'll be a ${esc(t.band.toLowerCase())} at ${t.pct}%.`}</div>
    <div class="small">${money}</div>
    <div class="case-btns">
      ${ready ? (buy ? `<button class="btn small primary" data-act="trade-done">They bought it</button><button class="btn small" data-act="trade-pass">They passed</button>`
                      : `<button class="btn small primary" data-act="trade-done">Paid out</button><button class="btn small" data-act="trade-pass">Called off</button>`) : ''}
      <button class="link-btn" data-act="trade-remove">Remove</button>
    </div>
  </li>`;
}
// "Paid 100 gp up front; his fee came to 113 gp, so 13 gp more is owed" (or refunded).
function feeSettleText(m, buy) {
  const diff = buy ? m.settle : -m.settle;
  const tail = diff > 0 ? `${T.fmtGp(diff)} more is owed` : diff < 0 ? `${brokerShort()} refunds ${T.fmtGp(-diff)}` : 'it comes out even';
  return `Paid ${T.fmtGp(m.deposit)} up front; the 20% fee came to ${T.fmtGp(m.fee)}, so ${tail}.`;
}
function calderCard() {
  const list = campaignTrades();
  const open = list.filter(t => t.state === 'searching').sort((a, b) => a.dueAt - b.dueAt);
  const closed = list.filter(t => t.state !== 'searching').sort((a, b) => (b.closedAt || b.askedAt) - (a.closedAt || a.askedAt));
  const word = { done: 'done', declined: 'passed or called off', failed: `${brokerShort()} couldn't find one` };
  return `<section class="card" id="sec-calder">
    <div class="card-head"><h2>${esc(broker())}</h2><span class="muted small">Magic item broker</span>
      <span class="push btn-pair"><button class="btn small" data-act="trade-new" data-kind="buy">Find an item</button><button class="btn small" data-act="trade-new" data-kind="sell">Sell an item</button></span></div>
    ${open.length ? `<ul class="case-list">${open.map(tradeLine).join('')}</ul>` : '<p class="muted">No open requests.</p>'}
    ${closed.length ? `<details class="done-list"><summary>Past requests (${closed.length})</summary><ul>${closed.map(t => `<li>${t.kind === 'buy' ? 'Buy' : 'Sell'}: ${esc(t.item)} for ${esc(pcName(t.pcId))} · ${esc(word[t.state] || t.state)}${t.state === 'done' ? ` · ${T.fmtGp(t.kind === 'buy' ? t.math.total : t.math.payout)}` : ''}${t.state === 'failed' && t.upfrontPaid ? ` · ${T.fmtGp(t.upfrontPaid)} fee was paid up front` : ''} <span class="muted small">· ${esc(C.fmtShort(t.closedAt || t.askedAt))}</span></li>`).join('')}</ul></details>` : ''}
  </section>`;
}

// ---------- cards to make
function cardsCard() {
  const list = campaignCards();
  const todo = list.filter(c => !c.done).sort((a, b) => a.addedAt - b.addedAt), made = list.filter(c => c.done);
  return `<section class="card" id="sec-cards">
    <div class="card-head"><h2>Cards to make</h2><span class="muted small">Magic items the party has that need a printed card.</span></div>
    <div class="card-add">
      <input id="cardItem" placeholder="Item name" autocomplete="off" aria-label="Item name">
      <select id="cardPc" aria-label="Who has it"><option value="party">The party</option>${activePcs().map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
      <button class="btn small" data-act="card-add">Add</button>
    </div>
    ${todo.length ? `<ul class="todo">${todo.map(c => `<li data-card="${c.id}"><label class="check"><input type="checkbox" data-act-change="card-done"> <span><b>${esc(c.item)}</b> <span class="muted small">· ${esc(pcName(c.pcId))}${c.note ? ` · ${esc(c.note)}` : ''} · ${esc(C.fmtShort(c.addedAt))}</span></span></label><button class="link-btn" data-act="card-remove">Remove</button></li>`).join('')}</ul>` : '<p class="muted">Nothing waiting for a card.</p>'}
    ${made.length ? `<details class="done-list"><summary>Made (${made.length})</summary><ul>${made.map(c => `<li data-card="${c.id}">${esc(c.item)} <span class="muted small">· ${esc(pcName(c.pcId))}</span> <button class="link-btn" data-act="card-undo">Not made yet</button></li>`).join('')}</ul></details>` : ''}
  </section>`;
}

function viewWorld() {
  const loc = hereLoc();
  const ep = Math.floor(now() / C.DAY);
  let recent = '';
  if (loc) {
    weatherFor(loc, ep);
    const rows = [];
    for (let e = ep; e > ep - 10; e--) { const r = wxIndex.get(wxId(loc.id, e)); if (r) rows.push(r); }
    recent = `<section class="card"><h2>Recent weather in ${esc(loc.name)}</h2>
      <div class="table-wrap"><table class="wx-table"><thead><tr><th>Day</th><th>Weather</th><th>Night</th><th>Day</th><th></th></tr></thead><tbody>
      ${rows.map(r => `<tr><td>${esc(C.fmtDate(r.epoch * C.DAY))}</td><td><span class="wx-inline">${W.iconSVG(W.weatherIcon(r), 20)} ${esc(W.describe(r))}</span></td><td>${W.fmtF(r.low)}</td><td>${W.fmtF(r.high)}</td><td class="muted small">${r.manual ? 'Set by you' : r.held ? 'Held over' : 'New roll'}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="muted small">Each morning there's a 50% chance yesterday's weather holds, so storms and cold snaps last a few days. Heavy rain or snow ends after 1–3 days.</p></section>`;
  }
  const groups = {};
  for (const l of liveLocations()) (groups[l.region || 'Other'] ||= []).push(l);
  const order = Object.keys(groups).sort((a, b) => a.localeCompare(b));
  const lib = order.map(g => `<details class="loc-group" ${groups[g].some(l => l.id === loc?.id) ? 'open' : ''}><summary>${esc(g)} <span class="muted">(${groups[g].length})</span></summary>
    <ul class="loc-list">${groups[g].sort((a, b) => a.name.localeCompare(b.name)).map(l => `<li data-loc="${l.id}" class="${l.id === loc?.id ? 'here' : ''}">
      <div class="loc-info"><b>${esc(l.name)}</b><span class="muted small">${esc(W.climateById(l.climate).name)}${l.hemisphere === 'south' ? ' · southern hemisphere' : ''}${+l.tempAdjust ? ` · ${l.tempAdjust > 0 ? '+' : ''}${l.tempAdjust}°F` : ''}${l.wind > 0 ? ' · windy' : l.wind < 0 ? ' · sheltered' : ''}${l.fog ? ' · often foggy' : ''}${l.overcast ? ' · always overcast' : ''}</span>
        ${activeOutbreaksAt(l.id).map(o => `<span class="badge spent">Outbreak: ${esc(disById(o.diseaseId)?.name || '?')}</span>`).join(' ')}
        ${l.override ? `<span class="badge ${l.override.active ? 'rime' : ''}">${esc(l.override.name || 'Override')}${l.override.active ? '' : ' (off)'}</span>` : ''}</div>
      <div class="loc-btns">${l.id === loc?.id ? '<span class="pill live">Party is here</span>' : '<button class="btn small" data-act="go-loc">Go here</button>'}<button class="btn small" data-act="edit-loc">Edit</button></div>
    </li>`).join('')}</ul></details>`).join('');
  return `<div class="view-head"><h1>World</h1></div>
    ${wxCard({ big: true })}
    ${recent}
    <section class="card">
      <div class="card-head"><h2>Locations</h2><span class="muted small">Each place has a climate. Temperatures and rain chances are estimates from real-world climates, not from a sourcebook.</span>
        <button class="btn small push" data-act="add-loc">Add a location</button></div>
      ${lib}
    </section>
    ${worldDiseases()}`;
}

function viewSession() {
  const list = campaignSessions();
  if (!list.length) {
    return `<section class="welcome card">
      <h1>Your first session</h1>
      <p>Each session starts filled in: the party's stats, the session number, today's date and the current in-game date. You only change what's different.</p>
      <p class="muted">The party comes from this campaign's characters in the Character Sheet app (or add them on the Party tab). Their Max HP, AC and Passive Perception fill in from their sheets.</p>
      <div class="welcome-row">
        <label class="field"><span>Session number</span><input id="firstNum" type="number" inputmode="numeric" min="1" value="1"></label>
        <button class="btn primary big" data-act="start-first">Start session</button>
      </div>
    </section>`;
  }
  let s = list.find(x => x.id === state.sessionId) || list[0];
  state.sessionId = s.id;
  const isLatest = s.id === list[0].id;
  const open = s.endAt == null;
  const rows = open ? activePcs().map(p => ({ pc: p, v: p })) : (s.party || []).map(sp => ({ pc: state.pcs.find(p => p.id === sp.pcId), v: sp }));
  const pages = inkFor(s);
  const idx = list.indexOf(s);

  return `<article class="session">
    <div class="session-head">
      <div class="session-title">
        <button class="icon-btn" data-act="sess-older" ${idx >= list.length - 1 ? 'disabled' : ''} aria-label="Previous session">‹</button>
        <h1>Session <input class="num-input" data-field="number" type="number" inputmode="numeric" value="${s.number}" aria-label="Session number"></h1>
        <button class="icon-btn" data-act="sess-newer" ${idx === 0 ? 'disabled' : ''} aria-label="Next session">›</button>
        ${open ? '<span class="pill live">In progress</span>' : '<span class="pill">Ended</span>'}
      </div>
      <div class="session-meta">
        <label class="meta-item"><span>Played</span><input type="date" data-field="realDate" value="${esc(s.realDate)}"></label>
        <div class="meta-item"><span>In game, started</span><b>${esc(C.fmtDateTime(s.startAt))}</b>
          ${open ? (now() > s.startAt ? `<em>Now ${esc(C.fmtDateTime(now()))} (${esc(C.fmtSpan(now() - s.startAt))} later)</em>` : '<em>No in-game time has passed yet</em>')
                 : `<em>Ended ${esc(C.fmtDateTime(s.endAt))} (${esc(C.fmtSpan(s.endAt - s.startAt))} later)</em>`}</div>
      </div>
    </div>

    ${open ? `<nav class="jump" aria-label="Jump to">${[['party', 'Party'], ['notes', 'Notes'], ['ink', 'Ink'], ...(diseasesOn() ? [['diseases', 'Diseases']] : []), ...(survivalOn() ? [['survival', 'Survival']] : []), ...(trainingOn() ? [['training', 'Training']] : []), ...(brokerOn() ? [['calder', brokerShort()]] : []), ['cards', 'Cards']].map(([id, l]) => `<a href="#sec-${id}" data-jump="${id}">${l}${id === 'diseases' && (dueCases().length || (campaign().obPrompts || []).length) ? ' <b class="ex">!</b>' : ''}${id === 'calder' && campaignTrades().some(t => t.state === 'searching' && t.dueAt <= now()) ? ' <b class="ex">!</b>' : ''}</a>`).join('')}</nav>` : ''}
    ${open ? wxCard() : (s.locationId && locById(s.locationId) ? `<p class="muted small sess-loc">Started in ${esc(locById(s.locationId).name)}${(s.visited || []).length ? `, then ${(s.visited || []).map(v => esc(locById(v.locationId)?.name || '?')).join(', ')}` : ''}.</p>` : '')}

    <section class="card" id="sec-party">
      <h2>Party</h2>
      <div class="table-wrap"><table class="party">
        <thead><tr><th>PC</th><th>Max HP</th><th>AC</th><th>Pass. Perc.</th><th>Pass. Ins.</th><th>Diseases</th><th>Deaths</th><th>Favor of Fate</th></tr></thead>
        <tbody>${rows.map(({ pc, v }) => `<tr data-pc="${pc?.id || ''}" class="${(open ? (s.absent || []).includes(pc?.id) : v.absent) ? 'absent-row' : ''}">
          <th scope="row"><span class="pc-name">${esc(v.name ?? pc?.name)}</span><span class="pc-sub">${esc(pc?.classes || '')}</span>
            ${open && pc ? `<span class="missed">${missedCount(pc.id) ? `Missed ${missedCount(pc.id)} session${missedCount(pc.id) > 1 ? 's' : ''}` : 'No sessions missed'}</span>` : ''}
            ${open && pc ? `<button class="here-btn ${(s.absent || []).includes(pc.id) ? 'away' : ''}" data-act="toggle-absent" aria-pressed="${(s.absent || []).includes(pc.id)}">${(s.absent || []).includes(pc.id) ? 'Absent' : 'Here'}</button>` : (v.absent ? '<span class="badge spent">Absent</span>' : '')}</th>
          ${['maxHp', 'ac', 'pp', 'pi'].map(k => `<td>${open && pc
            ? `<input class="cell-input" type="number" inputmode="numeric" data-stat="${k}" value="${v[k] ?? ''}" placeholder="—" aria-label="${({ maxHp: 'Max HP', ac: 'AC', pp: 'Passive Perception', pi: 'Passive Insight' })[k]} for ${esc(pc.name)}">`
            : `<span class="cell-val">${v[k] ?? '—'}</span>`}</td>`).join('')}
          <td class="dis-cell">${open && pc ? diseaseSummary(pc.id) : esc(v.diseases || '—')}</td>
          <td><span class="deaths">${open && pc ? pc.deaths.length : (v.deaths ?? 0)}</span>${open && pc ? `<button class="mini-btn" data-act="death" title="Log a death" aria-label="Log a death for ${esc(pc.name)}">+</button>` : ''}</td>
          <td>${open && pc ? favorBadge(pc) : (v.favorSpent ? '<span class="badge spent">Spent</span>' : '<span class="badge avail">Available</span>')}</td>
        </tr>`).join('') || `<tr><td colspan="8" class="muted">${open ? 'No active characters. Add them on the Party tab.' : `The party's stats weren't recorded for this session.${absentNames(s) ? ` Absent: ${esc(absentNames(s))}.` : ''}`}</td></tr>`}</tbody>
      </table></div>
      ${open ? '' : '<p class="muted small">Stats as they were when this session ended.</p>'}
    </section>
    ${open ? arcReminder() : ''}


    <section class="card notes-card" id="sec-notes">
      <div class="card-head"><h2>Notes</h2><span class="muted small">Write with the S Pen; it turns into text you can search.</span></div>
      <textarea class="ruled grow" data-field="notes" data-min="420" placeholder="What happened this session…">${esc(s.notes)}</textarea>
    </section>

    <section class="card">
      <div class="card-head" id="sec-ink"><h2>Ink pages</h2><span class="muted small">Freehand pages for sketches and quick scribbles.</span></div>
      <div class="ink-grid">
        ${pages.map((pg, i) => `<button class="ink-thumb" data-act="open-ink" data-id="${pg.id}" aria-label="Open ink page ${i + 1}"><canvas data-ink="${pg.id}"></canvas><span>Page ${i + 1}</span></button>`).join('')}
        <button class="ink-thumb add" data-act="new-ink"><span class="plus">+</span><span>New ink page</span></button>
      </div>
    </section>

    ${open ? (diseasesOn() ? diseaseCard() : '') + survivalCard() + (trainingOn() ? trainingCard() : '') + (brokerOn() ? calderCard() : '') + cardsCard() : ''}
    <section class="card">
      <div class="card-head"><h2>Shopping notes</h2><span class="muted small">Anything else to remember from this session's shopping.</span></div>
      <textarea class="ruled grow" data-field="shopping" data-min="110" placeholder="Bought, sold, haggled over…">${esc(s.shopping)}</textarea>
    </section>

    <div class="session-actions">
      ${open && isLatest ? `<button class="btn" data-act="end-session">End session</button>` : ''}
      ${isLatest ? `<button class="btn primary" data-act="next-session">${open ? 'End and start' : 'Start'} session ${s.number + 1}</button>` : ''}
      ${!open && isLatest ? `<button class="btn" data-act="reopen-session">Reopen</button>` : ''}
      <span class="spacer"></span>
      <button class="btn danger-text" data-act="delete-session">Delete session</button>
    </div>
  </article>`;
}

function viewParty() {
  const pcs = livePcs();
  // which characters are tied to a Character Sheet character (by permanent id), and whether its sheet is reachable live
  const { core } = suiteNow();
  const sheets = new Map((core?.cachedParty?.() || []).map(c => [c.id, c]));
  const linkTag = p => {
    if (!p.charId) return '<span class="badge">Not linked to a character sheet</span>';
    const ch = sheets.get(p.charId);
    if (!ch) return '<span class="badge">Linked, sheet not found yet</span>';
    return `<span class="badge on-sheet">Linked to ${esc(ch.name || 'their sheet')}'s sheet${ch.liveKey ? ' · live' : ''}</span>`;
  };
  // Table Rules: players level up only when you allow it (one level each time)
  const lockOn = core?.tableSettings?.().levelLock === 'on';
  const card = p => {
    const deaths = p.deaths.slice().sort((a, b) => a.at - b.at);
    return `<article class="card pc-card ${p.active === false ? 'retired' : ''}" data-pc="${p.id}">
      <div class="pc-top">
        <div><h2>${esc(p.name)}</h2><p class="muted">${esc([p.ancestry, p.classes].filter(Boolean).join(' · ') || 'No details yet')}${p.player ? ` · played by ${esc(p.player)}` : ''}</p>${linkTag(p)}</div>
        <div class="pc-btns">
          ${lockOn ? `<button class="btn small ${p.levelOk ? '' : 'primary'}" data-act="allow-level" title="Their sheet's Level up unlocks for one level">${p.levelOk ? '✓ Level up allowed · again' : 'Allow level up'}</button>` : ''}
          <button class="btn small" data-act="edit-pc">Edit</button>
          <button class="btn small" data-act="toggle-active">${p.active === false ? 'Bring back' : 'Retire'}</button>
        </div>
      </div>
      <div class="stat-row">
        ${[['maxHp', 'Max HP'], ['ac', 'AC'], ['pp', 'Pass. Perc.'], ['pi', 'Pass. Ins.']].map(([k, l]) => `<label class="stat"><span>${l}</span><input class="cell-input" type="number" inputmode="numeric" data-stat="${k}" value="${p[k] ?? ''}" placeholder="—"></label>`).join('')}
        <div class="stat"><span>Deaths</span><b class="deaths big">${p.deaths.length}</b></div>
        <div class="stat"><span>Sessions missed</span><b class="deaths big">${missedCount(p.id)}</b></div>
        <div class="stat"><span>Favor of Fate</span>${favorBadge(p)}</div>
      </div>
      <div class="pc-cols">
        <div>
          <h3>Deaths</h3>
          ${deaths.length ? `<ol class="death-list">${deaths.map(d => `<li><b>${esc(C.fmtShort(d.at))}</b> ${esc(d.note || 'No details')}${d.favor ? ' <span class="badge spent">Revived by Favor of Fate</span>' : ''} <button class="link-btn" data-act="del-death" data-id="${d.id}" aria-label="Remove this death">Remove</button></li>`).join('')}</ol>` : '<p class="muted small">None yet.</p>'}
          <button class="btn small" data-act="death">Log a death</button>
        </div>
        ${(p.learned || []).length ? `<div><h3>Training finished</h3><ul class="death-list">${p.learned.map(l => { const tr = l.trainId && state.training.find(x => x.id === l.trainId); return `<li><b>${esc(C.fmtShort(l.at))}</b> ${esc(l.text)}${tr?.showcase?.move ? ` <span class="badge">“${esc(tr.showcase.move)}”</span>` : ''}</li>`; }).join('')}</ul></div>` : ''}
        ${(p.contacts || []).length ? `<div><h3>Contacts</h3><ul class="death-list">${p.contacts.map(k => `<li><b>${esc(k.name)}</b>${k.place ? ` in ${esc(k.place)}` : ''} <span class="muted small">· trained them in ${esc(k.what)}${k.quirk ? ` · ${esc(k.quirk)}` : ''}</span>${k.favor ? ' <span class="badge">Owes a favor</span>' : ''}</li>`).join('')}</ul>
          <p class="muted small">Once per visit to their town: advice, a rumor or a small favor.</p></div>` : ''}
        <div>
          <h3>Favor of Fate</h3>
          ${p.favor?.spent
            ? `<p class="small">Spent on ${p.favor.at != null ? esc(C.fmtShort(p.favor.at)) : 'an unrecorded date'}${p.favor.note ? `: ${esc(p.favor.note)}` : ''}.</p><button class="btn small" data-act="favor-restore">Give the coin back</button>`
            : `<p class="small">Their coin is unspent: one revival, once.</p><button class="btn small" data-act="favor-spend">Mark as spent</button>`}
        </div>
      </div>
    </article>`;
  };
  const active = pcs.filter(p => p.active !== false), retired = pcs.filter(p => p.active === false);
  return `<div class="view-head"><h1>Party</h1>${lockOn && active.length ? '<button class="btn" data-act="allow-level-all">Allow level up: everyone</button>' : ''}<button class="btn primary" data-act="add-pc">Add a character</button></div>
    <p class="muted shared-note">The party comes from this campaign's characters in the Character Sheet app, and every app uses the same characters. What you track here (deaths, Favor of Fate, diseases, survival) shows on their sheets right away.</p>
    ${PF.html()}
    ${active.map(card).join('') || '<p class="muted">No active characters.</p>'}
    ${retired.length ? `<details class="retired-list"><summary>Retired or departed (${retired.length})</summary>${retired.map(card).join('')}</details>` : ''}`;
}

// The party's treasury and stash, and the stronghold's turns (partyfund.js)
PF.init({ core: () => suiteNow().core, esc, toast, render: () => { if (state.view === 'party') render(); }, now, C, campaign, saveCampaign: c => save('campaigns', c), loot: () => state.loot.filter(l => l.campaignId === state.campaignId), saveLoot: l => save('loot', l), uid, confirmBox });
$('#view').addEventListener('click', e => { PF.onClick(e); });
$('#view').addEventListener('change', e => { PF.onChange(e); });

function viewCalendar() {
  const cur = C.fromMinutes(now());
  if (!state.calMonth) state.calMonth = { year: cur.year, month: cur.month };
  const { year, month } = state.calMonth;
  const m = C.CAL.months[month];
  const first = C.epochOf(year, month, 1);
  const lead = C.weekdayOf(first);
  const sessByEpoch = {};
  for (const s of campaignSessions()) (sessByEpoch[Math.floor(s.startAt / C.DAY)] ||= []).push(s);
  // Weather already recorded for this campaign: prefer where the party is now, otherwise any place that day.
  const wxByEpoch = {};
  const hereId = campaign().locationId;
  if (hereLoc()) weatherFor(hereLoc(), cur.epoch);
  for (const w of state.weather) if (w.campaignId === state.campaignId && (!wxByEpoch[w.epoch] || w.locationId === hereId)) wxByEpoch[w.epoch] = w;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<div class="cal-cell empty" aria-hidden="true"></div>');
  for (let d = 1; d <= m.length; d++) {
    const ep = first + d - 1;
    const isToday = ep === cur.epoch;
    const moons = C.CAL.moons.map(mo => {
      const ph = C.moonPhase(mo, ep).name, prev = C.moonPhase(mo, ep - 1).name;
      return (ph === 'Full' || ph === 'New') && ph !== prev ? `<span class="cal-moon" title="${esc(mo.name)} ${ph}">${moonSVG(mo, ep, 14)}</span>` : '';
    }).join('');
    const evs = C.eventsOn(month, d, year);
    const ss = sessByEpoch[ep] || [];
    const sel = state.calDay === d;
    cells.push(`<button class="cal-cell${isToday ? ' today' : ''}${sel ? ' sel' : ''}" data-act="cal-day" data-day="${d}" aria-label="${d} ${esc(m.name)}${isToday ? ', current in-game day' : ''}">
      <span class="cal-num">${d}${isToday ? '<span class="cal-now">Now</span>' : ''}</span><span class="cal-moons">${moons}</span>
      ${evs.map(e => `<span class="cal-ev ${e.kind}">${esc(e.name)}</span>`).join('')}
      ${ss.map(s => `<span class="cal-sess">Session ${s.number}</span>`).join('')}
      ${wxByEpoch[ep] && ep <= cur.epoch ? `<span class="cal-wx" title="${esc(W.describe(wxByEpoch[ep]))}">${W.iconSVG(W.weatherIcon(wxByEpoch[ep]), 16)}${W.fmtF(wxByEpoch[ep].high)}</span>` : ''}
    </button>`);
  }
  let detail = '';
  if (state.calDay) {
    const d = state.calDay, ep = first + d - 1;
    const t = ep * C.DAY + cur.hour * 60 + cur.minute;
    const evs = C.eventsOn(month, d, year);
    const ss = sessByEpoch[ep] || [];
    detail = `<section class="card day-detail">
      <h2>${esc(C.fmtDate(t))}</h2>
      <p class="muted">${C.seasonOf(month, d)}</p>
      <ul class="moon-list">${C.CAL.moons.map(mo => { const ph = C.moonPhase(mo, ep); return `<li>${moonSVG(mo, ep, 22)} <b>${esc(mo.name)}</b> ${ph.name} <span class="muted">(day ${ph.day} of ${mo.cycle})</span></li>`; }).join('')}</ul>
      ${wxByEpoch[ep] && ep <= cur.epoch ? `<p class="wx-inline">${W.iconSVG(W.weatherIcon(wxByEpoch[ep]), 22)} ${esc(locById(wxByEpoch[ep].locationId)?.name || '')}: ${esc(W.describe(wxByEpoch[ep]))}, ${W.fmtF(wxByEpoch[ep].low)} to ${W.fmtF(wxByEpoch[ep].high)}</p>` : ''}
      ${evs.map(e => `<div class="ev-detail"><b>${esc(e.label)}</b>${e.who ? ` <span class="muted small">· ${esc(e.who)}</span>` : ''}${e.description ? `<div class="small">${txt(e.description)}</div>` : ''}${e.kind !== 'astro' ? `<button type="button" class="link-btn small" data-hol="${esc(e.name)}">Read about it</button>` : ''}</div>`).join('')}
      ${ss.map(s => `<button class="link-btn" data-act="goto-session" data-id="${s.id}">Session ${s.number} started this day</button>`).join(' ')}
      ${ep !== cur.epoch ? `<div class="row left"><button class="btn" data-act="cal-set" data-epoch="${ep}">Make this the current in-game day</button></div>` : '<p class="small"><b>This is the current in-game day.</b></p>'}
    </section>`;
  }
  return `<div class="view-head cal-head">
      <button class="icon-btn" data-act="cal-prev" aria-label="Previous month">‹</button>
      <h1>${esc(m.name)} <span class="muted">${year} ${C.CAL.era}</span></h1>
      <button class="icon-btn" data-act="cal-next" aria-label="Next month">›</button>
      <span class="spacer"></span>
      <button class="btn" data-act="cal-today">Current day</button>
    </div>
    <div class="cal-grid" role="grid">
      ${C.CAL.weekdays.map(w => `<div class="cal-wd" role="columnheader">${esc(w)}</div>`).join('')}
      ${cells.join('')}
    </div>
    <p class="muted small cal-legend">Moon icons mark the day each moon turns full or new. Weekdays run straight through the year, so each month starts on a different day.</p>
    ${detail}`;
}

function snippet(text, q) {
  const f = fold(text), i = f.indexOf(q);
  if (i < 0) return null;
  const start = Math.max(0, i - 60), end = Math.min(text.length, i + q.length + 80);
  return (start > 0 ? '…' : '') + esc(text.slice(start, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length, end)) + (end < text.length ? '…' : '');
}

const missedCount = pcId => campaignSessions().filter(x => (x.absent || []).includes(pcId)).length;
const absentNames = s => (s.absent || []).map(id => state.pcs.find(p => p.id === id)?.name).filter(Boolean).join(', ');
function viewHistory() {
  const q = fold(state.query.trim());
  const list = campaignSessions();
  let body;
  if (q) {
    const hits = [];
    for (const s of list) {
      const parts = [['Notes', s.notes], ['Shopping', s.shopping]].map(([l, t]) => [l, snippet(t || '', q)]).filter(x => x[1]);
      if (parts.length) hits.push(`<button class="hist-item" data-act="goto-session" data-id="${s.id}">
        <span class="hist-title">Session ${s.number}<span class="muted"> · ${esc(fmtReal(s.realDate))} · ${esc(C.fmtShort(s.startAt))}</span></span>
        ${parts.map(([l, sn]) => `<span class="hist-snip"><b>${l}:</b> ${sn}</span>`).join('')}</button>`);
    }
    for (const p of livePcs()) for (const d of p.deaths) {
      const sn = snippet(d.note || '', q);
      const nameHit = fold(p.name).includes(q);
      if (sn || nameHit) hits.push(`<div class="hist-item static"><span class="hist-title">${esc(p.name)} died<span class="muted"> · ${esc(C.fmtShort(d.at))}</span></span><span class="hist-snip">${sn || esc(d.note || 'No details')}</span></div>`);
    }
    body = hits.join('') || `<p class="muted">Nothing found for “${esc(state.query)}”.</p>`;
  } else {
    body = list.map(s => `<button class="hist-item" data-act="goto-session" data-id="${s.id}">
      <span class="hist-title">Session ${s.number}<span class="muted"> · ${esc(fmtReal(s.realDate))}</span></span>
      <span class="hist-sub">${esc(C.fmtShort(s.startAt))}${s.endAt != null ? ` → ${esc(C.fmtShort(s.endAt))}` : ' · in progress'}${inkFor(s).length ? ` · ${inkFor(s).length} ink page${inkFor(s).length > 1 ? 's' : ''}` : ''}</span>
      ${absentNames(s) ? `<span class="hist-sub">Absent: ${esc(absentNames(s))}</span>` : ''}
      <span class="hist-snip">${esc((s.notes || '').slice(0, 180)) || '<i class="muted">No notes</i>'}</span></button>`).join('') || '<p class="muted">No sessions yet.</p>';
  }
  return `<div class="view-head"><h1>History</h1><button class="btn primary" data-act="past-new">Add a past session</button></div>
    <label class="search"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
      <input id="searchInput" type="search" placeholder="Search notes, shopping and deaths" value="${esc(state.query)}" autocomplete="off" aria-label="Search"></label>
    <div class="hist-list">${body}</div>`;
}

// ---------- actions
async function startSession(number) {
  const s = { id: uid(), campaignId: state.campaignId, number, realDate: todayISO(), startAt: now(), endAt: null, locationId: campaign().locationId || null, visited: [],
    party: snapshotParty(), notes: '', shopping: '', inkIds: [], createdAt: Date.now() };
  await save('sessions', s);
  state.sessionId = s.id;
}
function snapshotParty(absent = openSessionNow()?.absent || []) {
  return activePcs().map(p => ({ pcId: p.id, name: p.name, maxHp: p.maxHp, ac: p.ac, pp: p.pp, pi: p.pi, deaths: p.deaths.length, favorSpent: !!p.favor?.spent, absent: absent.includes(p.id),
    diseases: openCases(p.id).map(c => `${disById(c.diseaseId)?.name || '?'}${c.state === 'incubating' ? ' (incubating)' : ` (stage ${c.stage})`}`).join(', ') || '—' }));
}
async function endSession(s) { s.party = snapshotParty(s.absent || []); s.endAt = now(); await save('sessions', s); }

function curSession() { return state.sessions.find(s => s.id === state.sessionId); }

let deathPc = null;
function openDeath(pc) {
  deathPc = pc;
  const f = $('#deathForm');
  f.reset();
  $('#deathTitle').textContent = `Log a death: ${pc.name}`;
  $('#deathPicker').innerHTML = pickerHTML('dp', now());
  $('#deathFavorRow').hidden = !!pc.favor?.spent;
  $('#deathDlg').returnValue = '';
  $('#deathDlg').showModal();
}
$('#deathDlg').addEventListener('close', async () => {
  if ($('#deathDlg').returnValue !== 'save' || !deathPc) return;
  const f = $('#deathForm');
  const d = { id: uid(), at: readPicker('dp'), note: f.note.value.trim(), favor: !deathPc.favor?.spent && f.favor.checked };
  deathPc.deaths.push(d);
  if (d.favor) deathPc.favor = { spent: true, at: d.at, deathId: d.id, note: d.note ? `undid "${d.note}"` : 'undid a death' };
  await save('pcs', deathPc);
  toast(d.favor ? `${deathPc.name} died, and the Favor of Fate brought them back.` : `Death logged for ${deathPc.name}.`);
  render();
});

let editPc = null;
function openPc(pc) {
  editPc = pc;
  const f = $('#pcForm');
  f.reset();
  $('#pcTitle').textContent = pc ? `Edit ${pc.name}` : 'Add a character';
  for (const k of ['name', 'ancestry', 'classes', 'player', 'maxHp', 'ac', 'pp', 'pi', 'immunity']) f[k].value = pc?.[k] ?? '';
  $('#pcDlg').returnValue = '';
  $('#pcDlg').showModal();
}
$('#pcDlg').addEventListener('close', async () => {
  if ($('#pcDlg').returnValue !== 'save') return;
  const f = $('#pcForm');
  const pc = editPc || newPc({});
  for (const k of ['name', 'ancestry', 'classes', 'player']) pc[k] = f[k].value.trim();
  for (const k of ['maxHp', 'ac', 'pp', 'pi', 'immunity']) pc[k] = f[k].value === '' ? null : +f[k].value;
  if (!pc.name) return;
  await save('pcs', pc);
  render();
});

function confirmBox(title, body, yes) {
  return new Promise(res => {
    $('#confirmTitle').textContent = title; $('#confirmBody').textContent = body; $('#confirmYes').textContent = yes;
    const dlg = $('#confirmDlg');
    dlg.returnValue = '';
    dlg.addEventListener('close', () => res(dlg.returnValue === 'yes'), { once: true });
    dlg.showModal();
  });
}

// Ask for a short bit of text (null if cancelled)
function promptBox(title, value, note = '') {
  return new Promise(res => {
    const d = document.createElement('dialog'); d.className = 'dlg-wrap';
    d.innerHTML = `<form method="dialog" class="dlg"><h2>${esc(title)}</h2>${note ? `<p class="muted small">${esc(note)}</p>` : ''}<input name="v" value="${esc(value || '')}" autocomplete="off" style="width:100%"><div class="row"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div></form>`;
    document.body.append(d);
    d.addEventListener('close', () => { res(d.returnValue === 'ok' ? d.querySelector('[name=v]').value : null); d.remove(); }, { once: true });
    d.showModal(); d.querySelector('[name=v]').select();
  });
}

let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3200); }

async function setTime(t, opts = {}) {
  const c = campaign(), old = c.current; c.current = Math.max(0, t);
  await applyClock(old, c.current, opts);
  await save('campaigns', c);
  renderHeader(); $('#timeNow').innerHTML = timeNowHTML();
  if ($('#inkView').hidden) render();
}
function timeNowHTML() {
  const t = now(), d = C.fromMinutes(t);
  return `<div class="tn-date">${esc(C.fmtDate(t))}</div><div class="tn-time">${esc(C.fmtTime(t))} · ${C.seasonOf(d.month, d.day)}</div>
    <div class="tn-moons">${C.CAL.moons.map(m => `<span>${moonSVG(m, d.epoch, 22)} ${esc(m.name)}: ${C.moonPhase(m, d.epoch).name}</span>`).join('')}</div>
    ${C.eventsOn(d.month, d.day, d.year).map(e => e.kind === 'astro' ? `<div class="tn-ev">${esc(e.label)}</div>` : `<button type="button" class="tn-ev link-btn" data-hol="${esc(e.name)}">${esc(e.label)}</button>`).join('')}
    ${hereLoc() ? (() => { const dl = W.daylight(hereLoc(), d.epoch); return `<div class="tn-sun">In ${esc(hereLoc().name)}: ${dl.twilight ? 'perpetual twilight' : `sunrise ${W.fmtClock(dl.rise)}, sunset ${W.fmtClock(dl.set)}`}</div>`; })() : ''}`;
}

// ---------- locations
async function moveTo(locId) {
  const c = campaign();
  if (c.locationId === locId) return;
  const obs = activeOutbreaksAt(locId);
  if (obs.length) {
    const lines = obs.map(o => `${disById(o.diseaseId)?.name || 'A disease'} is going around${o.severity ? ` (${O.SEVERITY[o.severity].label.toLowerCase()})` : ''}, since ${C.fmtShort(o.startAt)}.`).join(' ');
    if (!(await confirmBox(`Outbreak in ${locById(locId).name}`, `${lines} While the party stays there, the app will ask for exposure rolls each day.`, 'Go there anyway'))) return;
  }
  c.locationId = locId; await save('campaigns', c);
  const s = latestSession();
  if (s && s.endAt == null) { s.visited = [...(s.visited || []), { locationId: locId, at: now() }]; await save('sessions', s); }
  const loc = locById(locId), w = weatherFor(loc, Math.floor(now() / C.DAY));
  toast(`The party is in ${loc.name}. ${W.describe(w)}, ${W.fmtF(w.low)} to ${W.fmtF(w.high)}.`);
}

function openLocPicker() {
  const dlg = $('#locPickDlg');
  const draw = q => {
    const f = fold(q.trim());
    const list = liveLocations().filter(l => !f || fold(l.name + ' ' + l.region + ' ' + (l.notes || '')).includes(f));
    const groups = {};
    for (const l of list) (groups[l.region || 'Other'] ||= []).push(l);
    $('#locPickList').innerHTML = Object.keys(groups).sort().map(g => `<div class="pick-group"><h3>${esc(g)}</h3>${groups[g].sort((a, b) => a.name.localeCompare(b.name)).map(l =>
      `<button type="button" class="pick-item ${l.id === campaign().locationId ? 'here' : ''}" data-pick="${l.id}"><b>${esc(l.name)}</b><span class="muted small">${esc(W.climateById(l.climate).name)}${l.override?.active ? ` · ${esc(l.override.name)}` : ''}</span>${activeOutbreaksAt(l.id).map(o => `<span class="badge spent">${esc(disById(o.diseaseId)?.name || 'Outbreak')}</span>`).join(' ')}</button>`).join('')}</div>`).join('') || '<p class="muted">No locations match. You can add one on the World tab.</p>';
  };
  $('#locSearch').value = '';
  $('#locSearch').oninput = e => draw(e.target.value);
  draw('');
  dlg.returnValue = '';
  dlg.showModal();
}
$('#locPickList').addEventListener('click', async e => {
  const b = e.target.closest('[data-pick]'); if (!b) return;
  $('#locPickDlg').close();
  await moveTo(b.dataset.pick); render();
});

let editLoc = null;
function openLocEditor(loc) {
  editLoc = loc;
  const f = $('#locForm');
  f.reset();
  $('#locTitle').textContent = loc ? `Edit ${loc.name}` : 'Add a location';
  $('#locClimate').innerHTML = W.CLIMATES.map(c => `<option value="${c.id}">${esc(c.name)}: ${esc(c.feel)}</option>`).join('');
  $('#ovClimate').innerHTML = W.CLIMATES.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('#regionList').innerHTML = [...new Set(liveLocations().map(l => l.region))].sort().map(r => `<option value="${esc(r)}">`).join('');
  const L = loc || { name: '', region: '', climate: 'tempinland', hemisphere: 'north', tempAdjust: 0, wind: 0, fog: false, overcast: false, notes: '', override: null };
  f.name.value = L.name; f.region.value = L.region; f.climate.value = L.climate; f.hemisphere.value = L.hemisphere || 'north';
  f.pop.value = loc ? O.popOf(loc) : 'town';
  f.tempAdjust.value = L.tempAdjust || 0; f.wind.value = String(L.wind || 0); f.fog.checked = !!L.fog; f.overcast.checked = !!L.overcast; f.notes.value = L.notes || '';
  const o = L.override;
  f.hasOverride.checked = !!o;
  f.ovName.value = o?.name || ''; f.ovActive.checked = o ? !!o.active : true; f.ovClimate.value = o?.climate || L.climate;
  f.ovLock.checked = o ? !!o.lockWinter : true; f.ovWet.value = o?.wet ?? ''; f.ovDaylight.value = o?.daylight ?? ''; f.ovTwilight.checked = !!o?.twilight;
  $('#ovFields').hidden = !o;
  $('#locDelete').hidden = !loc;
  $('#locDlg').returnValue = '';
  $('#locDlg').showModal();
}
$('#locForm').hasOverride.addEventListener('change', e => { $('#ovFields').hidden = !e.target.checked; });
$('#locDelete').addEventListener('click', async () => {
  if (!editLoc) return;
  if (editLoc.id === campaign().locationId) { toast("The party is here. Move them somewhere else before deleting it."); return; }
  $('#locDlg').close();
  if (!(await confirmBox(`Delete ${editLoc.name}?`, 'It disappears from your location list. Weather already recorded there stays in your history.', 'Delete'))) return;
  editLoc.deleted = true; await save('locations', editLoc); render();
});
$('#locDlg').addEventListener('close', async () => {
  if ($('#locDlg').returnValue !== 'save') return;
  const f = $('#locForm');
  const loc = editLoc || { id: 'loc-' + uid(), createdAt: Date.now() };
  loc.name = f.name.value.trim() || loc.name || 'Unnamed place';
  loc.region = f.region.value.trim() || 'My locations';
  loc.climate = f.climate.value; loc.hemisphere = f.hemisphere.value; loc.pop = f.pop.value;
  loc.tempAdjust = +f.tempAdjust.value || 0; loc.wind = +f.wind.value || 0;
  loc.fog = f.fog.checked; loc.overcast = f.overcast.checked; loc.notes = f.notes.value.trim();
  loc.override = f.hasOverride.checked ? {
    name: f.ovName.value.trim() || 'Magical weather', active: f.ovActive.checked, climate: f.ovClimate.value, lockWinter: f.ovLock.checked,
    wet: f.ovWet.value === '' ? null : Math.max(0, Math.min(100, +f.ovWet.value)), daylight: f.ovDaylight.value === '' ? null : Math.max(0, Math.min(24, +f.ovDaylight.value)), twilight: f.ovTwilight.checked,
  } : null;
  await save('locations', loc);
  toast(`${loc.name} saved. New settings apply from the next day that gets rolled.`);
  render();
});

function openWxSet() {
  const loc = hereLoc(), ep = Math.floor(now() / C.DAY), w = weatherFor(loc, ep), f = $('#wxForm');
  f.low.value = w.low; f.high.value = w.high; f.precip.value = String(w.precip); f.wind.value = String(w.wind);
  f.sky.value = w.sky || 'overcast'; f.fog.checked = !!w.fog;
  $('#wxDlg').returnValue = '';
  $('#wxDlg').showModal();
}
$('#wxDlg').addEventListener('close', async () => {
  if ($('#wxDlg').returnValue !== 'save') return;
  const f = $('#wxForm'), loc = hereLoc(), ep = Math.floor(now() / C.DAY), cur = weatherFor(loc, ep);
  const low = +f.low.value, high = Math.max(+f.high.value, low), precip = +f.precip.value;
  const n = W.normals(loc, ep);
  const rec = { ...cur, low, high, precip, wind: +f.wind.value, sky: precip ? 'overcast' : f.sky.value, fog: !precip && f.fog.checked, manual: true, held: false,
    offset: Math.round(((low - n.low) + (high - n.high)) / 2), heavyDays: precip === 2 ? 1 : 0, heavyMax: precip === 2 ? 2 : 0 };
  const mid = (low + high) / 2;
  rec.precipType = precip ? (high <= 32 ? 'snow' : mid <= 34 ? 'sleet' : 'rain') : null;
  dropLaterWeather(loc.id, ep);
  await save('weather', rec); wxIndex.set(rec.id, rec);
  toast("Today's weather set. Tomorrow may carry it on."); render();
});

// ---------- disease dialogs
const caseOf = el => state.cases.find(c => c.id === el.closest('[data-case]').dataset.case);
function diseaseOptions(sel) {
  const groups = {};
  for (const d of liveDiseases()) (groups[d.source || 'Other'] ||= []).push(d);
  return Object.keys(groups).sort().map(g => `<optgroup label="${esc(g)}">${groups[g].map(d => `<option value="${d.id}" ${d.id === sel ? 'selected' : ''}>${esc(d.name)} (${esc(d.rarity)}, DC ${d.dc}, ${H.fmtIncubation(d.incubation)})</option>`).join('')}</optgroup>`).join('');
}
function openExposure() {
  const f = $('#expForm'); f.reset();
  $('#expPcs').innerHTML = presentPcs().map(p => `<label class="check"><input type="checkbox" value="${p.id}"> <span>${esc(p.name)}</span></label>`).join('');
  $('#expDisease').innerHTML = diseaseOptions();
  const loc = hereLoc();
  const ob = loc ? activeOutbreaksAt(loc.id)[0] : null;
  if (ob) $('#expDisease').value = ob.diseaseId;
  $('#expNote').textContent = `Exposure time: ${C.fmtDateTime(now())}.`;
  $('#expDlg').returnValue = ''; $('#expDlg').showModal();
}
$('#expDlg').addEventListener('close', async () => {
  if ($('#expDlg').returnValue !== 'save') return;
  const f = $('#expForm'), d = disById(f.disease.value);
  const ids = [...$('#expPcs').querySelectorAll('input:checked')].map(i => i.value);
  if (!ids.length || !d) { toast('Pick at least one character and a disease.'); return; }
  const { immune, logged } = await createExposures(ids, d, f.route.value.split(':')[0], f.disadv.checked);
  toast([logged.length ? `${logged.join(', ')} exposed to ${d.name}. Infection check on ${C.fmtShort(now() + H.incubationMins(d))}.` : '', immune.length ? `${immune.join(', ')} ${immune.length > 1 ? 'are' : 'is'} immune.` : ''].filter(Boolean).join(' '));
  render();
});

async function createExposures(ids, d, route, disadvantage) {
  const immune = [], logged = [];
  for (const id of ids) {
    const p = state.pcs.find(x => x.id === id);
    if (H.immunityDC(+p.immunity || 0) >= d.dc) { immune.push(p.name); continue; }
    const cs = { id: uid(), campaignId: state.campaignId, pcId: id, diseaseId: d.id, contactAt: now(), route, disadvantage,
      state: 'incubating', stage: 0, dueAt: now() + H.incubationMins(d), bedRest: false, log: [{ at: now(), kind: 'exposed' }], createdAt: Date.now() };
    await save('cases', cs); logged.push(p.name);
  }
  return { immune, logged };
}

let checkCase = null;
function openCheck(cs) {
  checkCase = cs;
  const d = disById(cs.diseaseId), p = state.pcs.find(x => x.id === cs.pcId);
  const infection = cs.state === 'incubating';
  $('#checkTitle').textContent = `${infection ? 'Infection' : 'Escalation'} check: ${p?.name}`;
  const adv = infection ? (cs.disadvantage ? 'with <b>disadvantage</b> (open wounds or repeated exposure)' : '') : (cs.bedRest ? 'with <b>advantage</b> (bed rest or first aid)' : '');
  $('#checkBody').innerHTML = `<p>${esc(d.name)}: <b>DC ${d.dc} Constitution saving throw</b> ${adv}.</p>
    <p class="muted small">${infection ? 'Success: not infected. Failure: infected, and the first symptoms (stage 1) begin.' : `Success: the symptoms have peaked; it improves a stage and starts getting better. Failure: it gets worse, to stage ${Math.min(4, cs.stage + 1)}.`}</p>`;
  $('#checkDlg').returnValue = ''; $('#checkDlg').showModal();
}
$('#checkDlg').addEventListener('close', async () => {
  const r = $('#checkDlg').returnValue, cs = checkCase;
  if (!cs || (r !== 'success' && r !== 'failure')) return;
  const d = disById(cs.diseaseId), inc = H.incubationMins(d), p = state.pcs.find(x => x.id === cs.pcId);
  let msg;
  if (cs.state === 'incubating') {
    cs.log.push({ at: now(), kind: 'infection', result: r });
    if (r === 'success') { cs.state = 'resisted'; msg = `${p.name} fought it off: not infected.`; }
    else { cs.state = 'sick'; cs.stage = 1; cs.dueAt += inc; msg = `${p.name} has ${d.name}: stage 1.`; }
  } else {
    cs.log.push({ at: now(), kind: 'escalation', result: r, adv: cs.bedRest });
    cs.bedRest = false;
    if (r === 'success') {
      cs.stage -= 1; cs.dueAt += inc;
      if (cs.stage <= 0) { cs.state = 'cured'; cs.curedAt = now(); msg = `${p.name} has recovered from ${d.name}. ${d.cured}`; }
      else { cs.state = 'declining'; msg = `${p.name}'s ${d.name} is getting better: stage ${cs.stage}.`; }
    } else { cs.stage = Math.min(4, cs.stage + 1); cs.dueAt += inc; msg = `${p.name}'s ${d.name} gets worse: stage ${cs.stage}.`; }
  }
  if (cs.state === 'cured') { p.healthNotes = [...(p.healthNotes || []), { at: now(), text: `Recovered from ${d.name}: ${d.cured}` }]; await save('pcs', p); }
  await save('cases', cs); toast(msg); render();
});

let magicCase = null;
function openMagic(cs) { magicCase = cs; $('#magicForm').reset(); $('#magicDlg').returnValue = ''; $('#magicDlg').showModal(); }
$('#magicDlg').addEventListener('close', async () => {
  if ($('#magicDlg').returnValue !== 'save' || !magicCase) return;
  const cs = magicCase, d = disById(cs.diseaseId), max = H.magicMaxDC(+$('#magicForm').level.value);
  if (d.dc > max) { toast(`Not strong enough: ${d.name} is DC ${d.dc}, and that magic only works up to DC ${max}.`); return; }
  cs.state = 'declining'; cs.log.push({ at: now(), kind: 'magic' });
  await save('cases', cs); toast(`The magic works: ${d.name} is now getting better, a stage at a time.`); render();
});

function openOutbreak() {
  $('#obForm').reset();
  $('#obLoc').innerHTML = liveLocations().sort((a, b) => a.name.localeCompare(b.name)).map(l => `<option value="${l.id}" ${l.id === campaign().locationId ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  $('#obDisease').innerHTML = diseaseOptions();
  $('#obDlg').returnValue = ''; $('#obDlg').showModal();
}
$('#obDlg').addEventListener('close', async () => {
  if ($('#obDlg').returnValue !== 'save') return;
  const f = $('#obForm');
  await save('outbreaks', { id: uid(), campaignId: state.campaignId, locationId: f.loc.value, diseaseId: f.disease.value, startAt: now(), endedAt: null, note: f.note.value.trim(), createdAt: Date.now() });
  render();
});

let editDis = null;
// ---------- what each disease stage does on the character sheet (read by the suite core, or the DM's own words)
let FX = null;
import('/core/effects.js').then(m => { FX = m; if (state.campaignId && campaign()) render(); }).catch(() => {}); // redraw once loaded (not before the app has)
function stageFx(d, i) {
  if (!FX) return null;
  if (Array.isArray(d.stageFx?.[i])) return d.stageFx[i];
  return FX.parseEffects(d.stages?.[i] || '');
}
function stageFxLine(d, i) {
  const fx = stageFx(d, i);
  if (!fx) return '';
  return `<br><span class="muted small">On the sheet: ${fx.length ? esc(fx.map(FX.describe).join(', ')) : 'nothing changes'}${Array.isArray(d.stageFx?.[i]) ? ' (your wording)' : ''}</span>`;
}
function showFxRead() {
  const f = $('#disForm');
  for (let i = 1; i <= 4; i++) {
    const own = f[`fx${i}`].value.trim();
    const fx = FX ? FX.parseEffects(own || f[`s${i}`].value) : null;
    const el = document.querySelector(`.fxread[data-fx="${i}"]`);
    if (el) el.textContent = fx ? `${own ? 'Your wording reads as' : 'Read from the stage'}: ${fx.length ? fx.map(FX.describe).join(', ') : 'nothing changes'}` : '';
  }
}
$('#disForm').addEventListener('input', showFxRead);

function openDisease(d) {
  editDis = d;
  const f = $('#disForm'); f.reset();
  $('#disTitle').textContent = d ? `Edit ${d.name}` : 'Create a disease';
  const D = d || { name: '', transmission: 'Touch', rarity: 'Common', dc: 15, incubation: 2, description: '', stages: ['', '', '', ''], cured: '' };
  f.name.value = D.name; f.transmission.value = D.transmission; f.rarity.value = D.rarity; f.dc.value = String(D.dc);
  const weeks = D.incubation % 7 === 0; f.incN.value = weeks ? D.incubation / 7 : D.incubation; f.incU.value = weeks ? '7' : '1';
  f.description.value = D.description; f.cured.value = D.cured;
  ['s1', 's2', 's3', 's4'].forEach((k, i) => { f[k].value = D.stages[i] || ''; });
  [1, 2, 3, 4].forEach(i => { f[`fx${i}`].value = D.stageFxText?.[i - 1] || ''; });
  showFxRead();
  $('#disDelete').hidden = !d;
  $('#disDlg').returnValue = ''; $('#disDlg').showModal();
}
$('#disDelete').addEventListener('click', async () => {
  if (!editDis) return;
  $('#disDlg').close();
  if (!(await confirmBox(`Delete ${editDis.name}?`, 'It leaves the library. Anyone sick with it stays sick until you resolve it.', 'Delete'))) return;
  editDis.deleted = true; await save('diseases', editDis); render();
});
$('#disDlg').addEventListener('close', async () => {
  if ($('#disDlg').returnValue !== 'save') return;
  const f = $('#disForm');
  const d = editDis || { id: 'dis-' + uid(), source: 'Homebrew', createdAt: Date.now() };
  d.name = f.name.value.trim() || 'Unnamed disease'; d.transmission = f.transmission.value.trim(); d.rarity = f.rarity.value; d.dc = +f.dc.value;
  d.incubation = Math.max(1, +f.incN.value || 1) * +f.incU.value; d.description = f.description.value.trim(); d.cured = f.cured.value.trim();
  d.stages = ['s1', 's2', 's3', 's4'].map(k => f[k].value.trim());
  // the DM's own wording for what a stage does on the sheet (empty: read the stage itself)
  d.stageFxText = [1, 2, 3, 4].map(i => f[`fx${i}`].value.trim());
  d.stageFx = d.stageFxText.map(t => (t && FX ? FX.parseEffects(t) : null));
  if (!d.stageFxText.some(Boolean)) { delete d.stageFxText; delete d.stageFx; }
  await save('diseases', d); render();
});

// ---------- adding a past session (notes from before the app)
function openPast() {
  const f = $('#pastForm'); f.reset();
  const nums = campaignSessions().map(x => x.number);
  f.number.value = nums.length ? Math.max(1, Math.min(...nums) - 1) : 1;
  f.realDate.value = '';
  const start = now() - 7 * C.DAY;
  $('#pastStart').innerHTML = pickerHTML('ps', start);
  $('#pastEnd').innerHTML = pickerHTML('pe', start + 8 * 60);
  $('#pastAbsent').innerHTML = activePcs().map(p => `<label class="check"><input type="checkbox" value="${p.id}"> <span>${esc(p.name)}</span></label>`).join('');
  $('#pastLoc').innerHTML = `<option value="">Not recorded</option>${liveLocations().sort((a, b) => a.name.localeCompare(b.name)).map(l => `<option value="${l.id}" ${l.id === campaign().locationId ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}`;
  $('#pastDlg').returnValue = ''; $('#pastDlg').showModal();
}
$('#pastDlg').addEventListener('close', async () => {
  if ($('#pastDlg').returnValue !== 'save' && $('#pastDlg').returnValue !== 'another') return;
  const f = $('#pastForm'), number = Math.max(1, +f.number.value || 1);
  if (campaignSessions().some(x => x.number === number) && !(await confirmBox(`Session ${number} already exists`, 'Add another session with the same number anyway?', 'Add it'))) return;
  const startAt = readPicker('ps'); let endAt = readPicker('pe'); if (endAt < startAt) endAt = startAt;
  const rec = { id: uid(), campaignId: state.campaignId, number, realDate: f.realDate.value, startAt, endAt, locationId: f.loc.value || null, visited: [],
    party: [], absent: [...$('#pastAbsent').querySelectorAll('input:checked')].map(i => i.value), notes: f.notes.value, shopping: f.shopping.value, inkIds: [], past: true, createdAt: Date.now() };
  await save('sessions', rec);
  toast(`Session ${number} added to your history.`);
  render();
  if ($('#pastDlg').returnValue === 'another') { openPast(); $('#pastForm').number.value = Math.max(1, number - 1); }
});

// ---------- training dialog
let editTrain = null, startTouched = false;
function openTraining(t = null) {
  editTrain = t; startTouched = false;
  const f = $('#trainForm'); f.reset(); f.check.dataset.typed = t?.check ? '1' : '';
  $('#trainTitle').textContent = t ? 'Edit training' : 'Start training';
  $('#trainSave').textContent = t ? 'Save changes' : 'Start training';
  $('#trainEditNote').hidden = !t;
  $('#trainPc').innerHTML = activePcs().map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  $('#trainKind').innerHTML = Object.entries(T.KINDS).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
  $('#trainTrainer').innerHTML = Object.entries(T.TRAINERS).map(([k, v]) => `<option value="${k}" ${k === 'none' ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  f.mod.value = 0; $('#trainStart').innerHTML = pickerHTML('ts', t ? t.startAt : now());
  const quirks = ttables()?.quirks || [];
  $('#trainQuirk').innerHTML = `<option value="">${quirks.length ? 'None yet' : 'No quirks: import your training tables in Settings'}</option>${quirks.map((q, i) => `<option value="${esc(q)}">${i + 1}. ${esc(q)}</option>`).join('')}`
    + (t?.quirk && !quirks.includes(t.quirk) ? `<option value="${esc(t.quirk)}">${esc(t.quirk)}</option>` : '');
  if (t) {
    if (!activePcs().some(p => p.id === t.pcId)) $('#trainPc').insertAdjacentHTML('beforeend', `<option value="${t.pcId}">${esc(pcName(t.pcId))}</option>`);
    f.pc.value = t.pcId; f.kind.value = t.kind; trainKindChanged();
    if (t.sub) f.sub.value = t.sub;
    f.what.value = t.what; trainWhatChanged();
    f.ability.value = t.ability; f.mod.value = t.mod; f.trainer.value = t.trainer; f.trainerName.value = t.trainerName || ''; f.partyMember.checked = !!t.partyMember;
    f.cost.value = t.costPerDay || 0;
    f.activity.value = t.activity || ''; f.check.value = t.check || ''; f.trainerPlace.value = t.trainerPlace || ''; f.quirk.value = t.quirk || '';
    trainActs(); trainPreview();
  } else trainKindChanged();
  $('#trainDlg').returnValue = ''; $('#trainDlg').showModal();
}
// Editing: unless you change the start date, the share already done is kept (half done stays half done) and the rest is recalculated.
function editedStart(days) {
  const t = editTrain, st = T.trainingStatus(t, now());
  const pausedNow = st.paused ? now() - t.pausedAt : 0;
  const leftDays = Math.ceil((1 - st.frac) * days - 1e-9); // whole days left, rounded up
  return now() - (days - leftDays) * C.DAY - (t.pausedTotal || 0) - pausedNow;
}
function trainKindChanged() {
  const f = $('#trainForm'), k = f.kind.value;
  const whatSel = opts => `<select name="what">${opts.map(o => `<option>${esc(o)}</option>`).join('')}</select>`;
  const whatTxt = ph => `<input name="what" autocomplete="off" placeholder="${ph}">`;
  let what = '', subs = null, subLabel = 'Type', abil = T.ABILITIES;
  if (k === 'language') { what = whatTxt('Giant'); subs = ['Common', 'Uncommon']; subLabel = 'Common or uncommon'; abil = ['Intelligence']; }
  if (k === 'skill') what = whatSel(T.SKILLS.map(x => x[0]));
  if (k === 'tool') what = whatSel(T.TOOLS.map(x => x[0]));
  if (k === 'weapon') { what = whatTxt('Longbow'); subs = ['Simple', 'Martial', 'Firearm']; subLabel = 'Weapon type'; abil = ['Strength', 'Dexterity']; }
  if (k === 'save' || k === 'ability') what = whatSel(T.ABILITIES);
  $('#trainWhatLabel').textContent = k === 'save' ? 'Saving throw' : k === 'ability' ? 'Ability' : k === 'language' ? 'Language' : k === 'weapon' ? 'Weapon' : k === 'tool' ? 'Tool' : 'Skill';
  $('#trainWhat').innerHTML = what;
  $('#trainSubWrap').hidden = !subs;
  $('#trainSub').innerHTML = (subs || []).map(o => `<option>${o}</option>`).join('');
  $('#trainAbility').innerHTML = abil.map(a => `<option>${a}</option>`).join('');
  trainWhatChanged();
}
function trainWhatChanged() {
  const f = $('#trainForm'), k = f.kind.value, w = f.what?.value;
  if (k === 'skill') { const sk = T.SKILLS.find(x => x[0] === w); $('#trainAbility').innerHTML = `<option>${sk[1]}</option>`; }
  if (k === 'tool') { const tl = T.TOOLS.find(x => x[0] === w); $('#trainAbility').innerHTML = tl[1].map(a => `<option>${a}</option>`).join(''); }
  if (k === 'save' || k === 'ability') $('#trainAbility').innerHTML = `<option>${w}</option>`;
  const rules = { language: 'At least 4 hours a day studying and practicing the language.', skill: 'At least 2 hours a day.', tool: 'At least 2 hours a day.', weapon: 'At least 2 hours a day.',
    save: 'At least 3 hours a day practicing that save. Your price table has no cost for saving throws, so set one.', ability: 'At least 8 hours a day. Raises the score by 1. A trainer must be proficient in that ability\'s saving throw.' };
  $('#trainRule').textContent = `${rules[k]} A party member can train them if they're proficient in it. Travel time counts toward the hours.`;
  trainActs();
  trainCostDefault();
}
// The Activity Menu (from the DM's tables): the rows that fit, each with its in-town and on-the-road activity
let actRows = [];
function trainActs() {
  const f = $('#trainForm'), tt = ttables();
  const t = { kind: f.kind.value, what: f.what?.value || '', sub: $('#trainSubWrap').hidden ? '' : f.sub.value, ability: f.ability.value };
  const { fit, rest } = TT.activitiesFor(tt, t);
  actRows = [...fit, ...rest];
  const box = $('#trainActs');
  if (!TT.hasTables(tt)) box.innerHTML = '<p class="muted small">Import your training tables in Settings to pick from your Activity Menu here. Or type the activity below.</p>';
  else if (!actRows.length) box.innerHTML = '<p class="muted small">Nothing in your Activity Menu for this. Type the activity below.</p>';
  else {
    const one = (a, i) => `<div class="act-row"><div class="act-name"><b>${esc(a.name)}</b>${a.trainers ? ` <span class="muted small">· trainers: ${esc(a.trainers)}</span>` : ''}${a.check ? ` <span class="muted small">· showcase: ${esc(a.check)}</span>` : ''}</div>
      ${a.town ? `<button type="button" class="act-btn" data-act-i="${i}" data-act-w="town"><span class="muted small">In town</span> ${esc(a.town)}</button>` : ''}
      ${a.road ? `<button type="button" class="act-btn" data-act-i="${i}" data-act-w="road"><span class="muted small">On the road</span> ${esc(a.road)}</button>` : ''}</div>`;
    box.innerHTML = fit.map((a, i) => one(a, i)).join('')
      + (rest.length ? `<details class="act-more"><summary class="small">Other ${esc(T.KINDS[t.kind === 'save' ? 'ability' : t.kind]?.label || '')} rows (${rest.length})</summary>${rest.map((a, i) => one(a, fit.length + i)).join('')}</details>` : '');
  }
  // the showcase check follows the best fit, unless typed
  if (fit[0] && !f.check.dataset.typed) f.check.value = fit[0].check || '';
  trainWarn();
}
$('#trainActs').addEventListener('click', e => {
  const b = e.target.closest('[data-act-i]'); if (!b) return;
  const a = actRows[+b.dataset.actI], f = $('#trainForm'); if (!a) return;
  f.activity.value = b.dataset.actW === 'road' ? a.road : a.town;
  if (!f.check.dataset.typed) f.check.value = a.check || '';
  $('#trainActs').querySelectorAll('.act-btn').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
});
$('#trainForm').check.addEventListener('input', e => { e.target.dataset.typed = e.target.value ? '1' : ''; });
// Your rules: one improvement at a time, and some things can't be self-trained
function trainWarn() {
  const f = $('#trainForm'), out = [];
  const busy = campaignTraining().find(x => x.state === 'active' && x.pcId === f.pc.value && x.id !== editTrain?.id);
  if (busy) out.push(`${pcName(f.pc.value)} is already training ${busy.what}. Your rules say one improvement at a time: pause that one first.`);
  const need = f.trainer.value === 'none' ? TT.needsTeacher(ttables(), { what: f.what?.value || '', sub: $('#trainSubWrap').hidden ? '' : f.sub.value }) : '';
  if (need) out.push(`${need} always needs a teacher. It can't be self-trained.`);
  $('#trainWarn').hidden = !out.length; $('#trainWarn').textContent = out.join(' ');
}
function trainCostDefault() {
  const f = $('#trainForm');
  const c = T.dailyCost(f.kind.value, f.sub.value, f.trainer.value, f.partyMember.checked);
  f.cost.value = c == null ? '' : c;
  trainPreview();
}
function trainStartAt() { const t = readPicker('ts'); return Math.min(t, now()); }
function trainPreview() {
  const f = $('#trainForm');
  const days = T.trainingDays(+f.mod.value, f.trainer.value), weeks = Math.max(1, 10 - (+f.mod.value || 0));
  let start = trainStartAt(), finish = start + days * C.DAY, left = finish - now();
  const cost = f.cost.value === '' ? null : +f.cost.value;
  if (editTrain && !startTouched) {
    const st = T.trainingStatus(editTrain, now());
    const pause = (editTrain.pausedTotal || 0) + (st.paused ? now() - editTrain.pausedAt : 0);
    start = editedStart(days); finish = start + pause + days * C.DAY; left = finish - now();
    $('#trainPreview').innerHTML = `<b>${weeks} weeks</b> base (10 − modifier)${f.trainer.value !== 'skilled' ? `, ${f.trainer.value === 'none' ? '+50%' : f.trainer.value === 'apprentice' ? '+25%' : '−25%'} for the trainer` : ''} = <b>${C.fmtSpan(days * C.DAY)}</b> (${days} days).
      ${Math.round(st.frac * 100)}% done so far stays done, so it now finishes <b>${esc(C.fmtShort(finish))}</b> (<b>${C.fmtSpan(Math.max(0, left))} left</b>${editTrain.days !== days ? `, was ${C.fmtSpan(Math.max(0, st.total - st.done))}` : ''}). ${cost ? `Cost: ${T.fmtGp(cost)} a day, <b>${T.fmtGp(cost * days)}</b> in all.` : 'No fee.'}`;
    return;
  }
  $('#trainPreview').innerHTML = `<b>${weeks} weeks</b> base (10 − modifier)${f.trainer.value !== 'skilled' ? `, ${f.trainer.value === 'none' ? '+50%' : f.trainer.value === 'apprentice' ? '+25%' : '−25%'} for the trainer` : ''} = <b>${C.fmtSpan(days * C.DAY)}</b> (${days} days).
    ${start < now() ? `Started ${esc(C.fmtShort(start))}. ` : ''}Finishes <b>${esc(C.fmtShort(finish))}</b>${start < now() ? (left > 0 ? ` (<b>${C.fmtSpan(left)} left</b>)` : ' (<b>already finished</b>: it will be marked done)') : ''}. ${cost == null ? 'No cost set.' : cost ? `Cost: ${T.fmtGp(cost)} a day, <b>${T.fmtGp(cost * days)}</b> in all.` : 'No fee.'}`;
}
$('#trainForm').addEventListener('change', e => {
  const n = e.target.name;
  if (n === 'kind') trainKindChanged();
  else if (n === 'what') trainWhatChanged();
  else if (n === 'sub' || n === 'trainer' || n === 'partyMember') { applyLeft(); if (n === 'sub') trainActs(); trainWarn(); trainCostDefault(); }
  else if (n === 'pc') { trainWarn(); trainPreview(); }
  else trainPreview();
});
// Work the start date out from the time left.
function applyLeft() {
  const f = $('#trainForm'); if (f.left.value === '') return;
  const days = T.trainingDays(+f.mod.value, f.trainer.value), left = Math.max(0, Math.min(days, +f.left.value || 0));
  const d = C.fromMinutes(now()), start = (d.epoch - (days - left)) * C.DAY + d.hour * 60 + d.minute;
  $('#trainStart').innerHTML = pickerHTML('ts', start);
}
$('#trainForm').addEventListener('input', e => {
  if (e.target.closest('#trainStart')) { $('#trainForm').left.value = ''; startTouched = true; }
  else { if (e.target.name === 'left') startTouched = $('#trainForm').left.value !== ''; applyLeft(); }
  trainPreview();
});
$('#trainDlg').addEventListener('close', async () => {
  if ($('#trainDlg').returnValue !== 'save') return;
  const f = $('#trainForm');
  const what = (f.what?.value || '').trim() || 'Training';
  if (editTrain) {
    const t = editTrain, days = T.trainingDays(+f.mod.value, f.trainer.value);
    const newStart = startTouched ? trainStartAt() : editedStart(days);
    Object.assign(t, { pcId: f.pc.value, kind: f.kind.value, what, sub: $('#trainSubWrap').hidden ? null : f.sub.value, ability: f.ability.value, mod: +f.mod.value || 0,
      trainer: f.trainer.value, trainerName: f.trainerName.value.trim(), partyMember: f.partyMember.checked, costPerDay: f.cost.value === '' ? 0 : +f.cost.value, days, startAt: newStart, ...trainExtras(f) });
    if (startTouched) { t.pausedTotal = 0; t.pausedAt = null; }
    await save('training', t);
    const st = T.trainingStatus(t, now());
    toast(st.done >= st.total ? `${pcName(t.pcId)} has finished ${t.what}.` : `${pcName(t.pcId)}: ${t.what} now finishes ${C.fmtShort(st.finishAt)} (${C.fmtSpan(st.total - st.done)} left).`);
    editTrain = null; await processDowntime(); render(); return;
  }
  const t = { id: uid(), campaignId: state.campaignId, pcId: f.pc.value, kind: f.kind.value, what: f.kind.value === 'language' && f.sub.value ? `${what}` : what,
    sub: $('#trainSubWrap').hidden ? null : f.sub.value, ability: f.ability.value, mod: +f.mod.value || 0, trainer: f.trainer.value, trainerName: f.trainerName.value.trim(),
    partyMember: f.partyMember.checked, costPerDay: f.cost.value === '' ? 0 : +f.cost.value, days: T.trainingDays(+f.mod.value, f.trainer.value),
    startAt: trainStartAt(), pausedAt: null, pausedTotal: 0, state: 'active', createdAt: Date.now(), scenes: [], ...trainExtras(f) };
  await save('training', t);
  const fin = t.startAt + t.days * C.DAY;
  toast(fin > now() ? `${pcName(t.pcId)}: ${t.what}. ${C.fmtSpan(fin - now())} left, finishing ${C.fmtShort(fin)}.` : `${pcName(t.pcId)} has already finished ${t.what}.`);
  await processDowntime(); render();
});

function trainExtras(f) {
  return { activity: f.activity.value.trim().slice(0, 200), check: f.check.value.trim().slice(0, 80), trainerPlace: f.trainerPlace.value.trim().slice(0, 80), quirk: f.quirk.value.slice(0, 300) };
}

// ---------- a training scene: the DM rolls, then taps the line (on the general table or the one for this training)
function trainingScene(t) {
  const tt = ttables(), type = TT.sceneType(t), st = T.trainingStatus(t, now());
  const week = Math.max(1, Math.ceil(st.done / (7 * C.DAY)) || 1);
  const tables = ['general', type].filter(k => (tt?.scenes?.[k] || []).length);
  const d = document.createElement('dialog'); d.className = 'dlg-wrap';
  let cur = tables[0] || '';
  const draw = () => {
    const list = tt?.scenes?.[cur] || [], die = list.length;
    d.querySelector('.scene-body').innerHTML = !tables.length ? '<p class="muted">Import your training tables in Settings to pick a scene here. Or type one below.</p>'
      : `<div class="seg-row">${tables.map(k => `<button type="button" class="btn small" data-tab="${k}" aria-pressed="${k === cur}">${esc(tt.sceneNames?.[k] || k)} (d${(tt.scenes[k] || []).length})</button>`).join('')}</div>
        <p class="muted small">Roll a d${die} and tap what you rolled.</p>
        <ol class="scene-pick">${list.map((x, i) => `<li><button type="button" class="act-btn" data-n="${i + 1}"><b>${i + 1}</b> ${esc(x)}</button></li>`).join('')}</ol>`;
  };
  d.innerHTML = `<form method="dialog" class="dlg"><h2>Training scene: ${esc(pcName(t.pcId))}, ${esc(t.what)}</h2>
    <p class="muted small">Week ${week}. A scene never costs time, gold or progress.</p><div class="scene-body"></div>
    <label class="field"><span>The scene</span><textarea name="text" rows="2" placeholder="Pick one above, or write your own"></textarea></label>
    <label class="field"><span>What came of it (optional)</span><input name="note" autocomplete="off" placeholder="Met a dwarf bookie, now a contact"></label>
    <div class="row"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save the scene</button></div></form>`;
  document.body.append(d); draw();
  d.addEventListener('click', e => {
    const tab = e.target.closest('[data-tab]'); if (tab) { cur = tab.dataset.tab; draw(); return; }
    const n = e.target.closest('[data-n]'); if (!n) return;
    d.querySelector('[name=text]').value = tt.scenes[cur][+n.dataset.n - 1];
    d.querySelectorAll('[data-n]').forEach(x => x.setAttribute('aria-pressed', String(x === n)));
    d.dataset.pick = `${cur}:${n.dataset.n}`;
  });
  d.addEventListener('close', async () => {
    const text = d.querySelector('[name=text]').value.trim(), note = d.querySelector('[name=note]').value.trim(), pick = d.dataset.pick || '';
    if (d.returnValue === 'ok' && text) {
      t.scenes = [...(t.scenes || []), { at: now(), week, text: text.slice(0, 500), note: note.slice(0, 200), ...(pick ? { table: pick.split(':')[0], n: +pick.split(':')[1] } : {}) }];
      await save('training', t); render(); toast('Scene saved.');
    }
    d.remove();
  }, { once: true });
  d.showModal();
}
// ---------- the showcase roll: the player rolls, the DM enters the total, the reward follows (upside only)
function trainingShowcase(t) {
  const d = document.createElement('dialog'); d.className = 'dlg-wrap';
  d.innerHTML = `<form method="dialog" class="dlg"><h2>Showcase roll: ${esc(pcName(t.pcId))}</h2>
    <p class="muted small">${esc(t.what)}${t.activity ? `: ${esc(t.activity)}` : ''}. They roll ${esc(t.check || "the activity's check")} with their bonus from before the training. Upside only: a low roll just means nothing extra.</p>
    <div class="field-row"><label class="field"><span>Their total</span><input name="total" type="number" inputmode="numeric" required></label>
      <label class="check" style="align-self:end"><input type="checkbox" name="nat20"> <span>A natural 20</span></label></div>
    <div class="preview" id="scOut"></div>
    <label class="field" id="scMoveWrap" hidden><span>Their signature move (they name it)</span><input name="move" autocomplete="off" placeholder="Gwyn's Hook"></label>
    <div class="row"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div></form>`;
  document.body.append(d);
  const f = d.querySelector('form'), solo = t.trainer === 'none';
  const show = () => {
    const r = TT.showcase(f.total.value, f.nat20.checked, !solo);
    d.querySelector('#scOut').innerHTML = f.total.value === '' && !f.nat20.checked ? '' : `<b>${esc(r.text)}.</b>${solo && (Number(f.total.value) >= 20 || f.nat20.checked) ? ' (Trained alone: no trainer to owe them a favor.)' : ''}`;
    d.querySelector('#scMoveWrap').hidden = !r.move;
  };
  f.addEventListener('input', show);
  d.addEventListener('close', async () => {
    if (d.returnValue === 'ok' && (f.total.value !== '' || f.nat20.checked)) {
      const r = TT.showcase(f.total.value, f.nat20.checked, !solo);
      t.showcase = { total: Number(f.total.value) || 0, nat20: f.nat20.checked, text: r.text, inspiration: r.inspiration, favor: r.favor, move: r.move ? f.move.value.trim().slice(0, 60) : '' };
      await save('training', t);
      // a favor is owed by the trainer contact
      if (r.favor) { const p = state.pcs.find(x => x.id === t.pcId), k = (p?.contacts || []).find(x => x.trainId === t.id); if (k) { k.favor = true; await save('pcs', p); } }
      render(); toast(r.inspiration ? `${pcName(t.pcId)}: ${r.text}.` : 'Nothing extra this time. The training still counts.');
    }
    d.remove();
  }, { once: true });
  d.showModal(); f.total.focus();
}

// ---------- the item broker's dialog
let tradeKind = 'buy';
function openTrade(kind) {
  tradeKind = kind; const f = $('#tradeForm'); f.reset();
  $('#tradeTitle').textContent = kind === 'buy' ? `${brokerShort()}: find an item` : `${brokerShort()}: sell an item`;
  $('#tradePc').innerHTML = `<option value="party">The party</option>${activePcs().map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}`;
  $('#tradeRarity').innerHTML = T.RARITIES.map(r => `<option ${r === 'Uncommon' ? 'selected' : ''}>${r}</option>`).join('');
  tradeUpdate(); $('#tradeDlg').returnValue = ''; $('#tradeDlg').showModal();
}
function tradeCalc() {
  const f = $('#tradeForm'), r = f.rarity.value, buy = tradeKind === 'buy';
  const need = (buy ? T.FIND_SELLER : T.FIND_BUYER)[r], die = T.WEEKS_DIE[r];
  const d100 = +f.d100.value || 0, found = d100 >= 1 && d100 <= need;
  const band = f.d6.value ? T.bandFor(buy ? T.SELLER_BANDS : T.BUYER_BANDS, +f.d6.value) : null;
  return { r, buy, need, die, d100, found, band, weeks: +f.weeks.value || 0, pct: +f.pct.value || 0, base: +f.base.value || 0, timing: f.timing.value };
}
function tradeUpdate() {
  const f = $('#tradeForm');
  { const c0 = tradeCalc(); if (c0.band && (!f.pct.value || +f.pct.value < c0.band.lo || +f.pct.value > c0.band.hi)) f.pct.value = Math.round((c0.band.lo + c0.band.hi) / 2); }
  const c = tradeCalc();
  $('#tradeHint').textContent = `DMG price range for ${c.r.toLowerCase()} items: ${T.VALUE_HINT[c.r]}.${c.timing === 'upfront' && c.base ? ` Paying up front: a ${T.fmtGp(T.upfrontFee(c.base))} deposit now (20% of the estimated value). ${brokerShort()} settles the difference on delivery.` : ''}`;
  $('#tradeFindLabel').textContent = `1. Roll d100: ${c.buy ? 'he finds a seller' : 'he finds a buyer'} on ${c.need} or lower`;
  $('#tradeWeeksLabel').textContent = `2. Roll d${c.die}: weeks it takes`;
  $('#tradeD6Label').textContent = `3. Roll d6: the ${c.buy ? 'seller' : 'buyer'}`;
  $('#tradePctLabel').textContent = c.band ? `4. ${c.band.name}: ${c.band.lo}–${c.band.hi}% of base` : '4. Percent of base value';
  const showRest = !f.d100.value || c.found;
  document.querySelectorAll('#tradeForm .step').forEach((el, i) => { if (i > 0) el.hidden = !showRest; });
  f.weeks.max = c.die;
  let out = '';
  if (f.d100.value && !c.found) out = `<b>Rolled ${c.d100}: ${esc(brokerShort())} comes back empty-handed.</b> ${c.buy ? "No seller could be found." : "No one will buy it right now, so the item goes back."}${c.timing === 'upfront' ? ` Whether ${esc(brokerShort())} hands back the ${T.fmtGp(T.upfrontFee(c.base))} paid up front is your call, though his reputation suggests he would.` : ''}`;
  else if (c.found && c.band && c.weeks && c.base) {
    const due = now() + c.weeks * 7 * C.DAY;
    const wk = `(${c.weeks} week${c.weeks > 1 ? 's' : ''})`;
    if (c.buy) { const m = T.buyMath(c.base, c.pct, c.timing); out = `Seller found <b>${esc(C.fmtShort(due))}</b> ${wk}. ${c.band.name} asks ${T.fmtGp(m.price)}. ${m.timing === 'upfront' ? `${feeSettleText(m, true)} On delivery they pay <b>${T.fmtGp(m.dueOnDelivery)}</b> (${T.fmtGp(m.total)} in all).` : `With ${esc(brokerShort())}'s 20% (${T.fmtGp(m.fee)}), <b>${T.fmtGp(m.total)}</b> is due on delivery.`}`; }
    else { const m = T.sellMath(c.base, c.pct, c.timing); out = `Buyer found <b>${esc(C.fmtShort(due))}</b> ${wk}. ${c.band.name} offers ${T.fmtGp(m.offer)}. ${m.timing === 'upfront' ? `${feeSettleText(m, false)} On delivery ${esc(brokerShort())} pays them <b>${T.fmtGp(m.onDelivery)}</b> (${T.fmtGp(m.payout)} after the fee).` : `Less ${esc(brokerShort())}'s 20% (${T.fmtGp(m.fee)}), they get <b>${T.fmtGp(m.payout)}</b> on delivery.`}`; }
  } else out = `<span class="muted">Enter the rolls as you make them. The players see none of this until ${esc(brokerShort())} reports back.</span>`;
  $('#tradePreview').innerHTML = out;
}
$('#tradeForm').addEventListener('input', tradeUpdate);
$('#tradeForm').addEventListener('change', tradeUpdate);
$('#tradePick').addEventListener('click', () => { const c = tradeCalc(); if (!c.band) return; $('#tradeForm').pct.value = c.band.lo + Math.floor(Math.random() * (c.band.hi - c.band.lo + 1)); tradeUpdate(); });
$('#tradeDlg').addEventListener('close', async () => {
  if ($('#tradeDlg').returnValue !== 'save') return;
  const f = $('#tradeForm'), c = tradeCalc();
  if (!f.item.value.trim() || !f.d100.value) { toast('Add the item and the d100 roll first.'); return; }
  const t = { id: uid(), campaignId: state.campaignId, kind: tradeKind, pcId: f.pc.value, item: f.item.value.trim(), rarity: c.r, base: c.base, askedAt: now(), d100: c.d100, createdAt: Date.now() };
  t.feeTiming = c.timing; if (c.timing === 'upfront') t.upfrontPaid = T.upfrontFee(c.base);
  if (!c.found) { t.state = 'failed'; t.closedAt = now(); await save('trades', t); toast(`${brokerShort()} couldn't find ${c.buy ? 'a seller' : 'a buyer'} for ${t.item}.`); render(); return; }
  if (!c.band || !c.weeks) { toast('Add the weeks and the d6 roll too.'); return; }
  Object.assign(t, { weeks: Math.min(c.die, Math.max(1, c.weeks)), d6: +f.d6.value, band: c.band.name, pct: c.pct, state: 'searching' });
  t.dueAt = now() + t.weeks * 7 * C.DAY;
  t.math = c.buy ? T.buyMath(c.base, c.pct, c.timing) : T.sellMath(c.base, c.pct, c.timing);
  await save('trades', t); toast(`${brokerShort()} is on it, with news ${C.fmtShort(t.dueAt)}.`); render();
});

// ---------- survival dialogs
let gearPc = null;
function openGear(p) {
  gearPc = p; const g = surv(p).gear, f = $('#gearForm');
  $('#gearTitle').textContent = `${p.name}: protection`;
  for (const k of Object.keys(g)) f[k].checked = !!g[k];
  f.everyone.checked = false;
  $('#gearDlg').returnValue = ''; $('#gearDlg').showModal();
}
$('#gearDlg').addEventListener('close', async () => {
  if ($('#gearDlg').returnValue !== 'save' || !gearPc) return;
  const g = surv(gearPc).gear, f = $('#gearForm');
  for (const k of Object.keys(g)) g[k] = f[k].checked;
  const who = f.everyone.checked ? presentPcs() : [gearPc];
  for (const p of who) { surv(p).gear = { ...g }; refreshFlags(p); await save('pcs', p); }
  render();
});

let stamPc = null;
function openStamina(p) {
  stamPc = p; const sv = surv(p), tn = tempNow(p);
  const stages = { hunger: sv.hunger, thirst: sv.thirst, fatigue: sv.fatigue, ...(tn ? { temperature: tn.stage } : {}) };
  const best = Math.min(...Object.values(stages)), dc = H.STAMINA_DC[best];
  $('#stamTitle').textContent = `Stamina check: ${p.name}`;
  $('#stamBody').innerHTML = dc
    ? `<p><b>DC ${dc} Constitution saving throw</b>, from their best condition.</p><p class="muted small">After a strenuous event. On a failure, roll a d6 to see which condition gets worse.</p>`
    : `<p>Their best condition is at its top stage, so there's no check to make.</p>`;
  $('#stamRow').hidden = false; $('#stamD6').hidden = true; $('#stamFail').hidden = !dc;
  $('#stamDlg').returnValue = ''; $('#stamDlg').showModal();
}
$('#stamFail').addEventListener('click', () => { $('#stamRow').hidden = true; $('#stamD6').hidden = false; });
$('#stamD6').addEventListener('click', async e => {
  const b = e.target.closest('[data-d6]'); if (!b || !stamPc) return;
  const sv = surv(stamPc); sv[b.dataset.d6] = Math.min(6, sv[b.dataset.d6] + 1); refreshFlags(stamPc);
  await save('pcs', stamPc); $('#stamDlg').close(); toast(`${stamPc.name}: +1 ${b.dataset.d6}.`); render();
});

// ---------- ink
async function openInk(page) {
  const view = $('#inkView');
  view.hidden = false;
  document.body.classList.add('ink-open');
  openInkEditor(view, page, {
    onChange: async (strokes, { color, size }) => { page.strokes = strokes; page.lastColor = color; page.lastSize = size; await save('ink', page); },
    onClose: () => { view.hidden = true; view.innerHTML = ''; document.body.classList.remove('ink-open'); render(); },
    onDelete: async () => {
      if (!(await confirmBox('Delete this ink page?', 'Everything written on it will be removed.', 'Delete page'))) return;
      page.deleted = true; await save('ink', page);
      const s = curSession(); s.inkIds = s.inkIds.filter(id => id !== page.id); await save('sessions', s);
      view.hidden = true; view.innerHTML = ''; document.body.classList.remove('ink-open'); render();
    },
  });
}

// ---------- events
document.querySelector('.tabs').addEventListener('click', e => {
  const b = e.target.closest('[data-view]'); if (!b) return;
  state.view = b.dataset.view;
  if (state.view === 'session') state.sessionId = latestSession()?.id;
  render(); $('#view').focus({ preventScroll: true }); window.scrollTo(0, 0);
});

$('#view').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act;
  const pcEl = b.closest('[data-pc]');
  const pc = pcEl ? state.pcs.find(p => p.id === pcEl.dataset.pc) : null;
  const s = curSession();
  switch (act) {
    case 'start-first': await startSession(Math.max(1, +$('#firstNum').value || 1)); break;
    case 'sess-older': { const l = campaignSessions(); state.sessionId = l[l.indexOf(s) + 1]?.id || s.id; break; }
    case 'sess-newer': { const l = campaignSessions(); state.sessionId = l[l.indexOf(s) - 1]?.id || s.id; break; }
    case 'end-session': await endSession(s); toast(`Session ${s.number} ended at ${C.fmtShort(s.endAt)}, ${C.fmtTime(s.endAt)}.`); break;
    case 'reopen-session': s.endAt = null; await save('sessions', s); break;
    case 'next-session': if (s.endAt == null) await endSession(s); await startSession(s.number + 1); window.scrollTo(0, 0); break;
    case 'delete-session':
      if (!(await confirmBox(`Delete session ${s.number}?`, 'Its notes, shopping and ink pages will be removed. The party and calendar are not affected.', 'Delete session'))) return;
      s.deleted = true; await save('sessions', s); state.sessionId = latestSession()?.id; break;
    case 'death': openDeath(pc); return;
    case 'del-death': {
      if (!(await confirmBox('Remove this death?', 'Use this to fix a mistake. If the Favor of Fate was used on it, the coin is given back.', 'Remove'))) return;
      const id = b.dataset.id;
      pc.deaths = pc.deaths.filter(d => d.id !== id);
      if (pc.favor?.deathId === id) pc.favor = { spent: false };
      await save('pcs', pc); break;
    }
    case 'favor-spend': pc.favor = { spent: true, at: now(), note: '' }; await save('pcs', pc); break;
    case 'favor-restore':
      if (!(await confirmBox(`Give ${pc.name} their coin back?`, 'Their Favor of Fate will show as available again.', 'Give it back'))) return;
      pc.favor = { spent: false }; await save('pcs', pc); break;
    case 'edit-pc': openPc(pc); return;
    case 'add-pc': openPc(null); return;
    case 'toggle-active': pc.active = pc.active === false; await save('pcs', pc); break;
    // Table Rules "When I allow it": their sheet's Level up unlocks for one level, with a banner
    case 'allow-level': pc.levelOk = Date.now(); await save('pcs', pc); toast(`${pc.name} can level up. Their sheet shows a banner.`); break;
    case 'allow-level-all': {
      const list = livePcs().filter(p => p.active !== false);
      for (const p of list) { p.levelOk = Date.now(); await save('pcs', p); }
      toast(`Everyone can level up (${list.length}). Their sheets show a banner.`); break;
    }
    case 'new-ink': {
      const page = { id: uid(), sessionId: s.id, strokes: [], createdAt: Date.now() };
      await save('ink', page); s.inkIds = [...(s.inkIds || []), page.id]; await save('sessions', s);
      openInk(page); return;
    }
    case 'open-ink': openInk(state.ink.find(i => i.id === b.dataset.id)); return;
    case 'cal-prev': case 'cal-next': {
      let { year, month } = state.calMonth; month += act === 'cal-next' ? 1 : -1;
      if (month < 0) { month = C.CAL.months.length - 1; year--; } if (month >= C.CAL.months.length) { month = 0; year++; }
      state.calMonth = { year: Math.max(1, year), month }; state.calDay = null; break;
    }
    case 'cal-today': { const d = C.fromMinutes(now()); state.calMonth = { year: d.year, month: d.month }; state.calDay = d.day; break; }
    case 'cal-day': state.calDay = +b.dataset.day; break;
    case 'cal-set': {
      const cur = C.fromMinutes(now());
      const t = +b.dataset.epoch * C.DAY + cur.hour * 60 + cur.minute;
      if (!(await confirmBox('Change the current in-game day?', `The campaign's date moves to ${C.fmtDate(t)}, keeping the time of day.`, 'Change date'))) return;
      await setTime(t); break;
    }
    case 'goto-session': state.view = 'session'; state.sessionId = b.dataset.id; window.scrollTo(0, 0); break;
    case 'goto-world': state.view = 'world'; window.scrollTo(0, 0); break;
    case 'pick-loc': openLocPicker(); return;
    case 'go-loc': await moveTo(b.closest('[data-loc]').dataset.loc); break;
    case 'edit-loc': openLocEditor(locById(b.closest('[data-loc]').dataset.loc)); return;
    case 'add-loc': openLocEditor(null); return;
    case 'wx-reroll': {
      const loc = hereLoc(), ep = Math.floor(now() / C.DAY), cur = weatherFor(loc, ep);
      const prev = wxIndex.get(wxId(loc.id, ep - 1)) || null;
      const n = (cur.rerolls || 0) + 1;
      const rec = { ...W.rollDay(loc, ep, prev, 'r' + n), id: cur.id, campaignId: cur.campaignId, locationId: loc.id, rerolls: n, v: 2 };
      dropLaterWeather(loc.id, ep);
      await save('weather', rec); wxIndex.set(rec.id, rec);
      toast(`New weather: ${W.describe(rec)}, ${W.fmtF(rec.low)} to ${W.fmtF(rec.high)}.`); break;
    }
    case 'wx-set': openWxSet(); return;
    // ----- survival
    case 'cond-inc': case 'cond-dec': {
      const k = b.closest('[data-k]').dataset.k, sv = surv(pc);
      sv[k] = Math.max(0, Math.min(6, sv[k] + (act === 'cond-inc' ? 1 : -1))); refreshFlags(pc); await save('pcs', pc); break;
    }
    case 'supplies': { const c = campaign(); c.supplies = b.dataset.v; if (c.supplies === 'plentiful') c.mealPending = null; await save('campaigns', c); break; }
    case 'sleep-good': case 'sleep-bad': {
      for (const p of presentPcs()) { const sv = surv(p); sv.fatigue = Math.max(0, sv.fatigue - (act === 'sleep-good' ? 3 : 1)); restClear(p); await save('pcs', p); }
      toast(act === 'sleep-good' ? 'Everyone slept well: −3 fatigue.' : 'A disturbed night: −1 fatigue.'); break;
    }
    case 'short-rest': for (const p of presentPcs()) { restClear(p); await save('pcs', p); } toast('Short rest: exhaustion from conditions that are better now is gone.'); break;
    case 'ration': { const sv = surv(pc); sv[b.dataset.r] = Math.max(0, sv[b.dataset.r] + +b.dataset.d); await save('pcs', pc); break; }
    case 'ration-all': for (const p of presentPcs()) { const sv = surv(p); sv.food += 2; sv.water += 2; await save('pcs', p); } toast('Everyone got 2 rations of food and 2 of water.'); break;
    case 'meal-eat': {
      for (const p of presentPcs()) {
        const sv = surv(p);
        if (document.querySelector(`[data-meal="food"][data-pc="${p.id}"]`)?.checked && sv.food > 0) { sv.food--; sv.hunger = Math.max(0, sv.hunger - 1); }
        if (document.querySelector(`[data-meal="water"][data-pc="${p.id}"]`)?.checked && sv.water > 0) { sv.water--; sv.thirst = Math.max(0, sv.thirst - 1); }
        await save('pcs', p);
      }
      const c = campaign(); c.mealPending = null; await save('campaigns', c); break;
    }
    case 'meal-skip': { const c = campaign(); c.mealPending = null; await save('campaigns', c); break; }
    case 'gear': openGear(pc); return;
    case 'stamina': openStamina(pc); return;
    // ----- diseases
    case 'exposure': openExposure(); return;
    case 'case-check': openCheck(caseOf(b)); return;
    case 'case-reveal': {
      // The character sheet app shows a disease to its player only after this is tapped
      const cs = caseOf(b); cs.revealed = !cs.revealed; await save('cases', cs);
      toast(cs.revealed ? 'Revealed. It shows on their character sheet after your next sync.' : 'Hidden from their character sheet.'); break;
    }
    case 'case-bedrest': { const cs = caseOf(b); cs.bedRest = !cs.bedRest; await save('cases', cs); break; }
    case 'case-magic': openMagic(caseOf(b)); return;
    case 'case-relapse': {
      const cs = caseOf(b); cs.state = 'sick'; cs.log.push({ at: now(), kind: 'relapse', stage: cs.stage });
      await save('cases', cs); toast('Relapse: it stops getting better, and the next check is rolled as normal.'); break;
    }
    case 'case-died': {
      const cs = caseOf(b), pcx = state.pcs.find(p => p.id === cs.pcId), d = disById(cs.diseaseId);
      cs.state = 'ended'; cs.log.push({ at: now(), kind: 'died', stage: cs.stage }); await save('cases', cs);
      openDeath(pcx); $('#deathForm').note.value = `Died of ${d?.name || 'disease'}`; return;
    }
    case 'case-remove': {
      if (!(await confirmBox('Remove this case?', 'Use this to fix a mistake. It disappears from the list and the party table.', 'Remove'))) return;
      const cs = caseOf(b); cs.deleted = true; await save('cases', cs); break;
    }
    case 'outbreak-new': openOutbreak(); return;
    case 'outbreak-end': { const o = state.outbreaks.find(x => x.id === b.closest('[data-ob]').dataset.ob); o.endedAt = now(); await save('outbreaks', o); break; }
    case 'outbreak-del': { const o = state.outbreaks.find(x => x.id === b.closest('[data-ob]').dataset.ob); o.deleted = true; await save('outbreaks', o); break; }
    case 'disease-new': openDisease(null); return;
    case 'past-new': openPast(); return;
    case 'obp-log': case 'obp-none': {
      const box = b.closest('[data-obp]'), c = campaign(), o = state.outbreaks.find(x => x.id === box.dataset.obp), d = disById(o.diseaseId);
      if (act === 'obp-log') {
        const ids = [...box.querySelectorAll('[data-obpc]:checked')].map(i => i.dataset.obpc);
        if (!ids.length) { toast('Tick who was exposed, or tap "No one was exposed".'); return; }
        const r = await createExposures(ids, d, (d.transmission || 'Air').split(',')[0].trim(), false);
        toast([r.logged.length ? `${r.logged.join(', ')} exposed to ${d.name}. Infection check on ${C.fmtShort(now() + H.incubationMins(d))}.` : '', r.immune.length ? `${r.immune.join(', ')} ${r.immune.length > 1 ? 'are' : 'is'} immune.` : ''].filter(Boolean).join(' '));
      }
      c.obPrompts = (c.obPrompts || []).filter(x => x.outbreakId !== o.id); await save('campaigns', c); break;
    }
    case 'toggle-absent': {
      const set = new Set(s.absent || []);
      if (set.has(pc.id)) set.delete(pc.id); else set.add(pc.id);
      s.absent = [...set]; await save('sessions', s);
      toast(set.has(pc.id) ? `${pc.name} is marked absent. Their survival conditions stay as they are until they're back.` : `${pc.name} is back.`); break;
    }
    // ----- training
    case 'train-new': openTraining(); return;
    case 'train-scene': trainingScene(state.training.find(x => x.id === b.closest('[data-train]').dataset.train)); return;
    case 'train-showcase': trainingShowcase(state.training.find(x => x.id === b.closest('[data-train]').dataset.train)); return;
    case 'train-noshow': { const t = state.training.find(x => x.id === b.closest('[data-train]').dataset.train); t.showcaseSkipped = true; await save('training', t); break; }
    case 'train-edit': openTraining(state.training.find(x => x.id === b.closest('[data-train]').dataset.train)); return;
    case 'train-pause': {
      const t = state.training.find(x => x.id === b.closest('[data-train]').dataset.train);
      if (t.pausedAt != null) { t.pausedTotal = (t.pausedTotal || 0) + (now() - t.pausedAt); t.pausedAt = null; } else t.pausedAt = now();
      await save('training', t); break;
    }
    case 'train-remove': {
      if (!(await confirmBox('Remove this training?', 'It disappears without counting as finished.', 'Remove'))) return;
      const t = state.training.find(x => x.id === b.closest('[data-train]').dataset.train); t.deleted = true; await save('training', t); break;
    }
    // ----- the item broker
    case 'trade-new': openTrade(b.dataset.kind); return;
    case 'trade-done': case 'trade-pass': {
      const t = state.trades.find(x => x.id === b.closest('[data-trade]').dataset.trade);
      t.state = act === 'trade-done' ? 'done' : 'declined'; t.closedAt = now(); await save('trades', t);
      if (act === 'trade-done' && t.kind === 'buy') {
        await save('cards', { id: uid(), campaignId: state.campaignId, item: t.item, pcId: t.pcId, note: `bought through ${brokerShort()}`, addedAt: now(), done: false });
        toast(`${t.item} added to your cards to make.`);
      }
      break;
    }
    case 'trade-remove': {
      if (!(await confirmBox('Remove this request?', 'Use this to fix a mistake.', 'Remove'))) return;
      const t = state.trades.find(x => x.id === b.closest('[data-trade]').dataset.trade); t.deleted = true; await save('trades', t); break;
    }
    // ----- cards
    case 'card-add': {
      const item = $('#cardItem').value.trim(); if (!item) { $('#cardItem').focus(); return; }
      await save('cards', { id: uid(), campaignId: state.campaignId, item, pcId: $('#cardPc').value, note: '', addedAt: now(), done: false }); break;
    }
    case 'card-remove': { const c = state.cards.find(x => x.id === b.closest('[data-card]').dataset.card); c.deleted = true; await save('cards', c); break; }
    case 'card-undo': { const c = state.cards.find(x => x.id === b.closest('[data-card]').dataset.card); c.done = false; await save('cards', c); break; }
    case 'disease-edit': openDisease(disById(b.closest('[data-dis]').dataset.dis)); return;
    default: return;
  }
  render();
});

$('#view').addEventListener('click', e => {
  const j = e.target.closest('[data-jump]'); if (!j) return;
  e.preventDefault();
  const el = document.getElementById('sec-' + j.dataset.jump); if (!el) return;
  const top = el.getBoundingClientRect().top + window.scrollY - document.querySelector('.tabs').getBoundingClientRect().bottom - 10;
  window.scrollTo({ top, behavior: 'smooth' });
});
$('#view').addEventListener('input', e => {
  const t = e.target;
  if (t.matches('textarea.grow')) autoGrow(t);
  if (t.id === 'searchInput') {
    state.query = t.value;
    const pos = t.selectionStart;
    $('#view').innerHTML = viewHistory();
    const n = $('#searchInput'); n.focus(); n.setSelectionRange(pos, pos);
    return;
  }
  const s = curSession();
  if (t.dataset.field && s) {
    if (t.dataset.field === 'notes' || t.dataset.field === 'shopping') { s[t.dataset.field] = t.value; saveSoon('sessions', s); }
  }
});

$('#view').addEventListener('change', async e => {
  const t = e.target;
  if (t.dataset.actChange === 'card-done') { const c = state.cards.find(x => x.id === t.closest('[data-card]').dataset.card); c.done = t.checked; await save('cards', c); render(); return; }
  if (t.dataset.actChange === 'sheltered') { const c = campaign(); c.sheltered = t.checked; await save('campaigns', c); render(); return; }
  const s = curSession();
  if (t.dataset.field === 'number' && s) { s.number = Math.max(1, +t.value || s.number); await save('sessions', s); render(); return; }
  if (t.dataset.field === 'realDate' && s) { s.realDate = t.value; await save('sessions', s); return; }
  if (t.dataset.stat) {
    const pc = state.pcs.find(p => p.id === t.closest('[data-pc]').dataset.pc);
    pc[t.dataset.stat] = t.value === '' ? null : Math.max(0, +t.value);
    await save('pcs', pc);
  }
});

// Header
$('#wxBtn').addEventListener('click', () => { if (!hereLoc()) { openLocPicker(); return; } state.view = 'world'; render(); window.scrollTo(0, 0); });
$('#clockBtn').addEventListener('click', () => {
  $('#timeNow').innerHTML = timeNowHTML();
  $('#timePicker').innerHTML = pickerHTML('tp', now());
  { const d = C.fromMinutes(now()); $('#clockInput').value = `${String(d.hour).padStart(2, '0')}:${String(d.minute).padStart(2, '0')}`; }
  $('#timeDlg').showModal();
});
$('#timeDlg').addEventListener('click', async e => {
  const b = e.target.closest('[data-adv]'); if (!b) return;
  const v = b.dataset.adv;
  if (v === 'dawn') { const d = C.fromMinutes(now()); let t = d.epoch * C.DAY + 360; if (t <= now()) t += C.DAY; await setTime(t); }
  else await setTime(now() + +v, { longRest: v === '480' });
  $('#timePicker').innerHTML = pickerHTML('tp', now());
});
// Set the time of day: moves forward to the next time it's that o'clock (later today, or tomorrow).
async function setClockTo(mins) {
  const d = C.fromMinutes(now());
  let t = d.epoch * C.DAY + mins;
  if (t <= now()) t += C.DAY;
  const span = t - now();
  await setTime(t);
  $('#timePicker').innerHTML = pickerHTML('tp', now());
  $('#clockInput').value = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  toast(`Moved forward ${C.fmtSpan(span)} to ${C.fmtTime(now())}.`);
}
$('#clockSetBtn').addEventListener('click', () => { const [h, m] = ($('#clockInput').value || '').split(':').map(Number); if (!isNaN(h)) setClockTo(h * 60 + (m || 0)); });
document.querySelector('.clock-quick').addEventListener('click', e => { const b = e.target.closest('[data-tod]'); if (b) setClockTo(+b.dataset.tod); });
$('#timeSetBtn').addEventListener('click', async () => { await setTime(readPicker('tp')); toast('In-game date set.'); });

// Campaigns belong to a table: this table's, plus any not tied to a table yet (picking one ties it here)
function atThisTable(c) {
  const { core } = suiteNow();
  const tid = core?.currentTable?.()?.id; if (!tid || core?.tableRole?.() !== 'dm') return true;
  const k = core.cachedSuite?.().campaigns.find(x => x.id === c.id);
  return !k?.tableId || k.tableId === tid;
}
// Settings
function openSettings() {
  const sel = $('#campaignSel');
  const live = state.campaigns.filter(c => !c.deleted && (atThisTable(c) || c.id === state.campaignId));
  const dupName = c => live.filter(x => x.name === c.name).length > 1;
  sel.innerHTML = live.map(c => { const n = state.sessions.filter(x => x.campaignId === c.id && !x.deleted).length;
    return `<option value="${c.id}" ${c.id === state.campaignId ? 'selected' : ''}>${esc(c.name)}${dupName(c) ? ` (${n} session${n === 1 ? '' : 's'}, last changed ${esc(lastEdited(c))})` : ''}</option>`; }).join('');
  $('#campaignName').value = campaign().name;
  $('#survivalToggle').checked = survivalOn();
  $('#diseasesToggle').checked = diseasesOn(); $('#trainingToggle').checked = trainingOn(); $('#brokerToggle').checked = brokerOn();
  { const tt = ttables(); $('#ttRow').hidden = !trainingOn();
    $('#ttInfo').textContent = TT.hasTables(tt) ? `${tt.activities.length} activities, ${tt.quirks.length} quirks, ${TT.SCENE_KEYS.reduce((n, k) => n + (tt.scenes[k] || []).length, 0)} scenes` : 'No training tables yet'; }
  $('#brokerName').value = campaign().brokerName || ''; $('#brokerName').closest('label').hidden = !brokerOn();
  $('#calendarName').textContent = C.CAL.name || 'Default calendar';
  renderCombine();
  $('#obToggle').checked = randomOutbreaksOn(); $('#obFreq').value = campaign().outbreakFreq || 'normal';
  applyTheme(themePref);
  let last = null; try { last = localStorage.getItem('sn-lastBackup'); } catch (_) {}
  $('#lastBackup').textContent = last ? `Last backup saved ${new Date(+last).toLocaleString()}.` : 'No backup saved from this device yet.';
  navigator.storage?.estimate?.().then(({ usage }) => { $('#storageInfo').textContent = `Version ${APP_VERSION}. Using ${(usage / 1048576).toFixed(1)} MB on this device.`; })
    .catch(() => { $('#storageInfo').textContent = `Version ${APP_VERSION}.`; });
  $('#settingsDlg').showModal();
}
$('#settingsBtn').addEventListener('click', openSettings);
$('#campaignBtn').addEventListener('click', openSettings);
$('#campaignSel').addEventListener('change', async e => {
  state.campaignId = e.target.value; await db.setMeta('campaignId', state.campaignId);
  campaignChosen(state.campaignId);
  state.sessionId = null; state.calMonth = null; state.calDay = null;
  $('#campaignName').value = campaign().name; render();
});
$('#campaignName').addEventListener('change', async e => {
  const c = campaign(); c.name = e.target.value.trim() || c.name; await save('campaigns', c); openSettings(); renderHeader();
});
$('#obToggle').addEventListener('change', async e => { const c = campaign(); c.randomOutbreaks = e.target.checked; c.obWeek = O.weekOf(now()) - 1; await save('campaigns', c); await rollOutbreaks(); render(); });
$('#obFreq').addEventListener('change', async e => { const c = campaign(); c.outbreakFreq = e.target.value; await save('campaigns', c); });
$('#survivalToggle').addEventListener('change', async e => { const c = campaign(); c.survivalOn = e.target.checked; await save('campaigns', c); render(); });
for (const [id, key] of [['diseasesToggle', 'diseasesOn'], ['trainingToggle', 'trainingOn'], ['brokerToggle', 'brokerOn']])
  $('#' + id).addEventListener('change', async e => { const c = campaign(); c[key] = e.target.checked; await save('campaigns', c); render(); publishSoon(); openSettings(); });
// Your training tables: imported from a file (made from your Training Rules), then edited here. They stay in your data.
$('#ttImport').addEventListener('click', () => $('#ttFile').click());
$('#ttFile').addEventListener('change', async e => {
  const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
  let d = null; try { d = JSON.parse(await file.text()); } catch { /* not JSON */ }
  const tt = d?.app === 'session-notes-training' ? TT.cleanTables(d) : null;
  if (!tt) { toast("That isn't a training tables file."); return; }
  if (TT.hasTables(ttables()) && !(await confirmBox('Replace your training tables?', `This campaign's tables are replaced with the ones in ${file.name}.`, 'Replace'))) return;
  const c = campaign(); c.trainingTables = tt; await save('campaigns', c);
  toast(`Training tables imported: ${tt.activities.length} activities, ${tt.quirks.length} quirks.`); openSettings();
});
$('#ttEdit').addEventListener('click', () => {
  const tt = ttables() || TT.cleanTables({ quirks: ['-'] }) || { quirks: [], scenes: {}, sceneNames: {}, activities: [], teacherOnly: [] };
  const d = document.createElement('dialog'); d.className = 'dlg-wrap';
  const area = (name, label, lines, rows = 6, hint = '') => `<label class="field"><span>${esc(label)}</span>${hint ? `<span class="muted small">${esc(hint)}</span>` : ''}<textarea name="${name}" rows="${rows}" spellcheck="false">${esc(lines)}</textarea></label>`;
  d.innerHTML = `<form method="dialog" class="dlg wide"><h2>Training tables</h2><p class="muted small">Your own tables, kept with this campaign in your data. One per line: the line number is what you roll.</p>
    ${area('quirks', 'Trainer quirks', (tt.quirks || []).join('\n'), 6)}
    ${TT.SCENE_KEYS.map(k => area(`sc-${k}`, `Scenes: ${tt.sceneNames?.[k] || k}`, (tt.scenes?.[k] || []).join('\n'), k === 'general' ? 8 : 4)).join('')}
    ${area('acts', 'Activity Menu', TT.activitiesText(tt), 10, `Each line: ${TT.ACT_HEAD}. Kind is ability, skill, tool, language or weapon.`)}
    ${area('teacher', "Can't be self-trained (names to look for)", (tt.teacherOnly || []).join('\n'), 3)}
    <div class="row"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div></form>`;
  document.body.append(d);
  d.addEventListener('close', async () => {
    if (d.returnValue === 'ok') {
      const f = d.querySelector('form'), lines = n => f[n].value.split('\n').map(x => x.trim()).filter(Boolean);
      const next = TT.cleanTables({ quirks: lines('quirks'), scenes: Object.fromEntries(TT.SCENE_KEYS.map(k => [k, lines(`sc-${k}`)])), sceneNames: tt.sceneNames,
        activities: TT.activitiesFrom(f.acts.value), teacherOnly: lines('teacher') });
      const c = campaign(); c.trainingTables = next; await save('campaigns', c); toast('Training tables saved.'); openSettings();
    }
    d.remove();
  }, { once: true });
  d.showModal();
});
$('#brokerName').addEventListener('change', async e => { const c = campaign(); c.brokerName = e.target.value.trim(); await save('campaigns', c); render(); });

// Several lines of typed text, with indents and bullet lists (the suite's /core/text.js; plain lines if it can't load)
function txt(t) { return window.DMPText ? window.DMPText.textHTML(t) : `<div style="white-space:pre-wrap">${esc(t)}</div>`; }
import('/core/text.js').catch(() => {});

// ---------- the calendar editor
function openCalendar() {
  const f = $('#calForm'), cal = C.CAL;
  f.name.value = cal.name || ''; f.era.value = cal.era || '';
  f.months.value = cal.months.map(m => `${m.name}, ${m.length}`).join('\n');
  f.weekdays.value = cal.weekdays.join(', ');
  f.moons.value = (cal.moons || []).map(m => [m.name, m.cycle, m.color].filter(x => x != null && x !== '').join(', ')).join('\n');
  calHols = (cal.events || []).filter(e => e.kind !== 'astro').map(e => ({ ...e }));
  renderHolList();
  const md = doy => { let m = 0; while (m < cal.months.length - 1 && doy >= C.monthOffset(m + 1)) m++; return `${m + 1} ${doy - C.monthOffset(m) + 1}`; };
  for (const k of ['spring', 'summer', 'autumn', 'winter']) f[k].value = md(cal.seasons[k]);
  $('#calErr').hidden = true;
  $('#calDlg').showModal();
}
function readCalendar() {
  const f = $('#calForm'), err = [];
  const lines = t => t.split('\n').map(l => l.trim()).filter(Boolean);
  const months = lines(f.months.value).map(l => { const m = /^(.*?)[,\s]+(\d+)$/.exec(l); if (!m) err.push(`Month "${l}" needs a name and a number of days.`); return m ? { name: m[1].trim(), length: +m[2] } : null; }).filter(Boolean);
  if (!months.length) err.push('Add at least one month.');
  const weekdays = f.weekdays.value.split(',').map(x => x.trim()).filter(Boolean);
  if (!weekdays.length) err.push('Add at least one weekday.');
  const moons = lines(f.moons.value).map(l => { const p = l.split(',').map(x => x.trim()); const cyc = Number(p[1]); if (!p[0] || !(cyc > 0)) { err.push(`Moon "${l}" needs a name and days per cycle.`); return null; } return { name: p[0], cycle: cyc, shift: 0, color: p[2] || '#f4f1e8' }; }).filter(Boolean);
  const events = calHols.map(h => { const e = { ...h, kind: 'holiday' }; if (e.month >= months.length) { err.push(`${h.name} is in a month this calendar no longer has.`); return null; } e.day = Math.min(e.day, months[e.month].length); return e; }).filter(Boolean);
  const offs = []; let acc = 0; for (const m of months) { offs.push(acc); acc += m.length; }
  const seasons = {};
  for (const k of ['spring', 'summer', 'autumn', 'winter']) {
    const m = /^(\d+)\D+(\d+)$/.exec(f[k].value.trim());
    if (!m || !(+m[1] >= 1 && +m[1] <= months.length)) { err.push(`${k[0].toUpperCase() + k.slice(1)} needs a month number and a day, like "3 20".`); continue; }
    seasons[k] = offs[+m[1] - 1] + Math.min(+m[2], months[+m[1] - 1].length) - 1;
  }
  const names = { spring: 'Spring equinox', summer: 'Summer solstice', autumn: 'Autumn equinox', winter: 'Winter solstice' };
  const astro = Object.entries(seasons).map(([k, doy]) => { let mo = 0; while (mo < months.length - 1 && doy >= offs[mo + 1]) mo++; return { name: names[k], month: mo, day: doy - offs[mo] + 1, kind: 'astro' }; });
  return { err, cal: { name: f.name.value.trim(), era: f.era.value.trim(), weekdays, months, moons, events: [...astro, ...events], seasons } };
}
$('#calendarBtn').addEventListener('click', openCalendar);

// ---------- holidays: edited as cards in the calendar editor, each in its own small form
let calHols = [], holEditing = -1;
// The month names the calendar editor has right now (the DM may be changing them)
function editorMonths() {
  const names = $('#calForm').months.value.split('\n').map(l => l.trim()).filter(Boolean).map(l => (/^(.*?)[,\s]+(\d+)$/.exec(l) || [, l])[1].trim());
  return names.length ? names : C.CAL.months.map(m => m.name);
}
function holWhen(h, months = editorMonths()) {
  const n = Math.max(1, Number(h.every) || 1), len = Math.max(1, Number(h.days) || 1);
  return [`${months[h.month] || `Month ${h.month + 1}`} ${h.day}`, len > 1 ? `${len} days` : '', n > 1 ? `every ${n} years` : 'every year'].filter(Boolean).join(' · ');
}
function renderHolList() {
  const months = editorMonths();
  const order = calHols.map((h, i) => [h, i]).sort((a, b) => a[0].month - b[0].month || a[0].day - b[0].day);
  $('#holList').innerHTML = order.map(([h, i]) => `<div class="hol-card">
      <div class="hol-main"><b>${esc(h.name)}</b><span class="muted small">${esc(holWhen(h, months))}</span>
        ${h.who ? `<span class="small">Celebrated by ${esc(h.who)}</span>` : ''}
        ${h.description ? `<span class="small hol-snip">${esc(h.description)}</span>` : '<span class="small muted">No description yet</span>'}</div>
      <div class="hol-btns"><button type="button" class="btn small" data-hol-edit="${i}">Edit</button><button type="button" class="btn small" data-hol-del="${i}">Remove</button></div>
    </div>`).join('') || '<p class="muted small">No holidays yet.</p>';
}
function openHoliday(i) {
  holEditing = i;
  const f = $('#holForm'), h = i >= 0 ? calHols[i] : { name: '', month: 0, day: 1, days: 1, every: 1 };
  f.month.innerHTML = editorMonths().map((m, k) => `<option value="${k}">${esc(m)}</option>`).join('');
  f.name.value = h.name; f.month.value = String(Math.min(h.month, f.month.options.length - 1)); f.day.value = h.day; f.days.value = h.days || 1;
  const n = Math.max(1, Number(h.every) || 1);
  f.often.value = n > 1 ? 'n' : '1'; f.every.value = n > 1 ? n : 2; f.start.value = h.start || C.fromMinutes(now()).year;
  f.desc.value = h.description || ''; f.who.value = h.who || '';
  $('#holTitle').textContent = i >= 0 ? 'Edit holiday' : 'New holiday';
  $('#holErr').hidden = true; holOften();
  $('#holDlg').showModal(); f.name.focus();
}
function holOften() { const n = $('#holForm').often.value === 'n'; $('#holEveryF').hidden = !n; $('#holStartF').hidden = !n; }
$('#holForm').often.addEventListener('change', holOften);
$('#holForm').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); $('#holOk').click(); } });
$('#holAdd').addEventListener('click', () => openHoliday(-1));
$('#holList').addEventListener('click', async e => {
  const ed = e.target.closest('[data-hol-edit]'), del = e.target.closest('[data-hol-del]');
  if (ed) openHoliday(+ed.dataset.holEdit);
  if (del) { const h = calHols[+del.dataset.holDel]; if (await confirmBox(`Remove ${h.name}?`, 'It comes off the calendar when you save it.', 'Remove')) { calHols.splice(+del.dataset.holDel, 1); renderHolList(); } }
});
$('#holOk').addEventListener('click', () => {
  const f = $('#holForm'), err = [];
  const name = f.name.value.trim(), month = +f.month.value, months = $('#calForm').months.value;
  const lens = months.split('\n').map(l => l.trim()).filter(Boolean).map(l => +((/(\d+)$/.exec(l) || [])[1] || 0));
  const max = lens[month] || C.CAL.months[month]?.length || 31;
  const day = Math.floor(+f.day.value), days = Math.max(1, Math.floor(+f.days.value || 1));
  if (!name) err.push('Give it a name.');
  if (!(day >= 1 && day <= max)) err.push(`The day needs to be between 1 and ${max}.`);
  const every = f.often.value === 'n' ? Math.floor(+f.every.value) : 1;
  if (f.often.value === 'n' && !(every >= 2)) err.push('Every how many years needs to be 2 or more.');
  const start = Math.max(1, Math.floor(+f.start.value || 1));
  if (calHols.some((h, k) => k !== holEditing && h.name.toLowerCase() === name.toLowerCase())) err.push(`There's already a holiday called ${name}.`);
  if (err.length) { $('#holErr').textContent = err.join(' '); $('#holErr').hidden = false; return; }
  const h = { ...(holEditing >= 0 ? calHols[holEditing] : {}), name, month, day, kind: 'holiday' };
  if (days > 1) h.days = days; else delete h.days;
  if (every > 1) { h.every = every; h.start = start; } else { delete h.every; delete h.start; }
  const desc = f.desc.value.trim(), who = f.who.value.trim();
  if (desc) h.description = desc; else delete h.description;
  if (who) h.who = who; else delete h.who;
  if (holEditing >= 0) calHols[holEditing] = h; else calHols.push(h);
  $('#holDlg').close(); renderHolList();
});
// Month names changed in the editor: the cards follow
$('#calForm').months.addEventListener('input', () => renderHolList());

// Reading one: a holiday's name anywhere in the app opens its description
function showHoliday(name) {
  const e = C.CAL.events.find(x => x.name === name); if (!e) return;
  $('#holViewName').textContent = e.name;
  $('#holViewWhen').textContent = C.holidayWhen(e);
  $('#holViewWho').textContent = e.who ? `Celebrated by ${e.who}` : '';
  $('#holViewWho').hidden = !e.who;
  $('#holViewDesc').innerHTML = e.description ? txt(e.description) : '<p class="muted">No description yet. Add one in Settings, Calendar.</p>';
  $('#holView').showModal();
}
document.addEventListener('click', e => { const b = e.target.closest('[data-hol]'); if (b) { e.preventDefault(); e.stopPropagation(); showHoliday(b.dataset.hol); } }, true);
// Today's holidays and the ones coming up, shown above the session and calendar
function holidayBanner() {
  const d = C.fromMinutes(now());
  const today = C.eventsOn(d.month, d.day, d.year).filter(e => e.kind !== 'astro');
  const soon = C.upcoming(d.epoch, 14);
  if (!today.length && !soon.length) return '';
  const chip = (e, text) => `<button type="button" class="hol-chip" data-hol="${esc(e.name)}">${text}</button>`;
  return `<div class="hol-banner">${today.map(e => chip(e, `<b>Today:</b> ${esc(e.label)}`)).join('')}${soon.map(({ e, inDays }) => chip(e, `${esc(e.name)} ${inDays === 1 ? 'tomorrow' : `in ${inDays} days`}`)).join('')}</div>`;
}
$('#calSave').addEventListener('click', async () => {
  const { err, cal } = readCalendar();
  if (err.length) { $('#calErr').textContent = err.join(' '); $('#calErr').hidden = false; return; }
  const c = campaign(); c.calendar = cal; await save('campaigns', c);
  applyCalendar(); $('#calDlg').close(); state.calMonth = null; render(); openSettings(); toast('Calendar saved.');
});
$('#calDefault').addEventListener('click', async () => {
  const c = campaign(); c.calendar = JSON.parse(JSON.stringify(C.DEFAULT_CALENDAR)); await save('campaigns', c);
  applyCalendar(); $('#calDlg').close(); state.calMonth = null; render(); openSettings(); toast('Using the default calendar.');
});
// Two copies of the same campaign (each device started its own before syncing): fold one into the other.
function lastEdited(c) {
  let t = c.updatedAt || 0;
  for (const st of STORES) if (state[st]?.length) for (const r of state[st]) if (r.campaignId === c.id && (r.updatedAt || 0) > t) t = r.updatedAt;
  return t ? new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';
}
function campaignSummary(c) {
  const n = st => state[st].filter(x => x.campaignId === c.id && !x.deleted).length;
  const withNotes = state.sessions.filter(x => x.campaignId === c.id && !x.deleted && (x.notes || '').trim()).length;
  return `${n('sessions')} session${n('sessions') === 1 ? '' : 's'} (${withNotes} with notes), ${n('pcs')} characters, ${n('training')} training, in-game date ${C.fmtShort(c.current)}, last changed ${lastEdited(c)}`;
}
function renderCombine() {
  const others = state.campaigns.filter(c => !c.deleted && c.id !== state.campaignId && atThisTable(c));
  const box = $('#combineBox');
  if (!others.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<p class="small"><b>This campaign:</b> ${esc(campaign().name)} · ${esc(campaignSummary(campaign()))}</p>
    ${others.map(c => `<div class="combine-row"><span class="small"><b>${esc(c.name)}</b> · ${esc(campaignSummary(c))}</span>
      <button type="button" class="btn small" data-combine="${c.id}">Combine into this one</button></div>`).join('')}
    <p class="muted small">Combining moves the other copy's sessions, notes, training, diseases, item broker requests and cards into this campaign. Characters with the same name become one character. This campaign's in-game date and location are kept. The other copy is then removed, and sync carries the change to your other device.</p>`;
}
$('#combineBox').addEventListener('click', async e => {
  const b = e.target.closest('[data-combine]'); if (!b) return;
  const keep = campaign(), other = state.campaigns.find(c => c.id === b.dataset.combine);
  $('#settingsDlg').close();
  if (!(await confirmBox(`Combine "${other.name}" into this campaign?`, `Its sessions, notes, training, diseases and the rest move here, and characters with the same name are joined up. This campaign keeps its date (${C.fmtShort(keep.current)}).`, 'Combine'))) { openSettings(); return; }
  await combineCampaigns(keep, other);
  toast(`Combined. "${other.name}" is folded into this campaign.`);
  openSettings(); render();
});
async function combineCampaigns(keep, other) {
  flushSaves();
  // Characters: match by name, fill in anything the kept one is missing, and join their histories.
  const map = {};
  const keepPcs = state.pcs.filter(p => p.campaignId === keep.id && !p.deleted);
  for (const op of state.pcs.filter(p => p.campaignId === other.id && !p.deleted)) {
    const kp = keepPcs.find(p => fold(p.name) === fold(op.name));
    if (kp) {
      map[op.id] = kp.id;
      for (const k of ['ancestry', 'classes', 'player', 'maxHp', 'ac', 'pp', 'pi', 'immunity']) if ((kp[k] == null || kp[k] === '') && op[k] != null && op[k] !== '') kp[k] = op[k];
      const ids = new Set(kp.deaths.map(d => d.id)); kp.deaths = [...kp.deaths, ...op.deaths.filter(d => !ids.has(d.id))];
      if (!kp.favor?.spent && op.favor?.spent) kp.favor = op.favor;
      kp.learned = [...(kp.learned || []), ...(op.learned || [])];
      await save('pcs', kp);
      op.deleted = true; await save('pcs', op);
    } else { op.campaignId = keep.id; await save('pcs', op); map[op.id] = op.id; }
  }
  const re = id => map[id] || id;
  const keepNums = new Set(state.sessions.filter(x => x.campaignId === keep.id && !x.deleted).map(x => x.number));
  for (const s of state.sessions.filter(x => x.campaignId === other.id && !x.deleted)) {
    const empty = !s.notes && !s.shopping && !(s.inkIds || []).length;
    if (empty && keepNums.has(s.number)) { s.deleted = true; await save('sessions', s); continue; } // an empty duplicate
    s.campaignId = keep.id; s.party = (s.party || []).map(p => ({ ...p, pcId: re(p.pcId) })); s.absent = (s.absent || []).map(re);
    await save('sessions', s);
  }
  for (const st of ['cases', 'training', 'trades', 'cards']) {
    for (const r of state[st].filter(x => x.campaignId === other.id && !x.deleted)) { r.campaignId = keep.id; if (r.pcId) r.pcId = re(r.pcId); await save(st, r); }
  }
  for (const o of state.outbreaks.filter(x => x.campaignId === other.id && !x.deleted)) {
    if (o.random) { o.deleted = true; } else o.campaignId = keep.id; // rolled outbreaks belong to the old copy's dice
    await save('outbreaks', o);
  }
  other.deleted = true; await save('campaigns', other);
}

$('#deleteCampaignBtn').addEventListener('click', async () => {
  const c = campaign();
  $('#settingsDlg').close();
  if (!(await confirmBox(`Delete "${c.name}"?`, `This removes the whole campaign: ${campaignSummary(c)}. It's removed from your other device too when it syncs. A backup file is the only way to get it back.`, 'Delete campaign'))) { openSettings(); return; }
  flushSaves();
  for (const st of ['pcs', 'sessions', 'cases', 'training', 'trades', 'cards', 'outbreaks']) {
    for (const r of state[st].filter(x => x.campaignId === c.id && !x.deleted)) { r.deleted = true; await save(st, r); }
  }
  c.deleted = true; await save('campaigns', c);
  let next = state.campaigns.find(x => !x.deleted && atThisTable(x));
  if (!next) { next = { id: uid(), name: 'New campaign', current: c.current, createdAt: Date.now(), locationId: null, calendar: c.calendar }; await save('campaigns', next); }
  state.campaignId = next.id; await db.setMeta('campaignId', next.id);
  campaignChosen(next.id);
  state.sessionId = null; state.calMonth = null; state.calDay = null;
  toast(`"${c.name}" deleted.`); render(); openSettings();
});
$('#newCampaignBtn').addEventListener('click', async () => {
  // starts on the same in-game date, with the same calendar and the same optional systems as the current one
  const cur = campaign();
  const c = { id: uid(), name: 'New campaign', current: now(), createdAt: Date.now(), calendar: C.calendarData(), ...Object.fromEntries(OPTIONAL_KEYS.map(k => [k, cur?.[k] !== false])) };
  await save('campaigns', c); state.campaignId = c.id; await db.setMeta('campaignId', c.id);
  campaignChosen(c.id);
  state.sessionId = null; state.calMonth = null; openSettings(); render();
  toast('New campaign created. It starts on the same in-game date; change it from the clock.');
});
$('#themeSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-theme]'); if (!b) return;
  themePref = b.dataset.theme; try { localStorage.setItem('sn-theme', themePref); } catch (_) {}
  applyTheme(themePref); render();
});

// ---------- the suite: one campaign list and current campaign for every app, characters linked by permanent id,
// and what each player's sheet shows from here sent over the live link the moment it changes
const SWITCH_KEY = 'sn-campaign-switched'; // when this device last chose a campaign
const switchedAt = () => { try { return Number(localStorage.getItem(SWITCH_KEY)) || 0; } catch { return 0; } };
// This device picked a campaign: every app follows
async function campaignChosen(id) {
  try { localStorage.setItem(SWITCH_KEY, String(Date.now())); } catch { /* storage blocked */ }
  const { core, token } = suiteNow();
  if (core?.saveSuite && token) { try { await core.saveSuite(token, { current: id }); } catch { /* offline: goes up with the next sync */ } }
  linkParty(); publishSoon();
}
let campTimer = null;
function campaignsChanged() { clearTimeout(campTimer); campTimer = setTimeout(() => { pushCampaigns(); pushClock(); }, 1500); }
// Each campaign's in-game time goes to the suite, for apps that need the date (the shop's monthly restocks)
async function pushClock() {
  const { core, token } = suiteNow(); if (!core?.saveSuite || !token) return;
  const known = core.cachedSuite?.().clock || {};
  const clock = {};
  for (const c of state.campaigns) if (!c.deleted && c.current != null && known[c.id]?.now !== c.current) clock[c.id] = c.current;
  if (!Object.keys(clock).length) return;
  try { await core.saveSuite(token, { clock }); } catch { /* next time */ }
}
async function pushCampaigns() {
  const { core, token } = suiteNow(); if (!core?.saveSuite || !token) return;
  const list = state.campaigns.map(c => ({ id: c.id, name: c.name || '', deleted: !!c.deleted, updatedAt: c.updatedAt || c.createdAt || 1 }));
  const sig = JSON.stringify(list.map(c => [c.id, c.name, c.deleted]));
  let last = ''; try { last = localStorage.getItem('sn-campaigns-sent') || ''; } catch { /* */ }
  if (sig === last) return;
  try { await core.saveSuite(token, { campaigns: list }); localStorage.setItem('sn-campaigns-sent', sig); } catch { /* next time */ }
}
// After each sync: share campaigns, follow a campaign another app switched to, link the party, send to sheets
async function suiteSync(core, token) {
  await pushCampaigns();
  await pushClock();
  let s = await core.loadSuite(token);
  // this device switched campaigns while offline: tell the others now
  if (s?.current && s.current.id !== state.campaignId && switchedAt() > (s.current.at || 0)) s = await core.saveSuite(token, { current: state.campaignId });
  const cur = s?.current;
  if (cur?.id && cur.id !== state.campaignId && (cur.at || 0) > switchedAt() && state.campaigns.some(c => c.id === cur.id && !c.deleted)) {
    state.campaignId = cur.id; await db.setMeta('campaignId', cur.id);
    try { localStorage.setItem(SWITCH_KEY, String(cur.at)); } catch { /* */ }
    state.sessionId = null; state.calMonth = null; state.calDay = null;
    toast(`Switched to ${campaign()?.name || 'the current campaign'}, like your other apps.`);
    render();
  }
  try { await core.loadParty(token); } catch (e) { if (e.auth) throw e; }
  await linkParty();
  publishSoon();
}
const normName = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
// Each character in this campaign (from the Character Sheet) has one character here, tied by its permanent id.
// Older ones are tied once by name; missing ones are added; names follow the sheet.
async function linkParty() {
  const { core } = suiteNow(); if (!core?.party) return;
  const chars = core.party(state.campaignId);
  if (!chars.length) return;
  let changed = false;
  for (const ch of chars) {
    const mine = livePcs();
    let pc = mine.find(p => p.charId === ch.id);
    if (!pc) {
      const n = normName(ch.name), f = n.split(' ')[0];
      pc = mine.find(p => !p.charId && normName(p.name) === n) || (f ? mine.find(p => !p.charId && normName(p.name).split(' ')[0] === f) : null);
      if (pc) { pc.charId = ch.id; await save('pcs', pc); changed = true; }
    }
    if (!pc) {
      await save('pcs', newPc({ name: ch.name || 'Unnamed', charId: ch.id, ancestry: ch.race || '', classes: ch.classes || '', player: ch.player || '',
        maxHp: ch.maxHp || null, ac: ch.ac || null, pp: ch.pp || null, pi: ch.pi || null }));
      changed = true; continue;
    }
    if (ch.name && pc.name !== ch.name) { pc.name = ch.name; await save('pcs', pc); changed = true; }
  }
  // An "Unnamed" character added for a sheet that had no name and is no longer in the party: drop it
  const ids = new Set((core.cachedParty?.() || []).map(c => c.id));
  for (const pc of livePcs()) {
    if (!pc.charId || ids.has(pc.charId) || pc.name !== 'Unnamed' || (pc.arcs || []).length) continue;
    pc.deleted = true; await save('pcs', pc); changed = true;
  }
  if (changed) render();
}
// What each player's sheet shows from here (deaths, Favor of Fate, diseases, survival), sent when it changes
const sentSn = new Map();
let pubTimer = null;
function publishSoon() { clearTimeout(pubTimer); pubTimer = setTimeout(publishSheets, 400); }
async function publishSheets() {
  const { core } = suiteNow(); if (!core?.cachedParty) return;
  const [V, L] = await Promise.all([core.views?.(), core.live?.()]);
  if (!V || !L) return;
  const keys = new Map(core.cachedParty().filter(c => c.liveKey).map(c => [c.id, c.liveKey]));
  const sn = { diseases: state.diseases, cases: state.cases, loot: state.loot };
  for (const pc of state.pcs) {
    if (pc.deleted || !pc.charId || !keys.has(pc.charId)) continue;
    const view = V.snView(sn, pc), k = JSON.stringify(view);
    if (sentSn.get(pc.id) === k) continue;
    if (await L.channel(keys.get(pc.charId), 'sn', { sn: view })) sentSn.set(pc.id, k);
  }
  // the Table Rules you've shared, to every sheet in this campaign
  for (const pc of state.pcs) {
    if (pc.deleted || !pc.charId || !keys.has(pc.charId)) continue;
    const rules = sharedRules(pc.campaignId), k = JSON.stringify(rules);
    if (sentSn.get(`rules:${pc.id}`) === k) continue;
    if (await L.channel(keys.get(pc.charId), 'rules', { tableRules: rules })) sentSn.set(`rules:${pc.id}`, k);
  }
}

// The character sheet app publishes each sheet's Max HP, AC and Passive Perception; linked characters take them
async function partyFromSheets(data) {
  if (data?.app !== 'charsheet-party') return 0;
  let n = 0;
  for (const s of data.chars || []) {
    // the character tied to this sheet by its permanent id (or, before the suite, the sheet's own link)
    const p = state.pcs.find(x => !x.deleted && x.charId === s.id) || (s.snPcId && !state.pcs.some(x => x.charId) ? state.pcs.find(x => x.id === s.snPcId) : null);
    if (!p) continue;
    if (s.story) (state.sheetStory ||= new Map()).set(p.id, s.story); // Backstory and goals, for the Arcs tab
    let ch = false;
    for (const [k, v] of [['maxHp', s.maxHp], ['ac', s.ac], ['pp', s.pp], ['pi', s.pi]]) if (v && p[k] !== v) { p[k] = v; ch = true; }
    if (ch) { await save('pcs', p); n++; }
  }
  if (n) render();
  return n;
}

// Everything worth carrying between devices (the backup file and the Drive sync file are the same thing).
async function buildBackupData() {
  const data = { app: 'session-notes', version: 1, exported: new Date().toISOString() };
  for (const s of STORES) data[s] = await db.all(s);
  return data;
}

// Merge another device's data in; the newest edit of each record wins. Returns a short summary.
async function mergeBackupData(data) {
  if (data?.app !== 'session-notes') throw new Error('not ours');
  flushSaves();
  // A brand-new device still has the untouched starter campaign: drop it so the party isn't duplicated.
  const starter = state.campaigns.find(c => c.seed && !state.sessions.some(x => x.campaignId === c.id));
  let switched = false;
  if (starter && (data.campaigns || []).length && !data.campaigns.some(c => c.id === starter.id)) {
    for (const pc of state.pcs.filter(x => x.campaignId === starter.id)) await db.del('pcs', pc.id);
    await db.del('campaigns', starter.id);
    const keep = data.campaigns.find(c => !c.deleted && !c.seed) || data.campaigns[0];
    await db.setMeta('campaignId', keep.id);
    switched = true;
  }
  let added = 0, updated = 0;
  for (const s of STORES) {
    for (const rec of data[s] || []) {
      if (!rec?.id) continue;
      const cur = await db.get(s, rec.id);
      if (!cur) { await db.put(s, rec); added++; } else if ((rec.updatedAt || 0) > (cur.updatedAt || 0)) { await db.put(s, rec); updated++; }
    }
  }
  const changed = switched || added > 0 || updated > 0;
  if (changed) {
    await load();
    indexWeather();
    for (const w of data.weather || []) if (w.manual || w.rerolls) dropLaterWeather(w.locationId, w.epoch, w.campaignId);
    if (!state.sessions.some(x => x.id === state.sessionId && !x.deleted && x.campaignId === state.campaignId)) state.sessionId = latestSession()?.id || null;
    refreshAfterSync();
  }
  const parts = [];
  if (added) parts.push(`${added} new`);
  if (updated) parts.push(`${updated} updated`);
  return { changed, parts: parts.length ? parts : ['party set up from your other device'] };
}

// Don't yank the page out from under the pen: if you're writing, refresh once you stop.
let refreshPending = false;
function refreshAfterSync() {
  const a = document.activeElement;
  const busy = !$('#inkView').hidden || (a && $('#view').contains(a) && a.matches('input, textarea, select'));
  if (busy) { refreshPending = true; renderHeader(); return; }
  refreshPending = false; render();
}
document.addEventListener('focusout', () => setTimeout(() => {
  const a = document.activeElement;
  if (refreshPending && !(a && $('#view').contains(a) && a.matches('input, textarea, select')) && $('#inkView').hidden) { refreshPending = false; render(); }
}, 50));

$('#saveBackupBtn').addEventListener('click', async () => {
  const data = await buildBackupData();
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `session-notes-backup-${todayISO()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  try { localStorage.setItem('sn-lastBackup', String(Date.now())); } catch (_) {}
  openSettings(); toast('Backup file saved to your downloads.');
});
$('#loadBackupBtn').addEventListener('click', () => $('#backupFile').click());
$('#backupFile').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch (_) { return toast("That file isn't a Session Notes backup."); }
  try {
    const r = await mergeBackupData(data);
    render();
    toast(r.changed ? `Backup loaded: ${r.parts.join(', ')}.` : 'Backup loaded: everything was already up to date.');
  } catch (_) { toast("That file isn't a Session Notes backup."); }
});

// Never lose the last few words: save right away when the app is switched away or closed.
document.addEventListener('visibilitychange', () => { if (document.hidden) flushSaves(); });
window.addEventListener('pagehide', flushSaves);

// ---------- app updates: restart into the new version, but never in the middle of writing
function updateReady() {
  flushSaves();
  const a = document.activeElement;
  const busy = !$('#inkView').hidden || (a && a.matches && a.matches('input, textarea, select')) || document.querySelector('dialog[open]');
  if (!busy) { toast('Updating to the new version…'); setTimeout(() => location.reload(), 900); return; }
  const bar = $('#updateBar');
  bar.hidden = false;
  bar.querySelector('button').onclick = () => { flushSaves(); setTimeout(() => location.reload(), 300); };
}

// ---------- boot
(async function boot() {
  await load();
  indexWeather();
  await processCases();
  await rollOutbreaks();
  state.sessionId = latestSession()?.id || null;
  render();
  initSync({ toast, build: buildBackupData, merge: async d => { const r = await mergeBackupData(d); await keepSettingInData(); applyCalendar(); return r; }, fromSheets: partyFromSheets, suite: suiteSync });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    let hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then(reg => {
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
      $('#updateCheckBtn').onclick = async () => {
        if (!navigator.onLine) { toast("You're offline. Connect to the internet to check for updates."); return; }
        toast('Checking for updates…');
        try {
          await reg.update();
          const nw = reg.installing || reg.waiting;
          if (!nw) { toast(`You have the newest version (${APP_VERSION}).`); return; }
          toast('Downloading the update…');
          // When it's ready, the app restarts into it on its own.
        } catch (_) { toast("Couldn't reach the app's website. Try again in a minute."); }
      };
    }).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) { hadController = true; return; } // first install, nothing to refresh
      updateReady();
    });
  }
})();

/* ---------- Character arcs: one personal arc per character, running alongside the campaign ----------
   Kept on the character (pc.arcs), so they sync with the rest; only ever one that isn't Complete. Finished arcs stay
   as a record, and a new one can start after. Beats are the planned steps: a one-time beat is ticked off once (with the
   session it happened in); a repeatable one is used again and again (each use logged). Other characters can be
   involved in an arc, but it stays its own character's story. Players never see any of it. */
const ARC_STATUS = { not: 'Not started', active: 'In progress', done: 'Complete' };
const arcsOf = pc => (pc.arcs ||= []);
const curArc = pc => arcsOf(pc).find(a => a.status !== 'done') || null;
const lastArc = pc => curArc(pc) || arcsOf(pc).at(-1) || null;
// Phases group an arc's beats (Phase 1, Phase 2…). Beats not in a phase come first.
const phasesOf = a => a.phases || [];
const phaseOf = (a, b) => phasesOf(a).find(p => p.id === b.phase) || null;
const phaseIx = (a, b) => { const i = phasesOf(a).findIndex(p => p.id === b.phase); return i < 0 ? -1 : i; };
const ordered = a => (a.beats || []).map((b, i) => ({ b, i })).sort((x, y) => phaseIx(a, x.b) - phaseIx(a, y.b) || x.i - y.i).map(x => x.b);
const phaseClosed = (a, b) => !!phaseOf(a, b)?.done; // its phase is marked complete
const oneTime = a => ordered(a).filter(b => !b.repeat && (b.done || !phaseClosed(a, b)));
const arcProgress = a => ({ done: oneTime(a).filter(b => b.done).length, all: oneTime(a).length });
const nextBeat = a => oneTime(a).find(b => !b.done) || null;
const phaseTag = (a, b) => { const p = phaseOf(a, b); return p ? `<span class="phase-tag">${esc(p.name || 'Phase')}</span> ` : ''; };
const sessName = id => { const s = state.sessions.find(x => x.id === id); return s ? `session ${s.number}` : 'an earlier session'; };
const arcStatusTag = a => `<span class="pill arc-${a ? a.status : 'none'}">${a ? ARC_STATUS[a.status] : 'No arc yet'}</span>`;
// The session a beat happens in: the one in progress, else the latest
const beatSession = () => { const s = latestSession(); return s ? s.id : ''; };
// Arcs someone else owns that this character is part of
const involvedIn = pc => activePcs().filter(o => o.id !== pc.id).map(o => ({ o, a: curArc(o) })).filter(x => x.a && (x.a.involved || []).includes(pc.id));

function viewArcs() {
  const pc = state.arcPc && state.pcs.find(p => p.id === state.arcPc && !p.deleted);
  if (pc) return arcDetail(pc);
  const pcs = activePcs();
  return `<section class="card"><div class="card-head"><h2>Character arcs</h2><span class="muted small">One personal arc for each character, running alongside the campaign. Only you see these.</span></div>
    ${pcs.length ? `<div class="arc-grid">${pcs.map(p => {
      const a = lastArc(p), pr = a ? arcProgress(a) : null, nb = a && a.status !== 'done' ? nextBeat(a) : null, inv = involvedIn(p);
      return `<button class="arc-card" data-arc="open" data-id="${p.id}">
        <span class="arc-top"><b>${esc(p.name)}</b>${arcStatusTag(a)}</span>
        ${a ? `<span class="arc-title">${esc(a.title || 'Untitled arc')}</span>${pr.all ? `<span class="arc-bar" aria-label="${pr.done} of ${pr.all} beats"><i style="width:${Math.round(pr.done / pr.all * 100)}%"></i></span><span class="muted small">${pr.done} of ${pr.all} beats</span>` : ''}
          ${nb ? `<span class="small">Next: ${esc(nb.text || 'Untitled beat')}</span>` : ''}` : '<span class="muted small">Tap to start their arc.</span>'}
        ${inv.length ? `<span class="muted small">Also in: ${inv.map(x => esc(`${x.o.name}'s arc`)).join(', ')}</span>` : ''}
      </button>`;
    }).join('')}</div>` : '<p class="muted">No active characters yet. They come from the Character Sheet app, or add them on the Party tab.</p>'}</section>`;
}

function arcDetail(pc) {
  let a = curArc(pc);
  const story = state.sheetStory?.get(pc.id) || {};
  const past = arcsOf(pc).filter(x => x !== a && x.status === 'done');
  const others = activePcs().filter(o => o.id !== pc.id);
  const block = (label, t) => (t ? `<h3>${label}</h3><div class="arc-story">${txt(t)}</div>` : '');
  const beatRow = (b, i) => {
    const uses = b.used || [];
    return `<li class="beat ${b.done ? 'done' : ''}" data-beat="${b.id}">
      <span class="beat-n">${i + 1}</span>
      <textarea class="grow" rows="1" data-beat-text="${b.id}" placeholder="What happens: a scene, a clue, a choice…">${esc(b.text || '')}</textarea>
      <span class="beat-side">
        <label class="small"><input type="checkbox" data-beat-rep="${b.id}" ${b.repeat ? 'checked' : ''}> Can be used more than once</label>
        ${b.repeat
          ? `<span class="small">${uses.length ? `Used ${uses.length} time${uses.length > 1 ? 's' : ''}: ${uses.map(u => esc(sessName(u.s))).join(', ')}` : 'Not used yet'}</span>
             <span class="row-btns"><button class="btn small" data-arc="use" data-id="${b.id}">Used again</button>${uses.length ? `<button class="btn small ghost" data-arc="unuse" data-id="${b.id}">Undo</button>` : ''}</span>`
          : b.done ? `<span class="small">✓ Done in ${esc(sessName(b.done.s))}</span><button class="btn small ghost" data-arc="undone" data-id="${b.id}">Not done</button>`
          : `<button class="btn small" data-arc="done" data-id="${b.id}">Done</button>`}
        ${String(b.read || '').trim() ? `<button class="btn small" data-arc="read" data-id="${b.id}">Read</button>` : ''}
        ${phasesOf(a).length ? `<label class="small beat-phase">Phase <select data-beat-phase="${b.id}"><option value="">None</option>${phasesOf(a).map(p => `<option value="${p.id}" ${b.phase === p.id ? 'selected' : ''}>${esc(p.name || 'Phase')}</option>`).join('')}</select></label>` : ''}
        <span class="row-btns"><button class="icon-btn" data-arc="up" data-id="${b.id}" aria-label="Move up">↑</button><button class="icon-btn" data-arc="down" data-id="${b.id}" aria-label="Move down">↓</button><button class="icon-btn" data-arc="del-beat" data-id="${b.id}" aria-label="Remove this beat">✕</button></span>
      </span>
      <details class="beat-more" data-beat-more="${b.id}" ${beatOpen.has(b.id) ? 'open' : ''}><summary>Read-aloud and DM notes${[b.read, b.dm].some(x => String(x || '').trim()) ? ` <span class="muted small">(${[String(b.read || '').trim() && 'read-aloud', String(b.dm || '').trim() && 'notes'].filter(Boolean).join(', ')})</span>` : ''}</summary>
        <label class="field"><span>Read-aloud (what you read to the table)</span><textarea class="grow readaloud" rows="4" data-beat-read="${b.id}" placeholder="The fire gutters. A raven lands on the sill and speaks your name…">${esc(b.read || '')}</textarea></label>
        <label class="field"><span>DM notes (what's really going on, what if they ask…)</span><textarea class="grow" rows="3" data-beat-dm="${b.id}">${esc(b.dm || '')}</textarea></label>
      </details></li>`;
  };
  return `<article class="arc-page" data-arcpc="${pc.id}">
    <div class="row"><button class="btn small" data-arc="back">← All arcs</button></div>
    <div class="arc-cols">
      <section class="card">
        <div class="card-head"><h2>${esc(pc.name)}'s arc</h2>${a ? arcStatusTag(a) : ''}</div>
        ${a ? `
          <label class="field"><span>Title</span><input data-arcf="title" value="${esc(a.title || '')}" placeholder="The Raven's Debt" autocomplete="off"></label>
          <label class="field"><span>Status</span><select data-arcf="status">${Object.entries(ARC_STATUS).map(([k, n]) => `<option value="${k}" ${a.status === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
          <label class="field"><span>What it's about, and where it's heading</span><textarea class="grow" rows="3" data-arcf="summary">${esc(a.summary || '')}</textarea></label>
          <h3>Beats ${(() => { const p = arcProgress(a); return p.all ? `<span class="muted small">${p.done} of ${p.all} done</span>` : ''; })()}</h3>
          ${beatsHTML(a, beatRow)}
          ${others.length ? `<h3>Also involved</h3><p class="muted small">Other characters with a part to play. It stays ${esc(pc.name)}'s story.</p><div class="chips">${others.map(o => `<label class="chip"><input type="checkbox" data-arc-inv="${o.id}" ${(a.involved || []).includes(o.id) ? 'checked' : ''}> ${esc(o.name)}</label>`).join('')}</div>` : ''}
          <label class="field"><span>Notes (secrets, ideas, what's been foreshadowed)</span><textarea class="grow" rows="3" data-arcf="notes">${esc(a.notes || '')}</textarea></label>
          <div class="row"><span class="push"></span><button class="btn small danger" data-arc="del-arc">Delete this arc</button></div>`
        : `<p>${past.length ? `${esc(pc.name)}'s last arc is complete.` : `${esc(pc.name)} doesn't have an arc yet.`}</p><button class="btn primary" data-arc="new">${past.length ? 'Start their next arc' : 'Start their arc'}</button>`}
      </section>
      <aside class="card arc-side">
        <h2>From ${esc(pc.name)}'s sheet</h2>
        ${block('Backstory', story.backstory)}${block('Player goals for the character', story.goalsPlayer)}${block('Character goals', story.goalsChar)}
        ${story.backstory || story.goalsPlayer || story.goalsChar ? '' : `<p class="muted small">Nothing yet. These come from the Character tab of ${esc(pc.name)}'s sheet in the Character Sheet app (Backstory, Player goals, Character goals), once it's synced.</p>`}
        ${involvedIn(pc).length ? `<h3>Involved in</h3><ul>${involvedIn(pc).map(x => `<li><a href="#" data-arc="open" data-id="${x.o.id}">${esc(x.o.name)}'s arc${x.a.title ? `: ${esc(x.a.title)}` : ''}</a></li>`).join('')}</ul>` : ''}
        ${past.length ? `<h3>Finished arcs</h3>${past.slice().reverse().map(x => `<details class="arc-past"><summary>${esc(x.title || 'Untitled arc')}</summary>${x.summary ? txt(x.summary) : ''}<ol>${ordered(x).map(b => `<li>${phaseTag(x, b)}${esc(b.text || '')}${b.done ? ` <span class="muted small">(${esc(sessName(b.done.s))})</span>` : ''}${b.repeat ? ` <span class="muted small">(used ${(b.used || []).length}×)</span>` : ''}</li>`).join('')}</ol>${x.notes ? txt(x.notes) : ''}</details>`).join('')}` : ''}
      </aside>
    </div></article>`;
}

// The beats, grouped by phase when the arc has phases
function beatsHTML(a, beatRow) {
  const all = ordered(a), ph = phasesOf(a);
  if (!ph.length) return `<ol class="beats">${all.map(beatRow).join('') || '<li class="muted">No beats yet: add the steps you have in mind.</li>'}</ol>
    <div class="row-btns"><button class="btn small" data-arc="add-beat">+ Add a beat</button><button class="btn small ghost" data-arc="add-phase">+ Group beats into phases</button></div>`;
  let n = 0;
  const loose = all.filter(b => !phaseOf(a, b));
  const group = (p, list, i) => {
    const one = list.filter(b => !b.repeat), done = one.filter(b => b.done).length, closed = !!p?.done;
    // folded: what you chose for it, else folded once it's complete
    const hide = p ? (p.min ?? closed) : !!a.looseMin;
    return `<section class="phase ${closed || (one.length && done === one.length) ? 'phase-done' : ''}">
      <div class="phase-head"><button class="icon-btn phase-fold" data-arc="phase-fold" data-id="${p ? p.id : ''}" aria-expanded="${!hide}" aria-label="${hide ? 'Expand' : 'Minimize'} this phase" title="${hide ? 'Expand' : 'Minimize'}">${hide ? '▸' : '▾'}</button>${p
        ? `<input class="phase-name" data-phase-name="${p.id}" value="${esc(p.name || '')}" placeholder="Phase ${i + 1}" aria-label="Phase name" autocomplete="off">
           <span class="muted small">${closed ? `<span class="pill arc-done">Complete</span> ${esc(sessName(p.done.s))}${one.length ? ` · ${done} of ${one.length} beats done` : ''}` : one.length ? `${done} of ${one.length} done` : ''}</span>
           ${closed ? `<button class="btn small ghost" data-arc="phase-open" data-id="${p.id}">Reopen</button>` : `<button class="btn small" data-arc="phase-done" data-id="${p.id}">Mark complete</button>`}
           <span class="row-btns"><button class="icon-btn" data-arc="phase-up" data-id="${p.id}" aria-label="Move phase up" ${i ? '' : 'disabled'}>↑</button><button class="icon-btn" data-arc="phase-down" data-id="${p.id}" aria-label="Move phase down" ${i < ph.length - 1 ? '' : 'disabled'}>↓</button><button class="icon-btn" data-arc="del-phase" data-id="${p.id}" aria-label="Remove this phase">✕</button></span>`
        : '<b class="phase-loose">Not in a phase</b>'}${hide ? `<span class="muted small phase-sum">${list.length} beat${list.length === 1 ? '' : 's'}</span>` : ''}</div>
      ${hide ? (n += list.length, '') : `<ol class="beats" start="${n + 1}">${list.map(b => beatRow(b, n++)).join('') || '<li class="muted small">No beats in this phase yet.</li>'}</ol>`}
      ${p && !closed && !hide ? `<button class="btn small" data-arc="add-beat" data-phase="${p.id}">+ Add a beat to ${esc(p.name || `Phase ${i + 1}`)}</button>` : ''}
    </section>`;
  };
  return `${loose.length ? group(null, loose, -1) : ''}${ph.map((p, i) => group(p, all.filter(b => b.phase === p.id), i)).join('')}
    <button class="btn small ghost" data-arc="add-phase">+ Add a phase</button>`;
}
const beatOpen = new Set();
// which beats have their read-aloud and notes open
const readBtn = (p, b) => (String(b.read || '').trim() ? `<button class="btn small" data-arc="read" data-pc-arc="${p.id}" data-id="${b.id}">Read</button>` : '');

// A beat's read-aloud, big and easy to read off the tablet at the table. Only you see it.
function readAloud(pc, a, beat) {
  document.getElementById('readDlg')?.remove();
  const d = document.createElement('dialog'); d.id = 'readDlg'; d.className = 'read-dlg';
  const paint = () => {
    const uses = beat.used || [];
    d.innerHTML = `<div class="read-head"><div><span class="muted small">${esc(pc.name)}${a.title ? ` · ${esc(a.title)}` : ''}</span><h2>${esc(beat.text || 'Untitled beat')}</h2></div><button class="icon-btn" data-rd="close" aria-label="Close">✕</button></div>
      <div class="read-box">${txt(beat.read || '')}</div>
      ${String(beat.dm || '').trim() ? `<details class="read-dm"><summary>DM notes</summary>${txt(beat.dm)}</details>` : ''}
      <div class="row read-foot"><span class="muted small">${beat.repeat ? (uses.length ? `Used ${uses.length} time${uses.length > 1 ? 's' : ''}` : 'Not used yet') : beat.done ? `✓ Done in ${esc(sessName(beat.done.s))}` : ''}</span><span class="push"></span>
        ${beat.repeat ? '<button class="btn primary" data-rd="use">Used again</button>' : beat.done ? '' : '<button class="btn primary" data-rd="done">Done</button>'}
        <button class="btn" data-rd="close">Close</button></div>`;
  };
  paint();
  d.addEventListener('click', async e => {
    const b = e.target.closest('[data-rd]');
    if (!b) { if (e.target === d) d.close(); return; }
    if (b.dataset.rd === 'close') return d.close();
    if (b.dataset.rd === 'done') { beat.done = { s: beatSession(), at: Date.now() }; if (a.status === 'not') a.status = 'active'; }
    if (b.dataset.rd === 'use') { (beat.used ||= []).push({ s: beatSession(), at: Date.now() }); if (a.status === 'not') a.status = 'active'; }
    await save('pcs', pc); render(); d.close();
    toast(`${pc.name}'s arc: "${beat.text || 'beat'}" ${b.dataset.rd === 'use' ? 'used again' : 'done'}.`);
  });
  d.addEventListener('close', () => d.remove());
  document.body.append(d); d.showModal();
}

// On the session page: each arc in progress, its next beat and any repeatable ones
function arcReminder() {
  const list = activePcs().map(p => ({ p, a: curArc(p) })).filter(x => x.a && x.a.status === 'active');
  if (!list.length) return '';
  return `<section class="card" id="sec-arcs"><div class="card-head"><h2>Character arcs</h2><span class="muted small">What's next in each one. Tick a beat off when it happens.</span></div>
    <ul class="arc-remind">${list.map(({ p, a }) => {
      const nb = nextBeat(a), reps = (a.beats || []).filter(b => b.repeat);
      return `<li><b>${esc(p.name)}</b>${a.title ? ` · ${esc(a.title)}` : ''}
        ${nb ? `<div class="arc-next"><span>Next: ${phaseTag(a, nb)}${esc(nb.text || 'Untitled beat')}</span><span class="row-btns">${readBtn(p, nb)}<button class="btn small" data-arc="done" data-pc-arc="${p.id}" data-id="${nb.id}">Done</button></span></div>` : '<div class="muted small">No beats left to tick off.</div>'}
        ${reps.filter(b => !phaseClosed(a, b)).map(b => `<div class="arc-next"><span class="muted">Any time: ${esc(b.text || 'Untitled beat')}${(b.used || []).length ? ` (used ${(b.used || []).length}×)` : ''}</span><span class="row-btns">${readBtn(p, b)}<button class="btn small ghost" data-arc="use" data-pc-arc="${p.id}" data-id="${b.id}">Used again</button></span></div>`).join('')}
      </li>`;
    }).join('')}</ul><p class="small"><a href="#" data-arc="goto">All arcs</a></p></section>`;
}

// Several lines of typed text, with indents and lists (the suite's /core/text.js) — defined above as txt()
function arcCtx(el) {
  const id = el.dataset.pcArc || el.closest('[data-arcpc]')?.dataset.arcpc;
  const pc = id && state.pcs.find(p => p.id === id); if (!pc) return {};
  return { pc, a: curArc(pc) };
}
$('#view').addEventListener('click', async e => {
  const b = e.target.closest('[data-arc]'); if (!b) return;
  e.preventDefault();
  const act = b.dataset.arc;
  if (act === 'open') { state.view = 'arcs'; state.arcPc = b.dataset.id; render(); window.scrollTo(0, 0); return; }
  if (act === 'back') { state.arcPc = null; render(); return; }
  if (act === 'goto') { state.view = 'arcs'; state.arcPc = null; document.querySelectorAll('.tabs [data-view]').forEach(t => t.setAttribute('aria-selected', String(t.dataset.view === 'arcs'))); render(); window.scrollTo(0, 0); return; }
  const { pc, a } = arcCtx(b); if (!pc) return;
  const beat = a && (a.beats || []).find(x => x.id === b.dataset.id);
  if (act === 'read') { if (beat) readAloud(pc, a, beat); return; }
  switch (act) {
    case 'new': arcsOf(pc).push({ id: uid(), title: '', status: 'not', summary: '', beats: [], involved: [], notes: '', createdAt: Date.now() }); break;
    case 'add-beat': { if (!a) return; const nb = { id: uid(), text: '', repeat: false, phase: b.dataset.phase || '' }; (a.beats ||= []).push(nb); await save('pcs', pc); render(); document.querySelector(`[data-beat-text="${nb.id}"]`)?.focus({ preventScroll: true }); return; }
    case 'add-phase': {
      if (!a) return;
      const first = !phasesOf(a).length, p = { id: uid(), name: `Phase ${phasesOf(a).length + 1}` };
      (a.phases ||= []).push(p);
      if (first) for (const x of a.beats || []) x.phase = p.id; // the beats you already have start in Phase 1
      break;
    }
    case 'phase-done': case 'phase-open': {
      const p = phasesOf(a).find(x => x.id === b.dataset.id); if (!p) return;
      if (act === 'phase-done') {
        const left = (a.beats || []).filter(x => x.phase === p.id && !x.repeat && !x.done).length;
        if (left && !(await confirmBox(`Mark ${p.name || 'this phase'} complete?`, `${left} beat${left > 1 ? 's' : ''} in it ${left > 1 ? "aren't" : "isn't"} done. ${left > 1 ? 'They stay' : 'It stays'} in the arc, but won't come up as next.`, 'Mark complete'))) return;
        p.done = { s: beatSession(), at: Date.now() }; delete p.min;
        if (a.status === 'not') a.status = 'active';
        toast(`${p.name || 'Phase'} complete.`);
      } else { p.done = null; delete p.min; }
      break;
    }
    case 'phase-fold': {
      const p = phasesOf(a).find(x => x.id === b.dataset.id);
      if (p) p.min = !(p.min ?? !!p.done); else a.looseMin = !a.looseMin;
      break;
    }
    case 'phase-up': case 'phase-down': {
      const ph = phasesOf(a), i = ph.findIndex(p => p.id === b.dataset.id), j = i + (act === 'phase-up' ? -1 : 1);
      if (i < 0 || j < 0 || j >= ph.length) return; [ph[i], ph[j]] = [ph[j], ph[i]]; break;
    }
    case 'del-phase': {
      const p = phasesOf(a).find(x => x.id === b.dataset.id); if (!p) return;
      const inIt = (a.beats || []).filter(x => x.phase === p.id);
      if (!(await confirmBox(`Remove ${p.name || 'this phase'}?`, inIt.length ? `Its ${inIt.length} beat${inIt.length > 1 ? 's stay' : ' stays'} in the arc, without a phase.` : 'It has no beats.', 'Remove'))) return;
      inIt.forEach(x => { x.phase = ''; });
      a.phases = a.phases.filter(x => x !== p); break;
    }
    case 'del-beat': if (!beat) return; if (beat.text && !(await confirmBox('Remove this beat?', beat.text, 'Remove'))) return; a.beats = a.beats.filter(x => x !== beat); break;
    case 'up': case 'down': {
      // move within its phase
      if (!beat) return;
      const same = ordered(a).filter(x => (phaseOf(a, x)?.id || '') === (phaseOf(a, beat)?.id || ''));
      const k = same.indexOf(beat), other = same[k + (act === 'up' ? -1 : 1)]; if (!other) return;
      const i = a.beats.indexOf(beat), j = a.beats.indexOf(other); [a.beats[i], a.beats[j]] = [a.beats[j], a.beats[i]]; break;
    }
    case 'done': if (!beat) return; beat.done = { s: beatSession(), at: Date.now() }; if (a.status === 'not') a.status = 'active'; toast(`${pc.name}'s arc: "${beat.text || 'beat'}" done.`); break;
    case 'undone': if (!beat) return; delete beat.done; break;
    case 'use': if (!beat) return; (beat.used ||= []).push({ s: beatSession(), at: Date.now() }); if (a.status === 'not') a.status = 'active'; toast(`${pc.name}'s arc: "${beat.text || 'beat'}" used.`); break;
    case 'unuse': if (!beat) return; (beat.used || []).pop(); break;
    case 'del-arc': if (!a) return; if (!(await confirmBox(`Delete ${pc.name}'s arc?`, 'Its beats and notes go too. This can\'t be undone.', 'Delete'))) return; pc.arcs = arcsOf(pc).filter(x => x !== a); break;
    default: return;
  }
  await save('pcs', pc); render();
});
$('#view').addEventListener('input', e => {
  const t = e.target, { pc, a } = arcCtx(t); if (!pc || !a) return;
  if (t.dataset.arcf && t.dataset.arcf !== 'status') { a[t.dataset.arcf] = t.value; saveSoon('pcs', pc); }
  if (t.dataset.beatText) { const b = a.beats.find(x => x.id === t.dataset.beatText); if (b) { b.text = t.value; saveSoon('pcs', pc); } }
  if (t.dataset.phaseName) { const p = phasesOf(a).find(x => x.id === t.dataset.phaseName); if (p) { p.name = t.value; saveSoon('pcs', pc); } }
  if (t.dataset.beatRead || t.dataset.beatDm) { const b = a.beats.find(x => x.id === (t.dataset.beatRead || t.dataset.beatDm)); if (b) { b[t.dataset.beatRead ? 'read' : 'dm'] = t.value; saveSoon('pcs', pc, 1000); } }
});
$('#view').addEventListener('change', async e => {
  const t = e.target, { pc, a } = arcCtx(t); if (!pc || !a) return;
  if (t.dataset.arcf === 'status') { a.status = t.value; if (t.value === 'done') a.completedAt = Date.now(); await save('pcs', pc); render(); return; }
  if (t.dataset.beatPhase !== undefined) { const b = a.beats.find(x => x.id === t.dataset.beatPhase); if (b) { b.phase = t.value; await save('pcs', pc); render(); } return; }
  if (t.dataset.beatRep) { const b = a.beats.find(x => x.id === t.dataset.beatRep); if (b) { b.repeat = t.checked; await save('pcs', pc); render(); } return; }
  if (t.dataset.arcInv) { const set = new Set(a.involved || []); if (t.checked) set.add(t.dataset.arcInv); else set.delete(t.dataset.arcInv); a.involved = [...set]; await save('pcs', pc); }
});

/* ---------- Slides: sets of slides for the table screen, and Table Rules for the players' sheets ----------
   Each set belongs to a campaign and syncs with the rest of your notes (it lives in your Drive, never in the app's
   code). A slide has a title, text and an optional picture. "Show on table screen" puts a slide on the Bestiary's
   player view (opened on this same device, like a monster's picture) until you go back to combat.
   A set can also have its own Table Rules write-up. Only sets you switch on go to the players' sheets, where a
   new or changed write-up is marked Updated until they open it. Players never see anything else here. */
const liveSets = () => state.slides.filter(s => !s.deleted && s.campaignId === state.campaignId).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || 0) - (b.createdAt || 0));
const setById = id => state.slides.find(s => s.id === id && !s.deleted);
// What the players' sheets get: the shared write-ups, in your order
function sharedRules(campaignId) {
  return state.slides.filter(s => !s.deleted && s.campaignId === campaignId && s.rules?.on && String(s.rules.text || '').trim())
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || 0) - (b.createdAt || 0))
    .map(s => ({ id: s.id, title: s.title || 'Table rule', text: s.rules.text, at: s.rules.at || s.updatedAt || 0 }));
}

function viewSlides() {
  const set = state.slideSet && setById(state.slideSet);
  if (set) return slideEditor(set);
  const sets = liveSets();
  return `<section class="card"><div class="card-head"><h2>Slides</h2><span class="muted small">Show new or changed rules on the table screen. Any set can also go on the players' sheets, on a Table Rules tab.</span></div>
    ${sets.length ? `<ul class="slide-sets">${sets.map((s, i) => `<li class="slide-set">
      <button class="slide-set-open" data-sl="open" data-id="${s.id}">
        <b>${esc(s.title || 'Untitled set')}</b>
        <span class="muted small">${(s.slides || []).length} slide${(s.slides || []).length === 1 ? '' : 's'}${s.rules?.on ? ' · <span class="pill arc-active">On players\' sheets</span>' : ''}</span>
      </button>
      <span class="row-btns">
        <button class="btn small primary" data-sl="show" data-id="${s.id}" ${(s.slides || []).length ? '' : 'disabled'}>Show on table screen</button>
        <button class="icon-btn" data-sl="set-up" data-id="${s.id}" aria-label="Move up" ${i ? '' : 'disabled'}>↑</button>
        <button class="icon-btn" data-sl="set-down" data-id="${s.id}" aria-label="Move down" ${i < sets.length - 1 ? '' : 'disabled'}>↓</button>
      </span></li>`).join('')}</ul>` : '<p class="muted">No slides yet. Make a set for a new rule, a change, or anything you want the table to see.</p>'}
    <button class="btn" data-sl="new">+ New set of slides</button>
    <p class="muted small slide-tip">The table screen is the Bestiary's player view. Open it on this same device (Bestiary, combat tracker, Player view), and your slides show there.</p></section>`;
}

function slideEditor(s) {
  const slides = s.slides || [];
  const one = (sl, i) => `<li class="slide-ed" data-slide="${sl.id}">
    <div class="slide-ed-head"><b>Slide ${i + 1}</b><span class="row-btns">
      <button class="btn small" data-sl="show" data-id="${s.id}" data-at="${i}">Show this one</button>
      <button class="icon-btn" data-sl="up" data-id="${sl.id}" aria-label="Move up" ${i ? '' : 'disabled'}>↑</button>
      <button class="icon-btn" data-sl="down" data-id="${sl.id}" aria-label="Move down" ${i < slides.length - 1 ? '' : 'disabled'}>↓</button>
      <button class="icon-btn" data-sl="del" data-id="${sl.id}" aria-label="Remove this slide">✕</button></span></div>
    <label class="field"><span>Title</span><input data-slf="title" data-id="${sl.id}" value="${esc(sl.title || '')}" placeholder="Notches" autocomplete="off"></label>
    <label class="field"><span>Text (leave it empty for a picture-only slide)</span><textarea class="grow" rows="3" data-slf="text" data-id="${sl.id}" placeholder="- A natural 1 on an attack notches your weapon&#10;- At the limit, it breaks">${esc(sl.text || '')}</textarea></label>
    <div class="slide-pic">${sl.img
      ? `<img src="${esc(sl.img)}" alt=""><span class="row-btns"><label class="btn small">Change picture<input type="file" accept="image/*" data-slpic="${sl.id}" hidden></label><button class="btn small ghost" data-sl="nopic" data-id="${sl.id}">Remove picture</button></span>`
      : `<label class="btn small">Add a picture<input type="file" accept="image/*" data-slpic="${sl.id}" hidden></label><span class="muted small">Optional</span>`}</div>
  </li>`;
  const r = s.rules || {};
  return `<article class="slide-page" data-slset="${s.id}">
    <div class="row"><button class="btn small" data-sl="back">← All slides</button><span class="push"></span>
      <button class="btn small primary" data-sl="show" data-id="${s.id}" ${slides.length ? '' : 'disabled'}>Show on table screen</button></div>
    <section class="card">
      <label class="field"><span>Name of this set</span><input data-sls="title" value="${esc(s.title || '')}" placeholder="Notches: how weapons and armor wear down" autocomplete="off"></label>
      <ol class="slide-list">${slides.map(one).join('') || '<li class="muted">No slides yet.</li>'}</ol>
      <button class="btn small" data-sl="add">+ Add a slide</button>
    </section>
    <section class="card">
      <div class="card-head"><h2>Table Rules write-up</h2></div>
      <label class="chip"><input type="checkbox" data-sls="share" ${r.on ? 'checked' : ''}> Show on players' sheets</label>
      <p class="muted small">Players see this write-up on the Table Rules tab of their sheets, only while this is switched on. It's separate from the slides, so it can say more. When you change it, they see it marked Updated.</p>
      <label class="field"><span>Write-up</span><textarea class="grow" rows="6" data-sls="rules" placeholder="The full rule, with examples and exact numbers">${esc(r.text || '')}</textarea></label>
      ${slides.length && !String(r.text || '').trim() ? '<button class="btn small" data-sl="copy">Start from the slides</button>' : ''}
      ${r.on && !String(r.text || '').trim() ? '<p class="small warn-text">Nothing goes to the sheets until the write-up has some text.</p>' : ''}
    </section>
    <div class="row"><span class="push"></span><button class="btn small danger" data-sl="del-set">Delete this set</button></div>
  </article>`;
}

// ---------- the table screen (the Bestiary's player view, on this device)
const PV_KEY = 'bestiary-player', PV_SLIDE = 'bestiary-player-slide';
let pvChan = null;
try { pvChan = new BroadcastChannel(PV_KEY); } catch { /* storage events still work */ }
let showing = null; // { setId, i }
function slideMsg() {
  const s = showing && setById(showing.setId), sl = s?.slides?.[showing.i];
  if (!sl) return { type: 'slide', at: Date.now(), slide: null };
  return { type: 'slide', at: Date.now(), slide: { set: s.title || '', title: sl.title || '', html: String(sl.text || '').trim() ? txt(sl.text) : '', img: sl.img || '', n: showing.i + 1, of: s.slides.length } };
}
function sendSlide() {
  const m = slideMsg();
  try { localStorage.setItem(PV_SLIDE, JSON.stringify(m)); } catch { try { localStorage.setItem(PV_SLIDE, JSON.stringify({ ...m, slide: m.slide && { ...m.slide, img: '' } })); } catch { /* blocked */ } }
  try { pvChan?.postMessage(m); } catch { /* ignore */ }
  slideBar();
}
function showSet(id, i = 0) {
  const s = setById(id); if (!s?.slides?.length) return;
  showing = { setId: id, i: Math.max(0, Math.min(i, s.slides.length - 1)) };
  sendSlide();
  toast('Showing on the table screen. Use the bar at the bottom to move through the slides.');
}
function stopShowing() { showing = null; sendSlide(); }
function slideBar() {
  let bar = $('#slideBar');
  const s = showing && setById(showing.setId);
  if (!s) { bar?.remove(); document.body.classList.remove('has-slidebar'); return; }
  if (!bar) {
    bar = document.createElement('div'); bar.id = 'slideBar'; bar.className = 'slide-bar';
    bar.addEventListener('click', e => {
      const b = e.target.closest('[data-bar]'); if (!b || !showing) return;
      const cur = setById(showing.setId); if (!cur) return stopShowing();
      if (b.dataset.bar === 'prev' && showing.i > 0) { showing.i--; sendSlide(); }
      if (b.dataset.bar === 'next' && showing.i < cur.slides.length - 1) { showing.i++; sendSlide(); }
      if (b.dataset.bar === 'stop') { stopShowing(); toast('The table screen is back to combat.'); }
    });
    document.body.append(bar);
  }
  document.body.classList.add('has-slidebar');
  const n = s.slides.length, sl = s.slides[showing.i];
  bar.innerHTML = `<span class="slide-bar-what"><span class="muted small">On the table screen · ${esc(s.title || 'Untitled set')}</span><b>${showing.i + 1} of ${n}${sl?.title ? `: ${esc(sl.title)}` : ''}</b></span>
    <button class="btn small" data-bar="prev" ${showing.i ? '' : 'disabled'}>‹ Back</button>
    <button class="btn small primary" data-bar="next" ${showing.i < n - 1 ? '' : 'disabled'}>Next ›</button>
    <button class="btn small" data-bar="stop">Back to combat</button>`;
}

// A picture, made smaller for the screen (and so it fits in your synced notes)
function shrinkPic(file, max = 1600) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
      const cv = document.createElement('canvas'); cv.width = Math.round(im.naturalWidth * k); cv.height = Math.round(im.naturalHeight * k);
      const g = cv.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, cv.width, cv.height); g.drawImage(im, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url); res(cv.toDataURL('image/jpeg', 0.82));
    };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error("That file isn't a picture this device can open.")); };
    im.src = url;
  });
}

const slCtx = el => setById(el.closest('[data-slset]')?.dataset.slset || '');
function slideAfterChange(s) { if (showing?.setId === s.id) { if (!s.slides.length) stopShowing(); else { showing.i = Math.min(showing.i, s.slides.length - 1); sendSlide(); } } }
$('#view').addEventListener('click', async e => {
  const b = e.target.closest('[data-sl]'); if (!b || b.disabled) return;
  e.preventDefault();
  const act = b.dataset.sl;
  if (act === 'new') {
    const s = { id: uid(), campaignId: state.campaignId, title: '', slides: [{ id: uid(), title: '', text: '', img: '' }], rules: { on: false, text: '', at: 0 }, order: liveSets().length, createdAt: Date.now() };
    await save('slides', s); state.slideSet = s.id; render(); window.scrollTo(0, 0); return;
  }
  if (act === 'open') { state.slideSet = b.dataset.id; render(); window.scrollTo(0, 0); return; }
  if (act === 'back') { state.slideSet = null; render(); return; }
  if (act === 'show') { showSet(b.dataset.id, Number(b.dataset.at) || 0); return; }
  if (act === 'set-up' || act === 'set-down') {
    const list = liveSets(), i = list.findIndex(x => x.id === b.dataset.id), j = i + (act === 'set-up' ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    for (const [k, x] of list.entries()) if (x.order !== k) { x.order = k; if (x.rules?.on) x.rules.at = x.rules.at || Date.now(); await save('slides', x); }
    render(); return;
  }
  const s = slCtx(b); if (!s) return;
  const sl = (s.slides || []).find(x => x.id === b.dataset.id);
  switch (act) {
    case 'add': (s.slides ||= []).push({ id: uid(), title: '', text: '', img: '' }); break;
    case 'del': if (!sl) return; if ((sl.title || sl.text || sl.img) && !(await confirmBox('Remove this slide?', sl.title || 'Its text and picture go too.', 'Remove'))) return; s.slides = s.slides.filter(x => x !== sl); break;
    case 'up': case 'down': { if (!sl) return; const i = s.slides.indexOf(sl), j = i + (act === 'up' ? -1 : 1); if (j < 0 || j >= s.slides.length) return; [s.slides[i], s.slides[j]] = [s.slides[j], s.slides[i]]; break; }
    case 'nopic': if (!sl) return; sl.img = ''; break;
    case 'copy': {
      s.rules ||= { on: false, text: '', at: 0 };
      s.rules.text = s.slides.map(x => [x.title ? `**${x.title}**` : '', x.text || ''].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
      s.rules.at = Date.now(); break;
    }
    case 'del-set':
      if (!(await confirmBox(`Delete ${s.title || 'this set'}?`, `Its slides go too${s.rules?.on ? ', and it comes off the players\' sheets' : ''}. This can't be undone.`, 'Delete'))) return;
      s.deleted = true; if (showing?.setId === s.id) stopShowing(); state.slideSet = null; break;
    default: return;
  }
  await save('slides', s); slideAfterChange(s); render();
});
$('#view').addEventListener('input', e => {
  const t = e.target, s = slCtx(t); if (!s) return;
  if (t.dataset.sls === 'title') { s.title = t.value; if (s.rules?.on) s.rules.at = Date.now(); saveSoon('slides', s); }
  if (t.dataset.sls === 'rules') { s.rules ||= { on: false, text: '', at: 0 }; s.rules.text = t.value; s.rules.at = Date.now(); saveSoon('slides', s, 1200); }
  if (t.dataset.slf) { const sl = s.slides.find(x => x.id === t.dataset.id); if (sl) { sl[t.dataset.slf] = t.value; saveSoon('slides', s); if (showing?.setId === s.id) { clearTimeout(slideAfterChange.t); slideAfterChange.t = setTimeout(() => slideAfterChange(s), 500); } } }
});
$('#view').addEventListener('change', async e => {
  const t = e.target, s = slCtx(t); if (!s) return;
  if (t.dataset.sls === 'share') {
    s.rules ||= { on: false, text: '', at: 0 }; s.rules.on = t.checked; if (t.checked && !s.rules.at) s.rules.at = Date.now();
    await save('slides', s); render();
    toast(t.checked ? (String(s.rules.text || '').trim() ? 'On the players\' sheets, on their Table Rules tab.' : 'Write it up below, and it goes on the players\' sheets.') : 'Taken off the players\' sheets.');
    return;
  }
  if (t.dataset.slpic) {
    const f = t.files?.[0], sl = s.slides.find(x => x.id === t.dataset.slpic); if (!f || !sl) return;
    try { sl.img = await shrinkPic(f); await save('slides', s); slideAfterChange(s); render(); }
    catch (err) { toast(err.message); }
  }
});
// keep a beat's read-aloud and notes open while you work on the arc
$('#view').addEventListener('toggle', e => { const id = e.target.dataset?.beatMore; if (id) (e.target.open ? beatOpen.add(id) : beatOpen.delete(id)); }, true);

/* ---------- Loot: everything the party picks up (not magic items: those go through the Magic Items app) ----------
   One master list. Each find has a true value only you see. Give it to a character and it lands on their sheet
   (equipment in its own section, anything else in Treasure), with no value shown. Reveal value tells them an
   appraisal, which can be less than the truth; when they try to sell it, your Shops offer request shows both.
   Coins go straight into purses, to one character or split evenly. A name that's on the Character Sheet's equipment
   list fills in from there. */
const liveLoot = () => state.loot.filter(l => !l.deleted && l.campaignId === state.campaignId).sort((a, b) => (!!a.given - !!b.given) || (b.createdAt || 0) - (a.createdAt || 0));
const COIN_KEYS = ['pp', 'gp', 'ep', 'sp', 'cp'];
const coinText = c => COIN_KEYS.filter(k => Number(c?.[k])).map(k => `${Number(c[k]).toLocaleString()} ${k}`).join(', ') || 'no coins';
let EQUIP = null; // the Character Sheet's equipment list: its SRD items and your own
async function loadEquip() {
  if (EQUIP) return EQUIP;
  const map = new Map();
  try { const d = await (await fetch('/Char-Sheet/data/srd.json')).json(); for (const e of d.entries || []) if (e.type === 'item') map.set(e.name.toLowerCase(), e); } catch { /* offline */ }
  try {
    if (!indexedDB.databases || (await indexedDB.databases()).some(x => x.name === 'charsheet')) {
      const lib = await new Promise(res => {
        const r = indexedDB.open('charsheet');
        r.onupgradeneeded = () => { r.transaction.abort(); res(null); };
        r.onerror = () => res(null);
        r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('meta')) { db.close(); return res(null); } const g = db.transaction('meta').objectStore('meta').get('library'); g.onsuccess = () => { db.close(); res(g.result || null); }; g.onerror = () => { db.close(); res(null); }; };
      });
      for (const [id, e] of Object.entries(lib?.entries || {})) if (e?.type === 'item' && !lib.deleted?.[id]) map.set(String(e.name).toLowerCase(), { ...(map.get(String(e.name).toLowerCase()) || {}), ...e, id });
    }
  } catch { /* no Character Sheet on this device */ }
  EQUIP = map;
  return map;
}
// Where a Library item lands on a sheet
const USED_UP = /^(alchemist'?s fire|acid|antitoxin|holy water|oil|torch|rations?|healer'?s kit|poison|basic poison|candle|caltrops|ball bearings|potion)\b/i;
function eqSection(e) {
  if (e.invCat === 'consumables' || (!e.invCat && USED_UP.test(e.name))) return 'consumables';
  if (e.invCat) return ['tools', 'components', 'general'].includes(e.invCat) ? 'gear' : e.invCat;
  return e.cat === 'armor' ? 'armor' : e.cat === 'weapon' ? 'weapons' : 'gear';
}
const SEC_NAME = { armor: 'Armor', weapons: 'Weapons', treasure: 'Treasure', gear: 'Gear', consumables: 'Consumables' };

// Chapters and places sort the way people count: "Chapter 2" before "Chapter 10"
const natCmp = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
// a new find starts in the chapter you're filtering to, else the one you added to last
const lastChapter = () => (state.lootChapter && state.lootChapter !== '-' ? state.lootChapter : [...liveLoot()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).find(l => l.chapter)?.chapter || '');
// folded chapters, remembered on this device for each campaign
const lootFoldKey = () => `sn-loot-folded-${state.campaignId}`;
function lootFolded() { try { return new Set(JSON.parse(localStorage.getItem(lootFoldKey()) || '[]')); } catch { return new Set(); } }
const lootChapters = () => [...new Set(liveLoot().map(l => l.chapter).filter(Boolean))].sort(natCmp);
function viewLoot() {
  const all = liveLoot(), chapters = lootChapters();
  const ch = state.lootChapter || '', show = state.lootShow || 'open';
  const inCh = all.filter(l => !ch || (ch === '-' ? !l.chapter : l.chapter === ch));
  const places = [...new Set(inCh.map(l => l.place).filter(Boolean))].sort(natCmp);
  const f = places.includes(state.lootPlace) ? state.lootPlace : '';
  const list = inCh.filter(l => (!f || l.place === f) && (show === 'all' || (show === 'open' ? !l.given : !!l.given)))
    .sort((a, b) => (!a.chapter - !b.chapter) || natCmp(a.chapter, b.chapter) || (!a.place - !b.place) || natCmp(a.place, b.place) || (a.createdAt || 0) - (b.createdAt || 0));
  // headings: each chapter (tap to fold it up), and each place within it
  const shut = lootFolded();
  const count = c => list.filter(l => (l.chapter || '') === c).length;
  let lastCh = null, lastPl = null;
  const heads = l => {
    let h = '';
    if ((l.chapter || '') !== lastCh) {
      lastCh = l.chapter || ''; lastPl = null;
      if (chapters.length) { const sh = shut.has(lastCh), n = count(lastCh);
        h += `<li class="loot-head ch"><button type="button" class="loot-fold" data-lt="fold" data-ch="${esc(lastCh)}" aria-expanded="${!sh}"><span class="chev">${sh ? '▸' : '▾'}</span>${esc(lastCh || 'No chapter')}<span class="muted small"> · ${n} find${n === 1 ? '' : 's'}</span></button></li>`; }
    }
    if (chapters.length && shut.has(lastCh)) return h;
    if ((l.place || '') !== lastPl) { lastPl = l.place || ''; h += `<li class="loot-head pl">${esc(lastPl || 'No location')}</li>`; }
    return h;
  };
  const pcs = livePcs().filter(p => p.active !== false);
  const who = id => state.pcs.find(p => p.id === id)?.name || 'someone';
  const giveSel = l => `<select class="sm-select" data-lootto="${l.id}" aria-label="Give to"><option value="">Give to…</option>${pcs.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}${l.kind === 'coins' && pcs.length > 1 ? '<option value="split">Split evenly</option>' : ''}${l.kind === 'coins' && suiteNow().core?.currentTable?.()?.id ? '<option value="treasury">Into the party treasury</option>' : ''}</select>`;
  const card = l => {
    const given = l.given ? `<span class="pill arc-done">${l.kind === 'coins' && l.given.to === 'split' ? 'Split evenly' : l.given.to === 'treasury' ? 'In the party treasury' : `Given to ${esc(who(l.given.to))}`} · ${new Date(l.given.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>` : '';
    if (l.kind === 'coins') return `<li class="loot coins" data-loot="${l.id}"><div class="loot-main"><b>🪙 ${esc(coinText(l.coins))}</b> ${given}</div>
      <div class="row-btns">${l.given ? '' : giveSel(l)}<button class="btn small ghost" data-lt="editcoins">Edit</button><button class="icon-btn" data-lt="del" aria-label="Remove">✕</button></div></li>`;
    return `<li class="loot" data-loot="${l.id}"><div class="loot-main"><b>${esc(l.name || 'Something')}</b>${Number(l.qty) > 1 ? ` ×${Number(l.qty)}` : ''}
        <span class="muted small">· ${SEC_NAME[l.sec] || 'Treasure'}${l.wt ? ` · ${l.wt} lb` : ''}${l.eqId ? ' · from the equipment list' : ''}</span> ${given}
        <div class="small">True value: <b>${esc(l.value || 'not set')}</b>${l.shown ? ` · They were told <b>${esc(l.shown)}</b>` : ' · Value hidden from them'}</div>
        ${l.desc ? `<div class="small muted">${esc(l.desc)}</div>` : ''}</div>
      <div class="row-btns">${l.given ? '' : giveSel(l)}<button class="btn small" data-lt="reveal">${l.shown ? 'Change what they were told' : 'Reveal value'}</button><button class="btn small ghost" data-lt="edit">Edit</button><button class="icon-btn" data-lt="del" aria-label="Remove">✕</button></div></li>`;
  };
  return `<div class="view-head"><h1>Loot</h1><button class="btn" data-lt="coins">+ Coins</button><button class="btn primary" data-lt="add">+ Loot</button></div>
    <p class="muted shared-note">Everything the party picks up, except magic items (those go through the Magic Items app). Players never see a true value; Reveal value tells them an appraisal, which you can make lower than the truth.</p>
    <div class="row loot-filter">${chapters.length ? `<label class="small">Chapter <select data-lootf="chapter"><option value="">Every chapter</option>${chapters.map(c => `<option ${c === ch ? 'selected' : ''}>${esc(c)}</option>`).join('')}${all.some(l => !l.chapter) ? `<option value="-" ${ch === '-' ? 'selected' : ''}>No chapter</option>` : ''}</select></label>` : ''}
      <label class="small">Where <select data-lootf="place"><option value="">Everywhere</option>${places.map(p => `<option ${p === f ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></label>
      <label class="small">Show <select data-lootf="show">${[['open', 'Not given out'], ['given', 'Given out'], ['all', 'All']].map(([k, n]) => `<option value="${k}" ${k === show ? 'selected' : ''}>${n}</option>`).join('')}</select></label></div>
    <ul class="loot-list">${list.map(l => { const h = heads(l); return h + (chapters.length && shut.has(l.chapter || '') ? '' : card(l)); }).join('') || `<li class="muted">${all.length ? 'Nothing here with these filters.' : 'No loot yet. Add what the party might find, and tag where it is.'}</li>`}</ul>`;
}

// Add or edit a find. A name on the Character Sheet's equipment list fills in its weight, value and section.
async function lootForm(l) {
  const eq = await loadEquip();
  const dl = [...eq.values()].map(e => `<option value="${esc(e.name)}">`).join('');
  const places = [...new Set([...liveLoot().map(x => x.place).filter(Boolean), ...liveLocations().map(x => x.name).filter(Boolean)])].sort();
  const x = l || { sec: 'treasure', qty: 1 };
  const d = document.createElement('dialog'); d.className = 'dlg-wrap loot-dlg';
  d.innerHTML = `<form method="dialog" class="dlg"><h2>${l ? 'Edit loot' : 'Add loot'}</h2>
    <label class="field"><span>Name (an equipment-list item fills in the rest)</span><input name="name" list="lootEq" value="${esc(x.name || '')}" required autocomplete="off"><datalist id="lootEq">${dl}</datalist></label>
    <div class="row">
      <label class="field"><span>How many</span><input name="qty" type="number" min="1" value="${esc(x.qty || 1)}" inputmode="numeric"></label>
      <label class="field"><span>Weight each (lb)</span><input name="wt" type="number" min="0" step="0.01" value="${esc(x.wt ?? '')}" inputmode="decimal"></label>
      <label class="field"><span>True value (only you)</span><input name="value" value="${esc(x.value || '')}" placeholder="250 gp"></label></div>
    <div class="row">
      <label class="field"><span>Goes in</span><select name="sec">${Object.entries(SEC_NAME).map(([k, n]) => `<option value="${k}" ${x.sec === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <label class="field"><span>Chapter</span><input name="chapter" list="lootChs" value="${esc(x.chapter ?? lastChapter())}" placeholder="Chapter 2"><datalist id="lootChs">${lootChapters().map(c => `<option value="${esc(c)}">`).join('')}</datalist></label>
      <label class="field"><span>Where it's found</span><input name="place" list="lootPlaces" value="${esc(x.place || '')}" placeholder="Dark Duchess wreck"><datalist id="lootPlaces">${places.map(p => `<option value="${esc(p)}">`).join('')}</datalist></label></div>
    <label class="field"><span>Description (players see this)</span><textarea name="desc" rows="3" class="grow">${esc(x.desc || '')}</textarea></label>
    <p class="small muted" data-eqnote>${x.eqId ? 'From the equipment list.' : ''}</p>
    <div class="row end"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">${l ? 'Save' : 'Add'}</button></div></form>`;
  document.body.append(d);
  let eqId = x.eqId || '';
  const fm = d.querySelector('form');
  fm.name.addEventListener('change', () => {
    const e = eq.get(fm.name.value.trim().toLowerCase());
    eqId = e?.id || '';
    d.querySelector('[data-eqnote]').textContent = e ? `From the equipment list: ${SEC_NAME[eqSection(e)]}${e.cost ? `, worth ${e.cost}` : ''}.` : '';
    if (e) { fm.wt.value = e.wt ?? ''; if (!fm.value.value) fm.value.value = e.cost || ''; fm.sec.value = eqSection(e); }
    else if (!l) fm.sec.value = 'treasure';
  });
  d.addEventListener('close', async () => {
    if (d.returnValue === 'ok' && fm.name.value.trim()) {
      const r = l || { id: uid(), campaignId: state.campaignId, kind: 'item', createdAt: Date.now() };
      Object.assign(r, { name: fm.name.value.trim().slice(0, 120), qty: Math.max(1, Number(fm.qty.value) || 1), wt: Number(fm.wt.value) || 0, value: fm.value.value.trim().slice(0, 40),
        sec: fm.sec.value, chapter: fm.chapter.value.trim().slice(0, 60), place: fm.place.value.trim().slice(0, 80), desc: fm.desc.value.trim().slice(0, 2000), eqId });
      if (!state.loot.includes(r)) state.loot.push(r);
      await save('loot', r); render();
    }
    d.remove();
  });
  d.showModal();
}
async function coinsForm(l = null) {
  const places = [...new Set([...liveLoot().map(x => x.place).filter(Boolean), ...liveLocations().map(x => x.name).filter(Boolean)])].sort();
  const d = document.createElement('dialog'); d.className = 'dlg-wrap loot-dlg';
  d.innerHTML = `<form method="dialog" class="dlg"><h2>${l ? 'Edit coins' : 'Add coins'}</h2>
    <div class="row">${COIN_KEYS.map(k => `<label class="field coinf"><span>${k}</span><input name="${k}" type="number" min="0" inputmode="numeric" value="${esc(l?.coins?.[k] || '')}"></label>`).join('')}</div>
    <div class="row">
      <label class="field"><span>Chapter</span><input name="chapter" list="lootChs2" value="${esc(l ? l.chapter || '' : lastChapter())}" placeholder="Chapter 2"><datalist id="lootChs2">${lootChapters().map(c => `<option value="${esc(c)}">`).join('')}</datalist></label>
      <label class="field"><span>Where it's found</span><input name="place" list="lootPlaces2" value="${esc(l?.place || '')}"><datalist id="lootPlaces2">${places.map(p => `<option value="${esc(p)}">`).join('')}</datalist></label></div>
    <div class="row end"><button class="btn ghost" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">${l ? 'Save' : 'Add'}</button></div></form>`;
  document.body.append(d);
  const fm = d.querySelector('form');
  d.addEventListener('close', async () => {
    const coins = Object.fromEntries(COIN_KEYS.map(k => [k, Math.max(0, Math.floor(Number(fm[k].value) || 0))]).filter(([, v]) => v));
    if (d.returnValue === 'ok' && Object.keys(coins).length) {
      const r = l || { id: uid(), campaignId: state.campaignId, kind: 'coins', createdAt: Date.now() };
      // coins already given out keep their amount (they're in the purses); only where and when they came from change
      Object.assign(r, { ...(r.given ? {} : { coins }), chapter: fm.chapter.value.trim().slice(0, 60), place: fm.place.value.trim().slice(0, 80) });
      if (!state.loot.includes(r)) state.loot.push(r);
      await save('loot', r); render();
    }
    d.remove();
  });
  d.showModal();
}
// Loot coins into the party treasury (made by this DM device, under the table)
async function toTreasury(l) {
  const { core } = suiteNow(), tid = core?.currentTable?.()?.id;
  if (!tid || core?.tableRole?.() !== 'dm') return { ok: false, why: "pick your table in the launcher first" };
  let p = core.signedIn?.(''); if (!p && core.refreshNow) p = await core.refreshNow().catch(() => null);
  if (!p?.value) return { ok: false, why: 'sign in to Google first' };
  const [T, TR] = await Promise.all([core.tables(), import('/core/treasury.js')]);
  const note = ['Loot', l.chapter, l.place].filter(Boolean).join(' · ');
  return TR.change(T, p.value, tid, { id: `loot-${l.id}`, op: 'add', coins: l.coins, note, dm: true });
}
// Split coins evenly: each kind of coin divided, the leftovers going one at a time down the party
function splitCoins(coins, ids) {
  const shares = Object.fromEntries(ids.map(id => [id, {}]));
  for (const k of COIN_KEYS) {
    const n = Number(coins[k]) || 0; if (!n) continue;
    const each = Math.floor(n / ids.length); let left = n - each * ids.length;
    ids.forEach(id => { const v = each + (left > 0 ? 1 : 0); if (left > 0) left--; if (v) shares[id][k] = v; });
  }
  return shares;
}
$('#view').addEventListener('click', async e => {
  const b = e.target.closest('[data-lt]'); if (!b) return;
  const l = state.loot.find(x => x.id === b.closest('[data-loot]')?.dataset.loot);
  switch (b.dataset.lt) {
    case 'add': return lootForm(null);
    case 'coins': return coinsForm();
    case 'editcoins': return l && coinsForm(l);
    case 'fold': { const f = lootFolded(), c = b.dataset.ch || ''; if (f.has(c)) f.delete(c); else f.add(c); try { localStorage.setItem(lootFoldKey(), JSON.stringify([...f])); } catch { /* it just won't be remembered */ } render(); return; }
    case 'edit': return l && lootForm(l);
    case 'del':
      if (!l || !(await confirmBox(`Remove ${l.kind === 'coins' ? coinText(l.coins) : l.name}?`, l.given ? "It stays on the sheet it went to. This only takes it off your list." : 'It comes off your Loot list.', 'Remove'))) return;
      l.deleted = true; await save('loot', l); render(); return;
    case 'reveal': {
      if (!l) return;
      const v = await promptBox(`What were they told ${l.name} is worth?`, l.shown || l.value || '', l.given ? 'It shows on their sheet as Appraised. Leave it empty to hide it again.' : 'It shows on their sheet as Appraised once you give it to someone. Leave it empty to keep it hidden.');
      if (v == null) return;
      l.shown = v.trim().slice(0, 40); l.shownAt = Date.now(); await save('loot', l); render(); PF.lootShown(l);
      toast(l.shown ? `They'll see ${l.name}: Appraised ${l.shown}.` : `${l.name}'s value is hidden again.`); return;
    }
  }
});
$('#view').addEventListener('change', async e => {
  const t = e.target;
  if (t.dataset.lootf) { state[{ place: 'lootPlace', chapter: 'lootChapter' }[t.dataset.lootf] || 'lootShow'] = t.value; if (t.dataset.lootf === 'chapter') state.lootPlace = ''; render(); return; }
  if (!t.dataset.lootto || !t.value) return;
  const l = state.loot.find(x => x.id === t.dataset.lootto); if (!l || l.given) return;
  const pcs = livePcs().filter(p => p.active !== false);
  if (t.value === 'treasury') {
    // the whole lot into the party's shared purse (the Character Sheet shows it to everyone at the table)
    if (!(await confirmBox(`Put ${coinText(l.coins)} in the party treasury?`, "Everyone at the table sees it there; the party's treasurer looks after it.", 'Put it in'))) { render(); return; }
    const r = await toTreasury(l).catch(e => ({ ok: false, why: e.message }));
    if (!r.ok) { toast(`Not done: ${r.why || "couldn't reach your table"}.`); render(); return; }
    l.given = { to: 'treasury', at: Date.now() };
    await save('loot', l); render(); toast('Coins are in the party treasury.'); return;
  }
  if (t.value === 'split') {
    if (!(await confirmBox(`Split ${coinText(l.coins)} evenly?`, `Between ${pcs.map(p => p.name).join(', ')}. It goes straight into their purses.`, 'Split'))) { render(); return; }
    l.given = { to: 'split', at: Date.now(), shares: splitCoins(l.coins, pcs.map(p => p.id)) };
  } else {
    const p = pcs.find(x => x.id === t.value); if (!p) return;
    l.given = { to: p.id, at: Date.now(), ...(l.kind === 'coins' ? { shares: { [p.id]: { ...l.coins } } } : {}) };
  }
  await save('loot', l); render();
  toast(l.kind === 'coins' ? 'Coins sent to their purses.' : `${l.name} is on ${state.pcs.find(p => p.id === l.given.to)?.name || 'their'}'s sheet${l.shown ? '' : ', value hidden'}.`);
});
