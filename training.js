// The DM's Training Rules: activities, trainer quirks, training scenes and showcase rolls.
//
// The tables themselves (the Activity Menu, the quirks, the scenes) are the DM's own and live in their data: each
// campaign's trainingTables, imported from a file and edited in Settings. Nothing of them is in this code; it only
// knows how to use them:
//   { quirks: [..], scenes: { general: [..], physical, martial, mental, social, craft, magic }, sceneNames: { .. },
//     activities: [{ kind, name, town, road, trainers, check }], teacherOnly: ['Druidic', ..] }
// Training always succeeds. Scenes and the showcase roll only ever add something.

export const SCENE_KEYS = ['general', 'physical', 'martial', 'mental', 'social', 'craft', 'magic'];
const KINDS = ['ability', 'skill', 'tool', 'language', 'weapon'];
const str = (x, n = 400) => String(x ?? '').trim().slice(0, n);

/** A tables file (or what's saved) made safe, or null if it isn't one */
export function cleanTables(d) {
  if (!d || typeof d !== 'object') return null;
  const lines = a => (Array.isArray(a) ? a.map(x => str(x)).filter(Boolean).slice(0, 100) : []);
  const scenes = Object.fromEntries(SCENE_KEYS.map(k => [k, lines(d.scenes?.[k])]));
  const sceneNames = Object.fromEntries(SCENE_KEYS.map(k => [k, str(d.sceneNames?.[k], 80) || k[0].toUpperCase() + k.slice(1)]));
  const activities = (Array.isArray(d.activities) ? d.activities : []).filter(a => KINDS.includes(a?.kind) && str(a.name))
    .slice(0, 400).map(a => ({ kind: a.kind, name: str(a.name, 80), town: str(a.town), road: str(a.road), trainers: str(a.trainers), check: str(a.check, 80) }));
  const out = { quirks: lines(d.quirks), scenes, sceneNames, activities, teacherOnly: lines(d.teacherOnly).map(x => x.slice(0, 60)) };
  return out.quirks.length || out.activities.length || SCENE_KEYS.some(k => scenes[k].length) ? out : null;
}
export const hasTables = tt => !!tt && (tt.activities?.length || tt.quirks?.length || SCENE_KEYS.some(k => tt.scenes?.[k]?.length));

// ---------- matching a training to its rows in the Activity Menu
const stem = s => String(s || '').toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z ]/g, '').trim();
const first = s => stem(s).split(' ')[0].replace(/s$/, '');
function matches(row, t) {
  const what = String(t.what || ''), k = t.kind === 'save' ? 'ability' : t.kind;
  if (row.kind !== k) return false;
  if (k === 'ability' || k === 'skill') return stem(row.name) === stem(what);
  if (k === 'tool') { const a = first(what), b = first(row.name); return !!a && !!b && (a.startsWith(b) || b.startsWith(a)); }
  if (k === 'language') return row.name.split(/,\s*/).some(n => stem(n) === stem(what));
  if (k === 'weapon') {
    const sub = String(t.sub || ''), n = row.name.toLowerCase();
    if (/exotic/i.test(what) || /exotic/.test(sub.toLowerCase())) return /exotic/.test(n);
    return sub === 'Simple' ? /simple/.test(n) : sub === 'Firearm' ? /firearm/.test(n) : sub === 'Martial' ? /martial/.test(n) : false;
  }
  return false;
}
/** The menu rows for a training: the ones that fit first, then the rest of that kind */
export function activitiesFor(tt, t) {
  const k = t.kind === 'save' ? 'ability' : t.kind;
  const all = (tt?.activities || []).filter(a => a.kind === k);
  let fit = all.filter(a => matches(a, t));
  // a language that isn't named in a group goes with the everyday tongues (the first row)
  if (k === 'language' && !fit.length && all.length) fit = [all.find(a => /common/i.test(a.name)) || all[0]];
  return { fit, rest: all.filter(a => !fit.includes(a)) };
}
/** Self-training isn't allowed for this (secret languages, exotic weapons, as the DM's list says) */
export function needsTeacher(tt, t) {
  const hay = `${t.what || ''} ${t.sub || ''}`.toLowerCase();
  return (tt?.teacherOnly || []).find(x => x && hay.includes(x.toLowerCase())) || '';
}

// ---------- training scenes
const SKILL_ABIL = { Athletics: 'Strength', Acrobatics: 'Dexterity', 'Sleight of Hand': 'Dexterity', Stealth: 'Dexterity' };
/** Which scene table fits a training */
export function sceneType(t) {
  if (t.kind === 'weapon') return 'martial';
  if (t.kind === 'tool') return 'craft';
  if (t.kind === 'language') return 'magic';
  if (t.kind === 'skill' && /^(Arcana|Religion)$/.test(t.what)) return 'magic';
  const ab = t.kind === 'skill' ? (SKILL_ABIL[t.what] || t.ability) : t.what || t.ability;
  if (/^(Strength|Dexterity|Constitution)$/.test(ab)) return 'physical';
  if (ab === 'Charisma') return 'social';
  return 'mental';
}
/** Scenes: one per training, or one every 4 weeks for long training; how many are due by now, and how many were had */
export function scenes(t, frac) {
  const n = Math.max(1, Math.floor((t.days || 0) / 28));
  let due = 0; for (let i = 1; i <= n; i++) if ((i - 0.5) / n <= frac + 1e-9) due++;
  const had = (t.scenes || []).length;
  return { n, due, had, owed: Math.max(0, due - had) };
}

// ---------- the showcase roll: optional, upside only
/** total: the check's result. nat20: a natural 20. trainer: false when they trained alone (no favor to owe). */
export function showcase(total, nat20, trainer = true) {
  const v = Number(total) || 0;
  const r = { inspiration: v >= 15 || nat20, favor: trainer && (v >= 20 || nat20), move: !!nat20 };
  r.text = r.move ? `Inspiration${r.favor ? ', a favor or contact from the trainer' : ''}, and a signature move`
    : r.favor ? 'Inspiration, plus a favor or contact from the trainer'
    : r.inspiration ? 'Inspiration' : 'Nothing extra. The training still succeeds.';
  return r;
}

// ---------- editing the tables as plain text (one line each; activity rows split with |)
export const ACT_HEAD = 'kind | name | in town | on the road | example trainers | showcase check';
export function activitiesText(tt) { return (tt?.activities || []).map(a => [a.kind, a.name, a.town, a.road, a.trainers, a.check].join(' | ')).join('\n'); }
export function activitiesFrom(text) {
  return String(text || '').split('\n').map(l => l.split('|').map(x => x.trim())).filter(c => c.length >= 2 && KINDS.includes(c[0].toLowerCase()) && c[1])
    .map(([kind, name, town = '', road = '', trainers = '', check = '']) => ({ kind: kind.toLowerCase(), name, town, road, trainers, check: check || name }));
}
