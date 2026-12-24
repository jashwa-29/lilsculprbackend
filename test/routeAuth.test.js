/**
 * Fails if any API route can be reached without a login, unless it is listed
 * in PUBLIC below. No database is used: models are stubbed.
 * Run with: npm test
 */
process.env.JWT_SECRET = 'test-secret';
process.env.RAZORPAY_KEY_ID = 'rzp_test_x';
process.env.RAZORPAY_KEY_SECRET = 'x';
// Set first so the real values in .env are never loaded or used
process.env.EMAIL_USER = 'test@example.invalid';
process.env.EMAIL_PASS = 'test';
// Some services check their mail login on load: keep the tests offline
require('nodemailer').createTransport = () => ({ verify: async () => true, sendMail: async () => ({}) });

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
mongoose.set('bufferTimeoutMS', 200);

const PUBLIC = new Set([
  'POST /api/webhooks/razorpay', // checks Razorpay's signature instead
  'POST /api/auth/login',
  'POST /api/shop/auth/register',
  'POST /api/shop/auth/login',
  'GET /api/shop/delivery/config',
  'POST /api/portal/login',
  'GET /api/portal/available-batches',
  'GET /api/batches/', // student details only for admins, tested below
  'POST /api/enrollment/create-order',
  'POST /api/enrollment/submit',
  'GET /api/enrollment/payment-status/:id',
  'GET /api/enrollment/batches',
  'POST /api/fee-payment/student-details',
  'POST /api/fee-payment/create-order',
  'POST /api/fee-payment/verify',
  'POST /api/free-workshop/register',
  'GET /api/free-workshop/slots',
  'GET /api/special-course/health',
  'GET /api/special-course/check-slots',
  'POST /api/special-course/check-multiple-slots',
  'POST /api/special-course/check-duplicate',
  'POST /api/special-course/register',
  'POST /api/special-course/create-order',
  'POST /api/special-course/verify-payment',
  'POST /api/special-course/check-registration-status',
  'GET /api/special-course/:registrationId', // status only, tested below
  'GET /api/workshops/active',
  'GET /api/workshops/',
  'GET /api/workshops/:id',
  'GET /api/blogs/',
  'GET /api/blogs/:slugOrId',
  'GET /api/gallery/',
  'GET /api/gallery/categories',
  'GET /api/gallery/:id',
  'GET /api/categories/',
  'GET /api/products/',
  'GET /api/products/categories',
  'GET /api/products/:id',
]);

// Build the app from the same mounts as server.js (which connects to the DB)
const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const files = Object.fromEntries(
  [...serverSrc.matchAll(/const (\w+) = require\(["'](\.\/routes\/[^"']+)["']\)/g)].map((m) => [m[1], m[2]])
);
const mounts = [...serverSrc.matchAll(/app\.use\(["'](\/api[^"']*)["'],\s*(\w+)\)/g)].map((m) => [m[1], m[2]]);

const app = express();
app.use(express.json());
const routes = [];
for (const [base, name] of mounts) {
  const router = require(path.join('..', files[name]));
  app.use(base, router);
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      routes.push(`${method.toUpperCase()} ${base}${layer.route.path}`);
    }
  }
}

let server, url;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const ID_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ID_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const call = (method, p, { token, body } = {}) =>
  fetch(url + p, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });

test('every mounted router was found', () => {
  assert.equal(mounts.length, Object.keys(files).length);
  assert.ok(routes.length > 100, `only ${routes.length} routes found`);
});

test('the PUBLIC list has no stale entries', () => {
  assert.deepEqual([...PUBLIC].filter((r) => !routes.includes(r)), []);
});

test('every other route returns 401 without a login', async () => {
  const open = [];
  for (const r of routes.filter((x) => !PUBLIC.has(x))) {
    const [method, p] = r.split(' ');
    const res = await call(method, p.replace(/:\w+/g, ID_A));
    if (res.status !== 401) open.push(`${r} -> ${res.status}`);
  }
  assert.deepEqual(open, []);
});

test('parent and customer tokens are not accepted as an admin', async () => {
  const { signPortalToken } = require('../middleware/portalAuth.middleware');
  const customer = jwt.sign({ id: ID_A, type: 'customer' }, process.env.JWT_SECRET);
  for (const token of [signPortalToken(ID_A), customer]) {
    assert.equal((await call('GET', '/api/students', { token })).status, 401);
    assert.equal((await call('GET', '/api/batches', { token })).status, 401);
  }
});

test('a parent can only reach their own child', async () => {
  const CompensationRequest = require('../models/CompensationRequest.model');
  CompensationRequest.find = () => ({ sort: async () => [] });
  const { signPortalToken } = require('../middleware/portalAuth.middleware');
  const token = signPortalToken(ID_A);
  const own = `/api/compensation-requests/student/${ID_A}`;
  assert.equal((await call('GET', own, { token })).status, 200);
  assert.equal((await call('GET', own.replace(ID_A, ID_B), { token })).status, 403);
  assert.equal((await call('GET', `/api/portal/dashboard/${ID_B}`, { token })).status, 403);
  assert.equal((await call('PUT', `/api/portal/update-dob/${ID_B}`, { token, body: {} })).status, 403);
  assert.equal((await call('POST', '/api/compensation-requests', { token, body: { studentId: ID_B } })).status, 403);
});

test('batches: public sees seat counts, admin sees students', async () => {
  const Batch = require('../models/Batch.model');
  const FlexiBatch = require('../models/FlexiBatch.model');
  const Admin = require('../models/Admin.model');
  Batch.find = () => ({ populate: async () => [
    { _id: ID_A, type: 'offline', dayId: 'monfri', time: '4', capacity: 8, status: 'active', instructor: 'I',
      enrolledStudents: [{ childName: 'SECRET' }, { childName: 'SECRET' }] },
  ] });
  FlexiBatch.find = () => ({ populate: async () => [{ _id: ID_B, schedule: [], studentId: { childName: 'SECRET' } }] });
  Admin.findById = () => ({ select: async () => ({ isActive: true }) });

  const pub = await (await call('GET', '/api/batches')).text();
  assert.ok(!pub.includes('SECRET'));
  assert.equal(JSON.parse(pub).batches[0].enrolledStudents.length, 2);

  const token = jwt.sign({ id: ID_A }, process.env.JWT_SECRET);
  const adm = await (await call('GET', '/api/batches', { token })).json();
  assert.equal(adm.batches.length, 2);
  assert.equal(adm.batches[0].enrolledStudents[0].childName, 'SECRET');
});

test('workshop registration status holds no personal details', async () => {
  const SpecialCourse = require('../models/SpecialCourse.model');
  SpecialCourse.findOne = () => ({ select: async () => ({
    registrationId: 'X-00001', parentName: 'SECRET', childName: 'SECRET', email: 'SECRET', phone: 'SECRET',
    status: 'registered', payment_status: 'paid', createdAt: new Date(), selectedDate: new Date(),
  }) });
  const text = await (await call('GET', '/api/special-course/X-00001')).text();
  assert.ok(!text.includes('SECRET'));
  assert.equal(JSON.parse(text).data.payment_status, 'paid');
});

test('portal login returns a token for that student', async () => {
  const Student = require('../models/student.model');
  Student.findOne = async () => ({ _id: ID_A });
  const data = await (await call('POST', '/api/portal/login', { body: { enrollmentId: 'x', contact1: '1' } })).json();
  assert.equal(jwt.verify(data.token, process.env.JWT_SECRET).sid, ID_A);
});

test('repeated failed logins are blocked', async () => {
  const Student = require('../models/student.model');
  Student.findOne = async () => null;
  let status;
  for (let i = 0; i < 21; i++) {
    status = (await call('POST', '/api/portal/login', { body: { enrollmentId: 'x', contact1: '1' } })).status;
  }
  assert.equal(status, 429);
});
