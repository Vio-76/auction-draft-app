/* Spectator board. Build-once / update-in-place rendering (no whole-grid innerHTML, no
   icon re-decode → no flicker) — ported from Board.html. The old poll/jitter/backoff/
   cache/visibility machinery is gone: state arrives over the WebSocket (connectState).
   `ROLES` is injected by an inline script in board.ejs before this file loads. */

let cardEls = {};        // captain -> { el, ...refs }
let messageShown = false;
let poolCols = null;     // column key -> { col, list, count }
let poolPrefix = null;   // 3-letter role prefix -> ROLES entry
let turnChips = null;    // [chip elements] in seat order

// ----- team cards -----

// Balanced team rows (see .team-grid in board.css): the fewest rows the width allows at the
// minimum card width, then just enough columns to fill them evenly; cards grow up to the max.
const TEAM_GAP = 16, TEAM_MIN = 215, TEAM_MAX = 250;
let teamLayoutKey = '';
function layoutTeams() {
  const grid = document.getElementById('board');
  if (!grid) return;
  const n = Object.keys(cardEls).length;
  const w = grid.clientWidth;                       // includes the padding set below
  const key = n + '|' + w;
  if (key === teamLayoutKey) return;
  teamLayoutKey = key;
  if (!n || !w) { grid.style.paddingInline = ''; return; }
  const maxCols = Math.max(1, Math.floor((w + TEAM_GAP) / (TEAM_MIN + TEAM_GAP)));
  const rows = Math.ceil(n / maxCols);
  const cols = Math.ceil(n / rows);
  // One column (phones): the card fills the width, as before; otherwise grow up to the max.
  const cardW = cols === 1 ? w : Math.min(TEAM_MAX, Math.floor((w - (cols - 1) * TEAM_GAP) / cols));
  const rowW = cols * cardW + (cols - 1) * TEAM_GAP;
  grid.style.setProperty('--card-w', cardW + 'px');
  grid.style.paddingInline = Math.max(0, Math.floor((w - rowW) / 2)) + 'px';   // a row holds exactly `cols`
}
window.addEventListener('resize', layoutTeams);

// The mint bar under the board title is as long as the title's text (board.css uses --title-w).
// CSS alone can't do that once a long title wraps (the box is then as wide as the column), so
// measure the longest line. Runs once the web font is in, and on resize.
function fitTitleBar() {
  const t = document.querySelector('.board-title');
  if (!t) return;
  const r = document.createRange();
  r.selectNodeContents(t);
  const rights = [...r.getClientRects()].map((x) => x.right);
  if (rights.length) t.style.setProperty('--title-w', (Math.max(...rights) - t.getBoundingClientRect().left) + 'px');
}
if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitTitleBar);
fitTitleBar();
window.addEventListener('resize', fitTitleBar);

function render(state) {
  const root = document.getElementById('board');
  if (!state) return;
  if (state.error) { showMessage(root, esc(state.error)); return; }

  const teams = state.teams || [];
  if (!teams.length) { showMessage(root, 'No teams yet.'); updateSub(0); return; }
  if (messageShown) { root.innerHTML = ''; cardEls = {}; messageShown = false; }

  // Once the auction is over, the budget block is no longer meaningful — hide it and let the
  // card show just the final roster (+ team op.gg link).
  const finished = !!(state.turn && state.turn.phase === 'FINISHED');
  root.classList.toggle('finished', finished);   // no turn arrow any more: cards drop its top room
  // Fill-up round: only the captains still in the stack take part.
  const fu = state.fill && state.fill.active ? state.fill : null;
  const inFill = {};
  if (fu) for (const o of fu.order || []) inFill[o.name] = true;
  for (const n of (fu && fu.done) || []) delete inFill[n];
  // Admin toggle: whether the available-budget bar shows at all (default on if unspecified).
  const showBudget = state.showBudgetOnBoard !== false;
  // A sale arriving now: the winner's budget waits for the stage's card flight (stage.js).
  const saleWinner = stageSaleWinner(state);
  if (saleWinner && cardEls[saleWinner]) cardEls[saleWinner].budgetHold = true;
  // A trade reveal arriving now: its teams' budgets wait for their trade's cards to land (stage.js).
  const tradeHold = stageTradeHold(state);
  if (tradeHold) for (const team in tradeHold.teams) if (cardEls[team]) cardEls[team].budgetHold = true;

  const seen = {};
  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    seen[t.captain] = true;
    let card = cardEls[t.captain];
    if (!card) card = cardEls[t.captain] = buildCard(t);
    // Fade a card that can't take part right now: in the auction a full or broke team, or one the
    // current bid has priced out; in the fill-up round every team that isn't in the stack.
    const out = finished ? false : fu ? !inFill[t.captain] : (t.full || t.broke || t.pricedOut);
    updateCard(card, t, out, finished, showBudget);
    if (root.children[i] !== card.el) root.insertBefore(card.el, root.children[i] || null);
  }
  for (const cap in cardEls) {
    if (!seen[cap]) { root.removeChild(cardEls[cap].el); delete cardEls[cap]; }
  }
  layoutTeams();
  stageTradeSlots();   // trade reveal: moved players' slots stay empty until their card lands

  updateSub(teams.length, state.turn && state.turn.phase);
  renderStage(state);   // stage.js: the live scene above the team grid
  const pickBanner = !!(state.soldMessage && state.soldMessage.kind === 'pick');   // fill-up picks keep flowing
  renderPool(state.openPlayers || [], state.tiers || [], state.defaultMinBid, state.fill);
  renderFill(state.fill);
  renderTurn(state.turn, state.showTurnOrderOnBoard !== false);
  // Both order sections hidden (no broke captains, turn order off): drop the row and its top margin.
  const orderRow = document.querySelector('.order-row');
  if (orderRow) orderRow.style.display = [...orderRow.children].some((c) => c.style.display !== 'none') ? '' : 'none';
  renderTurnFlag(state.turn, !!state.openingMessage || (!!state.soldMessage && !pickBanner) || !!(state.fill && state.fill.paused) || !!state.tradeReveal);
}

// Turn flag: one arrow chip (pointing the way the turn moves next: → waterfall / snake going
// down, ← snake going back up, same as the turn badge) on the top edge of the turn-holder's team card. It sits in
// #board (not inside a card: cards clip with overflow:hidden), absolutely positioned over the
// card, and slides to the next card when the turn moves on. Shown in OPENING, BIDDING (stays on the
// opener) and while paused (CLOSED — also before the auction starts, on the first seat), hidden while an opening/sold announcement shows, in the fill-up round (running or
// paused) and once finished. After being hidden it reappears on the card it was last on
// and slides from there, so a sale still shows the move. Cards are in seat order, same as
// turn.order, so turn.order[currentIndex] names the card.
let turnFlag = null, turnFlagName = '', turnFlagShown = false;
function renderTurnFlag(turn, suppress) {
  const root = document.getElementById('board');
  if (!root) return;
  if (!turnFlag) {
    turnFlag = el('div', 'turn-flag');
    turnFlag.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
    turnFlag.setAttribute('aria-hidden', 'true');   // the turn order list already says this
    turnFlag.dataset.tip = 'choosing a player';     // instant hover label (same as the crowns), in every phase
  }
  if (turnFlag.parentNode !== root) root.appendChild(turnFlag);   // showMessage() wipes #board
  const phase = turn && turn.phase;
  const order = (turn && turn.order) || [];
  const i = turn ? turn.currentIndex : -1;
  const name = (phase === 'OPENING' || phase === 'BIDDING' || phase === 'CLOSED') && i >= 0 && i < order.length ? order[i] : '';
  const card = name ? cardEls[name] : null;
  turnFlag.classList.toggle('left', !!turn && turn.mode === 'SNAKE' && turn.direction === 'UP');
  if (!card || suppress || messageShown) {
    turnFlag.classList.remove('show');
    turnFlagShown = false;
    return;
  }
  if (!turnFlagShown) {
    const from = (turnFlagName && turnFlagName !== name && cardEls[turnFlagName]) || card;
    placeTurnFlag(from, false);
    turnFlag.classList.add('show');
    turnFlagShown = true;
    if (from !== card) requestAnimationFrame(() => placeTurnFlag(card, true));
  } else {
    placeTurnFlag(card, true);
  }
  turnFlagName = name;
}
function placeTurnFlag(card, animate) {
  if (!turnFlag || !card || !card.el.isConnected) return;
  const x = card.el.offsetLeft + card.el.offsetWidth / 2;   // offsets are relative to #board
  // Vertically centred in the gap between the card's top strip (::before, 3–6px by theme) and its
  // first visible content (the team-name crest, or the captain row when no identity is shown).
  const strip = parseFloat(getComputedStyle(card.el, '::before').height) || 0;
  let first = null;
  for (const c of card.el.children) if (c.offsetHeight) { first = c; break; }
  const contentTop = first ? first.offsetTop : strip;
  const y = card.el.offsetTop + card.el.clientTop + Math.round((strip + contentTop - turnFlag.offsetHeight) / 2)
    + 3;   // optical nudge: the team name's line box has empty space above the letters
  const t = 'translate(' + x + 'px,' + y + 'px) translate(-50%,0)';
  if (turnFlag.style.transform === t) return;
  if (!animate) turnFlag.style.transition = 'none';
  turnFlag.style.transform = t;
  if (!animate) { void turnFlag.offsetWidth; turnFlag.style.transition = ''; }
}
window.addEventListener('resize', () => {   // after layoutTeams' listener: jump, don't slide
  if (turnFlagShown && cardEls[turnFlagName]) placeTurnFlag(cardEls[turnFlagName], false);
});

function showMessage(root, msg) {
  root.innerHTML = '<div class="board-empty">' + msg + '</div>';
  turnFlagShown = false; turnFlagName = '';   // the flag went with the cards
  cardEls = {};
  layoutTeams();
  messageShown = true;
  renderStage(null);
  renderFill(null);
  hidePool();
  hideTurn();
}

// Header, top right: "<phase> · N teams". The turn order type / direction is admin-only.
const PHASE_LABELS = { OPENING: 'Opening bid', BIDDING: 'Bidding', CLOSED: 'Paused', FILLUP: 'Fill-up round', TRADING: 'Trading window', FINISHED: 'Finished' };
/** Section-header notes: the phase beside "Stage", the team count beside "Teams". */
function updateSub(n, phase) {
  const ph = document.getElementById('stage-phase');
  if (ph) setText(ph, (n && PHASE_LABELS[phase]) || '');
  const cnt = document.getElementById('team-count');
  if (cnt) setText(cnt, n ? String(n) : '');
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function setText(node, v) { if (node.textContent !== v) node.textContent = v; }

// ----- player links (op.gg & co.) -----
// Every name on the board (pool, team cards incl. captains / co-captains, the player on the stage
// pedestal) links to that account on a stats site; the viewer picks the site with the switch in the
// Teams header (remembered in localStorage, default op.gg). Names are Riot IDs ("Name#TAG"); the
// region is fixed to EUW. The FINISHED "Team ↗" link is a multi-search; sites without one fall back
// to op.gg's. A name that isn't a real account still gets its link (the site then says not found).
function splitRiotId(id) {
  const s = String(id).trim();
  const i = s.lastIndexOf('#');
  return i < 0 ? [s, ''] : [s.slice(0, i).trim(), s.slice(i + 1).trim()];
}
function riotSlug(id) {   // "Name#TAG" -> "Name-TAG" (each part URL-encoded)
  const [game, tag] = splitRiotId(id);
  return encodeURIComponent(game) + (tag ? '-' + encodeURIComponent(tag) : '');
}
const opggMulti = (ids) => 'https://op.gg/lol/multisearch/euw?summoners=' + ids.map((id) => encodeURIComponent(String(id).trim())).join('%2C');
const LINK_SITES = {
  opgg:    { label: 'OP.GG',   profile: (id) => 'https://op.gg/lol/summoners/euw/' + riotSlug(id), multi: opggMulti },
  ugg:     { label: 'U.GG',    profile: (id) => 'https://u.gg/lol/profile/euw1/' + riotSlug(id).toLowerCase() + '/overview',
             multi: (ids) => 'https://u.gg/lol/multisearch?summoners=' + ids.map(riotSlug).join(',') + '&region=euw1' },
  log:     { label: 'LeagueofGraphs', profile: (id) => 'https://www.leagueofgraphs.com/summoner/euw/' + riotSlug(id) },
  deeplol: { label: 'deeplol', profile: (id) => 'https://www.deeplol.gg/summoner/euw/' + riotSlug(id) },
};
let linkSite = 'opgg';
try { const v = localStorage.getItem('boardLinkSite'); if (LINK_SITES[v]) linkSite = v; } catch (e) { /* storage blocked */ }

function profileUrl(id) { return LINK_SITES[linkSite].profile(id); }
/** The Team link for a roster: { url, label } of the multi-search actually opened (op.gg fallback). */
function teamLink(ids) {
  const site = LINK_SITES[linkSite].multi ? LINK_SITES[linkSite] : LINK_SITES.opgg;
  return { url: site.multi(ids), label: site.label };
}
function makeLink(cls, text) {
  const a = el('a', 'name-link' + (cls ? ' ' + cls : ''), text);
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}
/** Points a name link at `id`'s profile; no id = not a link (no href). */
function setLink(a, id) {
  if (!id) { a.removeAttribute('href'); delete a.dataset.rid; return; }
  a.dataset.rid = id;
  const href = profileUrl(id);
  if (a.getAttribute('href') !== href) a.href = href;
}
/** The same as an HTML string, for markup built with innerHTML (stage.js). */
function linkHtml(id) {
  return '<a class="name-link" target="_blank" rel="noopener" data-rid="' + esc(id) + '" href="' + esc(profileUrl(id)) + '">' + esc(id) + '</a>';
}

(function wireLinkSwitch() {
  const sw = document.getElementById('link-switch');
  if (!sw) return;
  const paint = () => { for (const b of sw.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.site === linkSite)); };
  paint();
  sw.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-site]');
    if (!b || !LINK_SITES[b.dataset.site] || b.dataset.site === linkSite) return;
    linkSite = b.dataset.site;
    try { localStorage.setItem('boardLinkSite', linkSite); } catch (err) { /* storage blocked */ }
    paint();
    for (const a of document.querySelectorAll('a[data-rid]')) setLink(a, a.dataset.rid);
    for (const k in cardEls) paintTeamLink(cardEls[k]);
  });
})();

// Player card on hover (#8): names with a card (the accent dot) show it next to the name while the
// mouse is on them; the click goes to the stats site. One floating element on <body> (position:
// fixed, so the cards' overflow:hidden can't clip it), placed right of the name, else left of it.
const cardHover = el('div', 'card-hover');
const cardHoverImg = el('img');
cardHoverImg.alt = '';
cardHoverImg.decoding = 'async';
const cardHoverName = el('div', 'card-hover-name');
const cardHoverMeta = el('div', 'card-hover-meta');
cardHover.append(cardHoverImg, cardHoverName, cardHoverMeta);
document.body.appendChild(cardHover);
let cardHoverFor = null;
function placeCardHover() {
  if (!cardHoverFor || !cardHoverFor.isConnected) return;   // pool chips are rebuilt per push
  const r = cardHoverFor.getBoundingClientRect();
  const w = cardHover.offsetWidth, h = cardHover.offsetHeight, gap = 12;
  let x = r.right + gap;
  if (x + w > innerWidth - 8) x = Math.max(8, r.left - gap - w);
  const y = Math.max(8, Math.min(innerHeight - h - 8, r.top + r.height / 2 - h / 2));
  cardHover.style.left = x + 'px';
  cardHover.style.top = y + 'px';
}
function hideCardHover() { cardHoverFor = null; cardHover.classList.remove('show'); }
document.addEventListener('mouseover', (e) => {
  const a = e.target.closest && e.target.closest('a.name-link');
  const p = a && a._card;
  if (!p) { if (cardHoverFor) hideCardHover(); return; }
  if (a === cardHoverFor) return;
  cardHoverFor = a;
  if (cardHoverImg.getAttribute('src') !== p.image) {
    cardHoverImg.onload = placeCardHover;   // the box follows the image: re-place once its size is known
    cardHoverImg.src = p.image;
  }
  setText(cardHoverName, p.name || '');
  renderCardMeta(cardHoverMeta, p);
  cardHover.classList.add('show');
  placeCardHover();
});
document.documentElement.addEventListener('mouseleave', hideCardHover);
window.addEventListener('scroll', hideCardHover, { passive: true });

// Counts the number shown in `node` up or down to `to` over `ms` (ease-out); `fmt` turns a number
// into the node's HTML. `base` names what is being counted (a player, a team's budget format): a
// new base or ms 0 jumps straight to `to`. Repeating the same target is a no-op, and a newer call
// replaces a running count. `resetCount` forgets the node after other code wrote it.
// The board animates whatever the OS "reduce motion" setting says (it's a show screen), so no check here.
function countTo(node, to, ms, fmt, base) {
  if (node.countBase === base && node.countTarget === to) return;
  const from = node.countBase === base && typeof node.countShown === 'number' ? node.countShown : to;
  node.countBase = base;
  node.countTarget = to;
  const run = node.countRun = (node.countRun || 0) + 1;
  if (!ms || from === to) { node.countShown = to; node.innerHTML = fmt(to); return; }
  const t0 = performance.now();
  (function step(now) {
    if (node.countRun !== run) return;
    const k = Math.max(0, Math.min(1, (now - t0) / ms)), e = 1 - Math.pow(1 - k, 3);
    node.countShown = Math.round(from + (to - from) * e);
    node.innerHTML = fmt(node.countShown);
    if (k < 1) requestAnimationFrame(step);
  })(t0);
}
function resetCount(node) { node.countBase = undefined; node.countRun = (node.countRun || 0) + 1; }

// Captain / co-captain crowns (filled / outline), drawn in currentColor so they follow the name.
const CROWN_PATH = 'M2.5 17 L4 7 L8.5 11 L12 4 L15.5 11 L20 7 L21.5 17 Z';
const CROWN_FILLED = '<path d="' + CROWN_PATH + '" fill="currentColor"/>' +
  '<rect x="2.5" y="18.5" width="19" height="2.5" rx="1" fill="currentColor"/>';
const CROWN_OUTLINE = '<path d="' + CROWN_PATH + '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>' +
  '<rect x="2.5" y="18.5" width="19" height="2.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.4"/>';
function crownIcon(inner, label) {
  const span = el('span', 'crown');
  span.dataset.tip = label;          // instant hover label (below), not a native title: that one is delayed
  span.setAttribute('aria-label', label);
  span.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + inner + '</svg>';
  return span;
}

// Hover label for [data-tip] elements: one floating element on <body>, so the cards' overflow:hidden
// can't clip it. Shown straight away, placed above the element.
const hoverTip = el('div', 'hover-tip');
document.body.appendChild(hoverTip);
document.addEventListener('mouseover', (e) => {
  const t = e.target.closest && e.target.closest('[data-tip]');
  if (!t) { hoverTip.classList.remove('show'); return; }
  hoverTip.textContent = t.dataset.tip;
  const r = t.getBoundingClientRect();
  hoverTip.style.left = (r.left + r.width / 2 + scrollX) + 'px';
  hoverTip.style.top = (r.top + scrollY) + 'px';
  hoverTip.classList.add('show');
});
window.addEventListener('scroll', () => hoverTip.classList.remove('show'), { passive: true });

function buildCard(t) {
  const card = { el: el('div', 'team-card') };

  // Team identity "crest" (team name above the logo, group badge pinned top-right) — shown at the
  // very top whenever the server sends any of them (see updateCard; the server decides when they're
  // visible). Hidden by default so a card with none looks exactly as before.
  card.identity = el('div', 'team-identity');
  card.identity.style.display = 'none';
  card.teamLogo = el('img', 'team-logo');
  card.teamLogo.alt = '';
  card.teamLogo.decoding = 'async';
  card.teamName = el('span', 'team-name');
  // Group badge: a big "A"/"B" (as large as the team name) with a small "group" caption below.
  card.teamGroup = el('div', 'team-group');
  card.teamGroupLetter = el('span', 'team-group-letter');
  card.teamGroup.appendChild(card.teamGroupLetter);
  card.teamGroup.appendChild(el('span', 'team-group-label', 'group'));
  card.identity.appendChild(card.teamName);
  card.identity.appendChild(card.teamLogo);
  card.identity.appendChild(card.teamGroup);
  card.el.appendChild(card.identity);

  const roster = el('div', 'roster');

  const capRow = card.capRow = el('div', 'roster-row captain');
  const capName = el('span', 'slot-name');
  capName.appendChild(crownIcon(CROWN_FILLED, 'Captain'));
  card.captainName = makeLink('cap-name');
  capName.appendChild(card.captainName);
  capRow.appendChild(capName);
  card.captainPrice = el('span', 'slot-price');
  capRow.appendChild(card.captainPrice);
  roster.appendChild(capRow);

  // Player slots. A slot holding the team's co-captain (always the first, see draftedPlayers) gets
  // the outline crown and the captain's name style; the crown span is hidden on ordinary slots.
  card.slots = [];
  const slotCount = (t.players || []).length;
  for (let i = 0; i < slotCount; i++) {
    const row = el('div', 'roster-row');
    const slotName = el('span', 'slot-name');
    const coIcon = crownIcon(CROWN_OUTLINE, 'Co-captain');
    coIcon.style.display = 'none';
    const name = makeLink('slot-text');
    slotName.appendChild(coIcon);
    slotName.appendChild(name);
    const tradedMark = el('span', 'traded-mark', '⇄');   // traded (#2 / #12): hover tip says from whom
    tradedMark.style.display = 'none';
    slotName.appendChild(tradedMark);
    const dot = el('span', 'card-dot');     // player card (#8)
    dot.style.display = 'none';
    slotName.appendChild(dot);
    const price = el('span', 'slot-price');
    row.appendChild(slotName);
    row.appendChild(price);
    roster.appendChild(row);
    card.slots.push({ row: row, slotName: slotName, name: name, price: price, coIcon: coIcon, dot: dot, tradedMark: tradedMark });
  }
  card.el.appendChild(roster);

  const rolesWrap = el('div', 'roles');
  card.roles = [];
  for (let i = 0; i < ROLES.length; i++) {
    const r = ROLES[i];
    const rEl = el('div', 'role role-' + r.key, r.hasIcon ? '' : r.label.slice(0, 3));
    rEl.title = r.label;
    rolesWrap.appendChild(rEl);
    card.roles.push(rEl);
  }
  card.el.appendChild(rolesWrap);

  // Budget block at the bottom: "Budget" + "$left / total" over a bar of what's left. A broke team
  // shows "Broke" + "$left left" without the bar; a full team hides the block.
  card.budget = el('div', 'team-budget');
  const budgetHead = el('div', 'team-budget-head');
  card.budgetKey = el('span', 'team-budget-key');
  budgetHead.appendChild(card.budgetKey);
  card.budgetVal = el('span', 'team-budget-val');
  budgetHead.appendChild(card.budgetVal);
  card.budget.appendChild(budgetHead);
  const budgetTrack = card.budgetTrack = el('div', 'team-budget-track');
  card.budgetFill = el('div', 'team-budget-fill');
  budgetTrack.appendChild(card.budgetFill);
  card.budget.appendChild(budgetTrack);
  card.el.appendChild(card.budget);

  // Multi-search link for the finished roster (site from the link switch) — hidden until FINISHED.
  card.oppg = el('a', 'team-oppg');
  card.oppg.target = '_blank';
  card.oppg.rel = 'noopener';
  card.oppg.style.display = 'none';
  card.el.appendChild(card.oppg);

  return card;
}

// Budget block. Hidden once FINISHED and for a full team. A broke team (#7) always shows the word
// "Broke" (roster-derived, like the old headline); the money only with the budget setting on.
// ms > 0 counts the money to its new value and slides the bar along with it.
function paintBudget(card, ms) {
  const { t, finished, showBudget } = card.budgetData;
  const broke = !t.full && !!t.broke;
  card.budget.style.display = (finished || t.full || (!broke && !showBudget)) ? 'none' : '';
  card.budget.classList.toggle('broke', broke);
  setText(card.budgetKey, broke ? 'Broke' : 'Budget');
  if (!showBudget) { resetCount(card.budgetVal); card.budgetVal.textContent = ''; }
  else {
    const tail = broke ? ' <small>left</small>' : ' <small>/ ' + esc(t.teamBudget) + '</small>';
    countTo(card.budgetVal, Number(t.leftOver) || 0, ms, (v) => '$' + v + tail, tail);
  }
  card.budgetTrack.style.display = broke ? 'none' : '';
  const budgetFrac = t.teamBudget > 0 ? Math.max(0, Math.min(1, t.leftOver / t.teamBudget)) : 0;
  card.budgetFill.style.transition = ms ?'width ' + ms + 'ms cubic-bezier(.3,0,.2,1)' : 'none';
  card.budgetFill.style.width = (budgetFrac * 100) + '%';
}
function releaseBudget(card, ms) {
  if (!card || !card.budgetHold) return;
  card.budgetHold = false;
  if (card.budgetData) paintBudget(card, ms);
}

function updateCard(card, t, faded, finished, showBudget) {
  card.el.classList.toggle('faded', !!faded);

  // Team identity (logo + name + group). The server only sends what may be shown right now (name/
  // logo once FINISHED or always, per the admin setting; group once FINISHED), so just show what
  // arrived. With none of them the block stays hidden and the card looks as it always did.
  const name = t.teamName || '';
  const group = t.teamGroup || '';
  const logo = t.teamLogo || '';
  card.identity.style.display = (name || group || logo) ? '' : 'none';
  card.identity.classList.toggle('has-group', !!group);
  if (logo) {
    if (card.teamLogo.getAttribute('src') !== logo) card.teamLogo.src = logo;   // no re-fetch per push
    card.teamLogo.style.display = '';
  } else {
    card.teamLogo.removeAttribute('src');
    card.teamLogo.style.display = 'none';
  }
  setText(card.teamName, name);
  card.teamName.style.display = name ? '' : 'none';
  setText(card.teamGroupLetter, group);
  card.teamGroup.style.display = group ? '' : 'none';

  setText(card.captainName, t.captain);
  setLink(card.captainName, t.captain);
  setText(card.captainPrice, '$' + t.captainPrice);
  // Budget block. While the stage flies a sold card into this team, the block keeps its old look
  // (budgetHold) and counts down once the card lands (see flySold -> releaseBudget).
  card.budgetData = { t, finished, showBudget };
  if (!card.budgetHold) paintBudget(card, 0);
  card.captainName.classList.toggle('leading', !!t.leading);   // current high bidder -> green name
  card.capRow.classList.toggle('leading', !!t.leading);        // ...and its crown

  const players = t.players || [];
  let hasCo = false;
  for (let i = 0; i < card.slots.length; i++) {
    const s = card.slots[i];
    const p = players[i];
    const co = !!(p && p.name && p.coCaptain);
    if (co) hasCo = true;
    s.row.classList.toggle('co-captain', co);
    s.row.classList.toggle('leading', co && !!t.leading);       // co-captain shares the team's green
    s.coIcon.style.display = co ? '' : 'none';
    const hasCard = !!(p && p.name && p.image);   // player card (#8): dot + shown on hover over the name
    s.row.classList.toggle('has-card', hasCard);
    const traded = !!(p && p.name && p.traded && p.traded.length);
    s.slotName.classList.toggle('with-dot', hasCard || traded);
    s.dot.style.display = hasCard ? '' : 'none';
    s.tradedMark.style.display = traded ? '' : 'none';
    if (traded) s.tradedMark.dataset.tip = 'Traded ' + p.traded.map((x) => 'from ' + x.from + ' (' + (x.window === 'END' ? 'end' : 'middle') + ' window)').join(', then ');
    else delete s.tradedMark.dataset.tip;
    s.name._card = hasCard ? p : null;
    if (p && p.name) {
      s.row.classList.remove('empty');
      setText(s.name, p.name);
      setLink(s.name, p.name);
      setText(s.price, '$' + p.price);
    } else {
      s.row.classList.add('empty');
      setText(s.name, '—');
      setLink(s.name, null);
      setText(s.price, '');
    }
  }
  card.capRow.classList.toggle('has-co', hasCo);   // lighter divider between captain + co-captain

  const flags = t.roles || [];
  for (let i = 0; i < card.roles.length; i++) {
    card.roles[i].classList.toggle('on', !!flags[i]);
  }

  // Team link: once FINISHED, a multi-search of the whole roster (captain first, then the drafted
  // players; partial teams too).
  card.teamIds = finished ? [t.captain, ...players.filter((p) => p && p.name).map((p) => p.name)] : null;
  paintTeamLink(card);
}

function paintTeamLink(card) {
  if (!card.teamIds) {
    card.oppg.removeAttribute('href');
    card.oppg.style.display = 'none';
    return;
  }
  const link = teamLink(card.teamIds);
  if (card.oppg.getAttribute('href') !== link.url) card.oppg.href = link.url;
  setText(card.oppg, 'Team ' + link.label + ' ↗');
  card.oppg.style.display = '';
}

// ----- available-players pool -----

// Two groupings, flipped by the Role/Tier switch in the pool header:
//  - role: one column per ROLES entry (always shown, dimmed when empty) + "Other" if needed.
//  - tier: one column per tier in admin order (always shown, dimmed when empty) + "No tier" if
//    any untiered player is left; each player gets a small role icon so the role isn't lost.
// Tier is the default; the choice is per viewer (remembered in localStorage). With no tiers configured
// the switch is hidden and the role view is used. Columns are rebuilt only when the column set changes.
let poolMode = 'tier';
let poolColsSig = '';
let lastPool = { players: [], tiers: [], defaultMinBid: 0 };
try { if (localStorage.getItem('boardPoolMode') === 'role') poolMode = 'role'; } catch (e) { /* storage blocked */ }

function rolePrefixMap() {
  if (!poolPrefix) {
    poolPrefix = {};
    for (let i = 0; i < ROLES.length; i++) poolPrefix[ROLES[i].key.slice(0, 3)] = ROLES[i];
  }
  return poolPrefix;
}
/** The ROLES entry a player's free-text role maps to (first 3 letters), or null. */
function roleOf(p) { return rolePrefixMap()[(p.role || '').toLowerCase().slice(0, 3)] || null; }

/** One pool band: the meta block on the left (name, range, count, minimum, fill-up state), the chips on the right. */
function addPoolCol(grid, spec) {
  const col = el('div', 'pool-band');
  const meta = el('div', 'pool-band-meta');
  if (spec.role) {
    const icon = el('div', 'pool-icon role-' + spec.role.key, spec.role.hasIcon ? '' : spec.role.label.slice(0, 3));
    icon.title = spec.role.label;
    meta.appendChild(icon);
  }
  meta.appendChild(el('div', 'pool-band-label', spec.label));
  // Tier view: the recommended price range ("$25–$30", "$25+", "up to $30") under the name; the
  // enforced minimum sits on the muted line below, right of the count — a floor, not a price.
  if (spec.range) meta.appendChild(el('div', 'pool-band-range', spec.range));
  const row = el('div', 'pool-band-minrow');
  const count = el('span', 'pool-band-count');
  row.appendChild(count);
  if (spec.min != null) row.appendChild(el('span', 'pool-band-min', 'min $' + spec.min));
  meta.appendChild(row);
  if (spec.fill) {                       // fill-up round: base = any number, higher tiers = quota left
    const line = el('div', 'pool-band-fill');
    if (spec.fill.kind === 'base') { line.appendChild(el('span', 'base-tag', 'BASE')); line.appendChild(document.createTextNode('any number of picks')); }
    else if (spec.fill.kind === 'quota') line.textContent = spec.fill.left + ' pick' + (spec.fill.left === 1 ? '' : 's') + ' left';
    else { line.textContent = 'not pickable in fill-up'; col.classList.add('locked'); }
    meta.appendChild(line);
  }
  col.appendChild(meta);
  const list = el('div', 'pool-chips');
  col.appendChild(list);
  grid.appendChild(col);
  return (poolCols[spec.key] = { col: col, list: list, count: count });
}

function hidePool() {
  const sec = document.getElementById('pool-section');
  if (sec) sec.style.display = 'none';
}

/** Small role icon in front of a player's name (tier view). Text fallback if the PNG is missing. */
function miniRoleIcon(role) {
  if (!role) return el('span', 'pool-mini-icon pool-mini-none');
  const i = el('span', 'pool-mini-icon role-' + role.key, role.hasIcon ? '' : role.label.slice(0, 1));
  i.title = role.label;
  return i;
}

/** A tier's price range for display: "$25–$30", "$25+" (floor only), "up to $30" (ceiling only), '' (none). */
function rangeText(lo, hi) {
  if (lo != null && hi != null) return lo === hi ? '$' + lo : '$' + lo + '–$' + hi;
  if (lo != null) return '$' + lo + '+';
  if (hi != null) return 'up to $' + hi;
  return '';
}

function renderPool(players, tiers, defaultMinBid, fill) {
  lastPool = { players: players, tiers: tiers || [], defaultMinBid: defaultMinBid, fill: fill || null };
  const fu = fill && fill.active ? fill : null;   // fill-up round: mark what can still be picked
  tiers = lastPool.tiers;
  if (!players.length) { hidePool(); return; }

  const hasTiers = tiers.length > 0;
  const mode = hasTiers ? poolMode : 'role';
  updatePoolSwitch(hasTiers, mode);

  // Column specs + buckets (key -> [player]) for the active grouping.
  const specs = [];
  const buckets = {};
  const put = (key, p) => { (buckets[key] = buckets[key] || []).push(p); };
  if (mode === 'tier') {
    const known = {};
    for (let i = 0; i < tiers.length; i++) {
      known[tiers[i].id] = true;
      specs.push({ key: 't' + tiers[i].id, label: tiers[i].name, range: rangeText(tiers[i].rangeMin, tiers[i].rangeMax), min: tiers[i].minBid, fill: fillSpec(fu, tiers[i].id) });
    }
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      put(p.tierId != null && known[p.tierId] ? 't' + p.tierId : 'none', p);
    }
    // Inside a tier: by role (Top → Support, then Fill, unknown roles last). The sort is stable, so
    // within a role the server's order stays (the admin's random / alphabetical setting).
    const roleRank = (p) => { const r = roleOf(p); const i = r ? ROLES.indexOf(r) : -1; return i < 0 ? ROLES.length : i; };
    for (const key in buckets) buckets[key].sort((a, b) => roleRank(a) - roleRank(b));
    if (buckets.none) specs.push({ key: 'none', label: 'No tier', min: defaultMinBid, fill: fu ? { kind: 'base' } : null });
  } else {
    for (let i = 0; i < players.length; i++) {
      const r = roleOf(players[i]);
      put(r ? r.key : 'other', players[i]);
    }
    // One column per role, shown even when empty — except Fill, which only appears when it has players.
    for (let i = 0; i < ROLES.length; i++) {
      if (ROLES[i].key === 'fill' && !buckets.fill) continue;
      specs.push({ key: ROLES[i].key, label: ROLES[i].label, role: ROLES[i] });
    }
    if (buckets.other) specs.push({ key: 'other', label: 'Other', other: true });
    // Inside a role: by tier (top tier first, untiered last), so the tier labels on the chips group.
    // Stable, so within a tier the server's order stays.
    const tierRank = {};
    for (let i = 0; i < tiers.length; i++) tierRank[tiers[i].id] = i;
    const rank = (p) => (p.tierId != null && p.tierId in tierRank ? tierRank[p.tierId] : tiers.length);
    for (const key in buckets) buckets[key].sort((x, y) => rank(x) - rank(y));
  }
  // Role view: each chip names its tier, short ("Legendary Tier" -> "Legendary").
  const tierShort = {};
  for (let i = 0; i < tiers.length; i++) tierShort[tiers[i].id] = String(tiers[i].name).replace(/\s+tier$/i, '') || tiers[i].name;

  // Rebuild the columns only when the set (or a tier's name/range/min) changes.
  const sig = mode + '|' + JSON.stringify(specs.map((s) => [s.key, s.label, s.range, s.min, s.fill]));
  if (sig !== poolColsSig) {
    poolColsSig = sig;
    const grid = document.getElementById('pool');
    grid.textContent = '';
    poolCols = {};
    for (let i = 0; i < specs.length; i++) addPoolCol(grid, specs[i]);
  }

  for (const key in poolCols) {
    const c = poolCols[key];
    const list = buckets[key] || [];
    c.list.classList.toggle('is-empty', list.length === 0);
    c.col.classList.toggle('empty', list.length === 0);
    c.count.innerHTML = '<b>' + list.length + '</b> player' + (list.length === 1 ? '' : 's');
    c.list.textContent = '';
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const row = makeLink('pool-player');   // the whole chip links to the stats site
      setLink(row, p.name);
      if (fu && !fillEligible(fu, p)) row.classList.add('locked');
      row.appendChild(miniRoleIcon(roleOf(p)));
      row.appendChild(el('span', 'pool-player-name', p.name));
      if (p.image) {                       // has a player card (#8): dot + shown on hover
        row.classList.add('has-card');
        row.appendChild(el('span', 'card-dot'));
        row._card = p;
      }
      if (mode === 'role' && tierShort[p.tierId]) row.appendChild(el('span', 'pool-chip-tier', tierShort[p.tierId]));
      c.list.appendChild(row);
    }
  }

  const countEl = document.getElementById('pool-count');
  if (countEl) countEl.textContent = String(players.length);
  document.getElementById('pool-section').style.display = '';
}

function updatePoolSwitch(show, mode) {
  const sw = document.getElementById('pool-switch');
  if (!sw) return;
  sw.style.display = show ? '' : 'none';
  const btns = sw.querySelectorAll('button[data-mode]');
  for (let i = 0; i < btns.length; i++) {
    btns[i].setAttribute('aria-pressed', btns[i].getAttribute('data-mode') === mode ? 'true' : 'false');
  }
}

(function wirePoolSwitch() {
  const sw = document.getElementById('pool-switch');
  if (!sw) return;
  sw.addEventListener('click', function (e) {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    poolMode = btn.getAttribute('data-mode') === 'tier' ? 'tier' : 'role';
    try { localStorage.setItem('boardPoolMode', poolMode); } catch (err) { /* storage blocked */ }
    renderPool(lastPool.players, lastPool.tiers, lastPool.defaultMinBid, lastPool.fill);
  });
})();

// ----- player card dialog (#8) -----

/** "Mid · Gold": the player's role label and tier name (either may be missing). */
/** Card caption: the tier name, then the role icon (either may be missing). */
function renderCardMeta(host, p) {
  host.textContent = '';
  const tiers = (lastPool && lastPool.tiers) || [];
  for (let i = 0; i < tiers.length; i++) if (tiers[i].id === p.tierId) host.appendChild(el('span', '', tiers[i].name));
  const r = roleOf(p);
  if (r) host.appendChild(miniRoleIcon(r));
}

function openCard(p) {
  const dlg = document.getElementById('card-dlg');
  if (!dlg || !p || !p.image) return;
  const img = document.getElementById('card-dlg-img');
  // Hide until loaded so the previous card never flashes at the old size (the box follows the image).
  if (img.getAttribute('src') !== p.image) {
    img.style.visibility = 'hidden';
    img.onload = img.onerror = () => { img.style.visibility = ''; };
    img.src = p.image;
  }
  img.alt = p.name || p.player || '';
  setText(document.getElementById('card-dlg-name'), p.name || p.player || '');
  renderCardMeta(document.getElementById('card-dlg-meta'), p);
  if (!dlg.open) dlg.showModal();
}

(function wireCards() {
  const dlg = document.getElementById('card-dlg');
  if (!dlg) return;
  document.getElementById('card-dlg-x').addEventListener('click', () => dlg.close());
  // A click on the backdrop lands on the <dialog> element itself (its content is inside).
  dlg.addEventListener('click', (e) => {
    const r = dlg.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
  });
  // Pool names and team-card names show their card on hover instead (see cardHover); the popup
  // is opened from the stage pedestal card (stage.js).
})();

// ----- fill-up round (#7): pool eligibility -----

function isBaseTier(fu, tierId) {
  return tierId == null || tierId === fu.baseTierId || !(tierId in (fu.quota || {}));
}
/** Column header state for a tier during the fill-up round (null outside it). */
function fillSpec(fu, tierId) {
  if (!fu) return null;
  if (isBaseTier(fu, tierId)) return { kind: 'base' };
  const left = fu.quota[tierId] || 0;
  return left > 0 ? { kind: 'quota', left: left } : { kind: 'locked' };
}
function fillEligible(fu, p) {
  return isBaseTier(fu, p.tierId) || (fu.quota[p.tierId] || 0) > 0;
}

// ----- fill-up stack (#7): broke captains, last to go broke on top -----

let fillSig = '';
let fillTopName = '';
function renderFill(fill) {
  const sec = document.getElementById('fill-section');
  if (!sec) return;
  const order = (fill && fill.order) || [];
  const done = (fill && fill.done) || [];
  const active = !!(fill && fill.active);
  const paused = !!(fill && fill.paused);
  // Shown once someone is broke (it grows during the auction) and throughout the fill-up round.
  if (!order.length && !active && !paused) { sec.style.display = 'none'; fillSig = ''; fillTopName = ''; return; }
  sec.style.display = '';
  const sig = JSON.stringify([active, paused, order, done]);
  if (sig === fillSig) return;
  fillSig = sig;

  const badge = document.getElementById('fill-badge');
  if (badge) badge.textContent = active ? (order.length ? 'Fill-up round' : 'Fill-up done') : paused ? 'Fill-up paused' : order.length + ' waiting';

  const scene = document.getElementById('fill-scene');
  scene.textContent = '';
  if (order.length) {   // caption above the stack, pointing down at it
    const cap = el('div', 'fill-caption');
    cap.appendChild(el('span', null, '↓ top picks first in fill-up phase'));
    scene.appendChild(cap);
  }
  const stack = el('div', 'fill-stack');
  for (let i = 0; i < order.length; i++) {
    const b = el('div', 'fill-block' + (i === 0 ? (active ? ' picking' : ' top') : ''));
    const nm = el('span', 'fill-name', order[i].name);
    nm.title = order[i].name;
    b.appendChild(nm);
    b.appendChild(el('span', 'fill-slots', order[i].slots + ' empty slot' + (order[i].slots === 1 ? '' : 's')));
    stack.appendChild(b);
  }
  scene.appendChild(stack);
  // Brackets for captains who went broke at the same moment (consecutive equal brokeSeq), placed
  // relative to the stack (blocks are 44px tall and overlap by 2px).
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].brokeSeq && order[j + 1].brokeSeq === order[i].brokeSeq) j++;
    if (j > i) {
      const tie = el('div', 'fill-tie');
      tie.style.top = (i * 42 + 6) + 'px';
      tie.style.height = ((j - i + 1) * 42 - 12) + 'px';
      tie.appendChild(el('span', null, 'broke together'));
      stack.appendChild(tie);
    }
    i = j + 1;
  }
  scene.appendChild(el('div', 'fill-ground'));
  // A captain newly pushed on top (just went broke) drops onto the stack.
  const top = order[0] ? order[0].name : '';
  if (top && fillTopName && top !== fillTopName && !active && order.length > 1 && order[1].name === fillTopName) stack.firstChild.classList.add('dropping');
  fillTopName = top;
}

// ----- turn-order rail -----

function hideTurn() {
  const sec = document.getElementById('turn-section');
  if (sec) sec.style.display = 'none';
}

function buildTurnRail(names) {
  const rail = document.getElementById('turn-rail');
  rail.textContent = '';
  turnChips = [];
  for (let i = 0; i < names.length; i++) {
    const chip = el('div', 'turn-chip');
    chip.appendChild(el('span', 'turn-seat', (i + 1) + '.'));
    chip.appendChild(el('span', 'turn-name', names[i]));
    const coin = el('span', 'turn-coin');
    coin.title = 'Broke';
    coin.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v9M14.6 9.3c-.5-.8-1.5-1.3-2.6-1.3-1.5 0-2.6.8-2.6 2s1.2 1.6 2.6 1.9 2.6.8 2.6 2-1.1 2-2.6 2c-1.2 0-2.2-.5-2.7-1.4"/><path d="M4 20 20 4"/></svg>';
    chip.appendChild(coin);
    rail.appendChild(chip);
    turnChips.push(chip);
  }
}

function renderTurn(turn, show) {
  const names = (turn && turn.order) || [];
  if (!names.length || !show) { hideTurn(); return; }   // admin setting: Show opening bid order on board
  if (!turnChips || turnChips.length !== names.length) buildTurnRail(names);

  const finished = turn.phase === 'FINISHED';
  const paused = turn.phase === 'CLOSED';
  const fillRound = turn.phase === 'FILLUP';
  const active = !finished && !paused && !fillRound;   // only OPENING/BIDDING have a live "current" captain
  document.getElementById('turn-rail').classList.toggle('idle', fillRound);
  for (let i = 0; i < turnChips.length; i++) {
    const chip = turnChips[i];
    chip.querySelector('.turn-name').textContent = names[i];
    chip.classList.toggle('current', active && i === turn.currentIndex);
    chip.classList.toggle('full', turn.full && turn.full[names[i]] === true);
    chip.classList.toggle('broke', turn.broke && turn.broke[names[i]] === true);   // dimmed + no-money coin
  }

  document.getElementById('turn-section').style.display = '';
}

// ----- live data over WebSocket -----
connectState('?view=board', render);
