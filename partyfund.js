// Session Notes: the party's treasury and stash, and the stronghold's turns, on the Party tab.
//
// The treasury, stash and Stronghold Record Sheet live with the table (core/treasury.js, core/stronghold.js); the
// Character Sheet shows them to everyone. Here, on the DM's own device, they're shown with each loot item's real
// value, and the DM changes them directly. Stronghold turns are the DM's bookkeeping: kept with the campaign in
// their data (synced to Drive), with each turn's results written back to the record sheet the players see.
//   campaign.shTurns: [{ id, at, n, rooms: [{ name, order, result }], upkeep, treasury, event, notes }]
//   campaign.shLastAt: in-game minutes of the last turn (or when turns started); campaign.shEvery: days between turns

let D = null; // { core, esc, toast, render, now, C, campaign, saveCampaign, loot, saveLoot, uid, confirmBox }
const S = { tr: null, sh: null, tid: '', cid: '', stop: null, starting: false };
export function init(deps) { D = deps; }

async function pass() {
  const core = D.core(); let p = core?.signedIn?.(''); if (!p && core?.refreshNow) p = await core.refreshNow().catch(() => null);
  return p?.value || '';
}
async function link() {
  const core = D.core(), tid = core?.currentTable?.()?.id;
  if (!tid || core?.tableRole?.() !== 'dm') return null;
  const token = await pass(); if (!token) return null;
  const cid = D.campaign()?.id || ''; if (!cid) return null;
  const [T, TR, SH] = await Promise.all([core.tables(), import('/core/treasury.js'), import('/core/stronghold.js')]);
  return { T, TR, SH, tid, token, cid };
}
/** Watch this campaign's treasury and stronghold (once per campaign) */
export async function watch() {
  const tid = D.core()?.currentTable?.()?.id || '', cid = D.campaign()?.id || '';
  if (S.starting || (S.stop && S.tid === tid && S.cid === cid)) return;
  S.stop?.(); Object.assign(S, { tr: null, sh: null, tid, cid, stop: null });
  if (!tid) return;
  S.starting = true;
  try {
    const l = await link(); if (!l) { setTimeout(() => { S.starting = false; watch(); }, 30000); return; }
    // the ones from before each campaign had its own go to their campaign first
    await l.T.moveOldParts?.(l.token, tid, l.TR.oldOwner(D.core()?.cachedParty?.() || [])).catch(() => {});
    const a = l.T.watchTreasury(l.token, tid, v => { S.tr = v || null; D.render(); linkOld(); }, cid);
    const b = l.T.watchLorePart(l.token, tid, 'stronghold', v => { S.sh = v || null; D.render(); }, cid);
    S.stop = () => { a(); b(); };
  } finally { S.starting = false; }
}
const party = () => (D.core()?.cachedParty?.() || []).filter(c => c.id).map(c => ({ id: c.id, name: c.name || 'Someone', liveKey: c.liveKey || '' }));
const strongholdsOn = () => D.core()?.tableSettings?.().strongholds === 'on';

// ---------- what shows on the Party tab
export function html() {
  if (!D.core()?.currentTable?.()?.id) return '';
  watch();
  return treasuryHtml() + (strongholdsOn() ? strongholdHtml() : '');
}
const COINS = ['pp', 'gp', 'ep', 'sp', 'cp'];
const coinText = o => COINS.filter(k => Number(o?.[k]) > 0).map(k => `${Number(o[k]).toLocaleString()} ${k}`).join(', ') || 'no coins';
const worth = o => Math.round(COINS.reduce((t, k) => t + (Number(o?.[k]) || 0) * ({ cp: 1, sp: 10, ep: 50, gp: 100, pp: 1000 })[k], 0)) / 100;
// Which find of loot a stash item is: its own link, or (stashed before items remembered it) the one loot item with its name
function lootOf(x) {
  const all = D.loot();
  if (x.lootId) return all.find(l => l.id === x.lootId) || null;
  const same = all.filter(l => l.kind !== 'coins' && !l.deleted && String(l.name || '').trim().toLowerCase() === String(x.name || '').trim().toLowerCase());
  return same.length === 1 ? same[0] : null;
}
const realOf = (x, iid) => lootOf(x)?.value || D.campaign().stashReal?.[x.ref || iid] || '';
// Link those old items once, so a reveal reaches them and the party sees the appraisal
const linking = new Set();
async function linkOld() {
  for (const [pid, P] of Object.entries(S.tr?.places || {})) for (const [iid, x] of Object.entries(P.items || {})) {
    if (x.lootId || linking.has(iid)) continue;
    const l = lootOf(x); if (!l) continue;
    linking.add(iid);
    await change({ op: 'appraise', place: pid, itemId: iid, item: { appr: l.shown || x.appr || '', linkLoot: l.id } }).catch(() => {});
  }
}
function treasuryHtml() {
  const { esc } = D, tr = S.tr, places = Object.entries(tr?.places || {}).map(([id, p]) => ({ id, ...p })).sort((a, b) => (a.t || 0) - (b.t || 0));
  const item = (p, [iid, x]) => {
    const real = realOf(x, iid);
    const shown = x.appr || (!x.lootId && lootOf(x)?.shown) || '';
    const known = shown ? `${esc(shown)} <span class="muted small">appraised</span>` : x.val ? `${esc(x.val)} <span class="muted small">${x.by ? `${esc(x.by)}'s` : 'a'} guess</span>` : '';
    return `<tr data-place="${esc(p.id)}" data-item="${esc(iid)}"><td><b>${esc(x.name)}</b>${Number(x.qty) > 1 ? ` ×${Number(x.qty)}` : ''}${x.desc ? `<div class="muted small">${esc(x.desc)}</div>` : ''}${x.by ? `<div class="muted small">put in by ${esc(x.by)}</div>` : ''}</td>
      <td>${real ? `<b>${esc(real)}</b> <span class="muted small">real value</span>` : ''}${known ? `<div>${known}</div>` : ''}${!real && !known ? '<span class="muted">—</span>' : ''}</td>
      <td class="row-btns"><button class="btn small" data-pf="value">Value</button><button class="btn small" data-pf="take">Take out</button><button class="btn small" data-pf="move">Move</button><button class="link-btn" data-pf="discard">Remove</button></td></tr>`;
  };
  const log = Object.values(tr?.log || {}).sort((a, b) => (b.t || 0) - (a.t || 0));
  return `<section class="card pf-card" id="sec-treasury">
    <div class="sec-head"><h2>Party treasury</h2><span class="muted small">${tr?.treasurerName ? `Treasurer: <b>${esc(tr.treasurerName)}</b>` : 'No treasurer yet'}</span></div>
    <div class="pf-coins">${COINS.map(k => `<div class="stat"><span>${k}</span><b>${(Number(tr?.coins?.[k]) || 0).toLocaleString()}</b></div>`).join('')}<div class="stat"><span>Worth</span><b>${worth(tr?.coins).toLocaleString()} gp</b></div></div>
    <div class="case-btns"><button class="btn small" data-pf="add">Add coins</button><button class="btn small" data-pf="spend">Spend</button><button class="btn small" data-pf="give">Give to someone</button><button class="btn small" data-pf="fix">Set the coins</button><button class="btn small" data-pf="treasurer">${tr?.treasurer ? 'Change the treasurer' : 'Choose the treasurer'}</button></div>
    <h3>The party's things</h3>
    ${places.map(p => { const items = Object.entries(p.items || {}).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name), undefined, { numeric: true }));
      return `<details class="pf-place" open><summary><b>${esc(p.name)}</b> <span class="muted small">${items.length ? `${items.reduce((t, [, x]) => t + (Number(x.qty) || 1), 0)} things` : 'empty'}</span></summary>
        ${items.length ? `<table data-noresize class="pf-table pf-items"><thead><tr><th>Item</th><th>Value</th><th></th></tr></thead><tbody>${items.map(x => item(p, x)).join('')}</tbody></table>` : ''}
        <div class="case-btns" data-place="${esc(p.id)}"><button class="btn small" data-pf="additem">Add something</button><button class="link-btn" data-pf="place">Rename</button>${items.length ? '' : '<button class="link-btn" data-pf="unplace">Remove this place</button>'}</div></details>`; }).join('') || '<p class="muted">No places yet: add one, like "Vault at the base".</p>'}
    <button class="btn small" data-pf="newplace">Add a place</button>
    ${log.length ? `<details class="pf-log"><summary>History (${log.length})</summary><ul class="death-list">${log.slice(0, 60).map(x => `<li><span class="muted small">${new Date(x.t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span> ${esc(line(x))}${x.note ? ` <span class="muted small">· ${esc(x.note)}</span>` : ''}</li>`).join('')}</ul></details>` : ''}
    <p class="muted small">Everyone at the table sees this on their Character Sheet's Party tab, without the real values. Players put things in from their sheets; the treasurer and you take them out.</p>
  </section>`;
}
function line(x) {
  const it = x.item ? `${Number(x.item.qty) > 1 ? `${x.item.qty} × ` : ''}${x.item.name}` : '';
  switch (x.op) {
    case 'in': return `${x.who} put in ${coinText(x.coins)}`;
    case 'add': return `${x.who} added ${coinText(x.coins)}`;
    case 'spend': return `${x.who} spent ${coinText(x.coins)}`;
    case 'give': return `${x.who} gave ${coinText(x.coins)} to ${x.toName || 'someone'}`;
    case 'fix': return `${x.who} set the treasury to ${coinText(x.coins)}`;
    case 'treasurer': return x.toName ? `${x.who} made ${x.toName} the treasurer` : `${x.who} took away the treasurer`;
    case 'store': return `${x.who} put ${it} in ${x.place}`;
    case 'take': return `${x.who} took ${it} out of ${x.place} for ${x.toName || 'someone'}`;
    case 'move': return `${x.who} moved ${it} from ${x.place} to ${x.toPlace}`;
    case 'discard': return `${x.who} took ${it} off ${x.place}'s list`;
    case 'place': return x.was ? `${x.who} renamed ${x.was} to ${x.place}` : `${x.who} added a place: ${x.place}`;
    case 'unplace': return `${x.who} removed ${x.place}`;
    default: return `${x.who} changed the treasury`;
  }
}

// ---------- the stronghold: its sheet at a glance, and its turns
const every = () => Math.max(1, Number(D.campaign().shEvery) || 7);
function turnsDue() {
  const c = D.campaign(), last = c.shLastAt ?? null;
  if (last == null) return { due: 0, started: false };
  return { due: Math.max(0, Math.floor((D.now() - last) / (every() * D.C.DAY))), started: true };
}
function strongholdHtml() {
  const { esc, C } = D, sh = S.sh, c = D.campaign(), turns = (c.shTurns || []).slice().sort((a, b) => b.at - a.at), td = turnsDue();
  if (!sh) return `<section class="card pf-card" id="sec-stronghold"><h2>Stronghold</h2><p class="muted">No stronghold on record yet.</p><button class="btn small primary" data-pf="shedit">Start the record sheet</button></section>`;
  return `<section class="card pf-card" id="sec-stronghold">
    <div class="sec-head"><h2>Stronghold${sh.name ? `: ${esc(sh.name)}` : ''}</h2>${td.due ? `<span class="badge due-badge">${td.due} turn${td.due === 1 ? '' : 's'} due</span>` : ''}</div>
    <p class="muted">${esc([sh.type, sh.location, sh.tier && `Tier ${sh.tier}`, sh.lordName && `Lord: ${sh.lordName}`].filter(Boolean).join(' · ') || 'No details yet')}</p>
    <div class="pf-coins">${[['treasury', 'Treasury'], ['upkeep', 'Upkeep / week'], ['defense', 'Defense'], ['defenders', 'Defenders']].map(([k, l]) => `<div class="stat"><span>${l}</span><b>${esc(sh[k] || '—')}</b></div>`).join('')}</div>
    ${td.started ? `<p class="muted small">A turn every ${every()} days of game time${c.shLastAt != null ? `. Last turn: ${esc(C.fmtShort(c.shLastAt))}` : ''}.</p>` : `<p class="muted small">Turns aren't being counted yet. Start counting from today, and the app shows when each turn is due.</p>`}
    ${(sh.rooms || []).length ? `<h3 class="pf-sub">Rooms</h3><table data-noresize class="pf-table"><thead><tr><th>Room</th><th>Standing order</th><th>Damaged?</th><th>Notes / stores</th></tr></thead><tbody>${sh.rooms.map(r => `<tr><td><b>${esc(r.name)}</b></td><td>${esc(r.order)}</td><td>${r.damaged ? '<span class="badge">Damaged</span>' : '<span class="muted">No</span>'}</td><td>${esc(r.notes) || '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table>` : ''}
    ${(sh.followers || []).length ? `<h3 class="pf-sub">Followers</h3><table data-noresize class="pf-table"><thead><tr><th>Follower</th><th>Role</th><th>Personality / perk / notes</th></tr></thead><tbody>${sh.followers.map(f => `<tr><td><b>${esc(f.name)}</b></td><td>${esc(f.role) || '<span class="muted">—</span>'}</td><td>${esc(f.notes) || '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table>` : ''}
    <div class="case-btns"><button class="btn small" data-pf="shedit">Edit the record sheet</button>${td.started ? `<button class="btn small ${td.due ? 'primary' : ''}" data-pf="turn">Take a turn</button>${td.due > 1 ? `<button class="link-btn" data-pf="catchup">Mark the ${td.due} turns caught up</button>` : ''}` : '<button class="btn small primary" data-pf="startturns">Start counting turns</button>'}
      <label class="small muted">Days between turns <input class="cell-input" type="number" min="1" max="60" value="${every()}" data-pf-every style="width:4em"></label></div>
    ${turns.length ? `<details class="pf-log"><summary>Turns (${turns.length})</summary><ol class="death-list" reversed>${turns.map(t => `<li><b>Turn ${t.n}</b> <span class="muted small">${esc(C.fmtShort(t.at))}</span>
      ${(t.rooms || []).filter(r => r.order || r.result).map(r => `<div class="small"><b>${esc(r.name)}</b>${r.order ? `: ${esc(r.order)}` : ''}${r.result ? ` → ${esc(r.result)}` : ''}</div>`).join('')}
      ${t.upkeep ? `<div class="small">Upkeep: ${esc(t.upkeep)}</div>` : ''}${t.treasury ? `<div class="small">Treasury after: ${esc(t.treasury)}</div>` : ''}${t.event ? `<div class="small">Event: ${esc(t.event)}</div>` : ''}${t.notes ? `<div class="small muted">${esc(t.notes)}</div>` : ''}</li>`).join('')}</ol></details>` : ''}
  </section>`;
}

// ---------- doing things
function dialog(inner, onOk) {
  const d = document.createElement('dialog'); d.className = 'dlg-wrap';
  d.innerHTML = `<form method="dialog" class="dlg">${inner}<p class="warn-note small" data-warn hidden></p><div class="row"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button></div></form>`;
  document.body.append(d);
  const f = d.querySelector('form');
  f.addEventListener('submit', async e => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const why = await onOk(f, d);
    if (why) { const w = d.querySelector('[data-warn]'); w.hidden = false; w.textContent = why; return; }
    d.close();
  });
  d.addEventListener('close', () => d.remove(), { once: true });
  d.showModal(); f.querySelector('input,select,textarea')?.focus();
  return d;
}
const coinBoxes = (have = {}) => `<div class="field-row">${['pp', 'gp', 'ep', 'sp', 'cp'].map(k => `<label class="field"><span>${k}</span><input name="${k}" type="number" min="0" inputmode="numeric" value="${have[k] || ''}"></label>`).join('')}</div>`;
const coinsFrom = f => Object.fromEntries(['pp', 'gp', 'ep', 'sp', 'cp'].map(k => [k, Math.max(0, Math.floor(Number(f[k].value)) || 0)]));
const pick = (name, list, cur = '') => `<select name="${name}">${list.map(p => `<option value="${D.esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${D.esc(p.name)}</option>`).join('')}</select>`;
async function change(req) {
  const l = await link(); if (!l) { D.toast("Can't reach your table: pick it in the launcher and sign in."); return { ok: false }; }
  const id = `sn${D.uid()}`, r = await l.TR.change(l.T, l.token, l.tid, { id, dm: true, ...req }, l.cid);
  if (!r.ok) return r;
  // handed to a character: onto their sheet
  const to = req.to && party().find(p => p.id === req.to.id);
  if (to?.liveKey && (req.op === 'give' || req.op === 'take')) {
    const L = await import('/core/live.js'), x = r.tr.log[id];
    const got = req.op === 'take' ? { gift: { ...x.item, from: `the party stash (${x.place})` } } : { coins: l.TR.coinsOf(req.coins), from: 'the party treasury', note: req.note || '' };
    if (!await L.cput(to.liveKey, `ans/${id}t`, { ok: true, t: Date.now(), ...got })) D.toast(`Saved, but ${to.name}'s sheet couldn't be reached. Add it to their sheet by hand.`);
  } else if ((req.op === 'give' || req.op === 'take') && req.to) D.toast(`${req.to.name}'s sheet isn't linked live: add it to their sheet by hand.`);
  return r;
}
export async function onClick(e) {
  const b = e.target.closest('[data-pf]'); if (!b) return false;
  const op = b.dataset.pf, { esc } = D, tr = S.tr || {};
  const placeId = b.closest('[data-place]')?.dataset.place || '', itemId = b.closest('[data-item]')?.dataset.item || '';
  const P = tr.places?.[placeId], X = P?.items?.[itemId], ppl = party();
  const done = r => (r.ok ? (D.toast('Saved.'), '') : r.why ? `Not saved: ${r.why}.` : 'Not saved.');
  const note = '<label class="field"><span>Note (optional)</span><input name="note" autocomplete="off"></label>';
  if (op === 'add' || op === 'spend' || op === 'give' || op === 'fix') {
    dialog(`<h2>${{ add: 'Add coins', spend: 'Spend coins', give: 'Give coins to someone', fix: 'Set the coins' }[op]}</h2>${coinBoxes(op === 'fix' ? tr.coins : {})}
      ${op === 'give' ? `<label class="field"><span>To</span>${pick('to', ppl)}</label>` : ''}${note}`, async f => {
      const to = op === 'give' ? ppl.find(p => p.id === f.to.value) : null;
      return done(await change({ op, coins: coinsFrom(f), note: f.note.value.trim(), to }));
    });
  } else if (op === 'treasurer') {
    dialog(`<h2>Choose the party's treasurer</h2><label class="field"><span>Treasurer</span><select name="who"><option value="">No treasurer</option>${ppl.map(p => `<option value="${esc(p.id)}" ${p.id === tr.treasurer ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <p class="muted small">The party comes from the characters at your table on the Character Sheet.</p>`, async f => done(await change({ op: 'treasurer', treasurer: ppl.find(p => p.id === f.who.value) || null })));
  } else if (op === 'newplace' || op === 'place') {
    dialog(`<h2>${op === 'place' ? `Rename ${esc(P?.name || '')}` : 'Add a place'}</h2><label class="field"><span>Name</span><input name="name" required maxlength="60" value="${esc(P?.name || '')}" placeholder="Vault at the base"></label>`,
      async f => done(await change({ op: 'place', place: placeId || `p${D.uid()}`, name: f.name.value.trim() })));
  } else if (op === 'unplace') {
    if (await D.confirmBox(`Remove ${P?.name || 'this place'}?`, "It's empty.", 'Remove')) { const r = await change({ op: 'unplace', place: placeId }); if (!r.ok) D.toast(`Not removed: ${r.why}.`); }
  } else if (op === 'additem') {
    dialog(`<h2>Add something to ${esc(P?.name || 'the stash')}</h2><label class="field"><span>What is it</span><input name="name" required maxlength="120"></label>
      <div class="field-row"><label class="field"><span>How many</span><input name="qty" type="number" min="1" value="1"></label><label class="field"><span>Weight each (lb)</span><input name="wt" type="number" min="0" step="any"></label>
      <label class="field"><span>Value the party sees</span><input name="appr" maxlength="40" placeholder="Optional, like 250 gp"></label></div>
      <label class="field"><span>Real value (only you see this)</span><input name="real" maxlength="40" placeholder="Optional"></label>
      <label class="field"><span>Description</span><textarea name="desc" rows="2" maxlength="2000"></textarea></label>${note}`,
      async f => {
        const ref = `r${D.uid()}`, real = f.real.value.trim().slice(0, 40);
        const r = await change({ op: 'store', place: placeId, note: f.note.value.trim(), item: { name: f.name.value.trim(), qty: Number(f.qty.value) || 1, wt: f.wt.value === '' ? '' : Number(f.wt.value), desc: f.desc.value.trim(), sec: 'treasure', ref, ...(f.appr.value.trim() ? { appr: f.appr.value.trim() } : {}) } });
        if (r.ok && real) { const c = D.campaign(); c.stashReal = { ...(c.stashReal || {}), [ref]: real }; await D.saveCampaign(c); }
        return done(r);
      });
  } else if (op === 'take' || op === 'move' || op === 'discard') {
    const n = Number(X?.qty) || 1, others = Object.entries(tr.places || {}).filter(([id]) => id !== placeId).map(([id, p]) => ({ id, name: p.name }));
    if (op === 'move' && !others.length) { D.toast('Add another place first.'); return true; }
    dialog(`<h2>${{ take: 'Take out', move: 'Move', discard: 'Remove' }[op]} ${esc(X?.name || '')}</h2>
      ${op === 'take' ? `<label class="field"><span>Give it to</span>${pick('to', ppl)}</label>` : ''}${op === 'move' ? `<label class="field"><span>Move it to</span>${pick('toPlace', others)}</label>` : ''}
      ${n > 1 ? `<label class="field"><span>How many (of ${n})</span><input name="qty" type="number" min="1" max="${n}" value="${n}"></label>` : ''}${note}`,
      async f => done(await change({ op, place: placeId, itemId, qty: n > 1 ? Number(f.qty.value) || n : 1, note: f.note.value.trim(), ...(op === 'take' ? { to: ppl.find(p => p.id === f.to.value) } : {}), ...(op === 'move' ? { toPlace: f.toPlace.value } : {}) })));
  } else if (op === 'value') {
    // the real value (yours alone) and what the party is told
    dialog(`<h2>What ${esc(X?.name || 'it')} is worth</h2>
      <label class="field"><span>Real value (only you see this)</span><input name="real" maxlength="40" value="${esc(realOf(X || {}, itemId))}" placeholder="Like 500 gp"></label>
      <label class="field"><span>Value the party sees (appraised)</span><input name="appr" maxlength="40" value="${esc(X?.appr || '')}" placeholder="Leave empty to keep it hidden"></label>
      ${X?.val ? `<p class="muted small">${esc(X.by || 'A player')} guessed ${esc(X.val)}.</p>` : ''}${X?.lootId ? '<p class="muted small">From your Loot tab: the real value is saved there too, and the party sees the new value on every copy of it.</p>' : ''}`, async f => {
      const real = f.real.value.trim().slice(0, 40), appr = f.appr.value.trim().slice(0, 40);
      if (real !== realOf(X || {}, itemId)) {
        const l = lootOf(X || {});
        if (l) { l.value = real; await D.saveLoot(l); }
        else { const c = D.campaign(); c.stashReal = { ...(c.stashReal || {}), [X?.ref || itemId]: real }; if (!real) delete c.stashReal[X?.ref || itemId]; await D.saveCampaign(c); }
      }
      if (appr !== (X?.appr || '')) {
        const lk = lootOf(X || {});
        const r = await change(X?.lootId ? { op: 'appraise', item: { lootId: X.lootId, appr } } : { op: 'appraise', place: placeId, itemId, item: { appr, ...(lk ? { linkLoot: lk.id } : {}) } });
        if (!r.ok) return `Not saved: ${r.why}.`;
        // a find of loot: the Loot tab says the same
        const l = lootOf(X || {}); if (l && l.shown !== appr) { l.shown = appr; l.shownAt = Date.now(); await D.saveLoot(l); }
      }
      D.toast('Saved.'); D.render(); return '';
    });
  } else if (op === 'shedit') { strongholdEditor();
  } else if (op === 'startturns') {
    const c = D.campaign(); c.shLastAt = D.now(); await D.saveCampaign(c); D.toast(`Counting stronghold turns from today: one every ${every()} days.`); D.render();
  } else if (op === 'catchup') {
    const td = turnsDue(), c = D.campaign();
    if (await D.confirmBox(`Mark ${td.due} turns as caught up?`, 'Nothing is logged for them; the next turn is counted from the last of them.', 'Mark them')) { c.shLastAt += td.due * every() * D.C.DAY; await D.saveCampaign(c); D.render(); }
  } else if (op === 'turn') takeTurn();
  return true;
}
export async function onChange(e) {
  const i = e.target.closest('[data-pf-every]'); if (!i) return false;
  const c = D.campaign(); c.shEvery = Math.max(1, Math.min(60, Math.floor(Number(i.value)) || 7)); await D.saveCampaign(c); D.render(); return true;
}
// The Stronghold Record Sheet, edited here (the players see it on their Character Sheet's Party tab)
function strongholdEditor() {
  const { esc } = D, sh = S.sh || {}, ppl = party();
  let rooms = (sh.rooms || []).map(r => ({ ...r })), fol = (sh.followers || []).map(f => ({ ...f }));
  const F = (k, label) => `<label class="field"><span>${label}</span><input name="${k}" maxlength="200" value="${esc(sh[k] || '')}"></label>`;
  const d = dialog(`<h2>Stronghold Record Sheet</h2>
    <div class="field-row pf-grid">${F('name', 'Stronghold name')}${F('type', 'Building type')}${F('location', 'Location')}</div>
    <div class="field-row pf-grid"><label class="field"><span>Lord</span><select name="lord"><option value="">No Lord yet</option>${(sh.lordId && !ppl.some(p => p.id === sh.lordId) ? [{ id: sh.lordId, name: sh.lordName || 'The Lord' }, ...ppl] : ppl).map(p => `<option value="${esc(p.id)}" ${p.id === sh.lordId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>${F('steward', 'Steward')}${F('partyLevel', 'Party level')}</div>
    <div class="field-row pf-grid">${F('tier', 'Tier')}${F('slots', 'Room slots')}${F('defense', 'Defense')}${F('defenders', 'Defenders')}${F('upkeep', 'Upkeep / week')}</div>
    <div class="field-row pf-grid">${F('treasury', 'Treasury')}${F('edict', 'Edict')}${F('charter', 'Charter progress')}</div>
    <h3>Rooms</h3><div data-rooms></div><button type="button" class="btn small" data-add="room">Add a room</button>
    <h3>Followers</h3><div data-fols></div><button type="button" class="btn small" data-add="fol">Add a follower</button>
    <label class="field"><span>Notes</span><textarea name="notes" rows="3" maxlength="4000">${esc(sh.notes || '')}</textarea></label>`, async f => {
    keep();
    const set = {};
    for (const k of ['name', 'type', 'location', 'steward', 'partyLevel', 'tier', 'slots', 'defense', 'defenders', 'upkeep', 'treasury', 'edict', 'charter', 'notes']) if (f[k].value.trim() !== (sh[k] || '')) set[k] = f[k].value.trim();
    const used = list => list.filter(x => Object.values(x).some(Boolean));
    if (JSON.stringify(used(rooms)) !== JSON.stringify(sh.rooms || [])) set.rooms = used(rooms);
    if (JSON.stringify(used(fol)) !== JSON.stringify(sh.followers || [])) set.followers = used(fol);
    const lord = ppl.find(p => p.id === f.lord.value) || (f.lord.value && f.lord.value === sh.lordId ? { id: sh.lordId, name: sh.lordName } : null);
    if ((lord?.id || '') !== (sh.lordId || '')) { set.lordId = lord?.id || ''; set.lordName = lord?.name || ''; }
    if (!Object.keys(set).length && S.sh) return '';
    const l = await link(); if (!l) return "Can't reach your table: pick it in the launcher and sign in.";
    const r = await l.SH.change(l.T, l.token, l.tid, { id: `sne${D.uid()}`, set, dm: true }, l.cid);
    if (!r.ok) return `Not saved: ${r.why}.`;
    D.toast('Stronghold saved.'); return '';
  });
  const box = d.querySelector('[data-rooms]'), fbox = d.querySelector('[data-fols]');
  const keep = () => {
    box.querySelectorAll('[data-ri]').forEach(i => { rooms[+i.dataset.ri][i.dataset.k] = i.type === 'checkbox' ? i.checked : i.value.trim(); });
    fbox.querySelectorAll('[data-fi]').forEach(i => { fol[+i.dataset.fi][i.dataset.k] = i.value.trim(); });
  };
  const draw = () => {
    box.innerHTML = rooms.length ? `<table data-noresize class="pf-table"><thead><tr><th>Room</th><th>Standing order</th><th>Damaged?</th><th>Notes / stores</th><th></th></tr></thead><tbody>${rooms.map((r, i) => `<tr>
      <td><input data-ri="${i}" data-k="name" value="${esc(r.name)}" aria-label="Room"></td><td><input data-ri="${i}" data-k="order" value="${esc(r.order)}" aria-label="Standing order"></td>
      <td><input type="checkbox" data-ri="${i}" data-k="damaged" ${r.damaged ? 'checked' : ''} aria-label="Damaged"></td><td><input data-ri="${i}" data-k="notes" value="${esc(r.notes)}" aria-label="Notes or stores"></td>
      <td><button type="button" class="link-btn" data-del-room="${i}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted small">No rooms yet.</p>';
    fbox.innerHTML = fol.length ? `<table data-noresize class="pf-table"><thead><tr><th>Follower</th><th>Role</th><th>Personality / perk / notes</th><th></th></tr></thead><tbody>${fol.map((x, i) => `<tr>
      <td><input data-fi="${i}" data-k="name" value="${esc(x.name)}" aria-label="Follower"></td><td><input data-fi="${i}" data-k="role" value="${esc(x.role)}" aria-label="Role"></td>
      <td><input data-fi="${i}" data-k="notes" value="${esc(x.notes)}" aria-label="Personality, perk or notes"></td><td><button type="button" class="link-btn" data-del-fol="${i}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted small">No followers yet.</p>';
  };
  d.addEventListener('click', e => {
    const a = e.target.closest('[data-add]'), dr = e.target.closest('[data-del-room]'), df = e.target.closest('[data-del-fol]');
    if (!a && !dr && !df) return;
    keep();
    if (a?.dataset.add === 'room') rooms.push({ name: '', order: '', damaged: false, notes: '' });
    if (a?.dataset.add === 'fol') fol.push({ name: '', role: '', notes: '' });
    if (dr) rooms.splice(+dr.dataset.delRoom, 1);
    if (df) fol.splice(+df.dataset.delFol, 1);
    draw();
  });
  draw();
  d.querySelector('.dlg').classList.add('wide');
}
// When you reveal (or change) a loot item's value on the Loot tab, the stash says the same wherever it's kept
export async function lootShown(l) {
  if (!S.tr) return;
  await linkOld();
  if (!Object.values(S.tr.places || {}).some(p => Object.values(p.items || {}).some(x => x.lootId === l.id))) return;
  const r = await change({ op: 'appraise', item: { lootId: l.id, appr: l.shown || '' } });
  if (!r.ok) D.toast("Saved, but the party's stash couldn't be updated right now.");
}
// A stronghold turn: each room's order and what came of it, upkeep, any event, and the treasury after
function takeTurn() {
  const { esc } = D, sh = S.sh || {}, c = D.campaign(), rooms = sh.rooms || [], n = (c.shTurns || []).length + 1;
  const at = (c.shLastAt ?? D.now()) + every() * D.C.DAY;
  dialog(`<h2>Stronghold turn ${n}</h2><p class="muted small">${esc(sh.name || 'The stronghold')} · ${esc(D.C.fmtShort(Math.min(at, D.now())))}. Give orders, pay upkeep, collect results.</p>
    <table data-noresize class="pf-table"><thead><tr><th>Room</th><th>Order</th><th>What came of it</th></tr></thead><tbody>
    ${rooms.map((r, i) => `<tr><td><b>${esc(r.name)}</b>${r.damaged ? ' <span class="badge">Damaged</span>' : ''}</td><td><input name="o${i}" value="${esc(r.order || '')}" placeholder="Maintain" aria-label="${esc(r.name)}'s order"></td><td><input name="r${i}" placeholder="Result" aria-label="What ${esc(r.name)} produced"></td></tr>`).join('') || '<tr><td colspan="3" class="muted">No rooms on the record sheet yet.</td></tr>'}</tbody></table>
    <div class="field-row"><label class="field"><span>Upkeep paid</span><input name="upkeep" value="${esc(sh.upkeep || '')}" maxlength="60"></label>
      <label class="field"><span>Treasury after this turn</span><input name="treasury" value="${esc(sh.treasury || '')}" maxlength="60" placeholder="${esc(sh.treasury || '')}"></label></div>
    <label class="field"><span>Event (if any)</span><input name="event" maxlength="300"></label>
    <label class="field"><span>Notes</span><textarea name="notes" rows="2" maxlength="2000"></textarea></label>
    <label class="check"><input type="checkbox" name="keep" checked> <span>Keep these orders as each room's standing order</span></label>`, async f => {
    const rs = rooms.map((r, i) => ({ name: r.name, order: f[`o${i}`].value.trim(), result: f[`r${i}`].value.trim() }));
    const t = { id: D.uid(), at: Math.min(at, D.now()), n, rooms: rs, upkeep: f.upkeep.value.trim(), treasury: f.treasury.value.trim(), event: f.event.value.trim(), notes: f.notes.value.trim() };
    c.shTurns = [...(c.shTurns || []), t]; c.shLastAt = (c.shLastAt ?? D.now()) + every() * D.C.DAY;
    await D.saveCampaign(c);
    // the record sheet the players see: its treasury, and the standing orders
    const set = {};
    if (t.treasury !== (sh.treasury || '')) set.treasury = t.treasury;
    if (f.keep.checked) set.rooms = rooms.map((r, i) => ({ ...r, order: rs[i].order || r.order }));
    if (Object.keys(set).length) {
      const l = await link();
      const r = l ? await l.SH.change(l.T, l.token, l.tid, { id: `snt${t.id}`, set, dm: true }, l.cid) : { ok: false };
      if (!r.ok) D.toast("Turn logged, but the record sheet couldn't be updated right now.");
    }
    D.toast(`Turn ${n} logged.`); D.render(); return '';
  });
}
