const { connect, disconnect, makeUser, fund } = require('./helpers');
const User = require('../src/models/User');
const Job = require('../src/models/Job');

beforeAll(connect);
afterAll(disconnect);

async function postJob(client, overrides = {}) {
  const res = await client.api('post', '/api/jobs').send({
    title: 'Fix leaking kitchen sink',
    description: 'Water is leaking from the pipe under the sink.',
    category: 'plumbing',
    budget: 3000,
    city: 'Lahore',
    urgency: 'high',
    ...overrides
  });
  if (res.status !== 201) throw new Error(`post job failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

// Posts a job, has `tech` quote on it and the client hire them.
async function hired(client, tech, { amount = 2000, paymentMethod = 'cash', ...job } = {}) {
  const posted = await postJob(client, job);
  const quoted = await tech.api('post', `/api/jobs/${posted._id}/bids`).send({ amount });
  const res = await client.api('post', `/api/jobs/${posted._id}/accept/${quoted.body.bids[0]._id}`).send({ paymentMethod });
  if (res.status !== 200) throw new Error(`hire failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const stats = async (user) => User.findById(user.id).select('jobsAssigned jobsCompleted walletBalance ratingCount responseSamples');

describe('job lifecycle', () => {
  let client;
  let plumber;
  let painter;
  let outsider;
  let admin;

  beforeAll(async () => {
    client = await makeUser('client', { register: { city: 'Lahore' } });
    plumber = await makeUser('technician', {
      profile: { skills: ['plumbing'], city: 'Lahore', rating: 4.8, ratingCount: 10, jobsCompleted: 10, jobsAssigned: 10, kycStatus: 'approved' }
    });
    painter = await makeUser('technician', { profile: { skills: ['painting'], city: 'Karachi' } });
    outsider = await makeUser('client');
    admin = await makeUser('admin');
  });

  test('validation: title and description are required; only clients post', async () => {
    const res = await client.api('post', '/api/jobs').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Title/);
    await plumber.api('post', '/api/jobs').send({ title: 'Something', description: 'A long enough description' }).expect(403);
  });

  test('full flow: post → quotes → AI ranking → hire → progress → confirm → review', async () => {
    const job = await postJob(client);
    expect(job).toMatchObject({ status: 'pending', bidCount: 0 });
    expect(job.history[0].event).toBe('posted');

    const open = await plumber.api('get', '/api/jobs');
    expect(open.body.map((j) => j._id)).toContain(job._id);

    await plumber.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 2800, etaDays: 1, message: 'Today' }).expect(201);
    await painter.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 3500, etaDays: 2 }).expect(201);
    await plumber.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 2000 }).expect(409);
    await painter.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 0 }).expect(400);
    expect((await stats(plumber)).responseSamples).toBe(1); // quoting records responsiveness

    // A technician sees how many quotes there are, but only their own price.
    const market = await painter.api('get', `/api/jobs/${job._id}`);
    expect(market.body.bidCount).toBe(2);
    expect(market.body.bids).toHaveLength(1);
    expect(market.body.bids[0].amount).toBe(3500);
    // …and the activity log does not give away what the others quoted.
    expect(market.body.history.filter((h) => h.event === 'bid')).toHaveLength(1);
    expect(JSON.stringify(market.body.history)).not.toContain('2800');
    const owner = await client.api('get', `/api/jobs/${job._id}`);
    expect(owner.body.history.filter((h) => h.event === 'bid')).toHaveLength(2);

    const ranked = await client.api('get', `/api/jobs/${job._id}/ranked-bids`);
    expect(ranked.body).toHaveLength(2);
    expect(ranked.body[0].technicianId).toBe(plumber.id);
    expect(ranked.body[0].matchPercent).toBeGreaterThan(ranked.body[1].matchPercent);
    expect(ranked.body[0].reasons).toEqual(expect.arrayContaining(['Specialises in plumbing', 'Lowest bid']));
    expect(ranked.body[1].notes.join(' ')).toMatch(/over your budget/);
    await outsider.api('get', `/api/jobs/${job._id}/ranked-bids`).expect(403);

    const bidId = ranked.body[0].bidId;
    const accepted = await client.api('post', `/api/jobs/${job._id}/accept/${bidId}`).send({ paymentMethod: 'cash' });
    expect(accepted.body).toMatchObject({ status: 'in_progress', stage: 'hired', agreedPrice: 2800 });
    expect(accepted.body.payment).toMatchObject({ method: 'cash', status: 'cash_due', amount: 2800 });
    expect(accepted.body.bids.find((b) => b.technician._id === painter.id).status).toBe('rejected');
    await client.api('post', `/api/jobs/${job._id}/accept/${bidId}`).expect(400); // can't hire twice

    // Contact details are shared only between the hired parties.
    expect((await plumber.api('get', `/api/jobs/${job._id}`)).body.client.email).toBeTruthy();
    const asLoser = await painter.api('get', `/api/jobs/${job._id}`);
    expect(asLoser.body.client.email).toBeUndefined();
    expect(asLoser.body.payment).toBeUndefined();

    // Progress moves forward only, and only the hired technician reports it.
    await painter.api('patch', `/api/jobs/${job._id}/stage`).send({ stage: 'working' }).expect(403);
    await plumber.api('post', `/api/jobs/${job._id}/complete`).expect(400); // not finished yet
    expect((await plumber.api('patch', `/api/jobs/${job._id}/stage`).send({ stage: 'on_the_way' })).body.stage).toBe('on_the_way');
    expect((await plumber.api('patch', `/api/jobs/${job._id}/stage`).send({ stage: 'working' })).body.stage).toBe('working');
    await plumber.api('patch', `/api/jobs/${job._id}/stage`).send({ stage: 'on_the_way' }).expect(400);

    const done = await plumber.api('post', `/api/jobs/${job._id}/done`).send({ note: 'Replaced the trap and tested for leaks.' });
    expect(done.body).toMatchObject({ status: 'in_progress', stage: 'done', completionNote: 'Replaced the trap and tested for leaks.' });
    expect(new Date(done.body.autoCompleteAt).getTime()).toBeGreaterThan(Date.now());
    // The technician can't close the job while the client still has time to confirm.
    await plumber.api('post', `/api/jobs/${job._id}/complete`).expect(400);
    await outsider.api('post', `/api/jobs/${job._id}/complete`).expect(403);

    const confirmed = await client.api('post', `/api/jobs/${job._id}/complete`);
    expect(confirmed.body.status).toBe('completed');
    expect(confirmed.body.payment.status).toBe('cash_paid');
    await client.api('post', `/api/jobs/${job._id}/complete`).expect(400); // no double counting
    expect(await stats(plumber)).toMatchObject({ jobsCompleted: 11, jobsAssigned: 11 });

    await client.api('post', `/api/jobs/${job._id}/rate`).send({ rating: 6 }).expect(400);
    await client.api('post', `/api/jobs/${job._id}/rate`).send({ rating: 5, review: 'Great work' }).expect(200);
    await client.api('post', `/api/jobs/${job._id}/rate`).send({ rating: 4 }).expect(409);
    expect((await stats(plumber)).ratingCount).toBe(11);

    const detail = await client.api('get', `/api/jobs/${job._id}`);
    expect(detail.body.history.map((h) => h.event)).toEqual(
      expect.arrayContaining(['posted', 'bid', 'hired', 'on_the_way', 'working', 'done', 'completed', 'rated'])
    );
    const reviews = await outsider.api('get', `/api/reviews/technician/${plumber.id}`);
    expect(reviews.body[0]).toMatchObject({ rating: 5, review: 'Great work' });
    const summary = await outsider.api('get', `/api/reviews/technician/${plumber.id}/summary`);
    expect(summary.body).toMatchObject({ count: 1, average: 5 });
  });

  test('wallet escrow: held on hire, released minus the fee on confirmation', async () => {
    const job = await postJob(client, { title: 'Unblock bathroom drain' });
    const quote = await plumber.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 3000 });
    const bidId = quote.body.bids[0]._id;

    // Not enough money: nothing is hired and nothing is taken.
    const short = await client.api('post', `/api/jobs/${job._id}/accept/${bidId}`).send({ paymentMethod: 'wallet' });
    expect(short.status).toBe(402);
    expect(short.body).toMatchObject({ code: 'insufficient_funds', details: { needed: 3000, balance: 0 } });
    expect((await Job.findById(job._id)).status).toBe('pending');

    await fund(client, 5000);
    const hiredJob = await client.api('post', `/api/jobs/${job._id}/accept/${bidId}`).send({ paymentMethod: 'wallet' });
    expect(hiredJob.body.payment).toMatchObject({ method: 'wallet', status: 'held', amount: 3000, fee: 300, net: 2700 });
    expect((await stats(client)).walletBalance).toBe(2000);
    expect((await client.api('get', '/api/wallet')).body).toMatchObject({ balance: 2000, held: 3000 });
    expect((await plumber.api('get', '/api/wallet')).body).toMatchObject({ balance: 0, incoming: 2700 });

    await plumber.api('post', `/api/jobs/${job._id}/done`).send({}).expect(200);
    const before = (await stats(plumber)).walletBalance;
    const confirmed = await client.api('post', `/api/jobs/${job._id}/complete`);
    expect(confirmed.body.payment.status).toBe('released');
    expect((await stats(plumber)).walletBalance).toBe(before + 2700);

    const wallet = await plumber.api('get', '/api/wallet');
    expect(wallet.body.recent[0]).toMatchObject({ type: 'job_earning', amount: 2700 });
    // Ledger rows carry the job's number (shown as SF-1001 onwards).
    expect(wallet.body.recent[0].job.number).toBeGreaterThanOrEqual(1001);
    const fees = await admin.api('get', '/api/admin/transactions?type=platform_fee');
    expect(fees.body[0]).toMatchObject({ amount: 300, user: null });
    expect(fees.body[0].job.number).toBe(wallet.body.recent[0].job.number);
    expect((await admin.api('get', '/api/admin/stats')).body.platformRevenue).toBe(300);
  });

  test('a technician may close a finished job once the client has had time to confirm', async () => {
    const job = await hired(client, plumber, { title: 'Fix running toilet' });
    await plumber.api('post', `/api/jobs/${job._id}/done`).send({}).expect(200);
    await plumber.api('post', `/api/jobs/${job._id}/complete`).expect(400);
    await Job.updateOne({ _id: job._id }, { $set: { doneAt: new Date(Date.now() - 73 * 3600 * 1000) } });
    const closed = await plumber.api('post', `/api/jobs/${job._id}/complete`);
    expect(closed.body.status).toBe('completed');
  });

  test('cancelling: free before work starts (refunded, no penalty), blocked after', async () => {
    await fund(client, 4000);
    const balance = (await stats(client)).walletBalance;
    const assigned = (await stats(plumber)).jobsAssigned;

    const job = await hired(client, plumber, { title: 'Install water filter', amount: 2500, paymentMethod: 'wallet' });
    expect((await stats(client)).walletBalance).toBe(balance - 2500);
    expect((await stats(plumber)).jobsAssigned).toBe(assigned + 1);

    await plumber.api('post', `/api/jobs/${job._id}/cancel`).send({ reason: 'x' }).expect(403);
    const cancelled = await client.api('post', `/api/jobs/${job._id}/cancel`).send({ reason: 'Found the leak myself' });
    expect(cancelled.body).toMatchObject({ status: 'cancelled', cancelReason: 'Found the leak myself' });
    expect(cancelled.body.payment.status).toBe('refunded');
    expect((await stats(client)).walletBalance).toBe(balance);
    expect((await stats(plumber)).jobsAssigned).toBe(assigned); // not the technician's fault
    await client.api('post', `/api/jobs/${job._id}/cancel`).expect(400);

    // Once work has started the client can't just walk away…
    const started = await hired(client, plumber, { title: 'Replace mixer tap', paymentMethod: 'wallet' });
    await plumber.api('patch', `/api/jobs/${started._id}/stage`).send({ stage: 'working' }).expect(200);
    const blocked = await client.api('post', `/api/jobs/${started._id}/cancel`).send({ reason: 'Changed my mind' });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toMatch(/report a problem/i);
    // …but support can settle the dispute either way.
    const refunded = await admin.api('post', `/api/admin/jobs/${started._id}/resolve`).send({ action: 'refund', note: 'Technician left the job unfinished', technicianAtFault: true });
    expect(refunded.body.status).toBe('cancelled');
    expect((await stats(client)).walletBalance).toBe(balance);
    expect((await stats(plumber)).jobsAssigned).toBe(assigned + 1); // stays on their record

    const disputed = await hired(client, plumber, { title: 'Fix shower pressure' });
    const released = await admin.api('post', `/api/admin/jobs/${disputed._id}/resolve`).send({ action: 'release' });
    expect(released.body.status).toBe('completed');
  });

  test('a hired technician can withdraw before starting: refund, and the job reopens', async () => {
    await fund(client, 3000);
    const balance = (await stats(client)).walletBalance;
    const job = await postJob(client, { title: 'Repair garden tap' });
    const a = await plumber.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 1500 });
    await painter.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 1800 }).expect(201);
    await client.api('post', `/api/jobs/${job._id}/accept/${a.body.bids[0]._id}`).send({ paymentMethod: 'wallet' }).expect(200);

    await painter.api('post', `/api/jobs/${job._id}/withdraw`).expect(403);
    await plumber.api('post', `/api/jobs/${job._id}/withdraw`).send({ reason: 'Van broke down' }).expect(200);
    expect((await stats(client)).walletBalance).toBe(balance);

    const reopened = await client.api('get', `/api/jobs/${job._id}`);
    expect(reopened.body).toMatchObject({ status: 'pending', assignedTechnician: null, agreedPrice: null });
    const byTech = Object.fromEntries(reopened.body.bids.map((b) => [b.technician._id, b.status]));
    expect(byTech[plumber.id]).toBe('withdrawn');
    expect(byTech[painter.id]).toBe('pending'); // the other quote is live again
    await plumber.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 1400 }).expect(409);

    // After work has started there is no backing out.
    const started = await hired(client, plumber, { title: 'Fix kitchen drain' });
    await plumber.api('patch', `/api/jobs/${started._id}/stage`).send({ stage: 'working' }).expect(200);
    await plumber.api('post', `/api/jobs/${started._id}/withdraw`).expect(400);
  });

  test('direct service request is private until opened to everyone', async () => {
    const job = await postJob(client, { title: 'Replace bathroom tap', requestedTechnician: plumber.id });
    expect(job.requestedTechnician._id).toBe(plumber.id);

    expect((await painter.api('get', '/api/jobs')).body.map((j) => j._id)).not.toContain(job._id);
    await painter.api('get', `/api/jobs/${job._id}`).expect(403);
    await painter.api('post', `/api/jobs/${job._id}/bids`).send({ amount: 100 }).expect(403);
    expect((await plumber.api('get', '/api/jobs?view=requests')).body.map((j) => j._id)).toContain(job._id);

    await painter.api('post', `/api/jobs/${job._id}/decline`).expect(403);
    const declined = await plumber.api('post', `/api/jobs/${job._id}/decline`).send({ reason: 'Fully booked' });
    expect(declined.body.requestDeclined).toBe(true);

    await outsider.api('post', `/api/jobs/${job._id}/open`).expect(403);
    const opened = await client.api('post', `/api/jobs/${job._id}/open`);
    expect(opened.body.requestedTechnician).toBeNull();
    expect((await painter.api('get', '/api/jobs')).body.map((j) => j._id)).toContain(job._id);
  });

  test('client can cancel a pending job with a reason', async () => {
    const job = await postJob(client, { title: 'Paint the fence' });
    const res = await client.api('post', `/api/jobs/${job._id}/cancel`).send({ reason: 'Changed my mind' });
    expect(res.body).toMatchObject({ status: 'cancelled', cancelReason: 'Changed my mind' });
    await client.api('post', `/api/jobs/${job._id}/cancel`).expect(400);
  });

  test('search and filters on the open marketplace', async () => {
    await postJob(client, { title: 'Ceiling fan wobbling', category: 'electrical', description: 'The fan wobbles at high speed.' });
    expect((await painter.api('get', '/api/jobs?q=wobbl')).body).toHaveLength(1);
    expect((await painter.api('get', '/api/jobs?category=electrical')).body.every((j) => j.category === 'electrical')).toBe(true);
    expect((await plumber.api('get', '/api/jobs?matching=1')).body.every((j) => j.category === 'plumbing')).toBe(true);
  });

  test('clients only list their own jobs and malformed ids are 404s', async () => {
    expect((await outsider.api('get', '/api/jobs')).body).toHaveLength(0);
    await client.api('get', '/api/jobs/not-an-id').expect(404);
  });

  test('dashboard summaries reflect the work above', async () => {
    const mine = await client.api('get', '/api/users/me/summary');
    expect(mine.body.jobs.completed).toBeGreaterThanOrEqual(3);
    expect(mine.body).toHaveProperty('walletBalance');
    const tech = await plumber.api('get', '/api/users/me/summary');
    expect(tech.body.completedJobs).toBeGreaterThanOrEqual(3);
    expect(tech.body.earnings).toBeGreaterThan(0);
  });
});

describe('job numbers', () => {
  test('every job gets the next number, found by "SF-1024", "#1024" or "1024"', async () => {
    const { makeUser: mk } = require('./helpers');
    const client = await mk('client');
    const tech = await mk('technician', { profile: { skills: ['plumbing'] } });
    const admin = await mk('admin');
    const post = (title) => client.api('post', '/api/jobs').send({ title, description: 'Something needs fixing at home, please help.', category: 'plumbing' }).expect(201);
    const a = (await post('First numbered job')).body;
    const b = (await post('Second numbered job')).body;
    expect(a.number).toBeGreaterThan(1000);
    expect(b.number).toBe(a.number + 1);

    for (const q of [`SF-${b.number}`, `sf${b.number}`, `#${b.number}`, String(b.number)]) {
      const mine = await client.api('get', `/api/jobs?q=${encodeURIComponent(q)}`).expect(200);
      expect(mine.body.map((j) => j._id)).toEqual([b._id]);
    }
    const market = await tech.api('get', `/api/jobs?q=SF-${a.number}`).expect(200);
    expect(market.body.map((j) => j._id)).toContain(a._id);
    const adminList = await admin.api('get', `/api/admin/jobs?q=SF-${a.number}`).expect(200);
    expect(adminList.body.map((j) => j._id)).toEqual([a._id]);
  });

  test('older jobs without a number get one, oldest first', async () => {
    const Job = require('../src/models/Job');
    const old = await Job.collection.insertOne({ title: 'Legacy job', description: 'From before numbers existed.', category: 'general', status: 'pending', client: new (require('mongoose').Types.ObjectId)(), createdAt: new Date('2020-01-01'), bids: [], history: [] });
    expect(await Job.numberMissing()).toBeGreaterThanOrEqual(1);
    expect((await Job.findById(old.insertedId)).number).toBeGreaterThan(1000);
    expect(Job.parseNumber('SF-1024')).toBe(1024);
    expect(Job.parseNumber('kitchen tap')).toBeNull();
  });
});

describe('job addresses by number', () => {
  test('a job can be opened and acted on by its number', async () => {
    const { makeUser: mk } = require('./helpers');
    const client = await mk('client');
    const tech = await mk('technician', { profile: { skills: ['plumbing'] } });
    const job = (await client.api('post', '/api/jobs').send({ title: 'Numbered address job', description: 'The kitchen tap needs a new washer.', category: 'plumbing' }).expect(201)).body;
    const byNumber = await client.api('get', `/api/jobs/SF-${job.number}`).expect(200);
    expect(byNumber.body._id).toBe(job._id);
    await client.api('get', `/api/jobs/${job.number}`).expect(200);
    await tech.api('post', `/api/jobs/SF-${job.number}/bids`).send({ amount: 900 }).expect(201);
    await client.api('get', `/api/jobs/SF-${job.number}/ranked-bids`).expect(200);
    await client.api('get', '/api/jobs/SF-999999').expect(404);
    await client.api('get', '/api/jobs/not-a-job').expect(404);
  });
});

describe('the same job posted again and again', () => {
  const config = require('../src/config');
  const saved = { ...config.jobLimits };
  beforeAll(() => Object.assign(config.jobLimits, { maxOpen: 5, burstMax: 3, burstMinutes: 10, duplicateSimilarity: 0.8 }));
  afterAll(() => Object.assign(config.jobLimits, saved));

  // Moves a client's jobs an hour into the past (Mongoose keeps createdAt
  // read-only, so this goes straight to the collection).
  const olderPosts = (client) =>
    Job.collection.updateMany({ client: new Job.base.Types.ObjectId(client.id) }, { $set: { createdAt: new Date(Date.now() - 3600 * 1000) } });

  const sink = { title: 'Kitchen tap leaking', description: 'Water is leaking from the kitchen tap all night.', category: 'plumbing' };

  test('a job that is still open cannot be posted again, even reworded', async () => {
    const client = await makeUser('client');
    const first = (await client.api('post', '/api/jobs').send(sink).expect(201)).body;

    const again = await client.api('post', '/api/jobs').send(sink);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'duplicate_job', details: { number: first.number } });
    expect(again.body.error).toMatch(`SF-${first.number}`);

    const reworded = await client.api('post', '/api/jobs').send({ ...sink, title: 'kitchen tap leaks!!', description: 'water leaking from the kitchen tap, all night' });
    expect(reworded.status).toBe(409);

    // A different problem is fine, and so is the same one once the old job is closed.
    await client.api('post', '/api/jobs').send({ title: 'Ceiling fan not working', description: 'The bedroom fan makes noise and runs slowly.', category: 'electrical' }).expect(201);
    await client.api('post', `/api/jobs/${first._id}/cancel`).send({ reason: 'Posted by mistake' }).expect(200);
    await olderPosts(client);
    await client.api('post', '/api/jobs').send(sink).expect(201);
  });

  test('at most five open jobs, and three new ones in ten minutes', async () => {
    const client = await makeUser('client');
    const job = (n) => ({ title: `Job number ${n}`, description: ['paint the gate', 'fix the fan', 'clean the tank', 'tile the floor', 'repair the door', 'fit a lock'][n], category: 'general' });
    for (let n = 0; n < 3; n += 1) await client.api('post', '/api/jobs').send(job(n)).expect(201);
    const fast = await client.api('post', '/api/jobs').send(job(3));
    expect(fast.status).toBe(429);
    expect(fast.body.code).toBe('posting_too_fast');

    // Ten minutes later two more go through, then the open-job limit stops the sixth.
    await olderPosts(client);
    await client.api('post', '/api/jobs').send(job(3)).expect(201);
    await client.api('post', '/api/jobs').send(job(4)).expect(201);
    await olderPosts(client);
    const sixth = await client.api('post', '/api/jobs').send(job(5));
    expect(sixth.status).toBe(409);
    expect(sixth.body.code).toBe('too_many_open_jobs');
  });
});
