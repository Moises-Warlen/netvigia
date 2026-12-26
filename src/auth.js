const session = require('express-session');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const {
  getDb,
  getSetting,
  getUserById,
  listUsers,
  createUser,
  updateUser,
  deleteUser,
  resolveUserPermissions,
  ROLE_DEFAULT_PERMISSIONS,
} = require('./db');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

class SqliteSessionStore extends session.Store {
  constructor() {
    super();
    this.cleanupTimer = setInterval(() => {
      try {
        getDb().prepare('DELETE FROM sessions WHERE expired < ?').run(Date.now());
      } catch {
        // Ignore cleanup errors during shutdown
      }
    }, 15 * 60 * 1000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  get(sid, callback) {
    try {
      const row = getDb()
        .prepare('SELECT sess, expired FROM sessions WHERE sid = ?')
        .get(sid);
      if (!row) return callback(null, null);
      if (row.expired < Date.now()) {
        this.destroy(sid, () => callback(null, null));
        return;
      }
      return callback(null, JSON.parse(row.sess));
    } catch (err) {
      return callback(err);
    }
  }

  set(sid, sessData, callback) {
    try {
      const maxAge = sessData?.cookie?.maxAge || ONE_DAY_MS;
      const expired = Date.now() + maxAge;
      const json = JSON.stringify(sessData);
      getDb()
        .prepare(
          `INSERT INTO sessions (sid, sess, expired) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired = excluded.expired`
        )
        .run(sid, json, expired);
      callback && callback(null);
    } catch (err) {
      callback && callback(err);
    }
  }

  destroy(sid, callback) {
    try {
      getDb().prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      callback && callback(null);
    } catch (err) {
      callback && callback(err);
    }
  }

  touch(sid, sessData, callback) {
    this.set(sid, sessData, callback);
  }
}

function createSessionMiddleware() {
  const secret = process.env.SESSION_SECRET || getSetting('session_secret');
  const secureCookie = process.env.COOKIE_SECURE === 'true' ? true : 'auto';

  return session({
    name: 'nvr.sid',
    store: new SqliteSessionStore(),
    secret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie,
      maxAge: ONE_DAY_MS,
    },
  });
}

function isLoopbackRemote(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    // Only trust CF-Connecting-IP when request comes from local cloudflared loopback proxy
    if (isLoopbackRemote(req)) {
      const cfIp = req.headers['cf-connecting-ip'];
      if (typeof cfIp === 'string' && cfIp.trim()) {
        return `cf:${cfIp.trim()}`;
      }
    }
    return req.ip;
  },
  handler: (_req, res) => {
    res.status(429).json({
      error: 'Muitas tentativas de login inválidas. Aguarde 15 minutos antes de tentar novamente.',
    });
  },
});

function requireAuthApi(req, res, next) {
  if (req.session && req.session.userId) {
    const u = getUserById(req.session.userId);
    if (u && u.active) {
      req.currentUser = u;
      // Senha de fábrica: nada além da troca de senha funciona (as gravações seguem normalmente)
      if (u.must_change_password && !req.originalUrl.startsWith('/api/auth/')) {
        return res.status(403).json({ error: 'Crie uma senha nova para continuar.', code: 'PASSWORD_CHANGE_REQUIRED' });
      }
      return next();
    }
  }
  return res.status(401).json({ error: 'Autenticação necessária.' });
}

function requireAuthPage(req, res, next) {
  if (req.session && req.session.userId) {
    const u = getUserById(req.session.userId);
    if (u && u.active) {
      req.currentUser = u;
      if (u.must_change_password) return res.redirect('/login.html');
      return next();
    }
  }
  return res.redirect('/login.html');
}

function requirePermission(perm) {
  return (req, res, next) => {
    const user = req.currentUser || (req.session?.userId ? getUserById(req.session.userId) : null);
    if (!user || !user.active) {
      return res.status(401).json({ error: 'Autenticação necessária.' });
    }
    if (user.role === 'admin' || (Array.isArray(user.permissions) && user.permissions.includes(perm))) {
      req.currentUser = user;
      return next();
    }
    return res.status(403).json({ error: `Permissão insuficiente (${perm}).` });
  };
}

function registerAuthRoutes(app) {
  app.get('/api/auth/first-run', (req, res) => {
    const proxied = Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers.forwarded);
    let firstRun = false;
    if (isLoopbackRemote(req) && !proxied) {
      const u = getDb().prepare("SELECT must_change_password FROM users WHERE username = 'admin' AND active = 1").get();
      firstRun = Boolean(u && u.must_change_password);
    }
    res.json({ firstRun });
  });

  app.post('/api/auth/login', loginLimiter, (req, res) => {
    const { username, password, remember } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Usuário e senha são obrigatórios.' });
    }

    const user = getDb()
      .prepare('SELECT id, username, password_hash, role, permissions_json, active, must_change_password FROM users WHERE username = ?')
      .get(String(username).trim());

    if (!user || !user.active || !bcrypt.compareSync(String(password), user.password_hash)) {
      return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
    }

    const permissions = resolveUserPermissions(user);

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ error: 'Erro ao iniciar sessão.' });
      }
      req.session.userId = user.id;
      req.session.username = user.username;
      req.session.role = user.role;
      if (remember) {
        req.session.cookie.maxAge = 7 * ONE_DAY_MS;
      }
      return res.json({
        ok: true,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          permissions,
          mustChangePassword: Boolean(user.must_change_password),
        },
      });
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (!req.session) return res.json({ ok: true });
    req.session.destroy(() => {
      res.clearCookie('nvr.sid');
      res.json({ ok: true });
    });
  });

  app.get('/api/auth/me', requireAuthApi, (req, res) => {
    const user = req.currentUser;
    res.json({
      id: user.id,
      username: user.username,
      role: user.role,
      permissions: user.permissions,
      mustChangePassword: Boolean(user.must_change_password),
      updatedAt: user.updated_at,
    });
  });

  app.post('/api/auth/change-password', requireAuthApi, (req, res) => {
    const { currentPassword, newPassword, newUsername } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Informe a senha atual e a nova senha.' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'A nova senha deve ter pelo menos 6 caracteres.' });
    }

    const user = getDb()
      .prepare('SELECT id, username, password_hash, role FROM users WHERE id = ?')
      .get(req.session.userId);

    if (!user || !bcrypt.compareSync(String(currentPassword), user.password_hash)) {
      return res.status(401).json({ error: 'Senha atual incorreta.' });
    }

    if (String(newPassword) === String(currentPassword) || String(newPassword).toLowerCase() === 'admin') {
      return res.status(400).json({ error: 'Escolha uma senha diferente da atual.' });
    }

    const nextUsername = newUsername && String(newUsername).trim()
      ? String(newUsername).trim()
      : user.username;

    if (nextUsername.length < 3) {
      return res.status(400).json({ error: 'O nome de usuário deve ter pelo menos 3 caracteres.' });
    }

    const newHash = bcrypt.hashSync(String(newPassword), 10);
    try {
      getDb()
        .prepare(
          'UPDATE users SET username = ?, password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?'
        )
        .run(nextUsername, newHash, Date.now(), user.id);
      req.session.username = nextUsername;
      res.json({ ok: true, username: nextUsername });
    } catch (err) {
      res.status(400).json({ error: 'Não foi possível atualizar usuário/senha: ' + err.message });
    }
  });

  // ---------------- User Management (Admin RBAC) ----------------
  app.get('/api/users', requireAuthApi, requirePermission('manage_users'), (_req, res) => {
    res.json({
      users: listUsers(),
      roleDefaults: ROLE_DEFAULT_PERMISSIONS,
    });
  });

  app.post('/api/users', requireAuthApi, requirePermission('manage_users'), (req, res) => {
    try {
      const created = createUser(req.body || {});
      res.status(201).json({ ok: true, user: created });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.put('/api/users/:id', requireAuthApi, requirePermission('manage_users'), (req, res) => {
    try {
      const updated = updateUser(req.params.id, req.body || {});
      if (!updated) return res.status(404).json({ error: 'Usuário não encontrado.' });
      res.json({ ok: true, user: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/users/:id', requireAuthApi, requirePermission('manage_users'), (req, res) => {
    try {
      if (Number(req.params.id) === req.currentUser.id) {
        return res.status(400).json({ error: 'Você não pode excluir sua própria conta logada.' });
      }
      const ok = deleteUser(req.params.id);
      if (!ok) return res.status(404).json({ error: 'Usuário não encontrado.' });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
}

module.exports = {
  createSessionMiddleware,
  loginLimiter,
  requireAuthApi,
  requireAuthPage,
  requirePermission,
  registerAuthRoutes,
};
