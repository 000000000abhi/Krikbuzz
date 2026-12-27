import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

export function createAuth({ store, config }) {
  const sign = (u) => jwt.sign({ sub: String(u.id), role: u.role, name: u.name }, config.jwtSecret, { expiresIn: config.jwtTtl });

  async function signup(body = {}) {
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const name = String(body.name || '').trim();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid_email', 'A valid email is required');
    if (password.length < 6) throw new HttpError(400, 'weak_password', 'Password must be at least 6 characters');
    if (password.length > 200) throw new HttpError(400, 'invalid_password', 'Password is too long');
    if (!name || name.length > 40) throw new HttpError(400, 'invalid_name', 'Name is required (max 40 characters)');
    // Role is never taken from the request body: every signup is a fan.
    const user = await store.createUser({ email, name, passwordHash: await bcrypt.hash(password, 10), role: 'fan' });
    if (!user) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    return { token: sign(user), user: publicUser(user) };
  }

  async function login(body = {}) {
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const user = email ? await store.userByEmail(email) : null;
    const ok = user ? await bcrypt.compare(password, user.password_hash) : await bcrypt.compare(password, '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinval');
    if (!user || !ok) throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect');
    return { token: sign(user), user: publicUser(user) };
  }

  async function ensureAdmin({ log = console } = {}) {
    const email = config.adminEmail.toLowerCase();
    if (config.adminPasswordGenerated) {
      // A generated password must never overwrite an existing admin: with several instances
      // (or a restart) each generates a different one. Insert-if-absent is atomic, so exactly
      // one generated password ever takes effect, and only that one is printed.
      const created = await store.insertAdminIfAbsent({ email, name: 'Admin', passwordHash: await bcrypt.hash(config.adminPassword, 10) });
      if (created) log.warn(`[auth] ADMIN_PASSWORD not set: generated admin password for ${email}: ${config.adminPassword}`);
      else log.warn(`[auth] ADMIN_PASSWORD not set: keeping the existing password for ${email}`);
      return;
    }
    await store.upsertAdmin({ email, name: 'Admin', passwordHash: await bcrypt.hash(config.adminPassword, 10) });
  }

  /** Resolves the bearer token to a fresh user row, so role changes take effect immediately. */
  async function userFromRequest(req) {
    const header = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m) return null;
    let payload;
    try {
      payload = jwt.verify(m[1], config.jwtSecret);
    } catch {
      throw new HttpError(401, 'invalid_token', 'Token is invalid or expired');
    }
    const user = await store.userById(Number(payload.sub));
    if (!user) throw new HttpError(401, 'invalid_token', 'User no longer exists');
    return publicUser(user);
  }

  const requireAuth = async (req, _res, next) => {
    try {
      req.user = await userFromRequest(req);
      if (!req.user) throw new HttpError(401, 'unauthorized', 'Login required (Authorization: Bearer <token>)');
      next();
    } catch (err) {
      next(err);
    }
  };

  const requireRole = (role) => (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'unauthorized', 'Login required'));
    if (req.user.role !== role) return next(new HttpError(403, 'forbidden', `This action requires the ${role} role`));
    return next();
  };

  return { signup, login, ensureAdmin, requireAuth, requireRole, userFromRequest };
}
