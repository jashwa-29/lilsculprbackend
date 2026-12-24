/** Blog page content, reserved page names and preview. No database is used. */
const test = require('node:test');
const assert = require('node:assert');
const Blog = require('../models/Blog.model');
const { generateHtml, readMinutes } = require('../services/blogPageGenerator.service');
const controller = require('../controllers/blog.controller');

const call = async (handler, req) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
  await handler({ query: {}, params: {}, body: {}, ...req }, res);
  return res;
};

test('reading time follows the article length', () => {
  assert.strictEqual(readMinutes([]), 1);
  assert.strictEqual(readMinutes([{ text: 'word '.repeat(450) }]), 3);
});

test('line breaks, takeaways and tick lists reach the page; nothing is invented', () => {
  const html = generateHtml({
    title: 'T', blocks: [
      { type: 'paragraph', text: 'One\ntwo\n\nThree <b>' },
      { type: 'key-takeaways', takeawayItems: ['Point A'] },
      { type: 'list', items: ['x'], listStyle: 'check' }
    ]
  });
  assert.ok(html.includes('One<br>two</p>'));
  assert.ok(html.includes('Three &lt;b&gt;</p>'));
  assert.ok(html.includes('<li>Point A</li>'));
  assert.ok(html.includes('.blog-list-check li::before'));
  assert.ok(!html.includes('Child Development Specialist'));
  assert.ok(!html.includes('Tags:'));
});

test('a blog can never take the name of a real website page', async (t) => {
  t.mock.method(Blog, 'exists', async () => null);
  const create = t.mock.method(Blog, 'create', async (d) => d);
  for (const title of ['About', 'index', 'Koi fish register']) {
    await call(controller.create, { body: { title } });
  }
  assert.deepStrictEqual(create.mock.calls.map((c) => c.arguments[0].slug), ['about-blog', 'index-blog', 'koi-fish-register-blog']);
});

test('preview returns the page and saves nothing', async (t) => {
  const q = { sort: () => q, limit: () => q, select: () => q, lean: async () => [] };
  t.mock.method(Blog, 'find', () => q);
  const create = t.mock.method(Blog, 'create', async () => { throw new Error('must not save'); });
  const res = await call(controller.preview, { body: { title: 'Preview me', blocks: [{ type: 'paragraph', text: 'Hi' }] } });
  assert.ok(res.body.data.html.includes('Preview me'));
  assert.strictEqual(create.mock.callCount(), 0);
});
