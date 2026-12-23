// Money for a job, rental or purchase moves once, even when two people press
// the button at the same moment (or one person presses it twice).
const { connect, disconnect, makeUser, fund } = require('./helpers');
const Job = require('../src/models/Job');
const Rental = require('../src/models/Rental');
const Tool = require('../src/models/Tool');
const Transaction = require('../src/models/Transaction');
const User = require('../src/models/User');

beforeAll(connect);
afterAll(disconnect);

const PRICE = 1000;
const TIMES = 5;
const balance = async (user) => (await User.findById(user.id)).walletBalance;
const statuses = (results) => results.map((r) => r.status).sort();
// One request succeeds; the others are refused, never a server error.
const expectOneWinner = (results) => {
  const [first, ...rest] = statuses(results);
  expect(first).toBe(200);
  rest.forEach((s) => expect([400, 403, 409]).toContain(s));
};
const repeat = (send) => Promise.all(Array.from({ length: TIMES }, send));

describe('settling at the same moment', () => {
  let client;
  let technician;
  let supplier;
  let admin;
  let tool;

  beforeEach(async () => {
    client = await makeUser('client');
    technician = await makeUser('technician');
    supplier = await makeUser('supplier', { profile: { address: 'Shop 1, Hall Road, Lahore' } });
    admin = await makeUser('admin');
    await fund(client, 20000);
    tool = (
      await supplier.api('post', '/api/tools').send({ name: 'Drill', rentPricePerDay: 1000, deposit: 3000, stock: 5, purchasePrice: 5000 })
    ).body;
  });

  async function quotedJob() {
    const job = (await client.api('post', '/api/jobs').send({ title: 'Leaking tap', description: 'The kitchen tap leaks all day.' })).body;
    const quoted = (await technician.api('post', `/api/jobs/${job._id}/bids`).send({ amount: PRICE })).body;
    return { id: job._id, bid: quoted.bids[0]._id };
  }

  const accept = ({ id, bid }) => client.api('post', `/api/jobs/${id}/accept/${bid}`).send({ paymentMethod: 'wallet' });

  async function hiredJob() {
    const job = await quotedJob();
    expect((await accept(job)).status).toBe(200);
    return job.id;
  }

  test('a job confirmed several times pays the technician once', async () => {
    const id = await hiredJob();
    expectOneWinner(await repeat(() => client.api('post', `/api/jobs/${id}/complete`)));
    expect(await balance(technician)).toBe(900);
    expect(await Transaction.countDocuments({ job: id, type: 'job_earning' })).toBe(1);
    expect(await Transaction.countDocuments({ job: id, type: 'platform_fee' })).toBe(1);
    expect((await User.findById(technician.id)).jobsCompleted).toBe(1);
    expect((await Job.findById(id)).payment.status).toBe('released');
  });

  test('confirming while an admin refunds: the money goes one way only', async () => {
    const id = await hiredJob();
    const results = await Promise.all([
      client.api('post', `/api/jobs/${id}/complete`),
      admin.api('post', `/api/admin/jobs/${id}/resolve`).send({ action: 'refund' })
    ]);
    expectOneWinner(results);
    const job = await Job.findById(id);
    const paid = job.status === 'completed';
    expect(job.payment.status).toBe(paid ? 'released' : 'refunded');
    expect(await balance(technician)).toBe(paid ? 900 : 0);
    expect(await balance(client)).toBe(paid ? 19000 : 20000);
  });

  test('cancelling or withdrawing several times refunds the client once', async () => {
    const cancelled = await hiredJob();
    expectOneWinner(await repeat(() => client.api('post', `/api/jobs/${cancelled}/cancel`).send({})));
    expect(await balance(client)).toBe(20000);

    const withdrawn = await hiredJob();
    expectOneWinner(await repeat(() => technician.api('post', `/api/jobs/${withdrawn}/withdraw`).send({})));
    expect(await balance(client)).toBe(20000);
    expect((await Job.findById(withdrawn)).status).toBe('pending');
  });

  test('accepting a quote several times takes the money once', async () => {
    const job = await quotedJob();
    expectOneWinner(await repeat(() => accept(job)));
    expect(await balance(client)).toBe(19000);
    expect((await User.findById(technician.id)).jobsAssigned).toBe(1);
  });

  test('a rental returned several times is settled once and restocked once', async () => {
    const rental = (await client.api('post', `/api/tools/${tool._id}/rent`).send({ days: 2, paymentMethod: 'wallet' })).body;
    expectOneWinner(await repeat(() => supplier.api('post', `/api/rentals/${rental._id}/approve`)));
    expect((await Tool.findById(tool._id)).stock).toBe(4);
    // Kept for the full two days.
    const start = new Date(Date.now() - 2 * 24 * 3600 * 1000 + 60000);
    await Rental.updateOne({ _id: rental._id }, { $set: { startDate: start, endDate: new Date(Date.now() + 60000) } });
    expectOneWinner(await repeat(() => supplier.api('post', `/api/rentals/${rental._id}/return`)));
    expect(await balance(supplier)).toBe(1800);
    expect(await balance(client)).toBe(18000);
    expect((await Tool.findById(tool._id)).stock).toBe(5);
  });

  test('a purchase confirmed by both sides pays the supplier once', async () => {
    const sale = (await client.api('post', `/api/tools/${tool._id}/purchase`).send({ paymentMethod: 'wallet' })).body;
    await supplier.api('post', `/api/rentals/${sale._id}/approve`).expect(200);
    expectOneWinner(
      await Promise.all([client.api('post', `/api/rentals/${sale._id}/complete`), supplier.api('post', `/api/rentals/${sale._id}/complete`)])
    );
    expect(await balance(supplier)).toBe(4500);
  });

  test('cancelling while the supplier declines or approves refunds at most once', async () => {
    const ask = async () => (await client.api('post', `/api/tools/${tool._id}/rent`).send({ days: 2, paymentMethod: 'wallet' })).body._id;

    const declined = await ask();
    expectOneWinner(
      await Promise.all([client.api('post', `/api/rentals/${declined}/cancel`), supplier.api('post', `/api/rentals/${declined}/reject`).send({})])
    );
    expect(await balance(client)).toBe(20000);

    const approved = await ask();
    expectOneWinner(
      await Promise.all([client.api('post', `/api/rentals/${approved}/cancel`), supplier.api('post', `/api/rentals/${approved}/approve`)])
    );
    const rental = await Rental.findById(approved);
    const active = rental.status === 'active';
    expect(rental.payment.status).toBe(active ? 'held' : 'refunded');
    expect(await balance(client)).toBe(active ? 15000 : 20000);
    expect((await Tool.findById(tool._id)).stock).toBe(active ? 4 : 5);
  });
});
