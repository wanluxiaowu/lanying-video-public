// 家庭账号：用户名 + 密码（scrypt），每个账号一份服务端数据（历史/收藏）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEYLEN = 32;

export class UserStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dir = path.join(dataDir, 'userdata');
    this.file = path.join(dataDir, 'users.json');
    fs.mkdirSync(this.dir, { recursive: true });
    this.users = [];
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.users = Array.isArray(raw.users) ? raw.users : [];
    } catch {
      this.users = [];
    }
    return this;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ users: this.users }, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  static hash(pass, salt) {
    return crypto.scryptSync(String(pass), salt, KEYLEN).toString('hex');
  }

  get count() {
    return this.users.length;
  }

  get admin() {
    return this.users.find((u) => u.role === 'admin') || null;
  }

  findByName(name) {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return null;
    return this.users.find((u) => u.name.toLowerCase() === n) || null;
  }

  byId(id) {
    return this.users.find((u) => u.id === id) || null;
  }

  create({ name, pass, role = 'member' }) {
    const n = String(name || '').trim();
    if (n.length < 1 || n.length > 16) throw new Error('账号名请用 1~16 个字符');
    if (String(pass || '').length < 4) throw new Error('密码至少 4 位');
    if (this.findByName(n)) throw new Error('「' + n + '」这个账号名已经有人用了');
    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: 'u_' + crypto.randomBytes(6).toString('hex'),
      name: n,
      salt,
      hash: UserStore.hash(pass, salt),
      role,
      createdAt: Date.now(),
      lastLoginAt: 0,
    };
    this.users.push(user);
    this.save();
    return user;
  }


  verify(name, pass) {
    const u = this.findByName(name);
    if (!u) return null;
    const h = UserStore.hash(pass, u.salt);
    const a = Buffer.from(h);
    const b = Buffer.from(u.hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    u.lastLoginAt = Date.now();
    this.save();
    return u;
  }

  setPass(id, pass) {
    const u = this.byId(id);
    if (!u) throw new Error('账号不存在');
    if (String(pass || '').length < 4) throw new Error('密码至少 4 位');
    u.salt = crypto.randomBytes(16).toString('hex');
    u.hash = UserStore.hash(pass, u.salt);
    this.save();
    return u;
  }

  rename(id, name) {
    const u = this.byId(id);
    if (!u) throw new Error('账号不存在');
    const n = String(name || '').trim();
    if (n.length < 1 || n.length > 16) throw new Error('账号名请用 1~16 个字符');
    const other = this.findByName(n);
    if (other && other.id !== id) throw new Error('「' + n + '」这个账号名已经有人用了');
    u.name = n;
    this.save();
    return u;
  }

  remove(id) {
    const u = this.byId(id);
    if (!u) throw new Error('账号不存在');
    if (u.role === 'admin' && this.users.filter((x) => x.role === 'admin').length <= 1) {
      throw new Error('至少保留一个管理员账号');
    }
    this.users = this.users.filter((x) => x.id !== id);
    this.save();
    try {
      fs.unlinkSync(this.dataPath(id));
    } catch {}
    return u;
  }

  dataPath(id) {
    return path.join(this.dir, id + '.json');
  }

  getData(id) {
    try {
      const d = JSON.parse(fs.readFileSync(this.dataPath(id), 'utf8'));
      return { history: Array.isArray(d.history) ? d.history : [], fav: Array.isArray(d.fav) ? d.fav : [] };
    } catch {
      return { history: [], fav: [] };
    }
  }

  saveData(id, data) {
    const clean = {
      history: Array.isArray(data?.history) ? data.history.slice(0, 120) : [],
      fav: Array.isArray(data?.fav) ? data.fav.slice(0, 300) : [],
      updatedAt: Date.now(),
    };
    fs.writeFileSync(this.dataPath(id), JSON.stringify(clean), 'utf8');
    return clean;
  }

  stats(id) {
    const d = this.getData(id);
    return { history: d.history.length, fav: d.fav.length };
  }

  publicList() {
    return this.users.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
      ...this.stats(u.id),
    }));
  }
}
