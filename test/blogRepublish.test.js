/**
 * "Re-upload published blogs": rebuilds every published blog page from the
 * database and uploads them in one FTP session. No database or FTP is used:
 * the Blog model and the FTP upload are replaced with fakes.
 * Run with: npm test
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// ── Fake FTP upload (replaces the real one before the generator loads it) ──
const ftpCalls = [];
let ftpShouldFail = false;
const workshopGenPath = require.resolve('../services/workshopPageGenerator.service');
require.cache[workshopGenPath] = {
  id: workshopGenPath, filename: workshopGenPath, loaded: true,
  exports: {
    getFtpConfig: () => ({ host: 'ftp.invalid', user: 'x' }),
    uploadToFTP: async (files) => {
      ftpCalls.push(files.map((f) => f.remotePath));
      if (ftpShouldFail) return { success: false, message: 'Login incorrect', files };
      return { success: true, uploaded: files.map((f) => f.remotePath), count: files.length };
    }
  }
};

// ── Keep the generator from writing pages into the real website folder ──
const demoDir = path.resolve(__dirname, '../../lilsculpr-demo-website');
const realWrite = fs.writeFileSync;
const localWrites = [];
fs.writeFileSync = (file, ...rest) => {
  if (String(file).startsWith(demoDir)) { localWrites.push(path.basename(file)); return; }
  return realWrite(file, ...rest);
};
test.after(() => { fs.writeFileSync = realWrite; });

// ── Fake Blog model ──
const makeBlog = (id, title, status, extra = {}) => ({
  _id: id, title, slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), status,
  excerpt: 'Excerpt', coverImage: '', author: 'Lil Sculpr Team', category: 'Tips', tags: ['clay'],
  blocks: [{ type: 'paragraph', text: 'Hello' }], design: {}, publishedAt: new Date('2026-12-01'),
  pageUrl: '', saved: 0,
  async save() { this.saved += 1; return this; },
  ...extra
});
let store = [];
const query = (rows) => {
  const q = {
    sort: () => q, limit: (n) => query(rows.slice(0, n)), select: () => q, lean: () => q,
    then: (res, rej) => Promise.resolve(rows).then(res, rej),
    catch: (rej) => Promise.resolve(rows).catch(rej)
  };
  return q;
};
const BlogFake = {
  find: (filter = {}) => query(store.filter((b) => !filter.status || b.status === filter.status)),
  findById: async (id) => store.find((b) => b._id === id) || null
};
const modelPath = require.resolve('../models/Blog.model');
require.cache[modelPath] = { id: modelPath, filename: modelPath, loaded: true, exports: BlogFake };

const controller = require('../controllers/blog.controller');

const call = async (fn, params = {}) => {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
  await fn({ params, body: {}, get: () => 'localhost' }, res);
  return out;
};

test.beforeEach(() => {
  ftpCalls.length = 0; localWrites.length = 0; ftpShouldFail = false;
  store = [
    makeBlog('a1', 'First Post', 'published', { pageUrl: 'first-post.html' }),
    makeBlog('b2', 'Second Post', 'published'),
    makeBlog('c3', 'Draft Post', 'draft')
  ];
});

test('re-uploads every published blog in one FTP session and skips drafts', async () => {
  const r = await call(controller.republishAll);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.success, true);
  assert.strictEqual(r.body.total, 2);
  assert.strictEqual(ftpCalls.length, 1, 'one FTP session');
  assert.deepStrictEqual(ftpCalls[0].sort(), ['first-post.html', 'second-post.html']);
  assert.ok(!ftpCalls[0].some((p) => p.includes('draft')), 'draft not uploaded');
});

test('stores the page name on a published blog that had none', async () => {
  await call(controller.republishAll);
  const second = store.find((b) => b._id === 'b2');
  assert.strictEqual(second.pageUrl, 'second-post.html');
  assert.strictEqual(store.find((b) => b._id === 'a1').saved, 0, 'unchanged record not saved');
});

test('reports an FTP failure with status 502', async () => {
  ftpShouldFail = true;
  const r = await call(controller.republishAll);
  assert.strictEqual(r.status, 502);
  assert.strictEqual(r.body.success, false);
  assert.match(r.body.message, /Login incorrect/);
});

test('with no published blogs, uploads nothing', async () => {
  store = [makeBlog('c3', 'Draft Post', 'draft')];
  const r = await call(controller.republishAll);
  assert.strictEqual(r.body.total, 0);
  assert.strictEqual(ftpCalls.length, 0);
});

test('re-uploads a single published blog', async () => {
  const r = await call(controller.republishOne, { id: 'b2' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(ftpCalls, [['second-post.html']]);
});

test('refuses to re-upload a draft or a missing blog', async () => {
  assert.strictEqual((await call(controller.republishOne, { id: 'c3' })).status, 400);
  assert.strictEqual((await call(controller.republishOne, { id: 'zz' })).status, 404);
  assert.strictEqual(ftpCalls.length, 0);
});
