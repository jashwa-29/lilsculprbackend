/** Shop and gallery categories must stay separate. No database is used. */
const test = require('node:test');
const assert = require('node:assert');
const Category = require('../models/Category.model');
const Product = require('../models/Product.model');
const GalleryItem = require('../models/GalleryItem.model');
const categories = require('../controllers/category.controller');
const products = require('../controllers/product.controller');
const gallery = require('../controllers/gallery.controller');
const { pickType } = require('../scripts/separateCategories');

const ID = '6b2649ab03b1a57c19d30b7b';
const call = async (handler, req) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
  await handler({ query: {}, params: {}, body: {}, ...req }, res);
  return res;
};
const allowed = (type) => ({ $in: [type, null] });

test('each side lists only its own categories', async (t) => {
  const find = t.mock.method(Category, 'find', () => ({ sort: async () => [] }));
  await call(products.getShopCategories);
  await call(gallery.getCategories);
  await call(categories.getAllCategoriesAdmin, { query: { type: 'shop' } });
  assert.deepStrictEqual(find.mock.calls.map((c) => c.arguments[0].type), [allowed('shop'), allowed('gallery'), allowed('shop')]);
});

test('create saves the type, checks duplicates per list, and rejects a missing type', async (t) => {
  const findOne = t.mock.method(Category, 'findOne', async () => null);
  t.mock.method(Category.prototype, 'save', async function () { return this; });
  const ok = await call(categories.createCategory, { body: { name: 'Clay (Kids)', type: 'shop' } });
  assert.strictEqual(ok.code, 201);
  assert.strictEqual(ok.body.data.type, 'shop');
  const query = findOne.mock.calls[0].arguments[0];
  assert.deepStrictEqual(query.type, allowed('shop'));
  assert.ok(query.name.$regex.test('clay (kids)'));
  assert.strictEqual((await call(categories.createCategory, { body: { name: 'X' } })).code, 400);
});

test('a product or gallery item cannot use the other list', async (t) => {
  const findOne = t.mock.method(Category, 'findOne', async () => null);
  t.mock.method(Product, 'findById', async () => ({ name: 'A' }));
  t.mock.method(GalleryItem, 'findById', async () => ({ title: 'A', description: '' }));
  assert.strictEqual((await call(products.createProduct, { body: { name: 'A', price: 1, category: ID } })).code, 400);
  assert.strictEqual((await call(products.updateProduct, { params: { id: ID }, body: { category: ID } })).code, 400);
  assert.strictEqual((await call(gallery.updateGalleryItem, { params: { id: ID }, body: { category: ID } })).code, 400);
  assert.deepStrictEqual(findOne.mock.calls.map((c) => c.arguments[0].type), [allowed('shop'), allowed('shop'), allowed('gallery')]);
});

test('filtering products by an unknown name returns an empty list, not an error', async (t) => {
  t.mock.method(Category, 'find', async () => []);
  // Cast like a real query would, so a bad _id in the filter still fails
  t.mock.method(Category, 'findOne', async (q) => { new Category.Query().cast(Category, q); return null; });
  const res = await call(products.getAllProducts, { query: { category: 'nonexistent' } });
  assert.strictEqual(res.code, 200);
  assert.deepStrictEqual(res.body.data, []);
});

test('labels are only picked when the usage is clear', () => {
  assert.strictEqual(pickType(14, 0), 'shop');
  assert.strictEqual(pickType(0, 8), 'gallery');
  assert.strictEqual(pickType(1, 1), null);
  assert.strictEqual(pickType(0, 0), null);
});
