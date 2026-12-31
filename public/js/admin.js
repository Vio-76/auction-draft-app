/* Admin console client. Live state arrives over the WS admin channel; actions are fetch
   POSTs to /api/admin/*. Edits use in-page <dialog> modals (not native prompt/confirm,
   which are blocked in embedded browsers like VS Code's Simple Browser or when streamed
   in some webviews). esc()/connectState()/postJson() come from shared.js;
   window.ROLE_LABELS is injected by admin.ejs. */

let STATE = null;
let settingsInitialized = false;
let captainsSig = '';
let playersSig = '';

// ----- modal helpers (replace prompt/confirm/alert) -----

/** Reads a File into a base64 data URL (used by the modal's file fields). */
function readFileAsDataUrl(file) {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = function () { resolve(r.result); };
    r.onerror = function () { resolve(''); };
    r.readAsDataURL(file);
  });
}

/** Opens a form modal. `fields`: [{name,label,type:'text'|'number'|'select'|'file',value,options,accept}].
 *  A 'file' field resolves to a base64 data URL (or '' if none chosen); `value` on a file field is
 *  treated as a current-image URL and shown as a thumbnail. Resolves to { name: value } or null. */
function openModal(opts) {
  const fields = opts.fields || [];
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'modal';
    let html = '<form class="modal-form"><h3 class="modal-title">' + esc(opts.title || '') + '</h3><div class="modal-fields">';
    for (const f of fields) {
      const id = 'm_' + f.name;
      html += '<label>' + esc(f.label);
      if (f.type === 'select') {
        html += '<select id="' + id + '">' + (f.options || []).map(function (o) {
          const sel = String(o.value) === String(f.value != null ? f.value : '') ? ' selected' : '';
          return '<option value="' + esc(String(o.value)) + '"' + sel + '>' + esc(o.label) + '</option>';
        }).join('') + '</select>';
      } else if (f.type === 'file') {
        if (f.value) html += '<img class="modal-thumb" src="' + esc(String(f.value)) + '" alt="current image">';
        html += '<input id="' + id + '" type="file"' + (f.accept ? ' accept="' + esc(f.accept) + '"' : '') + '>';
      } else {
        const step = f.type === 'number' ? ' step="1"' : '';
        html += '<input id="' + id + '" type="' + (f.type || 'text') + '" value="' + esc(f.value != null ? String(f.value) : '') + '"' + step + '>';
      }
      html += '</label>';
    }
    html += '</div><div class="modal-actions"><button type="button" class="btn btn-ghost" data-cancel>Cancel</button>' +
      '<button type="submit" class="btn btn-accent">' + esc(opts.submitLabel || 'Save') + '</button></div></form>';
    dlg.innerHTML = html;
    document.body.appendChild(dlg);

    function done(result) { try { dlg.close(); } catch (e) {} dlg.remove(); resolve(result); }
    dlg.querySelector('[data-cancel]').onclick = function () { done(null); };
    dlg.querySelector('form').onsubmit = async function (e) {
      e.preventDefault();
      const values = {};
      for (const f of fields) {
        const el = document.getElementById('m_' + f.name);
        if (f.type === 'file') {
          values[f.name] = (el && el.files && el.files[0]) ? await readFileAsDataUrl(el.files[0]) : '';
        } else {
          values[f.name] = el ? el.value : '';
        }
      }
      done(values);
    };
    dlg.addEventListener('cancel', function (e) { e.preventDefault(); done(null); }); // ESC key
    dlg.showModal();
    const first = dlg.querySelector('input, select');
    if (first) first.focus();
  });
}

function confirmModal(message, confirmLabel, danger) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'modal';
    dlg.innerHTML = '<div class="modal-msg">' + esc(message) + '</div><div class="modal-actions">' +
      '<button class="btn btn-ghost" data-cancel>Cancel</button>' +
      '<button class="btn ' + (danger === false ? 'btn-accent' : 'btn-danger') + '" data-ok>' + esc(confirmLabel || 'Confirm') + '</button></div>';
    document.body.appendChild(dlg);
    function done(v) { try { dlg.close(); } catch (e) {} dlg.remove(); resolve(v); }
    dlg.querySelector('[data-cancel]').onclick = function () { done(false); };
    dlg.querySelector('[data-ok]').onclick = function () { done(true); };
    dlg.addEventListener('cancel', function (e) { e.preventDefault(); done(false); });
    dlg.showModal();
  });
}

function alertModal(message) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'modal';
    dlg.innerHTML = '<div class="modal-msg">' + esc(message) + '</div><div class="modal-actions"><button class="btn btn-accent" data-ok>OK</button></div>';
    document.body.appendChild(dlg);
    function done() { try { dlg.close(); } catch (e) {} dlg.remove(); resolve(); }
    dlg.querySelector('[data-ok]').onclick = done;
    dlg.addEventListener('cancel', function (e) { e.preventDefault(); done(); });
    dlg.showModal();
  });
}

function roleOptions(current) {
  const labels = window.ROLE_LABELS || [];
  const opts = [{ value: '', label: '—' }].concat(labels.map((r) => ({ value: r, label: r })));
  if (current && labels.indexOf(current) === -1) opts.push({ value: current, label: current });
  return opts;
}
function teamOptions() {
  return [{ value: '', label: '— choose team —' }].concat((STATE.captains || []).map((c) => ({ value: c.id, label: c.name })));
}

// ----- actions -----

async function adminAction(path, body, confirmMsg) {
  if (confirmMsg && !(await confirmModal(confirmMsg, 'Confirm', false))) return;
  const res = await postJson('/api/admin/' + path, body || {});
  if (!res || !res.ok) await alertModal((res && res.error) || 'Action failed.');
  return res;
}

/** Settings card tabs: show one group of fields at a time (all of them are still saved). */
function selectSettingsTab(i) {
  document.querySelectorAll('.set-tab, .set-pane').forEach((e) => e.classList.toggle('on', e.dataset.tab === String(i)));
}

/** The Status card's Pause / Resume toggle. */
let pausedNow = false;
/** Start auction: a new auction run (it keeps the teams; Empty teams is separate). Confirm first, and
 *  say so when teams already hold drafted players. Co-captains don't count, Empty teams keeps them too. */
function startAuction() {
  const n = ((STATE && STATE.players) || []).filter((p) => p.status === 'sold' && !p.coCaptain).length;
  adminAction('start', {}, 'Start the auction? This clears in-flight bidding and starts from the first captain.' +
    (n ? ' ' + n + (n === 1 ? ' player is' : ' players are') + ' already in teams.' : ''));
}

function togglePause() { adminAction(pausedNow ? 'resume' : 'pause'); }
let cancelPlayerName = '';
function cancelPlayer() {
  if (!cancelPlayerName) return;
  adminAction('cancel-player', {}, 'Cancel the bidding on ' + cancelPlayerName + '? The player goes back to the pool, the bids on it are dropped, and the same captain chooses again. The auction stays paused until you press Resume.');
}

function saveSettings() {
  const patch = {
    sellMode: val('set-sellMode'), turnOrder: val('set-turnOrder'),
    turnDirection: val('set-turnDirection'), poolOrder: val('set-poolOrder'),
    theme: val('set-theme'),
    boardTitle: val('set-boardTitle'),
    showBidOnBoard: val('set-showBidOnBoard') === 'true',
    showBudgetOnBoard: val('set-showBudgetOnBoard') === 'true',
    showTurnOrderOnBoard: val('set-showTurnOrderOnBoard') === 'true',
    teamIdentityAlways: val('set-teamIdentityAlways') === 'true',
    showTeamNameOnBoard: val('set-showTeamNameOnBoard') === 'true',
    closeCurtainOnPause: val('set-closeCurtainOnPause') === 'true',
    smallBlind: numVal('set-smallBlind'), teamBudget: numVal('set-teamBudget'),
    // The field is the team size incl. the captain; stored as player slots (excl. the captain).
    teamSlots: numVal('set-teamSlots') - 1, openingTimeout: numVal('set-openingTimeout'),
    autoWindow: numVal('set-autoWindow'), soldCooldown: numVal('set-soldCooldown'),
    openingMessageSeconds: numVal('set-openingMessageSeconds'),
    soldMessageSeconds: numVal('set-soldMessageSeconds'),
    tradeMessageSeconds: numVal('set-tradeMessageSeconds'),
  };
  adminAction('settings', { patch });
}


// captains
// Team group (board display once FINISHED): none / Group A / Group B. (Selection is driven by
// the field's `value` in openModal, so this just lists the choices.)
function groupOptions() {
  return [{ value: '', label: '— none —' }, { value: 'A', label: 'A' }, { value: 'B', label: 'B' }];
}
async function addCaptain() {
  const v = await openModal({ title: 'Add captain', submitLabel: 'Add', fields: [
    { name: 'name', label: 'Name', type: 'text', value: '' },
    { name: 'code', label: 'Password', type: 'text', value: '' },
    { name: 'price', label: 'Price', type: 'number', value: 0 },
    { name: 'role', label: 'Role', type: 'select', value: '', options: roleOptions('') },
    { name: 'discord', label: 'Discord name', type: 'text', value: '' },
    { name: 'teamGroup', label: 'Group', type: 'select', value: '', options: groupOptions() },
    { name: 'teamName', label: 'Team name', type: 'text', value: '' },
    { name: 'logo', label: 'Team logo (optional) — ' + LOGO_HINT, type: 'file', accept: IMG_ACCEPT },
  ] });
  if (!v || !v.name.trim()) return;
  const res = await adminAction('captain/add', { name: v.name, code: v.code, price: Number(v.price) || 0, role: v.role, discord: v.discord, teamGroup: v.teamGroup, teamName: v.teamName });
  if (res && res.ok && res.id && v.logo) await adminAction('captain/logo', { id: res.id, dataUrl: v.logo });
}
async function editCaptain(id) {
  const c = (STATE.captains || []).find((x) => x.id === id);
  if (!c) return;
  const v = await openModal({ title: 'Edit captain', fields: [
    { name: 'name', label: 'Name', type: 'text', value: c.name },
    { name: 'code', label: 'Password', type: 'text', value: c.code },
    { name: 'price', label: 'Price', type: 'number', value: c.price },
    { name: 'role', label: 'Role', type: 'select', value: c.role, options: roleOptions(c.role) },
    { name: 'discord', label: 'Discord name', type: 'text', value: c.discord || '' },
    { name: 'teamGroup', label: 'Group', type: 'select', value: c.teamGroup || '', options: groupOptions() },
    { name: 'teamName', label: 'Team name', type: 'text', value: c.teamName || '' },
    { name: 'logo', label: (c.logo ? 'Replace team logo' : 'Team logo') + ' (optional) — ' + LOGO_HINT, type: 'file',
      accept: IMG_ACCEPT, value: c.logo ? '/uploads/' + c.logo : '' },
  ] });
  if (!v || !v.name.trim()) return;
  const res = await adminAction('captain/update', { id, patch: { name: v.name, code: v.code, price: Number(v.price) || 0, role: v.role, discord: v.discord, teamGroup: v.teamGroup, teamName: v.teamName } });
  if (res && res.ok && v.logo) await adminAction('captain/logo', { id, dataUrl: v.logo });
}
async function removeCaptainLogo(id) {
  const c = (STATE.captains || []).find((x) => x.id === id);
  if (await confirmModal('Remove the team logo for "' + (c ? c.name : id) + '"?', 'Remove'))
    adminAction('captain/logo/clear', { id });
}
async function importCaptains() {
  const text = val('captain-import-text');
  if (!text.trim()) { await alertModal('Paste a captain list first.'); return; }
  const mode = val('captain-import-mode');
  if (mode === 'replace' &&
      !(await confirmModal('Replace ALL captains? Every existing captain is deleted and their drafted players return to the pool.', 'Replace all'))) return;
  const res = await adminAction('captain/import', { text, mode });
  if (res && res.ok) { document.getElementById('captain-import-text').value = ''; await alertModal('Imported ' + res.added + ' captains.'); }
}
async function deleteCaptain(id) {
  const c = (STATE.captains || []).find((x) => x.id === id);
  if (await confirmModal('Delete captain "' + (c ? c.name : id) + '"? Their drafted players return to the pool.', 'Delete'))
    adminAction('captain/delete', { id });
}
function moveCaptain(id, dir) { adminAction('captain/move', { id, dir }); }
async function copyCaptainLink(id) {
  const c = (STATE.captains || []).find((x) => x.id === id);
  if (!c) return;
  const url = location.origin + '/?captain=' + encodeURIComponent(c.name) + '&code=' + encodeURIComponent(c.code);
  const okCopy = await copyText(url);
  if (okCopy) await alertModal('Copied ' + c.name + "'s invite link to the clipboard.");
  else await alertModal('Could not copy automatically. Full link:\n' + url);
}

// tiers — edited as a local draft (so live WS pushes don't clobber typing), saved as one list.
let tierDraft = [];        // [{ id|null, name, minBid, rangeMin, rangeMax }] in display order ('' = empty)
let tiersDirty = false;
let tiersSig = '';

function tierList() { return (STATE && STATE.settings && STATE.settings.tiers) || []; }
function tierName(id) { const t = tierList().find((x) => x.id === id); return t ? t.name : ''; }
function tierOptions() {
  return [{ value: '', label: '— none (counts as the lowest tier) —' }]
    .concat(tierList().map((t) => ({ value: t.id, label: t.name + ' · min $' + t.minBid })));
}
function tierPlayerCount(id) { return ((STATE && STATE.players) || []).filter((p) => p.tierId === id).length; }

function markTiersDirty() {
  tiersDirty = true;
  const el = document.getElementById('tiers-dirty');
  if (el) el.textContent = 'Unsaved changes';
}

/** Re-seed the draft from the server's tiers (unless the admin has unsaved edits). */
function syncTiersFromState(force) {
  const sig = JSON.stringify([tierList(), STATE.settings.smallBlind]);   // default min shows in the table too
  if (!force && (tiersDirty || sig === tiersSig)) return;
  tiersSig = sig;
  tierDraft = tierList().map((t) => ({ id: t.id, name: t.name, minBid: t.minBid,
    rangeMin: t.rangeMin == null ? '' : t.rangeMin, rangeMax: t.rangeMax == null ? '' : t.rangeMax }));
  tiersDirty = false;
  const el = document.getElementById('tiers-dirty');
  if (el) el.textContent = '';
  renderTiers();
}

function renderTiers() {
  const tbl = document.getElementById('tiers-tbl');
  if (!tbl || !STATE) return;
  const def = STATE.settings.smallBlind;
  let html = '<tr><th>Name</th><th title="Recommended price. The floor is only shown; bids above the ceiling turn red for captains and on the board (never blocked).">Price range</th><th class="num">Min bid</th><th class="num">Players</th><th>Order</th><th></th></tr>';
  if (!tierDraft.length) {
    html += '<tr><td colspan="6" class="hint">No tiers — every player uses the min bid if auction without player tiers ($' + def + ').</td></tr>';
  }
  tierDraft.forEach(function (t, i) {
    html += '<tr>' +
      '<td><input class="tier-name" type="text" maxlength="40" value="' + esc(t.name) + '" placeholder="e.g. S-Tier" oninput="editTier(' + i + ',\'name\',this.value)"></td>' +
      '<td><div class="tier-range">$<input type="number" min="0" step="1" placeholder="floor" value="' + esc(String(t.rangeMin)) + '" title="Floor (shown only)" oninput="editTier(' + i + ',\'rangeMin\',this.value)">' +
        '<span class="dash">–</span>$<input type="number" min="0" step="1" placeholder="ceiling" value="' + esc(String(t.rangeMax)) + '" title="Ceiling: bids above it turn red" oninput="editTier(' + i + ',\'rangeMax\',this.value)"' + (rangeBad(t) ? ' class="bad"' : '') + ' data-range-max="' + i + '"></div></td>' +
      '<td class="num"><input class="tier-min" type="number" min="0" step="1" value="' + esc(String(t.minBid)) + '" oninput="editTier(' + i + ',\'minBid\',this.value)"></td>' +
      '<td class="num" data-tier-count="' + (t.id == null ? '' : t.id) + '">' + (t.id == null ? '—' : tierPlayerCount(t.id)) + '</td>' +
      '<td><div class="ord-btns">' +
        '<button class="btn btn-sm" onclick="moveTier(' + i + ',-1)"' + (i === 0 ? ' disabled' : '') + ' title="Move up">↑</button>' +
        '<button class="btn btn-sm" onclick="moveTier(' + i + ',1)"' + (i === tierDraft.length - 1 ? ' disabled' : '') + ' title="Move down">↓</button>' +
      '</div></td>' +
      '<td><button class="btn btn-sm btn-danger" onclick="removeTierRow(' + i + ')" title="Remove tier">✕</button></td>' +
      '</tr>';
  });
  if (tierDraft.length) {
    const untiered = ((STATE.players) || []).filter((p) => p.tierId == null).length;
    html += '<tr class="tier-default"><td class="hint">(no tier)</td><td class="num hint" id="tier-default-min" colspan="2">= lowest tier</td>' +
      '<td class="num" id="tier-count-none">' + untiered + '</td><td></td><td></td></tr>';
  }
  tbl.innerHTML = html;
  updateTierWarning();
}

/** #7: the lowest tier's minimum should be $1 (it's the base tier, and untiered players count as it).
 *  Checked against the unsaved draft, so the warning reacts while the admin types. Lowest = the
 *  smallest minimum, matching the server (team.lowestTier). */
const WARN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M12 3 22 20H2Z"/><path d="M12 10v4M12 17v.5" stroke-linecap="round"/></svg>';
function updateTierWarning() {
  const mins = tierDraft.map((t) => Number(t.minBid)).filter((n) => Number.isFinite(n));
  const low = mins.length ? Math.min.apply(null, mins) : null;
  const warn = low !== null && low !== 1;
  const box = document.getElementById('tiers-warn');
  if (box) {
    box.hidden = !warn;
    box.innerHTML = warn ? WARN_SVG + 'The lowest tier\u2019s minimum should be $1 (now $' + low + ').' : '';
  }
  document.querySelectorAll('#tiers-tbl .tier-min').forEach(function (inp, i) {
    inp.classList.toggle('bad', warn && tierDraft[i] && Number(tierDraft[i].minBid) === low);
  });
  const def = document.getElementById('tier-default-min');
  if (def) def.textContent = low !== null ? '= lowest tier ($' + low + ')' : '= lowest tier';
}

/** Live player counts only (keeps the inputs untouched while the admin types). */
function updateTierCounts() {
  document.querySelectorAll('#tiers-tbl [data-tier-count]').forEach(function (td) {
    const id = td.getAttribute('data-tier-count');
    if (id !== '') td.textContent = tierPlayerCount(Number(id));
  });
  const none = document.getElementById('tier-count-none');
  if (none) none.textContent = ((STATE.players) || []).filter((p) => p.tierId == null).length;
}

function editTier(i, field, value) {
  if (!tierDraft[i]) return;
  tierDraft[i][field] = value;
  markTiersDirty();
  if (field === 'minBid') updateTierWarning();
  if (field === 'rangeMin' || field === 'rangeMax') {   // outline the ceiling while it's below the floor
    const inp = document.querySelector('#tiers-tbl [data-range-max="' + i + '"]');
    if (inp) inp.classList.toggle('bad', rangeBad(tierDraft[i]));
  }
}
/** Ceiling below the floor (both filled in) — the save would be refused. */
function rangeBad(t) {
  return t.rangeMin !== '' && t.rangeMax !== '' && Number(t.rangeMax) < Number(t.rangeMin);
}
function addTierRow() {
  tierDraft.push({ id: null, name: '', minBid: STATE ? STATE.settings.smallBlind : 0, rangeMin: '', rangeMax: '' });
  markTiersDirty();
  renderTiers();
  const inputs = document.querySelectorAll('#tiers-tbl .tier-name');
  if (inputs.length) inputs[inputs.length - 1].focus();
}
function moveTier(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= tierDraft.length) return;
  const tmp = tierDraft[i]; tierDraft[i] = tierDraft[j]; tierDraft[j] = tmp;
  markTiersDirty();
  renderTiers();
}
function removeTierRow(i) {
  tierDraft.splice(i, 1);
  markTiersDirty();
  renderTiers();
}
async function saveTiers() {
  const keep = new Set(tierDraft.filter((t) => t.id != null).map((t) => t.id));
  const dropped = tierList().filter((t) => !keep.has(t.id) && tierPlayerCount(t.id) > 0);
  if (dropped.length) {
    const what = dropped.map((t) => t.name + ' (' + tierPlayerCount(t.id) + ' players)').join(', ');
    if (!(await confirmModal('Remove ' + what + '? Those players become untiered and count as the lowest tier.', 'Remove'))) return;
  }
  const tiers = tierDraft.map((t) => ({ id: t.id, name: String(t.name).trim(), minBid: Number(t.minBid),
    rangeMin: t.rangeMin === '' ? null : Number(t.rangeMin), rangeMax: t.rangeMax === '' ? null : Number(t.rangeMax) }));
  const res = await adminAction('tiers', { tiers });
  if (res && res.ok) {
    // Re-seed from the server. The WS push carrying the saved list (with new ids) may land just
    // before or after this response; clearing the sig makes whichever state we have now apply, and
    // the push (if still to come) differs from it and re-seeds again.
    tiersDirty = false;
    tiersSig = '';
    syncTiersFromState(false);
  }
}

// players
const IMG_ACCEPT = 'image/png,image/jpeg,image/webp';
const IMG_HINT = 'JPG/PNG/WebP, under ~500 KB, square-ish, ~800px. Shown when the player gets their opening bid.';
const LOGO_HINT = 'PNG/WebP with a transparent background works best, square, ~300px. Shown on the board team card.';

async function addPlayer() {
  const v = await openModal({ title: 'Add player', submitLabel: 'Add', fields: [
    { name: 'name', label: 'Name', type: 'text', value: '' },
    { name: 'role', label: 'Role', type: 'select', value: '', options: roleOptions('') },
    { name: 'tierId', label: 'Tier', type: 'select', value: '', options: tierOptions() },
    { name: 'discord', label: 'Discord name', type: 'text', value: '' },
    { name: 'image', label: 'Image (optional) — ' + IMG_HINT, type: 'file', accept: IMG_ACCEPT },
  ] });
  if (!v || !v.name.trim()) return;
  const res = await adminAction('player/add', { name: v.name, role: v.role, discord: v.discord, tierId: v.tierId });
  if (res && res.ok && res.id && v.image) await adminAction('player/image', { id: res.id, dataUrl: v.image });
}
async function editPlayer(id) {
  const p = (STATE.players || []).find((x) => x.id === id);
  if (!p) return;
  const v = await openModal({ title: 'Edit player', fields: [
    { name: 'name', label: 'Name', type: 'text', value: p.name },
    { name: 'role', label: 'Role', type: 'select', value: p.role, options: roleOptions(p.role) },
    { name: 'tierId', label: 'Tier', type: 'select', value: p.tierId == null ? '' : p.tierId, options: tierOptions() },
    { name: 'discord', label: 'Discord name', type: 'text', value: p.discord || '' },
    { name: 'image', label: (p.image ? 'Replace image' : 'Image') + ' (optional) — ' + IMG_HINT, type: 'file',
      accept: IMG_ACCEPT, value: p.image ? '/uploads/' + p.image : '' },
  ] });
  if (!v || !v.name.trim()) return;
  await adminAction('player/update', { id, patch: { name: v.name, role: v.role, discord: v.discord, tierId: v.tierId } });
  if (v.image) await adminAction('player/image', { id, dataUrl: v.image });
}
async function removePlayerImage(id) {
  const p = (STATE.players || []).find((x) => x.id === id);
  if (await confirmModal('Remove the image for "' + (p ? p.name : id) + '"?', 'Remove'))
    adminAction('player/image/clear', { id });
}
async function deletePlayer(id) {
  const p = (STATE.players || []).find((x) => x.id === id);
  if (await confirmModal('Delete player "' + (p ? p.name : id) + '"?', 'Delete'))
    adminAction('player/delete', { id });
}
async function importPlayers() {
  const text = val('import-text');
  if (!text.trim()) { await alertModal('Paste a player list first.'); return; }
  const mode = val('import-mode');
  if (mode === 'replace' &&
      !(await confirmModal('Replace the open player pool? Every undrafted player is removed before importing (drafted players are kept).', 'Replace pool'))) return;
  const res = await adminAction('import', { text, mode });
  if (res && res.ok) {
    document.getElementById('import-text').value = '';
    let msg = 'Imported ' + res.added + ' players.';
    if (res.unknownTiers && res.unknownTiers.length) {
      msg += ' Unknown tier names (imported as no tier): ' + res.unknownTiers.join(', ') + '.';
    }
    await alertModal(msg);
  }
}

// team export string
async function copyTeamString() {
  const text = val('team-string');
  if (!text) { await alertModal('No teams yet.'); return; }
  if (await copyText(text)) await alertModal('Copied the team string to the clipboard.');
  else await alertModal('Could not copy automatically. Team string:\n' + text);
}

// roster editing
async function assignPlayer(id) {
  const p = (STATE.players || []).find((x) => x.id === id);
  if (!p) return;
  const v = await openModal({ title: 'Assign ' + p.name + ' to a team', submitLabel: 'Assign', fields: [
    { name: 'captainId', label: 'Team', type: 'select', value: '', options: teamOptions() },
    { name: 'price', label: 'Price', type: 'number', value: 0 },
    { name: 'coCaptain', label: 'Role on the team', type: 'select', value: 'false', options: rosterRoleOptions() },
  ] });
  if (!v || !v.captainId) return;
  adminAction('roster/assign', { playerId: id, captainId: Number(v.captainId), price: Number(v.price) || 0, coCaptain: v.coCaptain === 'true' });
}
async function reassign(id) {
  const p = (STATE.players || []).find((x) => x.id === id);
  if (!p) return;
  const v = await openModal({ title: 'Edit ' + p.name + ' — team & price', fields: [
    { name: 'captainId', label: 'Team', type: 'select', value: String(p.captainId), options: teamOptions() },
    { name: 'price', label: 'Price', type: 'number', value: p.price },
    { name: 'coCaptain', label: 'Role on the team', type: 'select', value: String(!!p.coCaptain), options: rosterRoleOptions() },
  ] });
  if (!v || !v.captainId) return;
  adminAction('roster/assign', { playerId: id, captainId: Number(v.captainId), price: Number(v.price) || 0, coCaptain: v.coCaptain === 'true' });
}
// Player vs co-captain on a team. A co-captain is pre-assigned before the auction, keeps their own
// price, stays on the team through "Empty teams", and shows under the captain on the board.
function rosterRoleOptions() {
  return [{ value: 'false', label: 'Player' }, { value: 'true', label: 'Co-captain' }];
}
function removeFromTeam(id) { adminAction('roster/remove', { playerId: id }); }

// captain password reveal (masked by default so the page is safe to stream)
function revealCode(el) {
  if (el.dataset.shown === '1') { el.textContent = '••••'; el.dataset.shown = '0'; }
  else { el.textContent = el.dataset.code || '(none)'; el.dataset.shown = '1'; }
}

// ----- rendering -----

function val(id) { const e = document.getElementById(id); return e ? e.value : ''; }
function numVal(id) { return Number(val(id)) || 0; }
function setVal(id, v) { const e = document.getElementById(id); if (e) e.value = v; }

function renderStatus(s) {
  const a = s.auction || {};
  const cells = [
    ['Phase', '<span class="pill ' + s.phase + '">' + (s.phase === 'CLOSED' ? 'PAUSED' : s.phase === 'TRADING' ? 'TRADING WINDOW' : s.phase) + '</span>'],   // CLOSED is internal; the UI says Paused
    ['Turn', esc(s.currentTurnCaptain || '—')],
    ['On the block', esc(a.player || '—')],
    ['Highest bid', a.player ? ('$' + a.highestBid + (a.byCaptain ? ' · ' + esc(a.byCaptain) : '')) : '—'],
    ['Sell mode', s.settings.sellMode],
    ['Order', s.settings.turnOrder + (s.settings.turnOrder === 'SNAKE' ? ' ' + s.settings.turnDirection : '')],
  ];
  let html = cells.map(function (c) {
    return '<div class="stat"><span class="k">' + c[0] + '</span><span class="v">' + c[1] + '</span></div>';
  }).join('');

  // Live countdown next to the order info: opening-turn timer, the AUTO auto-sell timer, or
  // — while paused — the snapshot of how much was left when the admin hit Pause.
  let cdLabel = '', cdVal = '', urgent = false;
  if (s.openingSecondsRemaining != null) {
    cdLabel = 'Opening turn'; cdVal = s.openingSecondsRemaining + 's'; urgent = s.openingSecondsRemaining <= 10;
  } else if (s.autoSellSecondsRemaining != null) {
    cdLabel = 'Auto-sell in'; cdVal = s.autoSellSecondsRemaining + 's'; urgent = s.autoSellSecondsRemaining <= 5;
  } else if (s.pausedRemaining) {
    cdLabel = s.pausedRemaining.kind === 'opening' ? 'Paused — opening left' : 'Paused — auto-sell left';
    cdVal = s.pausedRemaining.seconds + 's';
  }
  if (cdVal) {
    html += '<div class="stat"><span class="k">' + cdLabel + '</span>' +
      '<span class="countdown' + (urgent ? ' urgent' : '') + '">' + cdVal + '</span></div>';
  }
  document.getElementById('status-bar').innerHTML = html;
  renderFillAdmin(s);

  const soldBtn = document.getElementById('sold-btn');
  if (soldBtn) soldBtn.disabled = !s.soldArmed;
  // Pause / Resume toggle (like a video player): Pause while opening, bidding or fill-up runs; Resume
  // (accent) while paused, or after a manual Set Finished (it remembered where it was); greyed out
  // before the start and after a natural finish.
  const set = s.settings || {};
  const pauseBtn = document.getElementById('pause-btn');
  if (pauseBtn) {
    pausedNow = !!((s.phase === 'CLOSED' && set.paused) || (s.phase === 'FINISHED' && set.finishedFrom));
    const running = s.phase === 'OPENING' || s.phase === 'BIDDING' || s.phase === 'FILLUP';
    pauseBtn.textContent = pausedNow ? '▶ Resume' : '⏸ Pause';
    pauseBtn.disabled = !pausedNow && !running;
    pauseBtn.classList.toggle('btn-accent', pausedNow);
    pauseBtn.title = pausedNow ? (s.phase === 'FINISHED' ? 'Undo Set Finished: continue where it was' : 'Continue where it was paused')
      : running ? '' : 'Nothing running to pause';
  }
  // Cancel current player: only while paused during bidding.
  const cancelBtn = document.getElementById('cancel-player-btn');
  if (cancelBtn) {
    cancelPlayerName = s.phase === 'CLOSED' && set.paused && set.paused.from === 'BIDDING' && s.auction ? s.auction.player : '';
    cancelBtn.disabled = !cancelPlayerName;
    cancelBtn.title = cancelPlayerName ? '' : 'Pause the auction during bidding first';
  }
  // Not usable during the fill-up round (running or paused) — the server refuses them too.
  const inFill = !!(s.fill && (s.fill.active || s.fill.paused));
  for (const id of ['skip-btn', 'empty-teams-btn']) {
    const b = document.getElementById(id);
    if (b) { b.disabled = inFill; b.title = inFill ? 'Not during the fill-up round' : ''; }
  }
  const emptyBtn = document.getElementById('empty-teams-btn');
  if (emptyBtn && s.phase === 'TRADING') { emptyBtn.disabled = true; emptyBtn.title = 'Not while a trading window is open'; }
}

/** Fill-up order (#7): who picks next in the fill-up round, top first. Shown once anyone is broke;
 *  the ↑/↓ buttons reorder it during the round (before it starts the order follows the rules). */
function renderFillAdmin(s) {
  const box = document.getElementById('fill-admin');
  if (!box) return;
  const fill = s.fill || {};
  const order = fill.order || [];
  if (!order.length && !fill.active && !fill.paused) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const live = fill.active || fill.paused;   // the round's frozen order: reorderable, shows who's done
  let html = '<div class="fill-admin-head"><b>Fill-up order</b> <span class="hint">' +
    (fill.active ? 'top picks next · reorder with ↑/↓ · pick for a captain with Assign'
      : fill.paused ? 'paused · continue with Resume'
        : 'projected (went broke later picks first) · reorder with ↑/↓ · fixed when the fill-up round starts') + '</span></div><ol class="fill-admin-list">';
  order.forEach(function (c, i) {
    html += '<li><span class="fa-name">' + esc(c.name) + '</span><span class="tag">' + c.slots + ' slot' + (c.slots === 1 ? '' : 's') + '</span>' +
      (order.length > 1 ? '<span class="ord-btns"><button class="btn btn-sm" onclick="moveFill(' + c.id + ',\'up\')"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button class="btn btn-sm" onclick="moveFill(' + c.id + ',\'down\')"' + (i === order.length - 1 ? ' disabled' : '') + '>↓</button></span>' : '') + '</li>';
  });
  html += '</ol>';
  if (live && fill.done && fill.done.length) html += '<div class="hint">Done: ' + fill.done.map(esc).join(', ') + '</div>';
  box.innerHTML = html;
}
function moveFill(id, dir) { adminAction('fillup/move', { id: id, dir: dir }); }

function fillSettingsOnce(s) {
  if (settingsInitialized) return;
  settingsInitialized = true;
  setVal('set-sellMode', s.settings.sellMode);
  setVal('set-turnOrder', s.settings.turnOrder);
  setVal('set-turnDirection', s.settings.turnDirection);
  setVal('set-poolOrder', s.settings.poolOrder);
  setVal('set-theme', s.settings.theme);
  setVal('set-boardTitle', s.settings.boardTitle || 'Auction Draft');
  setVal('set-showBidOnBoard', String(s.settings.showBidOnBoard));
  setVal('set-showBudgetOnBoard', String(s.settings.showBudgetOnBoard));
  setVal('set-showTurnOrderOnBoard', String(s.settings.showTurnOrderOnBoard !== false));
  setVal('set-teamIdentityAlways', String(s.settings.teamIdentityAlways));
  setVal('set-showTeamNameOnBoard', String(s.settings.showTeamNameOnBoard));
  setVal('set-closeCurtainOnPause', String(!!s.settings.closeCurtainOnPause));
  setVal('set-smallBlind', s.settings.smallBlind);
  setVal('set-teamBudget', s.settings.teamBudget);
  setVal('set-teamSlots', s.settings.teamSlots + 1);   // team size = captain + player slots
  setVal('set-openingTimeout', s.settings.openingTimeout);
  setVal('set-autoWindow', s.settings.autoWindow);
  setVal('set-soldCooldown', s.settings.soldCooldown);
  setVal('set-openingMessageSeconds', s.settings.openingMessageSeconds);
  setVal('set-soldMessageSeconds', s.settings.soldMessageSeconds);
  setVal('set-tradeMessageSeconds', s.settings.tradeMessageSeconds);
}

/** Logs card: one download link per log file (a new one per Start auction), newest first. */
let logsSig = '';
function renderLogs(s) {
  const box = document.getElementById('logs-list');
  if (!box) return;
  const logs = s.logs || [];
  const sig = JSON.stringify(logs);
  if (sig === logsSig) return;
  logsSig = sig;
  document.getElementById('logs-clear-btn').disabled = !logs.length;
  box.innerHTML = logs.length
    ? '<ul class="logs-list">' + logs.map(function (f) {
      return '<li><a href="/api/admin/logs/' + f.id + '" download="' + esc(f.name) + '">' + esc(f.name) + '</a>' +
        '<span class="hint"> · started ' + esc(f.startedAt) + ' · ' + f.lines + ' line' + (f.lines === 1 ? '' : 's') + '</span></li>';
    }).join('') + '</ul>'
    : 'No log files yet. A new one starts with every Start auction.';
}

function renderCaptains(s) {
  const sig = JSON.stringify((s.captains || []).map((c) => [c.id, c.name, c.code, c.price, c.role, c.seat, c.discord, c.teamGroup, c.teamName, c.logo, c.maxBid, c.broke, c.full, c.draftedCount]));
  if (sig === captainsSig) return;
  captainsSig = sig;

  const slots = s.settings.teamSlots;
  const caps = s.captains || [];
  let html = '<tr><th>#</th><th>Name</th><th>Role</th><th>Discord</th><th>Group</th><th>Team name</th><th>Password</th><th>Invite link</th><th class="num">Price</th><th class="num">Roster</th><th class="num">Budget</th><th>Order</th><th>Actions</th></tr>';
  caps.forEach(function (c, i) {
    html += '<tr>' +
      '<td class="num">' + (c.seat + 1) + '</td>' +
      '<td>' + esc(c.name) + (c.full ? ' <span class="tag full">full</span>' : '') + (c.broke ? ' <span class="tag broke">broke</span>' : '') + '</td>' +
      '<td>' + esc(c.role || '—') + '</td>' +
      '<td>' + esc(c.discord || '—') + '</td>' +
      '<td>' + esc(c.teamGroup || '—') + '</td>' +
      '<td><div class="team-cell">' +   // logo thumb (or an empty placeholder) before the team name
        (c.logo
          ? '<img class="tbl-thumb tbl-logo" src="/uploads/' + esc(c.logo) + '" alt="" title="Team logo">'
          : '<span class="tbl-thumb tbl-logo tbl-thumb-empty" title="No team logo">—</span>') +
        '<span>' + esc(c.teamName || '—') + '</span>' +
      '</div></td>' +
      '<td><span class="code" data-code="' + esc(c.code) + '" data-shown="0" onclick="revealCode(this)" title="Click to reveal / hide">••••</span></td>' +
      '<td><span class="copylink" onclick="copyCaptainLink(' + c.id + ')" title="Click to copy the full invite link (password stays hidden on screen)">?captain=' + esc(c.name) + ' 🔗</span></td>' +
      '<td class="num">$' + c.price + '</td>' +
      '<td class="num">' + (c.draftedCount + 1) + '/' + (slots + 1) + '</td>' +   // incl. the captain, like Team size
      '<td class="num">$' + c.maxBid + '</td>' +
      '<td><div class="ord-btns">' +
        '<button class="btn btn-sm" onclick="moveCaptain(' + c.id + ',\'up\')"' + (i === 0 ? ' disabled' : '') + ' title="Move up">↑</button>' +
        '<button class="btn btn-sm" onclick="moveCaptain(' + c.id + ',\'down\')"' + (i === caps.length - 1 ? ' disabled' : '') + ' title="Move down">↓</button>' +
      '</div></td>' +
      '<td><div class="actions">' +   // flex on an inner div, not the <td>
        '<button class="btn btn-sm" onclick="editCaptain(' + c.id + ')">Edit</button>' +
        (c.logo ? '<button class="btn btn-sm" onclick="removeCaptainLogo(' + c.id + ')">Rmv logo</button>' : '') +
        '<button class="btn btn-sm btn-danger" onclick="deleteCaptain(' + c.id + ')">Del</button>' +
      '</div></td></tr>';
  });
  document.getElementById('captains-tbl').innerHTML = html;
}

function renderPlayers() {
  const s = STATE;
  if (!s) return;
  const filter = val('player-filter') || 'all';
  let players = (s.players || []).slice();   // copy so the sort doesn't mutate STATE
  if (filter === 'open') players = players.filter((p) => p.status === 'open');
  if (filter === 'sold') players = players.filter((p) => p.status === 'sold');
  players.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const sig = filter + '|' + JSON.stringify(tierList()) + '|' +
    JSON.stringify((s.players || []).map((p) => [p.id, p.name, p.role, p.status, p.captainName, p.price, p.discord, p.image, p.tierId, p.coCaptain]));
  if (sig === playersSig) return;
  playersSig = sig;

  document.getElementById('player-count').textContent =
    (s.players || []).length + ' total · ' + (s.players || []).filter((p) => p.status === 'open').length + ' open';

  let html = '<tr><th>Img</th><th>Name</th><th>Role</th><th>Tier</th><th>Discord</th><th>Status</th><th>Team</th><th class="num">Price</th><th>Actions</th></tr>';
  for (const p of players) {
    const isSold = p.status === 'sold';
    const imgCell = p.image
      ? '<img class="tbl-thumb" src="/uploads/' + esc(p.image) + '" alt="" title="' + esc(p.name) + '">'
      : '<span class="tbl-thumb tbl-thumb-empty">—</span>';
    html += '<tr>' +
      '<td>' + imgCell + '</td>' +
      '<td>' + esc(p.name) + '</td>' +
      '<td>' + esc(p.role || '—') + '</td>' +
      '<td>' + (p.tierId != null ? '<span class="tag tier">' + esc(tierName(p.tierId)) + '</span>' : '—') + '</td>' +
      '<td>' + esc(p.discord || '—') + '</td>' +
      '<td><span class="tag ' + p.status + '">' + p.status + '</span>' + (p.coCaptain ? ' <span class="tag co">co-captain</span>' : '') + '</td>' +
      '<td>' + esc(p.captainName || '—') + '</td>' +
      '<td class="num">' + (isSold ? '$' + p.price : '—') + '</td>' +
      '<td><div class="actions">' +   // flex on an inner div, not the <td>
        '<button class="btn btn-sm" onclick="editPlayer(' + p.id + ')">Edit</button>' +
        (p.image ? '<button class="btn btn-sm" onclick="removePlayerImage(' + p.id + ')">Rmv img</button>' : '') +
        (isSold
          ? '<button class="btn btn-sm" onclick="reassign(' + p.id + ')">Team/price</button>' +
            '<button class="btn btn-sm" onclick="removeFromTeam(' + p.id + ')">Unassign</button>'
          : '<button class="btn btn-sm" onclick="assignPlayer(' + p.id + ')">Assign</button>') +
        '<button class="btn btn-sm btn-danger" onclick="deletePlayer(' + p.id + ')">Del</button>' +
      '</div></td></tr>';
  }
  document.getElementById('players-tbl').innerHTML = html;
}

// ----- trading windows (#2 / #12) -----
// The Trades card: settings (middle-window threshold + done flag), Open / Close, the trade form, the
// pending list (in apply order, with the server's checks), and the history. The form is greyed out
// while no window is open. The server checks every trade; the preview here is only a guide.

const WINDOW_NAME = { MIDDLE: 'Middle window', END: 'End window' };
let tradeDraft = { editId: null, a: { captainId: '', playerIds: [] }, b: { captainId: '', playerIds: [] } };
let tradeSig = '';
let tradeSettingsSig = '';

const tMoney = (n) => (n < 0 ? '−$' + -n : '$' + n);
function tradeState() { return (STATE && STATE.trades) || {}; }
function captainName(id) { const c = (STATE.captains || []).find((x) => x.id === Number(id)); return c ? c.name : '?'; }

/** Tradable players of a team: drafted, not the co-captain, not in another pending trade (the
 *  trade being edited keeps its own players). */
function tradablePlayers(captainId) {
  if (!captainId) return [];
  const ts = tradeState();
  const editing = (ts.pending || []).find((t) => t.id === tradeDraft.editId);
  const own = new Set(editing ? [...editing.a.players, ...editing.b.players].map((p) => p.id) : []);
  const busy = new Set((ts.busy || []).filter((id) => !own.has(id)));
  return (STATE.players || []).filter((p) => p.status === 'sold' && p.captainId === Number(captainId) && !p.coCaptain && !busy.has(p.id));
}
function priceOf(id) { const p = (STATE.players || []).find((x) => x.id === id); return p ? p.price || 0 : 0; }

/** Live preview of the draft: values, who pays, budgets + player counts after (from the server's
 *  projection after the pending trades, with the edited trade taken back out). */
function tradePreview() {
  const ts = tradeState();
  const d = tradeDraft;
  if (!d.a.captainId || !d.b.captainId || !ts.projected) return null;
  const base = (cid) => Object.assign({}, ts.projected[cid] || { left: 0, count: 0 });
  const A = base(d.a.captainId), B = base(d.b.captainId);
  const editing = (ts.pending || []).find((t) => t.id === d.editId);
  if (editing && !editing.errors.length) {     // undo the edited trade's own effect
    const va = editing.a.players.reduce((n, p) => n + p.price, 0), vb = editing.b.players.reduce((n, p) => n + p.price, 0);
    const undo = (side, give, get, nGive, nGet) => { side.left += get - give; side.count += nGive - nGet; };
    if (Number(editing.a.captainId) === Number(d.a.captainId)) undo(A, va, vb, editing.a.players.length, editing.b.players.length);
    if (Number(editing.b.captainId) === Number(d.b.captainId)) undo(B, vb, va, editing.b.players.length, editing.a.players.length);
  }
  const va = d.a.playerIds.reduce((n, id) => n + priceOf(id), 0), vb = d.b.playerIds.reduce((n, id) => n + priceOf(id), 0);
  const na = d.a.playerIds.length, nb = d.b.playerIds.length;
  return { va, vb, aLeft: A.left - vb + va, bLeft: B.left - va + vb, aCount: A.count - na + nb, bCount: B.count - nb + na, na, nb };
}

function tradeSideHtml(key, side) {
  const caps = STATE.captains || [];
  const other = tradeDraft[key === 'a' ? 'b' : 'a'].captainId;
  let html = '<div class="trade-side"><select onchange="setTradeTeam(\'' + key + '\', this.value)"><option value="">— team —</option>';
  for (const c of caps) {
    if (String(c.id) === String(other)) continue;
    html += '<option value="' + c.id + '"' + (String(c.id) === String(side.captainId) ? ' selected' : '') + '>' + esc(c.name) + '</option>';
  }
  html += '</select><div class="trade-gives">gives</div><div class="trade-players">';
  const list = tradablePlayers(side.captainId);
  if (!side.captainId) html += '<span class="hint">Choose a team</span>';
  else if (!list.length) html += '<span class="hint">No tradable players (co-captains and players already in a trade can\'t be traded)</span>';
  for (const p of list) {
    const on = side.playerIds.includes(p.id);
    html += '<label class="trade-pl' + (on ? ' on' : '') + '"><input type="checkbox"' + (on ? ' checked' : '') +
      ' onchange="toggleTradePlayer(\'' + key + '\',' + p.id + ',this.checked)"> ' + esc(p.name) + ' <span class="pr">$' + (p.price || 0) + '</span></label>';
  }
  return html + '</div></div>';
}

function renderTradeForm() {
  const ts = tradeState();
  const box = document.getElementById('trade-form');
  const d = tradeDraft;
  const w = ts.window;
  let html = '<div class="trade-sides">' + tradeSideHtml('a', d.a) + '<div class="trade-swap">⇄</div>' + tradeSideHtml('b', d.b) + '</div>';
  const pv = w ? tradePreview() : null;
  let summary = '', notes = [];
  if (pv && (pv.na || pv.nb)) {
    const an = esc(captainName(d.a.captainId)), bn = esc(captainName(d.b.captainId));
    summary = an + ' gives <b>$' + pv.va + '</b> ⇄ ' + bn + ' gives <b>$' + pv.vb + '</b>';
    if (w === 'MIDDLE') summary += pv.va === pv.vb ? ' · even' : ' · <b>' + (pv.vb > pv.va ? an + ' pays ' + bn : bn + ' pays ' + an) + ' $' + Math.abs(pv.vb - pv.va) + '</b>';
    summary += ' <span class="hint">→ ' + an + ' ' + tMoney(pv.aLeft) + ' (' + pv.aCount + ' players) · ' + bn + ' ' + tMoney(pv.bLeft) + ' (' + pv.bCount + ' players)</span>';
    const slots = STATE.settings.teamSlots;
    if (!pv.na || !pv.nb) notes.push(['err', 'Each team has to give at least one player.']);
    if (w === 'END' && pv.na && pv.nb && pv.na !== pv.nb) notes.push(['err', 'In the end window both teams trade the same number of players.']);
    if (pv.aCount > slots) notes.push(['err', captainName(d.a.captainId) + '\'s team would have more than ' + slots + ' players.']);
    if (pv.bCount > slots) notes.push(['err', captainName(d.b.captainId) + '\'s team would have more than ' + slots + ' players.']);
    for (const [cid, left] of [[d.a.captainId, pv.aLeft], [d.b.captainId, pv.bLeft]]) {
      if (left < 0) notes.push([w === 'MIDDLE' ? 'err' : 'warn', captainName(cid) + ' would end at ' + tMoney(left) + (w === 'MIDDLE' ? ': not allowed in the middle window.' : ': allowed, discuss it before closing.')]);
    }
  }
  html += '<div class="trade-summary">' + (summary || '<span class="hint">' + (w ? 'Choose both teams and the players each one gives.' : 'Trades can be entered while a trading window is open.') + '</span>') + '</div>';
  for (const [k, msg] of notes) html += '<div class="trade-note ' + k + '">' + (k === 'warn' ? WARN_SVG : '✕') + ' ' + esc(msg) + '</div>';
  const ready = !!(w && pv && pv.na && pv.nb && !notes.some((n) => n[0] === 'err'));
  html += '<div class="btn-row">' +
    '<button class="btn btn-accent" onclick="submitTrade()"' + (ready ? '' : ' disabled') + '>' + (d.editId ? 'Save trade #' + d.editId : 'Add trade') + '</button>' +
    (d.editId || d.a.captainId || d.b.captainId ? '<button class="btn" onclick="resetTradeDraft()">' + (d.editId ? 'Cancel edit' : 'Clear') + '</button>' : '') + '</div>';
  box.innerHTML = html;
}

function setTradeTeam(key, cid) { tradeDraft[key] = { captainId: cid ? Number(cid) : '', playerIds: [] }; renderTradeForm(); }
function toggleTradePlayer(key, id, on) {
  const s = tradeDraft[key];
  s.playerIds = on ? s.playerIds.concat(id) : s.playerIds.filter((x) => x !== id);
  renderTradeForm();
}
function resetTradeDraft() { tradeDraft = { editId: null, a: { captainId: '', playerIds: [] }, b: { captainId: '', playerIds: [] } }; renderTradeForm(); }
async function submitTrade() {
  const d = tradeDraft;
  const body = { a: { captainId: d.a.captainId, playerIds: d.a.playerIds }, b: { captainId: d.b.captainId, playerIds: d.b.playerIds } };
  const res = await adminAction(d.editId ? 'trade/update' : 'trade/add', d.editId ? Object.assign({ id: d.editId }, body) : body);
  if (res && res.ok) resetTradeDraft();
}
function editTrade(id) {
  const t = (tradeState().pending || []).find((x) => x.id === id);
  if (!t) return;
  tradeDraft = { editId: id, a: { captainId: t.a.captainId, playerIds: t.a.players.map((p) => p.id) }, b: { captainId: t.b.captainId, playerIds: t.b.players.map((p) => p.id) } };
  renderTradeForm();
}
function deleteTrade(id) { adminAction('trade/delete', { id }, 'Delete trade #' + id + '?'); }

function tradeLine(t) {
  const side = (s) => '<b>' + esc(s.name) + '</b> gives ' + s.players.map((p) => esc(p.name) + ' <span class="pr">$' + p.price + '</span>').join(', ');
  let html = side(t.a) + ' <span class="trade-swap-sm">⇄</span> ' + side(t.b);
  if (t.pays) html += ' · <b>' + esc(t.pays.from) + ' pays ' + esc(t.pays.to) + ' $' + t.pays.amount + '</b>';
  else if (t.window === 'MIDDLE') html += ' · even';
  return html;
}

function renderTradePending(ts) {
  const box = document.getElementById('trade-pending');
  const list = ts.pending || [];
  if (!list.length) { box.innerHTML = '<div class="hint">' + (ts.window ? 'No trades entered yet.' : '—') + '</div>'; return; }
  box.innerHTML = list.map((t) => {
    const msgs = t.errors.map((m) => '<div class="trade-note err">✕ ' + esc(m) + '</div>').join('') +
      t.warnings.map((m) => '<div class="trade-note warn">' + WARN_SVG + ' ' + esc(m) + '</div>').join('');
    return '<div class="trade-row' + (t.errors.length ? ' bad' : '') + '"><span class="trade-id">#' + t.id + '</span>' +
      '<div class="trade-main"><div>' + tradeLine(t) + ' <span class="hint">→ ' + esc(t.a.name) + ' ' + tMoney(t.aLeft) + ' · ' + esc(t.b.name) + ' ' + tMoney(t.bLeft) + '</span></div>' + msgs + '</div>' +
      '<div class="actions"><button class="btn btn-sm" onclick="editTrade(' + t.id + ')">Edit</button>' +
      '<button class="btn btn-sm btn-danger" onclick="deleteTrade(' + t.id + ')">Delete</button></div></div>';
  }).join('');
}

function renderTradeHistory(ts) {
  const box = document.getElementById('trade-history');
  const list = ts.history || [];
  if (!list.length) { box.className = 'hint'; box.textContent = 'No trades yet.'; return; }
  box.className = '';
  const time = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  box.innerHTML = list.map((t) => '<div class="trade-row done"><span class="trade-id">#' + t.id + '</span><div class="trade-main">' +
    '<span class="tag">' + WINDOW_NAME[t.window] + '</span> ' + tradeLine(t) +
    ' <span class="hint">→ ' + esc(t.a.name) + ' ' + tMoney(t.a.left) + ' · ' + esc(t.b.name) + ' ' + tMoney(t.b.left) + ' · ' + time(t.at) + '</span></div></div>').join('');
}

function renderTrades(s) {
  const ts = s.trades || {};
  const w = ts.window;
  const pill = document.getElementById('trade-status');
  pill.textContent = w ? WINDOW_NAME[w] + ' open' : 'Closed';
  pill.className = 'pill ' + (w ? 'TRADING' : 'CLOSED');
  // Open: between lots (an opening turn, or paused before a player is opened) or once finished.
  const set = s.settings || {};
  const between = (s.phase === 'OPENING' || (s.phase === 'CLOSED' && set.paused && set.paused.from === 'OPENING')) && !(s.auction && s.auction.player);
  const openBtn = document.getElementById('trade-open-btn');
  openBtn.disabled = !!w || !(between || s.phase === 'FINISHED');
  openBtn.textContent = s.phase === 'FINISHED' ? 'Open end window' : 'Open middle window';
  openBtn.title = openBtn.disabled && !w ? 'Opens between lots (an opening turn, or paused before a player is opened) or once finished' : '';
  const closeBtn = document.getElementById('trade-close-btn');
  closeBtn.disabled = !w;
  document.getElementById('trade-body').classList.toggle('off', !w);
  const thr = ts.threshold;
  document.getElementById('trade-empty').textContent = 'now ' + ts.emptySlots + ' empty' + (thr == null ? ' · no middle window' : '');
  const setSig = JSON.stringify([thr, ts.middleDone]);
  if (setSig !== tradeSettingsSig) {   // only on change, so typing isn't overwritten
    tradeSettingsSig = setSig;
    setVal('trade-threshold', thr == null ? '' : thr);
    document.getElementById('trade-middle-done').checked = !!ts.middleDone;
  }
  if (!w && tradeDraft.editId) resetTradeDraft();
  const sig = JSON.stringify([ts, (s.players || []).map((p) => [p.id, p.captainId, p.price, p.coCaptain, p.status]), (s.captains || []).map((c) => [c.id, c.name])]);
  if (sig === tradeSig) return;
  tradeSig = sig;
  // Drop draft players that left the team or joined another trade.
  for (const k of ['a', 'b']) {
    const ok = new Set(tradablePlayers(tradeDraft[k].captainId).map((p) => p.id));
    tradeDraft[k].playerIds = tradeDraft[k].playerIds.filter((id) => ok.has(id));
  }
  renderTradeForm();
  renderTradePending(ts);
  renderTradeHistory(ts);
}

function saveTradeSettings() {
  adminAction('settings', { patch: { tradeThreshold: val('trade-threshold'), middleTradeDone: document.getElementById('trade-middle-done').checked } });
}
function openTradeWindow() {
  const fin = STATE.phase === 'FINISHED';
  adminAction('trade/open', {}, fin ? 'Open the end trading window? Closing it finishes the auction again.'
    : 'Open the middle trading window now? Nobody can open a player until you close it.');
}
function closeTradeWindow() {
  const ts = tradeState();
  const n = (ts.pending || []).length;
  const warn = (ts.pending || []).some((t) => t.warnings.length);
  adminAction('trade/close', {}, (n ? 'Apply ' + n + ' trade' + (n === 1 ? '' : 's') + ' and close the ' + (ts.window === 'END' ? 'end' : 'middle') + ' window?'
    : 'Close the window without any trades?') + (warn ? ' Some trades leave a team below $0.' : '') +
    (ts.window === 'END' ? ' The auction is finished afterwards.' : ' The auction continues with the next opening turn.'));
}

function setConn(cls, text) {
  const el = document.getElementById('conn');
  if (el) { el.className = 'conn ' + cls; el.textContent = text; }
}

function renderTeamString(s) {
  const el = document.getElementById('team-string');
  if (!el) return;
  const v = s.teamString || '';
  if (el.value !== v) el.value = v;   // only rewrite on change (don't clobber a selection)
}

function onAdminState(state) {
  if (state && state.unauthorized) { location.href = '/admin'; return; }
  STATE = state;
  setConn('live', 'live');
  renderStatus(state);
  renderTrades(state);
  fillSettingsOnce(state);
  renderCaptains(state);
  renderLogs(state);
  syncTiersFromState(false);
  updateTierCounts();
  renderPlayers();
  renderTeamString(state);
}

connectState('?view=admin', onAdminState);
