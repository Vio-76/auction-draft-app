/**
 * Admin console: single-password login (signed-by-HMAC token in an httpOnly cookie) and
 * the gated admin action endpoints. Handlers live in adminActions.js; this file is just
 * routing + auth.
 */

const { fontUrlForTheme, ROLE_LABELS } = require('./config');
const { state } = require('./state');
const { checkAdminPassword, makeAdminToken, isValidAdminToken } = require('./auth');
const payload = require('./payload');
const A = require('./adminActions');
const log = require('./auditLog');
const { markChanged } = require('./bus');

const COOKIE = 'admin_token';
const COOKIE_OPTS = { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 12 * 60 * 60 * 1000 };

function isAdmin(req) {
  return isValidAdminToken(req.cookies && req.cookies[COOKIE]);
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  next();
}

function registerAdminRoutes(app) {
  // ----- pages -----
  app.get('/admin', (req, res) => {
    const view = isAdmin(req) ? 'admin' : 'admin-login';
    res.render(view, {
      theme: state.settings.theme,
      fontUrl: fontUrlForTheme(state.settings.theme),
      roleLabels: ROLE_LABELS,
      error: null,
    });
  });

  app.post('/admin/login', (req, res) => {
    if (checkAdminPassword((req.body && req.body.password) || '')) {
      res.cookie(COOKIE, makeAdminToken(), COOKIE_OPTS);
      return res.redirect('/admin');
    }
    res.status(401).render('admin-login', {
      theme: state.settings.theme,
      fontUrl: fontUrlForTheme(state.settings.theme),
      error: 'Wrong password.',
    });
  });

  app.post('/admin/logout', (req, res) => {
    res.clearCookie(COOKIE, { path: '/' });
    res.redirect('/admin');
  });

  // ----- state (initial load / fallback; live updates come over the WS admin channel) -----
  app.get('/api/admin/state', requireAdmin, (req, res) => res.json(payload.buildAdminState()));

  // ----- actions -----
  // Every successful action goes into the audit log (snapshot before, compare after).
  const post = (path, fn) => app.post('/api/admin/' + path, requireAdmin, (req, res) => {
    const body = req.body || {};
    const before = log.snapshot(true);
    const r = fn(body);
    if (r && r.ok) log.adminAction(path, body, before);
    res.json(r);
  });

  // audit log files: download one as .txt, or clear them all (the list rides in the admin state)
  app.get('/api/admin/logs/:id', requireAdmin, (req, res) => {
    const f = log.fileText(req.params.id);
    if (!f) return res.status(404).send('No such log file.');
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="' + f.name + '"');
    res.send(f.text);
  });
  app.post('/api/admin/logs/clear', requireAdmin, (req, res) => { log.clearAll(); markChanged(); res.json({ ok: true }); });

  // auction control
  post('start',         () => A.startAuction());
  post('skip',          () => A.skipTurn());
  post('pause',         () => A.pause());
  post('cancel-player', () => A.cancelCurrentPlayer());
  post('resume',        () => A.resume());
  post('sold',          () => A.sold());
  post('empty-teams',   () => A.emptyTeams());
  post('status',        (b) => A.setStatus(b.status));
  post('fillup/move',   (b) => A.moveFillUp(b.id, b.dir));

  // trading windows
  post('trade/open',    () => A.openTrading());
  post('trade/close',   () => A.closeTrading());
  post('trade/add',     (b) => A.addTrade(b));
  post('trade/update',  (b) => A.updateTrade(b.id, b));
  post('trade/delete',  (b) => A.deleteTrade(b.id));

  // settings
  post('settings',      (b) => A.updateSettings(b.patch || b));
  post('tiers',         (b) => A.setTiers(b.tiers));

  // captains
  post('captain/add',    (b) => A.addCaptain(b));
  post('captain/update', (b) => A.updateCaptain(b.id, b.patch || {}));
  post('captain/delete', (b) => A.deleteCaptain(b.id));
  post('captain/import', (b) => A.importCaptains(b.text, b.mode));
  post('captain/move',   (b) => A.moveCaptain(b.id, b.dir));
  post('captain/logo',       (b) => A.setCaptainLogo(b.id, b.dataUrl));
  post('captain/logo/clear', (b) => A.clearCaptainLogo(b.id));

  // players
  post('player/add',    (b) => A.addPlayer(b));
  post('player/update', (b) => A.updatePlayer(b.id, b.patch || {}));
  post('player/delete', (b) => A.deletePlayer(b.id));
  post('player/image',       (b) => A.setPlayerImage(b.id, b.dataUrl));
  post('player/image/clear', (b) => A.clearPlayerImage(b.id));
  post('import',        (b) => A.importPlayers(b.text, b.mode));
  post('pool/clear',    () => A.clearPool());

  // manual roster editing
  post('roster/assign', (b) => A.assignPlayerToTeam(b.playerId, b.captainId, b.price, b.coCaptain));
  post('roster/remove', (b) => A.removePlayerFromTeam(b.playerId));
}

module.exports = { registerAdminRoutes };
