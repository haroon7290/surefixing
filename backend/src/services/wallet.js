// Sandbox wallet and escrow. Balances are demo credit — no real money moves —
// but the bookkeeping is real: every change is one atomic balance update plus
// a Transaction row, and money held for a job or rental is tracked on that
// document's `payment` until it is released or refunded.
//
// Paying out happens in two steps so it can't happen twice. releaseJob,
// refundJob, refundRental and settleRental only update `payment` and return
// the wallet credits that are due; settle() then saves the job or rental if
// nobody else changed it first, and moves the money after that.
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const config = require('../config');
const realtime = require('../utils/realtime');
const { HttpError, conflict } = require('../utils/http');

const round = (n) => Math.round(Number(n) || 0);

function feeFor(amount) {
  return round((amount * config.platformFeePercent) / 100);
}

function insufficient(needed, balance) {
  const err = new HttpError(402, 'Your wallet balance is too low. Add funds or choose cash.');
  err.code = 'insufficient_funds';
  err.details = { needed, balance };
  return err;
}

async function record(userId, type, amount, balanceAfter, ref = {}) {
  const tx = await Transaction.create({
    user: userId || null,
    type,
    amount,
    balanceAfter,
    job: ref.job || null,
    rental: ref.rental || null,
    note: ref.note || ''
  });
  if (userId) realtime.emit(userId, 'wallet:update', { balance: balanceAfter, type, amount });
  return tx;
}

// Adds money to a wallet.
async function credit(userId, amount, type, ref) {
  const value = round(amount);
  if (value <= 0) return null;
  const user = await User.findByIdAndUpdate(userId, { $inc: { walletBalance: value } }, { new: true });
  if (!user) return null;
  return record(userId, type, value, user.walletBalance, ref);
}

// Takes money from a wallet, never below zero: the balance check and the
// update are one database operation, so two debits can't both succeed.
async function debit(userId, amount, type, ref) {
  const value = round(amount);
  if (value <= 0) return null;
  const user = await User.findOneAndUpdate(
    { _id: userId, walletBalance: { $gte: value } },
    { $inc: { walletBalance: -value } },
    { new: true }
  );
  if (!user) {
    const current = await User.findById(userId).select('walletBalance');
    throw insufficient(value, current ? current.walletBalance : 0);
  }
  return record(userId, type, -value, user.walletBalance, ref);
}

async function platformFee(amount, ref) {
  const value = round(amount);
  if (value <= 0) return null;
  return record(null, 'platform_fee', value, 0, ref);
}

// ------------------------------------------------------------- settlement

// Saves a job or rental only if the database still matches `expected` (its
// status before this change). The check and the save are one database
// operation: when two requests race, one saves and the other gets a 409.
async function saveIf(doc, expected) {
  doc.$where = expected;
  try {
    await doc.save();
  } catch (err) {
    if (err.name === 'DocumentNotFoundError' || err.name === 'VersionError') {
      throw conflict('This was just updated by someone else. Refresh and try again.');
    }
    throw err;
  } finally {
    doc.$where = undefined;
  }
}

// Credits returned by the functions below: { user, amount, type, ref }.
// A credit without a user is the platform's fee.
async function pay(credits) {
  for (const [i, c] of credits.entries()) {
    try {
      if (c.user) await credit(c.user, c.amount, c.type, c.ref);
      else await platformFee(c.amount, c.ref);
    } catch (err) {
      // The job or rental is already closed, so nothing will retry this:
      // leave what is still owed in the log for an admin to put right.
      console.error('Payout failed, still owed:', JSON.stringify(credits.slice(i)), err.message);
      throw err;
    }
  }
}

async function settle(doc, expected, credits) {
  await saveIf(doc, expected);
  await pay(credits);
}

// ------------------------------------------------------------------ jobs

// Hiring: wallet jobs move the agreed price into escrow now.
async function holdForJob(job, method) {
  const amount = round(job.agreedPrice);
  job.payment = { method, status: 'cash_due', amount, deposit: 0, fee: 0, net: amount, heldAt: null, settledAt: null };
  if (method !== 'wallet') return;
  await debit(job.client, amount, 'job_hold', { job: job._id, note: job.title });
  const fee = feeFor(amount);
  Object.assign(job.payment, { status: 'held', fee, net: amount - fee, heldAt: new Date() });
}

// Completion: escrow goes to the technician minus the platform fee.
function releaseJob(job) {
  const p = job.payment;
  if (!p || p.status === 'released' || p.status === 'cash_paid') return [];
  const credits = [];
  if (p.status === 'held') {
    const ref = { job: job._id, note: job.title };
    credits.push({ user: job.assignedTechnician, amount: p.net, type: 'job_earning', ref });
    credits.push({ user: null, amount: p.fee, type: 'platform_fee', ref });
    p.status = 'released';
  } else if (p.status === 'cash_due') {
    p.status = 'cash_paid';
  }
  p.settledAt = new Date();
  return credits;
}

// Cancellation / technician withdrawal: escrow goes back to the client.
function refundJob(job) {
  const p = job.payment;
  if (p?.status === 'held') {
    p.status = 'refunded';
    p.settledAt = new Date();
    return [{ user: job.client, amount: p.amount, type: 'job_refund', ref: { job: job._id, note: job.title } }];
  }
  if (p?.status === 'cash_due') p.status = 'none';
  return [];
}

// --------------------------------------------------------------- rentals

// Requesting a rental or purchase with the wallet holds what it costs
// (rent or price, plus any delivery fee) and the deposit.
async function holdForRental(rental, method, note) {
  const amount = round((rental.totalCost || 0) + (rental.deliveryFee || 0));
  const deposit = round(rental.deposit);
  rental.payment = { method, status: 'cash_due', amount, deposit, fee: 0, net: amount, heldAt: null, settledAt: null };
  if (method !== 'wallet') return;
  await debit(rental.renter, amount + deposit, 'rental_hold', { rental: rental._id, note });
  const fee = feeFor(amount);
  Object.assign(rental.payment, { status: 'held', fee, net: amount - fee, heldAt: new Date() });
}

// Declined / cancelled before it started: everything goes back.
function refundRental(rental, note) {
  const p = rental.payment;
  if (p?.status === 'held') {
    p.status = 'refunded';
    p.settledAt = new Date();
    return [{ user: rental.renter, amount: p.amount + p.deposit, type: 'rental_refund', ref: { rental: rental._id, note } }];
  }
  if (p?.status === 'cash_due') p.status = 'none';
  return [];
}

// Returned (or a purchase handed over): the supplier is paid (amount minus
// fee, plus any late fee) and the renter gets the deposit back minus that
// late fee. Returned early: the rent for the unused days (rental.earlyRefund)
// is not charged, so the fee and the supplier's share are worked out on what
// is left and the renter gets that rent back too.
function settleRental(rental, note) {
  const p = rental.payment;
  if (!p || p.status === 'released' || p.status === 'cash_paid') return [];
  const credits = [];
  const unused = Math.min(round(rental.earlyRefund), round(rental.totalCost));
  if (unused > 0) {
    p.amount = round(p.amount - unused);
    p.fee = p.method === 'wallet' ? feeFor(p.amount) : 0;
    p.net = p.amount - p.fee;
  }
  if (p.status === 'held') {
    const late = Math.min(round(rental.lateFee), p.deposit);
    credits.push({ user: rental.supplier, amount: p.net + late, type: 'rental_earning', ref: { rental: rental._id, note } });
    credits.push({ user: null, amount: p.fee, type: 'platform_fee', ref: { rental: rental._id, note } });
    if (unused > 0) {
      const days = rental.days - rental.usedDays;
      credits.push({
        user: rental.renter,
        amount: unused,
        type: 'rental_refund',
        ref: { rental: rental._id, note: `Returned early, ${days} unused day${days === 1 ? '' : 's'} — ${note}` }
      });
    }
    if (p.deposit - late > 0) {
      credits.push({ user: rental.renter, amount: p.deposit - late, type: 'rental_refund', ref: { rental: rental._id, note: `Deposit returned — ${note}` } });
    }
    p.status = 'released';
  } else if (p.status === 'cash_due') {
    p.status = 'cash_paid';
  }
  p.settledAt = new Date();
  return credits;
}

module.exports = {
  feeFor,
  credit,
  debit,
  saveIf,
  pay,
  settle,
  holdForJob,
  releaseJob,
  refundJob,
  holdForRental,
  refundRental,
  settleRental
};
