const { connect, disconnect, makeUser } = require('./helpers');

beforeAll(connect);
afterAll(disconnect);

describe('admin & trust and safety', () => {
  let admin;
  let client;
  let tech;

  beforeAll(async () => {
    admin = await makeUser('admin');
    client = await makeUser('client');
    tech = await makeUser('technician');
  });

  test('non-admins are blocked', async () => {
    await client.api('get', '/api/admin/stats').expect(403);
  });

  test('stats include breakdowns and 7-day series', async () => {
    const res = await admin.api('get', '/api/admin/stats');
    expect(res.status).toBe(200);
    expect(res.body.users).toBe(3);
    expect(res.body.usersByRole).toMatchObject({ admin: 1, client: 1, technician: 1 });
    expect(res.body.signupsLast7Days).toHaveLength(7);
    expect(res.body.signupsLast7Days.at(-1).count).toBe(3);
    expect(res.body).toHaveProperty('openReports', 0);
  });

  test('user search and suspend / reactivate', async () => {
    const found = await admin.api('get', `/api/admin/users?q=${encodeURIComponent(tech.email)}`);
    expect(found.body).toHaveLength(1);
    await admin.api('patch', `/api/admin/users/${admin.id}/status`).send({ status: 'suspended' }).expect(400);
    await admin.api('patch', `/api/admin/users/${tech.id}/status`).send({ status: 'suspended' }).expect(200);
    await tech.api('get', '/api/users/me').expect(403);
    await admin.api('patch', `/api/admin/users/${tech.id}/status`).send({ status: 'active' }).expect(200);
    await tech.api('get', '/api/users/me').expect(200);
  });

  test('reports: create, dedupe, resolve with suspension', async () => {
    await client.api('post', '/api/reports').send({ targetType: 'user', targetId: client.id, reason: 'spam' }).expect(400);
    const r = await client.api('post', '/api/reports').send({ targetType: 'user', targetId: tech.id, reason: 'no_show', details: 'Never came' });
    expect(r.status).toBe(201);
    expect(r.body.targetLabel).toMatch(/technician/);
    await client.api('post', '/api/reports').send({ targetType: 'user', targetId: tech.id, reason: 'no_show' }).expect(409);

    const queue = await admin.api('get', '/api/admin/reports?status=open');
    expect(queue.body).toHaveLength(1);
    const resolved = await admin.api('post', `/api/admin/reports/${r.body._id}/resolve`).send({ status: 'resolved', note: 'Warned', suspendUser: true });
    expect(resolved.body.status).toBe('resolved');
    await tech.api('get', '/api/users/me').expect(403);
    await admin.api('post', `/api/admin/reports/${r.body._id}/resolve`).send({ status: 'dismissed' }).expect(400);
  });

  test('open disputes show on both people in the Users list', async () => {
    const shop = await makeUser('supplier');
    const fixer = await makeUser('technician');
    const drill = (await shop.api('post', '/api/tools').send({ name: 'Hammer Drill', rentPricePerDay: 500 })).body;
    // The technician reports the supplier's tool; the supplier reports the technician.
    await fixer.api('post', '/api/reports').send({ targetType: 'tool', targetId: drill._id, reason: 'poor_quality' }).expect(201);
    await shop.api('post', '/api/reports').send({ targetType: 'user', targetId: fixer.id, reason: 'payment' }).expect(201);

    const inDispute = (await admin.api('get', '/api/admin/users?dispute=1')).body;
    const byId = Object.fromEntries(inDispute.map((u) => [u.id || u._id, u]));
    expect(Object.keys(byId)).toEqual(expect.arrayContaining([shop.id, fixer.id]));
    expect(byId[shop.id].disputes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ side: 'against', reason: 'poor_quality', withName: fixer.user.name, withRole: 'technician', targetType: 'tool' }),
        expect.objectContaining({ side: 'raised', reason: 'payment', withName: fixer.user.name })
      ])
    );
    expect(byId[fixer.id].disputes).toHaveLength(2);

    // Everyone else has none, and a resolved report stops counting.
    const all = (await admin.api('get', '/api/admin/users')).body;
    expect(all.find((u) => (u.id || u._id) === admin.id).disputes).toEqual([]);
    const open = (await admin.api('get', '/api/admin/reports?status=open')).body;
    for (const r of open) await admin.api('post', `/api/admin/reports/${r._id}/resolve`).send({ status: 'dismissed' }).expect(200);
    expect((await admin.api('get', '/api/admin/users?dispute=1')).body).toHaveLength(0);
  });

  test('KYC review flow', async () => {
    const supplier = await makeUser('supplier');
    // Images are mandatory.
    await supplier.api('post', '/api/kyc').field('fullName', 'Supplier Person').field('idType', 'cnic').field('idNumber', '35202-1').expect(400);
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const sub = await supplier
      .api('post', '/api/kyc')
      .field('fullName', 'Supplier Person')
      .field('idType', 'cnic')
      .field('idNumber', '35202-1234567-1')
      .attach('idFront', png, 'front.png')
      .attach('selfie', png, 'selfie.png');
    expect(sub.status).toBe(201);
    const pending = await admin.api('get', '/api/admin/kyc?status=pending');
    expect(pending.body).toHaveLength(1);
    await admin.api('post', `/api/admin/kyc/${sub.body._id}/verify`).send({ decision: 'approved' }).expect(200);
    const me = await supplier.api('get', '/api/users/me');
    expect(me.body.kycStatus).toBe('approved');
    // Approved KYC is locked.
    await supplier
      .api('post', '/api/kyc')
      .field('fullName', 'Other')
      .field('idType', 'cnic')
      .field('idNumber', '1111-1')
      .attach('idFront', png, 'f.png')
      .attach('selfie', png, 's.png')
      .expect(400);
  });

  test('identity photos open only with a signed link that expires', async () => {
    const fs = require('fs');
    const path = require('path');
    const { app, request } = require('./helpers');
    const Kyc = require('../src/models/Kyc');
    const { uploadDir, kycDir } = require('../src/middleware/upload');
    const { linkTo, moveOldImages, LINK_MINUTES } = require('../src/services/kycImages');
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const person = await makeUser('technician');
    const submit = (front) =>
      person
        .api('post', '/api/kyc')
        .field('fullName', 'Some Person')
        .field('idType', 'cnic')
        .field('idNumber', '35202-7654321-1')
        .attach('idFront', front, 'front.png')
        .attach('selfie', png, 'selfie.png');
    const sent = await submit(png).expect(201);
    const { idFrontImage: name } = await Kyc.findOne({ user: person.id });
    const open = (link) => request(app).get(`/uploads/${link}`);

    // The owner and admins get links that work.
    const mine = (await person.api('get', '/api/kyc/me')).body.idFrontImage;
    const listed = (await admin.api('get', '/api/admin/kyc?status=pending')).body.find((k) => k._id === sent.body._id).idFrontImage;
    for (const link of [sent.body.idFrontImage, mine, listed]) {
      const res = await open(link);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/image\/png/);
      expect(res.headers['cache-control']).toBe('private, no-store');
    }

    // Nothing else does: the plain name, the folder, no signature, another
    // file's signature, a changed expiry time, or a link that ran out.
    const query = mine.split('?')[1];
    for (const link of [name, `.kyc/${name}`, `%2ekyc/${name}`, `%2Ekyc%2F${name}`, `private/..%2F.kyc%2F${name}`]) {
      expect([400, 403, 404]).toContain((await open(link)).status);
    }
    await open(`private/${name}`).expect(403);
    await open(`private/other.png?${query}`).expect(403);
    await open(mine.replace(/expires=\d+/, `expires=${Date.now() + 1e9}`)).expect(403);
    await open(linkTo(name, Date.now() - (LINK_MINUTES + 1) * 60000)).expect(403);

    // Sending a new photo removes the old one.
    await submit(Buffer.concat([png, png])).expect(201);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(path.join(kycDir, name))).toBe(false);

    // Photos stored by an earlier version are moved out of the public folder.
    const { selfieImage } = await Kyc.findOne({ user: person.id });
    fs.renameSync(path.join(kycDir, selfieImage), path.join(uploadDir, selfieImage));
    await open(selfieImage).expect(200);
    expect(await moveOldImages()).toBe(1);
    await open(selfieImage).expect(404);
    await open(linkTo(selfieImage)).expect(200);
  });

  test('deleting a user cleans up after them, but not while work is in flight', async () => {
    const Job = require('../src/models/Job');
    const Tool = require('../src/models/Tool');
    const owner = await makeUser('client');
    const worker = await makeUser('technician');
    const shop = await makeUser('supplier');
    const tool = (await shop.api('post', '/api/tools').send({ name: 'Drill', rentPricePerDay: 500 })).body;

    const post = (title) => owner.api('post', '/api/jobs').send({ title, description: 'A long enough description here.' });
    const open = (await post('Open job')).body;
    const busy = (await post('Busy job')).body;
    await worker.api('post', `/api/jobs/${open._id}/bids`).send({ amount: 900 }).expect(201);
    const quote = await worker.api('post', `/api/jobs/${busy._id}/bids`).send({ amount: 1000 });
    await owner.api('post', `/api/jobs/${busy._id}/accept/${quote.body.bids[0]._id}`).expect(200);

    // A hired job blocks deleting either side.
    await admin.api('delete', `/api/admin/users/${owner.id}`).expect(400);
    await admin.api('delete', `/api/admin/users/${worker.id}`).expect(400);
    await admin.api('post', `/api/admin/jobs/${busy._id}/resolve`).send({ action: 'release' }).expect(200);

    await admin.api('delete', `/api/admin/users/${worker.id}`).expect(200);
    expect((await Job.findById(open._id)).bids).toHaveLength(0); // their quote is gone

    await admin.api('delete', `/api/admin/users/${owner.id}`).expect(200);
    expect((await Job.findById(open._id)).status).toBe('cancelled');
    await owner.api('get', '/api/users/me').expect(401);

    await admin.api('delete', `/api/admin/users/${shop.id}`).expect(200);
    expect(await Tool.findById(tool._id)).toBeNull();
    await admin.api('delete', `/api/admin/users/${admin.id}`).expect(400);
  });

  test('non-image uploads are refused', async () => {
    const supplier = await makeUser('supplier');
    const res = await supplier
      .api('post', '/api/kyc')
      .field('fullName', 'Supplier Person')
      .field('idType', 'cnic')
      .field('idNumber', '35202-1234567-1')
      .attach('idFront', Buffer.from('#!/bin/sh'), { filename: 'evil.sh', contentType: 'text/x-sh' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/image/);
  });
});
