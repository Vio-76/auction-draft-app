/* Board stage: the live scene above the team grid. One of six scenes shows at a time, picked
   from the board payload (board.js calls renderStage on every push):
     pre       curtain closed — before the start ("Starting soon"), paused with nothing on the block, or a
               trading window ("Captains are negotiating…")
     opening   a captain is choosing a player (candle = opening window), up next + last sale
     bidding   the player on the pedestal with price + leader (candle = AUTO sell window); with
               bids hidden on the board (showBidOnBoard off) just "Bidding in progress" + the "?" block
     sold      the sold stamp; the card then flies into the winner's team slot
     fillup    who is picking in the fill-up round
     trade     after a trading window closes: one trade at a time (cards swap sides, the payment
               slides across, the cards fly into the team slots), tradeMessageSeconds each
     finished  curtain closed, "Draft complete"
   Below the stage a row of paddles, one per team (renderPaddles), and in the bidding scene the
   last 3 bids (renderBidList); both read stage.bids, which the server only sends with bids public.
   The art (curtain, pedestal, marble block, stage front) is painted once. Loaded before board.js;
   uses its globals (cardEls, openCard, roleOf, esc, setLink, linkHtml) at render time. */

const STAGE = { scene: '', soldSig: '', cardSig: '', card: null, first: true, padSig: '', pads: {},
  tradeAt: '', tradeKey: '', tradeHolds: null };   // trade reveal: its run, the trade showing, held teams/slots

// ----- static art -----

(function paintStageArt() {
  const NS = ' vector-effect="non-scaling-stroke"';
  const ink = (w, op) => ' fill="none" stroke="rgba(255,255,255,.75)" stroke-width="' + w + '"' + NS + (op ? ' opacity="' + op + '"' : '');
  const BLACK = '#0d1012';

  // side drapes: a black silhouette tied back with a white band, fold lines in thin white
  const edge = (y) => y < 160 ? 34 + 82 * Math.pow(Math.cos(y / 160 * Math.PI / 2), .8) : 34 + 26 * Math.sin((y - 160) / 90 * Math.PI / 2);
  const ys = []; for (let y = 0; y <= 250; y += 10) ys.push(y);
  const N = 42, pt = (q, y) => (edge(y) * q / N).toFixed(1) + ' ' + y;
  let g = '<path fill="' + BLACK + '" d="M0 0L' + ys.map((y) => pt(N, y)).join('L') + 'L0 250Z"/>';
  for (let k = 4; k < N; k += 4) g += '<path' + ink(.8, .55) + ' d="M' + ys.map((y) => pt(k, y)).join('L') + '"/>';
  g += '<path' + ink(1.6) + ' d="M' + ys.map((y) => pt(N, y)).join('L') + '"/>';
  g += '<path d="M0 153Q20 166 37 157L37 166Q20 176 0 163Z" fill="#ffffff"/>';
  const side = (c) => '<svg class="side ' + c + '" viewBox="0 0 120 250" preserveAspectRatio="none" aria-hidden="true">' + g + '</svg>';
  const drapes = document.getElementById('stage-drapes');
  if (!drapes) return;
  drapes.innerHTML = side('l') + side('r');

  // valance: repeating scallops along the top
  const v = '<path fill="' + BLACK + '" d="M0 0H160V12Q80 62 0 12Z"/><path d="M0 12Q80 62 160 12"' + ink(2) + '/>'
    + '<path d="M0 6Q80 36 160 6"' + ink(1, .5) + '/><path d="M0 1H160"' + ink(1.6) + '/>';
  document.getElementById('stage-valance').style.backgroundImage = 'url("data:image/svg+xml,'
    + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 40" preserveAspectRatio="none">' + v + '</svg>') + '")';

  // pedestal
  const H = 254;
  let p = '<defs><linearGradient id="stg-stone" x1="0" x2="1"><stop offset="0" stop-color="#8fa19b"/><stop offset=".35" stop-color="#dfe8e4"/><stop offset=".6" stop-color="#c3d0cb"/><stop offset="1" stop-color="#7d8f89"/></linearGradient></defs>';
  p += '<ellipse cx="90" cy="' + (H - 1) + '" rx="78" ry="5" fill="rgba(0,0,0,.45)" filter="blur(2px)"/>';
  p += '<path d="M36 184L144 184L140 178L40 178Z" fill="#eef4f1"/>';
  p += '<rect x="36" y="184" width="108" height="12" fill="url(#stg-stone)"/>';
  p += '<rect x="46" y="196" width="88" height="6" fill="url(#stg-stone)" opacity=".9"/>';
  p += '<rect x="54" y="202" width="72" height="' + (H - 218) + '" fill="url(#stg-stone)"/>';
  for (let x = 62; x < 124; x += 8) p += '<path d="M' + x + ' 205V' + (H - 19) + '" stroke="rgba(52,69,76,.28)" stroke-width="1.5"' + NS + '/>';
  p += '<rect x="46" y="' + (H - 16) + '" width="88" height="6" fill="url(#stg-stone)" opacity=".9"/>';
  p += '<rect x="36" y="' + (H - 10) + '" width="108" height="10" fill="url(#stg-stone)"/>';
  document.querySelector('#stage-plinth > svg').innerHTML = p;

  // marble "?" block: shallow, front face + thin side and top, soft clouding (no vein lines)
  document.getElementById('stage-qm').innerHTML = '<svg viewBox="0 0 120 160"><defs>'
    + '<linearGradient id="stg-mf" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#e2e8e6"/></linearGradient>'
    + '<linearGradient id="stg-ms" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#b9c7c2"/><stop offset="1" stop-color="#93a39e"/></linearGradient>'
    + '<filter id="stg-mblur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6"/></filter>'
    + '<filter id="stg-msh" x="-20%" y="-200%" width="140%" height="500%"><feGaussianBlur stdDeviation="1.2"/></filter>'
    + '<clipPath id="stg-mfc"><rect x="16" y="30" width="82" height="128"/></clipPath></defs>'
    + '<path d="M15 155.5H104L106 156.5L99 159.5H15Z" fill="rgba(20,30,34,.5)" filter="url(#stg-msh)"/>'
    + '<path d="M16 30L22 26H104L98 30Z" fill="#fbfdfc"/><path d="M98 30L104 26V154L98 158Z" fill="url(#stg-ms)"/>'
    + '<rect x="16" y="30" width="82" height="128" fill="url(#stg-mf)"/>'
    + '<g clip-path="url(#stg-mfc)" filter="url(#stg-mblur)" opacity="0.5"><ellipse cx="32" cy="56" rx="26" ry="10" fill="#cdd6d3" transform="rotate(-20 32 56)"/><ellipse cx="84" cy="142" rx="30" ry="9" fill="#d3dbd8" transform="rotate(-15 84 142)"/></g>'
    + '<path d="M16 30H98M98 30V158" stroke="rgba(255,255,255,.7)" stroke-width="1" fill="none"/>'
    + '<text x="58.2" y="122.2" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="76" fill="#ffffff">?</text>'
    + '<text x="57" y="121" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="76" fill="#4f7f66">?</text>'
    + '<text x="57.6" y="121.8" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="76" fill="#96d1aa">?</text></svg>';

  // curved stage front: floor boards towards a far vanishing point, a lit lip, the riser, footlights
  const AH = 62, lip = 16, rise = 24, lipEdge = (t) => lip + 40 * t * (1 - t);
  const ts = []; for (let i = 0; i <= 50; i++) ts.push(i / 50);
  const front = ts.map((t) => (t * 1000).toFixed(1) + ' ' + lipEdge(t).toFixed(1)).join('L');
  const bottom = ts.slice().reverse().map((t) => (t * 1000).toFixed(1) + ' ' + (lipEdge(t) + rise).toFixed(1)).join('L');
  const frontRev = front.split('L').reverse().join('L');
  let a = '<defs>'
    + '<linearGradient id="stg-fl" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2b383e"/><stop offset="1" stop-color="#4a5f66"/></linearGradient>'
    + '<linearGradient id="stg-rs" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e292e"/><stop offset="1" stop-color="#141c20"/></linearGradient>'
    + '<linearGradient id="stg-gl" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#d6ffe6" stop-opacity=".22"/><stop offset="1" stop-color="#d6ffe6" stop-opacity="0"/></linearGradient>'
    + '<filter id="stg-sh" x="-5%" y="-50%" width="110%" height="250%"><feGaussianBlur stdDeviation="5"/></filter></defs>';
  a += '<path filter="url(#stg-sh)" fill="rgba(0,0,0,.55)" d="M0 ' + (lip + rise) + 'L' + bottom.split('L').reverse().join('L') + 'L1000 ' + (lip + rise + 10) + 'L0 ' + (lip + rise + 10) + 'Z"/>';
  a += '<path fill="url(#stg-fl)" d="M0 0H1000L' + frontRev + 'Z"/>';
  for (let x = 0; x <= 1000; x += 34) a += '<path d="M' + (500 + (x - 500) * .8).toFixed(1) + ' 0L' + x + ' ' + lipEdge(x / 1000).toFixed(1) + '" stroke="#1f2a2f" stroke-width="1" opacity=".55"' + NS + '/>';
  a += '<path fill="url(#stg-gl)" d="M0 0H1000L' + frontRev + 'Z"/>';
  a += '<path d="M' + front + '" fill="none" stroke="#96d1aa" stroke-width="2.5"' + NS + '/>';
  a += '<path fill="url(#stg-rs)" d="M' + front + 'L' + bottom + 'Z"/>';
  for (let x = 62.5; x < 1000; x += 125) a += '<path d="M' + x + ' ' + (lipEdge(x / 1000) + 4).toFixed(1) + 'V' + (lipEdge(x / 1000) + rise - 3).toFixed(1) + '" stroke="#2c3a40" stroke-width="1"' + NS + '/>';
  let lights = '';
  for (let x = 25; x < 1000; x += 50) lights += '<span style="left:' + (x / 10) + '%;top:' + (lipEdge(x / 1000) - 3).toFixed(1) + 'px"></span>';
  document.getElementById('stage-apron').innerHTML = '<svg viewBox="0 0 1000 ' + AH + '" preserveAspectRatio="none">' + a + '</svg><div class="flights">' + lights + '</div>';

  document.getElementById('stage-card').addEventListener('click', () => { if (STAGE.card && STAGE.card.image) openCard(STAGE.card); });
})();

// ----- scene choice -----

function stageScene(state) {
  const phase = state.turn && state.turn.phase;
  const st = state.stage || {};
  const sold = state.soldMessage;
  if (state.tradeReveal) return 'trade';                    // a trading window just closed: its trades first
  if (sold && sold.kind !== 'pick') return 'sold';          // the sale result first (even the one that finishes the auction)
  if (phase === 'FINISHED') return 'finished';
  if (phase === 'FILLUP') return 'fillup';
  if (phase === 'OPENING') return 'opening';
  if (phase === 'BIDDING') return 'bidding';
  // Admin pause (CLOSED, the UI says Paused): the paused scene stays up, tagged Paused, unless the
  // board setting closes the curtain for a pause.
  const from = phase === 'CLOSED' && state.turn ? state.turn.pausedFrom : '';
  if (from && !st.closeCurtainOnPause) {
    if (from === 'OPENING') return 'opening';
    if (from === 'BIDDING') return 'bidding';
    if (from === 'FILLUP') return 'fillup';
  }
  return 'pre';
}

// ----- render -----

function renderStage(state) {
  const root = document.getElementById('stage');
  if (!root) return;
  if (!state || state.error || !(state.teams || []).length) {
    showStageScene(root, 'pre');
    renderPaddles([], 'pre', {});
    setText(document.getElementById('pre-tag'), 'Starting soon');
    setText(document.getElementById('pre-big'), 'The auction is about to begin');
    setText(document.getElementById('pre-sub'), '');
    setCandle(null);
    setPedestal(null, false);
    return;
  }
  const scene = stageScene(state);
  const turn = state.turn || {};
  const st = state.stage || {};
  const teams = state.teams || [];
  const teamOf = (name) => teams.find((t) => t.captain === name) || null;
  const order = turn.order || [];
  const current = turn.currentIndex >= 0 && turn.currentIndex < order.length ? order[turn.currentIndex] : '';
  const teamSuffix = (name, wrap) => { const t = teamOf(name); return t && t.teamName ? ' <small>' + (wrap ? '(' + esc(t.teamName) + ')' : '· ' + esc(t.teamName)) + '</small>' : ''; };
  const lb = state.liveBid;
  let over = false, clock = null, clockKey = '';

  if (scene === 'pre' && turn.phase === 'TRADING') {   // trading window: the captains negotiate in VC
    setText(document.getElementById('pre-tag'), 'Trading window');
    setText(document.getElementById('pre-big'), 'Captains are negotiating…');
    setHtml(document.getElementById('pre-sub'), 'Trades are revealed here when the window closes');
    setPedestal(null, false);
  } else if (scene === 'pre') {
    const fillPaused = !!(state.fill && state.fill.paused);
    const paused = !!turn.pausedFrom || st.started;   // a pause before the first sale still says Paused
    setText(document.getElementById('pre-tag'), fillPaused ? 'Fill-up paused' : paused ? 'Paused' : 'Starting soon');
    setText(document.getElementById('pre-big'), fillPaused ? 'The fill-up round is paused' : paused ? 'The auction is paused' : 'The auction is about to begin');
    const next = current || (st.upNext || [])[0] || '';
    let sub = teams.length + ' teams · ' + (st.playerCount || 0) + ' players';
    if (next && !fillPaused) sub += ' · ' + (st.started ? 'next' : 'first') + ' to open: <b>' + esc(next) + '</b>' + teamSuffix(next, true).replace(/<\/?small>/g, '');
    setHtml(document.getElementById('pre-sub'), sub);
    setPedestal(null, false);
  } else if (scene === 'opening') {
    const t = teamOf(current);
    const logo = document.getElementById('op-logo');
    logo.style.display = t && t.teamLogo ? '' : 'none';
    setHtml(logo, t && t.teamLogo ? '<img src="' + esc(t.teamLogo) + '" alt="">' : '');
    setHtml(document.getElementById('op-name'), esc(current) + (t && t.teamName ? '<small class="tm">' + esc(t.teamName) + '</small>' : ''));
    setText(document.getElementById('op-tag'), turn.phase === 'CLOSED' ? 'Paused' : 'Opening bid');
    const next = (st.upNext || []).slice(0, 3);
    // Middle trading window coming up (#2 / #12): counts the sales down; none once it happened.
    const tradeIn = st.tradeIn;
    setHtml(document.getElementById('op-trade'), tradeIn ? '<span class="ic">⇄</span> Trading window ' + (tradeIn === 1 ? 'after this sale' : 'in ' + tradeIn + ' sales') : '');
    document.getElementById('op-next-wrap').style.display = next.length || tradeIn ? '' : 'none';
    setHtml(document.getElementById('op-next'), next.map((n) => {
      const nt = teamOf(n);
      return nt && nt.teamLogo ? '<div class="slogo" title="' + esc(n) + '"><img src="' + esc(nt.teamLogo) + '" alt="' + esc(n) + '"></div>' : '<span class="nm">' + esc(n) + '</span>';
    }).join('<span class="sep">→</span>'));
    const ls = st.lastSale, box = document.getElementById('op-last');
    box.style.display = ls ? '' : 'none';
    box.classList.toggle('over', !!(ls && ls.over));
    if (ls) setHtml(box, '<div class="pthumb">' + (ls.image ? '<img src="' + esc(ls.image) + '" alt="">' : esc(initial(ls.player))) + '</div>'
      + '<div class="t"><span class="st-label" style="display:block;margin:0">Last sale</span><b>' + esc(ls.player) + '</b> → ' + esc(ls.winner)
      + teamSuffix(ls.winner, true).replace(/<\/?small>/g, '') + ' · <b class="pr">$' + esc(ls.bid) + '</b></div>');
    setPedestal(null, true);
    if (st.opening) { clock = st.opening; clockKey = 'open|' + current; }
  } else if (scene === 'bidding') {
    const paused = turn.phase === 'CLOSED';
    if (lb) {
      setText(document.getElementById('bid-tag'), paused ? 'Paused' : state.openingMessage ? 'Opening bid' : 'On the block');
      setText(document.getElementById('bid-player'), lb.player);
      setLink(document.getElementById('bid-player'), lb.player);   // the stats-site link (board.js)
      const tier = (state.tiers || []).find((x) => x.id === lb.tierId);
      const role = roleOf(lb);
      const bits = [tier ? esc(tier.name) : '', role ? esc(role.label) : ''].filter(Boolean);
      if (current) bits.push('opened by <b>' + esc(current) + '</b>');
      setHtml(document.getElementById('bid-sub'), bits.join(' · '));
      // A raise on the same player counts up to the new price; a new player shows its price at once.
      countTo(document.getElementById('bid-amount'), Number(lb.highestBid) || 0, 600, (v) => '$' + v, lb.player);
      setHtml(document.getElementById('bid-leader'), lb.byCaptain ? esc(lb.byCaptain) + teamSuffix(lb.byCaptain, false).replace(/<\/?small>/g, '') : '');
      over = !!lb.over;
      setPedestal({ image: lb.image, player: lb.player, role: lb.role, tierId: lb.tierId }, false);
      // AUTO mode: the sell window. Hidden during the opening reveal (the server holds the window
      // shut until it ends), so the candle lights fresh when the reveal clears.
      if (typeof lb.window === 'number' && lb.window > 0 && typeof lb.secondsRemaining === 'number' && !state.openingMessage) {
        clock = { window: lb.window, secondsRemaining: lb.secondsRemaining, paused: !!lb.paused };
        clockKey = 'bid|' + lb.player + '|' + lb.highestBid + '|' + lb.byCaptain;
      }
    } else {                                                   // bids are private: no player, price or clock
      setText(document.getElementById('bid-tag'), paused ? 'Paused' : 'Bidding');
      setText(document.getElementById('bid-player'), 'Bidding in progress');
      setLink(document.getElementById('bid-player'), null);
      setHtml(document.getElementById('bid-sub'), current ? 'opened by <b>' + esc(current) + '</b>' : '');
      resetCount(document.getElementById('bid-amount'));
      setText(document.getElementById('bid-amount'), '');
      setText(document.getElementById('bid-leader'), '');
      setPedestal(null, true);
    }
  } else if (scene === 'sold') {
    const m = state.soldMessage;
    setHtml(document.getElementById('sold-line'), linkHtml(m.player) + ' → ' + esc(m.winner) + (m.teamName ? ' <small>(' + esc(m.teamName) + ')</small>' : ''));
    setText(document.getElementById('sold-amount'), '$' + m.bid);
    over = !!m.over;
    setPedestal({ image: m.image, player: m.player }, false);
  } else if (scene === 'trade') {
    renderTrade(state.tradeReveal, teamOf);
    setPedestal(null, false);
  } else if (scene === 'fillup') {
    const fu = state.fill || {};
    const picker = (fu.active || fu.paused) && fu.order && fu.order[0];
    setText(document.getElementById('fill-tag'), fu.paused ? 'Paused' : 'Fill-up round');
    setText(document.getElementById('fill-name'), picker ? picker.name : 'Fill-up round');
    let sub = picker ? (fu.paused ? 'picks next · ' : 'is picking · ') + picker.slots + ' slot' + (picker.slots === 1 ? '' : 's') + ' left' : '';
    const m = state.soldMessage;
    if (m && m.kind === 'pick') sub += (sub ? ' · ' : '') + 'last pick: <b>' + esc(m.player) + '</b> → ' + esc(m.winner);
    setHtml(document.getElementById('fill-sub'), sub);
    setPedestal(null, false);
  } else {                                                     // finished
    const allFull = teams.every((t) => t.full);
    setText(document.getElementById('fin-big'), allFull ? 'All ' + teams.length + ' teams are full' : teams.length + ' teams drafted');
    setPedestal(null, false);
  }

  root.classList.toggle('over', over);
  showStageScene(root, scene);
  setCandle(clock, clockKey);

  // Paddles + bid list. The leader: the high bidder while bidding, the winner in the sold scene.
  const fu = state.fill || {};
  renderPaddles(teams, scene, {
    bids: st.bids || [],
    leader: scene === 'sold' ? state.soldMessage.winner : scene === 'bidding' && lb ? lb.byCaptain : '',
    turn: scene === 'opening' ? current : scene === 'fillup' && fu.active && fu.order && fu.order[0] ? fu.order[0].name : '',
    pair: scene === 'trade' ? [state.tradeReveal.a.captain, state.tradeReveal.b.captain] : [],   // the two trading teams
  });
  renderBidList(scene === 'bidding' ? st.bids || [] : [], teamOf);

  // A new sale: once the stamp has landed, the card flies into the winner's team slot.
  const m = state.soldMessage;
  const soldSig = soldSigOf(m);
  if (soldSig !== STAGE.soldSig) {
    STAGE.soldSig = soldSig;
    for (const r of document.querySelectorAll('.roster-row.incoming')) r.classList.remove('incoming');
    if (soldSig && !STAGE.first) flySold(m);
  }
  if (!state.tradeReveal && STAGE.tradeAt) endTradeReveal();   // the reveal is over: let go of anything still held
  STAGE.first = false;
}

function showStageScene(root, scene) {
  if (scene !== STAGE.scene) {
    STAGE.scene = scene;
    root.dataset.scene = scene;
    for (const s of root.querySelectorAll('.scene')) s.classList.toggle('on', s.dataset.scene === scene);
    if (scene !== 'sold') document.getElementById('stage-card').classList.remove('lifted');
  }
  root.classList.toggle('closed', scene === 'pre' || scene === 'finished');
}

// ----- paddles -----

const PADDLE_SVG = '<svg viewBox="0 0 72 150" aria-hidden="true"><path class="grip" d="M25 58C30 66 31 72 31 80L30 150H42L41 80C41 72 42 66 47 58Z"/>'
  + '<circle class="head" cx="36" cy="34" r="33"/></svg>';
const padMeasure = document.createElement('canvas').getContext('2d');

/** What's on a paddle's head: the team logo, else the team name, else the captain name (team name
 *  and logo only arrive while the board shows team identity). Text is sized so its longest word
 *  fits (14px down to 10px, two lines at most); a Riot tag may break before its "#". */
function paddleFace(t) {
  if (t.teamLogo) return { cls: '', html: '<img src="' + esc(t.teamLogo) + '" alt="" decoding="async">' };
  const txt = String(t.teamName || t.captain);
  padMeasure.font = '700 100px ' + getComputedStyle(document.body).fontFamily;
  const w = Math.max(...txt.split(/\s|(?=#)/).filter(Boolean).map((x) => padMeasure.measureText(x).width)) / 100;
  const size = Math.max(10, Math.min(14, 54 / (w || 1)));
  return { cls: 'txt', html: '<span class="tname" style="font-size:' + size.toFixed(1) + 'px">' + esc(txt).replace('#', '<wbr>#') + '</span>' };
}

function renderPaddles(teams, scene, o) {
  const row = document.getElementById('paddles');
  if (!row) return;
  // (Re)build when the teams or their faces change; otherwise only the classes move.
  const faces = teams.map(paddleFace);
  const sig = teams.map((t, i) => t.captain + '|' + faces[i].html).join('\n');
  if (sig !== STAGE.padSig) {
    STAGE.padSig = sig;
    STAGE.pads = {};
    row.innerHTML = '';
    teams.forEach((t, i) => {
      const pad = el('div', 'pad');
      pad.innerHTML = '<div class="lane"><div class="pd">' + PADDLE_SVG + '<div class="face ' + faces[i].cls + '">' + faces[i].html + '</div>'
        + '<span class="bidno"></span><span class="state"></span></div></div><div class="rail"></div>';
      const rail = pad.querySelector('.rail');
      rail.textContent = t.captain;
      rail.title = t.captain;
      row.appendChild(pad);
      STAGE.pads[t.captain] = pad;
    });
  }
  const lot = scene === 'bidding' || scene === 'sold';
  const lastBid = {};
  if (lot) for (const b of o.bids || []) if (!(b.captain in lastBid)) lastBid[b.captain] = b.bid;   // newest first
  for (const t of teams) {
    const pad = STAGE.pads[t.captain];
    if (!pad) continue;
    const lead = lot && !!o.leader && t.captain === o.leader;
    const inPair = (o.pair || []).includes(t.captain);
    // Full / broke sit out (greyed, with the word); in the fill-up round the broke teams are the ones picking.
    const sitsOut = scene === 'fillup' ? t.full : (t.full || t.broke);
    const gone = sitsOut && scene !== 'pre' && scene !== 'finished' && !lead && !inPair;
    const bid = t.captain in lastBid;
    pad.classList.toggle('lead', lead);
    pad.classList.toggle('bid', bid);
    pad.classList.toggle('past', bid && !lead);
    const out = scene === 'bidding' && !!t.pricedOut && !lead && !gone;
    pad.classList.toggle('out', out);
    pad.classList.toggle('gone', gone);
    pad.classList.toggle('turn', (!!o.turn && t.captain === o.turn) || inPair);
    setText(pad.querySelector('.bidno'), bid ? '$' + lastBid[t.captain] : '');
    setText(pad.querySelector('.state'), gone ? (t.full ? 'FULL' : 'BROKE') : out ? 'PRICED OUT' : '');
  }
}

/** The last 3 bids beside the pedestal, newest first: logo (or initials), captain, team name if shown. */
function renderBidList(bids, teamOf) {
  const box = document.getElementById('bid-ladder');
  if (!box) return;
  box.classList.toggle('empty', !bids.length);
  setHtml(document.getElementById('bid-list'), bids.slice(0, 3).map((b) => {
    const t = teamOf(b.captain);
    const lg = t && t.teamLogo ? '<img src="' + esc(t.teamLogo) + '" alt="">'
      : esc(String((t && t.teamName) || b.captain).split(/[\s#]/)[0].slice(0, 2).toUpperCase());
    return '<li><span class="lg">' + lg + '</span><span class="nm">' + esc(b.captain) + (t && t.teamName ? ' <small>· ' + esc(t.teamName) + '</small>' : '')
      + '</span><span class="amt">$' + esc(b.bid) + '</span></li>';
  }).join(''));
}

function initial(name) { return (String(name || '').trim()[0] || '?').toUpperCase(); }
function setHtml(node, html) { if (node._html !== html) { node._html = html; node.innerHTML = html; } }

/** What stands on the pedestal: the player card (image, or the name's initial without one), the
 *  marble "?" block, or nothing. */
function setPedestal(card, qm) {
  const btn = document.getElementById('stage-card');
  STAGE.card = card;
  btn.classList.toggle('on', !!card);
  btn.style.cursor = card && card.image ? '' : 'default';
  document.getElementById('stage-qm').classList.toggle('on', !card && qm);
  if (!card) return;
  const sig = (card.image || '') + '|' + card.player;
  if (sig === STAGE.cardSig) return;
  STAGE.cardSig = sig;
  btn.innerHTML = card.image ? '<img src="' + esc(card.image) + '" alt="' + esc(card.player) + '" decoding="async">' : esc(initial(card.player));
}

// ----- candle countdown -----
// Anchored locally and redrawn every frame; re-anchored on a new clock (new bid / new opener),
// after a pause, or when it drifts from the server by more than a second and a half.

const CANDLE = { key: '', endsAt: 0, window: 0, paused: false, raf: 0 };

function setCandle(clock, key) {
  const root = document.getElementById('stage');
  if (!clock || !(clock.window > 0)) {
    root.classList.remove('has-candle');
    stopCandle(); CANDLE.key = ''; CANDLE.paused = false;
    return;
  }
  const now = Date.now(), secs = Math.max(0, clock.secondsRemaining || 0);
  CANDLE.window = clock.window;
  if (clock.paused) {
    stopCandle();
    CANDLE.paused = true; CANDLE.key = key;
    paintCandle(secs, true);
  } else {
    const expected = (CANDLE.endsAt - now) / 1000;
    if (key !== CANDLE.key || CANDLE.paused || Math.abs(expected - secs) > 1.5) CANDLE.endsAt = now + secs * 1000;
    CANDLE.paused = false; CANDLE.key = key;
    if (!CANDLE.raf) {
      const step = () => { paintCandle(Math.max(0, (CANDLE.endsAt - Date.now()) / 1000), false); CANDLE.raf = requestAnimationFrame(step); };
      CANDLE.raf = requestAnimationFrame(step);
    }
  }
  root.classList.add('has-candle');
}
function stopCandle() { if (CANDLE.raf) { cancelAnimationFrame(CANDLE.raf); CANDLE.raf = 0; } }

function paintCandle(rem, paused) {
  const c = document.getElementById('stage-candle');
  const k = Math.max(0, Math.min(1, rem / CANDLE.window));
  c.querySelector('.wax').style.height = (6 + 114 * k) + 'px';
  setHtml(c.querySelector('.secs'), Math.ceil(rem) + '<small>s</small>');
  c.classList.toggle('paused', paused);
  c.classList.toggle('urgent', !paused && rem > 0 && rem <= 5);
  c.classList.toggle('out', rem <= 0);
}

// ----- sold: the card flies from the pedestal into the winner's slot -----

function soldSigOf(m) { return m && m.kind !== 'pick' ? m.player + '|' + m.winner + '|' + m.bid : ''; }

// board.js asks before it paints the cards: the winner of a sale arriving in this payload, whose
// budget it holds at the old value until the flight lands. '' when there is no flight to wait for.
function stageSaleWinner(state) {
  const m = state && state.soldMessage;
  const sig = soldSigOf(m);
  if (!sig || sig === STAGE.soldSig || STAGE.first) return '';
  return m.winner;
}

// The winner's budget counts down when the card lands; every path that doesn't fly releases it at once.
function flySold(m) {
  const card = typeof cardEls !== 'undefined' ? cardEls[m.winner] : null;
  const slot = card && card.slots.find((s) => s.name.textContent === m.player);
  if (!slot) { releaseBudget(card, 0); return; }
  slot.row.classList.add('incoming');
  const sig = STAGE.soldSig;
  setTimeout(() => {
    const src = document.getElementById('stage-card');
    if (STAGE.soldSig !== sig || STAGE.scene !== 'sold' || !src.offsetWidth) { slot.row.classList.remove('incoming'); releaseBudget(card, 0); return; }
    const flight = fly(src, slot.row, 1000, 140);
    src.classList.add('lifted');
    flight.then(() => {
      slot.row.classList.remove('incoming');
      slot.row.classList.add('landed');
      releaseBudget(card, 900);
      card.el.classList.remove('pulse'); void card.el.offsetWidth; card.el.classList.add('pulse');
      setTimeout(() => slot.row.classList.remove('landed'), 1300);
    });
  }, 1300);
}

function fly(fromEl, toEl, ms, lift) {
  const a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect();
  const g = fromEl.cloneNode(true);
  g.removeAttribute('id');
  g.className = 'stage-ghost';
  Object.assign(g.style, { left: a.left + 'px', top: a.top + 'px', width: a.width + 'px', height: a.height + 'px',
    borderRadius: '8px', overflow: 'hidden', boxShadow: '0 10px 24px -10px rgba(0,0,0,.6)' });
  document.body.appendChild(g);
  const s = Math.min(b.width / a.width, b.height / a.height);
  const dx = b.left - a.left + (b.width - a.width * s) / 2, dy = b.top - a.top + (b.height - a.height * s) / 2;
  const anim = g.animate([
    { transform: 'translate(0,0) scale(1)', opacity: 1 },
    { transform: 'translate(' + dx * 0.45 + 'px,' + (dy * 0.45 - lift) + 'px) scale(' + (1 + s) / 2 + ')', opacity: 1, offset: 0.5 },
    { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + s + ')', opacity: 0.15 },
  ], { duration: ms, easing: 'cubic-bezier(.45,0,.25,1)' });
  return anim.finished.then(() => g.remove(), () => g.remove());
}

// ----- trade reveal (#2 / #12) -----
// The whole reveal arrives at once in the payload that closes the window (the trades are applied, the
// team cards already show the new rosters). So, like a sale, board.js asks first (stageTradeHold):
// the teams of every trade still to show keep their budget, and the moved players' slots stay empty
// (.incoming), until that trade's cards land. Timings follow the trade's seconds (T): swap at
// 12-42% of T, the coin 45-60%, budgets from 58%, the flight into the slots from 68%.

/** board.js, before it paints the cards: on a new reveal, the teams to hold (budget) by trade.
 *  Returns null when there's nothing new to hold. */
function stageTradeHold(state) {
  const r = state && state.tradeReveal;
  if (!r || STAGE.first) return null;
  const at = r.key.split('|')[0];
  if (at === STAGE.tradeAt) return null;
  STAGE.tradeAt = at;
  STAGE.tradeHolds = { teams: {}, moves: r.moves.filter((m) => m.index >= r.index) };
  for (const m of STAGE.tradeHolds.moves) for (const team in m.to) STAGE.tradeHolds.teams[team] = (STAGE.tradeHolds.teams[team] || 0) + 1;
  return STAGE.tradeHolds;
}

/** board.js, after it painted the cards: hide the moved players' slots until their card lands. */
function stageTradeSlots() {
  const h = STAGE.tradeHolds;
  if (!h) return;
  for (const m of h.moves) for (const team in m.to) for (const name of m.to[team]) {
    const slot = tradeSlot(team, name);
    if (slot && !slot.row.classList.contains('landed')) slot.row.classList.add('incoming');
  }
}
function tradeSlot(team, name) {
  const card = typeof cardEls !== 'undefined' ? cardEls[team] : null;
  return card ? card.slots.find((sl) => sl.name.textContent === name) || null : null;
}

function tradeCardHtml(p) {
  return '<div class="tr-card" data-player="' + esc(p.name) + '"><div class="im">' + (p.image ? '<img src="' + esc(p.image) + '" alt="" decoding="async">' : esc(initial(p.name))) + '</div>'
    + '<div class="nm">' + esc(p.name) + '</div><div class="pr">$' + esc(p.price) + '</div></div>';
}
function tradeSideHtml(x, other, teamOf) {
  const t = teamOf(x.captain);
  const logo = t && t.teamLogo ? '<div class="slogo"><img src="' + esc(t.teamLogo) + '" alt=""></div>' : '';
  const sum = (ps) => ps.reduce((n, p) => n + (Number(p.price) || 0), 0);
  return '<div class="tr-team">' + logo + '<div class="tr-name"><div class="st-mid">' + esc(x.captain) + '</div>'
    + (t && t.teamName ? '<small>' + esc(t.teamName) + '</small>' : '') + '</div></div>'
    + '<div class="tr-gives"><span class="g1">gives $' + sum(x.players) + '</span><span class="g2">gets $' + sum(other.players) + '</span></div>'   // flips with the swap
    + '<div class="tr-cards">' + x.players.map(tradeCardHtml).join('') + '</div>'
    + (x.left != null ? '<div class="tr-left' + (x.left < 0 ? ' neg' : '') + '">new budget <b>' + (x.left < 0 ? '−$' + -x.left : '$' + x.left) + '</b></div>' : '');   // below $0: warning red
}

/** Builds the trade showing (once per trade) and starts its animation. */
function renderTrade(r, teamOf) {
  if (!r || r.key === STAGE.tradeKey) return;
  STAGE.tradeKey = r.key;
  const scene = document.querySelector('.scene.trade');
  scene.classList.remove('swapped', 'paid', 'budgets');
  for (const t of STAGE.tradeTimers || []) clearTimeout(t);
  STAGE.tradeTimers = [];
  setText(document.getElementById('tr-tag'), (r.window === 'END' ? 'End trade ' : 'Trade ') + (r.index + 1) + ' / ' + r.count);
  const A = document.getElementById('tr-a'), B = document.getElementById('tr-b');
  A.innerHTML = tradeSideHtml(r.a, r.b, teamOf);
  B.innerHTML = tradeSideHtml(r.b, r.a, teamOf);
  const pay = document.getElementById('tr-pay');
  pay.innerHTML = r.pays ? '<b>' + esc(r.pays.from) + '</b> pays <b>' + esc(r.pays.to) + '</b><span class="amt">$' + esc(r.pays.amount) + '</span>'
    : r.window === 'MIDDLE' ? 'Even trade' : '';
  const T = Math.max(1500, (r.seconds || 5) * 1000);
  const late = r.msLeft < T * 0.7;   // the page opened in the middle of this trade: show the end state
  // Coming from the closed curtain (the first trade): wait for it to open, then fit the rest in.
  const wait = STAGE.scene === 'trade' ? 0 : Math.min(1200, T * 0.3);
  const at = (k, fn) => STAGE.tradeTimers.push(setTimeout(fn, late ? 0 : wait + (T - wait) * k));
  const span = T - wait;
  at(0.12, () => swapTradeCards(A, B, late ? 0 : span * 0.3));
  at(0.45, () => slideCoin(r, A, B, late ? 0 : span * 0.15));
  at(0.58, () => scene.classList.add('budgets'));
  at(0.68, () => flyTradeCards(r, A, B, span * 0.2));
}

/** Each side's cards arc over to the other side (they keep the end position). */
function swapTradeCards(A, B, ms) {
  const box = (el) => el.querySelector('.tr-cards').getBoundingClientRect();
  const ra = box(A), rb = box(B);
  const move = (cards, from, to, up) => {
    const n = cards.length;
    cards.forEach((c, i) => {
      const cr = c.getBoundingClientRect();
      // land in the other side's card row, spread the same way
      const w = cr.width + 12, start = to.left + to.width / 2 - (n * w - 12) / 2;
      const dx = start + i * w - cr.left, dy = to.top - from.top;
      const kf = [{ transform: 'translate(0,0)' }, { transform: 'translate(' + dx / 2 + 'px,' + (dy / 2 - up) + 'px) rotate(' + (up > 0 ? -6 : 6) + 'deg)' }, { transform: 'translate(' + dx + 'px,' + dy + 'px)' }];
      c.animate(kf, { duration: Math.max(1, ms), easing: 'cubic-bezier(.45,0,.25,1)', fill: 'forwards' });
    });
  };
  move([...A.querySelectorAll('.tr-card')], ra, rb, 70);
  move([...B.querySelectorAll('.tr-card')], rb, ra, -40);
  document.querySelector('.scene.trade').classList.add('swapped');
}

/** Middle window: a coin with the amount slides from the payer to the receiver. */
function slideCoin(r, A, B, ms) {
  const scene = document.querySelector('.scene.trade');
  scene.classList.add('paid');
  if (!r.pays) return;
  const coin = document.getElementById('tr-coin');
  coin.textContent = '$' + r.pays.amount;
  const sr = scene.getBoundingClientRect();
  const fromEl = r.pays.from === r.a.captain ? A : B, toEl = fromEl === A ? B : A;
  const c = (el) => { const b = el.querySelector('.tr-team').getBoundingClientRect(); return { x: b.left + b.width / 2 - sr.left, y: b.top + b.height / 2 - sr.top }; };
  const p0 = c(fromEl), p1 = c(toEl);
  coin.animate([
    { transform: 'translate(' + p0.x + 'px,' + p0.y + 'px) scale(.6)', opacity: 0 },
    { transform: 'translate(' + ((p0.x + p1.x) / 2) + 'px,' + (Math.min(p0.y, p1.y) - 50) + 'px) scale(1.15)', opacity: 1, offset: 0.5 },
    { transform: 'translate(' + p1.x + 'px,' + p1.y + 'px) scale(.7)', opacity: 0 },
  ], { duration: Math.max(1, ms * 2), easing: 'ease-in-out' });
}

/** The cards fly from the stage into their new team slots; the slot and the team's budget come back
 *  when the card lands (the budget counts to its new value once the team's last trade has landed). */
function flyTradeCards(r, A, B, ms) {
  const h = STAGE.tradeHolds;
  const move = h && h.moves.find((m) => m.index === r.index);
  if (!move) return;
  h.moves = h.moves.filter((m) => m !== move);
  const flights = [];
  for (const [side, team] of [[A, r.b.captain], [B, r.a.captain]]) {
    for (const c of side.querySelectorAll('.tr-card')) {
      const slot = tradeSlot(team, c.dataset.player);
      if (!slot || STAGE.scene !== 'trade' || !c.offsetWidth) { if (slot) landSlot(slot); continue; }
      flights.push(fly(c.querySelector('.im'), slot.row, Math.max(300, ms), 90).then(() => landSlot(slot)));   // the image box, like the sold card
      c.style.visibility = 'hidden';
    }
  }
  Promise.all(flights).then(() => {
    for (const team of [r.a.captain, r.b.captain]) {
      if (!h.teams[team]) continue;
      if (--h.teams[team] <= 0) { delete h.teams[team]; releaseTradeTeam(team); }
    }
  });
}
function landSlot(slot) {
  slot.row.classList.remove('incoming');
  slot.row.classList.add('landed');
  setTimeout(() => slot.row.classList.remove('landed'), 1300);
}
function releaseTradeTeam(team) {
  const card = typeof cardEls !== 'undefined' ? cardEls[team] : null;
  if (!card) return;
  releaseBudget(card, 900);
  card.el.classList.remove('pulse'); void card.el.offsetWidth; card.el.classList.add('pulse');
}

/** The reveal ended (or was cut short): show every slot and budget as they are now. */
function endTradeReveal() {
  const h = STAGE.tradeHolds;
  STAGE.tradeAt = ''; STAGE.tradeKey = ''; STAGE.tradeHolds = null;
  for (const t of STAGE.tradeTimers || []) clearTimeout(t);
  STAGE.tradeTimers = [];
  for (const r of document.querySelectorAll('.roster-row.incoming')) r.classList.remove('incoming');
  if (h) for (const team in h.teams) releaseTradeTeam(team);
}
