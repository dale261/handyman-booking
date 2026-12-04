import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_USERS, LocalRepository } from "@/lib/db/local";
import { actorFromUser } from "@/lib/db/types";
import { invoiceSummary } from "@/lib/domain/agreement";
import { DEFAULT_PARAMS } from "@/lib/domain/types";
import { todayDetroit } from "@/lib/format";
import { setDiscount } from "@/lib/services/adjust";
import {
  amountOwed,
  amountPaid,
  amountPayable,
  cancelBeforeWork,
  completeWork,
  createQuote,
  holdSlot,
  ownerPaymentRefusal,
  paidAhead,
  partPaid,
  payJob,
  prepaid,
  recordPayment,
  startWork,
} from "@/lib/services/booking";
import { createOwnerJob } from "@/lib/services/owner-jobs";

const dirs: string[] = [];

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ex-part-pay-"));
  dirs.push(dir);
  return new LocalRepository(dir);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function user(store: LocalRepository, id: string) {
  const found = await store.getUser(id);
  if (!found) throw new Error("missing demo user");
  return found;
}

/** A job the owner typed in, the way most of his jobs start: no time on the schedule. */
async function ownerJob(store: LocalRepository, total: number, extra: { doneOn?: string } = {}) {
  const owner = actorFromUser(await user(store, DEMO_USERS.owner));
  const customer = await user(store, DEMO_USERS.customer);
  const created = await createOwnerJob(store, owner, {
    customer,
    service: "other",
    scope: "Build a deck",
    description: "",
    jobSiteAddress: "",
    hoursOnSite: 8,
    days: 1,
    crewSize: 1,
    total,
    travel: 0,
    ...extra,
  });
  if (!created.ok) throw new Error(created.error);
  return { owner, customer, job: created.data };
}

describe("part payments the owner records", () => {
  it("takes part of the amount to book, keeps the rest due, and settles when the rest comes in", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 7500);
    expect(job.amountDueNow).toBe(3750);
    expect(job.balanceDue).toBe(3750);

    const part = await recordPayment(store, owner, job.id, "cash", "2000");
    expect(part.ok).toBe(true);
    if (!part.ok) return;
    expect(part.data.usual).toBe(false);
    expect(part.data.amount).toBe(2000);
    // Still waiting on the rest: nothing about the job's step changes.
    expect(part.data.job.status).toBe("quoted");
    expect(part.data.job.amountDueNow).toBe(1750);
    expect(part.data.job.balanceDue).toBe(3750);
    expect(amountPayable(part.data.job)).toBe(1750);
    expect(amountOwed(part.data.job)).toBe(5500);

    let payments = await store.listPayments(job.id);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ kind: "deposit", amount: 2000, method: "cash", status: "paid", closed: false });
    expect(payments[0].note).toBe("Part payment. $1,750.00 still due to book.");
    const paid = amountPaid(payments, job.id);
    expect(paid).toBe(2000);
    expect(partPaid(part.data.job, paid)).toBe(true);
    expect(paidAhead(part.data.job, paid)).toBe(true);
    expect(prepaid(part.data.job, paid)).toBe(false);

    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject === `Receipt for invoice #${job.invoiceNumber}: $2,000.00 received`);
    expect(receipt?.body).toContain("we received $2,000.00 by cash for Build a deck. $1,750.00 is still due to book. The $3,750.00 balance is due when the work is finished.");
    expect(receipt?.body).toContain(`/contract/${job.id}?k=${job.docToken}`);
    const notes = await store.listNotifications();
    expect(notes.some((note) => note.title === "Payment received: $2,000.00 part payment" && note.detail.includes("$1,750.00 still due now."))).toBe(true);

    // The invoice shows the money in and asks only for what's left.
    const summary = invoiceSummary(part.data.job, payments);
    expect(summary.paid).toBe(2000);
    expect(summary.balance).toBe(5500);
    expect(summary.dueNow).toBe(1750);
    expect(summary.dueLabel).toBe("$1,750.00 more is due to book. Pay now and pick a time later, or pick a time first.");

    // The rest comes in the usual way: the price is locked and the job waits for a time.
    const rest = await payJob(store, owner, job.id, "check");
    expect(rest.ok).toBe(true);
    if (!rest.ok) return;
    expect(rest.data.amountDueNow).toBe(0);
    expect(rest.data.balanceDue).toBe(3750);
    payments = await store.listPayments(job.id);
    expect(payments).toHaveLength(2);
    expect(payments[1]).toMatchObject({ kind: "deposit", amount: 1750, method: "check" });
    expect(payments[1].note).toBe("Rest of the deposit, before a time was picked.");
    expect(prepaid(rest.data, amountPaid(payments, job.id))).toBe(true);
    expect((await store.listNotifications()).some((note) => note.title === "Payment received: $1,750.00 rest of the deposit, needs a time")).toBe(true);
  });

  it("treats the exact amount due now as the usual payment, however it's typed", async () => {
    const store = repo();
    const { owner, job } = await ownerJob(store, 7500);
    const paid = await recordPayment(store, owner, job.id, "check", " $3,750.00 ");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.data.usual).toBe(true);
    expect(paid.data.job.amountDueNow).toBe(0);
    const payments = await store.listPayments(job.id);
    expect(payments).toHaveLength(1);
    expect(payments[0].note).toBe("Deposit, half down, before a time was picked.");
    expect((await store.listNotifications()).some((note) => note.title === "Payment received: $3,750.00 50% deposit, needs a time")).toBe(true);
  });

  it("puts anything past what's due now toward the balance", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 7500);
    const paid = await recordPayment(store, owner, job.id, "check", "5000");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.data.usual).toBe(false);
    expect(paid.data.job.status).toBe("quoted");
    expect(paid.data.job.amountDueNow).toBe(0);
    expect(paid.data.job.balanceDue).toBe(2500);
    const payments = await store.listPayments(job.id);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ kind: "full", amount: 5000, method: "check" });
    expect(payments[0].note).toBe("Covers the $3,750.00 that was due now and $1,250.00 of the balance.");
    // What was due to book is covered, so it's paid ahead and only needs a time.
    expect(prepaid(paid.data.job, amountPaid(payments, job.id))).toBe(true);
    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject.includes("$5,000.00 received"));
    expect(receipt?.body).toContain("$2,500.00 is left, due when the work is finished. Your price is locked. Pick a time");
    expect((await store.listNotifications()).some((note) => note.title === "Payment received: $5,000.00, needs a time" && note.detail.includes("$5,000.00 paid of $7,500.00. $2,500.00 balance due when the work is finished. No time picked yet"))).toBe(true);
  });

  it("takes money toward the balance while nothing is due now, without a time on the schedule", async () => {
    const store = repo();
    const { owner, job } = await ownerJob(store, 3000);
    const deposit = await payJob(store, owner, job.id, "cash");
    expect(deposit.ok).toBe(true);
    if (!deposit.ok) return;
    expect(amountPayable(deposit.data)).toBe(0);
    expect(amountOwed(deposit.data)).toBe(1500);

    const some = await recordPayment(store, owner, job.id, "check", "600");
    expect(some.ok).toBe(true);
    if (!some.ok) return;
    expect(some.data.job.status).toBe("quoted");
    expect(some.data.job.amountDueNow).toBe(0);
    expect(some.data.job.balanceDue).toBe(900);
    let payments = await store.listPayments(job.id);
    expect(payments[1]).toMatchObject({ kind: "balance", amount: 600, method: "check" });
    expect(payments[1].note).toBe("Toward the balance, paid early. $900.00 left.");
    expect((await store.listNotifications()).some((note) => note.title === "Payment received: $600.00 toward the balance")).toBe(true);
    const early = (await store.listEmails()).find((email) => email.subject.includes("$600.00 received"));
    expect(early?.body).toContain("That makes $2,100.00 paid of $3,000.00. $900.00 is left, due when the work is finished.");

    const last = await recordPayment(store, owner, job.id, "cash", "900");
    expect(last.ok).toBe(true);
    if (!last.ok) return;
    expect(last.data.job.balanceDue).toBe(0);
    expect(amountOwed(last.data.job)).toBe(0);
    payments = await store.listPayments(job.id);
    expect(payments[2].note).toBe("Balance, paid early.");
    const settled = (await store.listEmails()).find((email) => email.subject.includes("$900.00 received"));
    expect(settled?.body).toContain("we received $900.00 by cash for Build a deck. You're paid in full ($3,000.00). Thank you.");
    const summary = invoiceSummary(last.data.job, payments);
    expect(summary.paid).toBe(3000);
    expect(summary.balance).toBe(0);

    const more = await recordPayment(store, owner, job.id, "cash", "10");
    expect(more.ok).toBe(false);
    if (!more.ok) expect(more.error).toBe("Nothing is owed on this job.");
  });

  it("takes part of an invoice for finished work, and the rest settles it", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 500, { doneOn: todayDetroit() });
    expect(job.status).toBe("balance_due");

    const part = await recordPayment(store, owner, job.id, "cash", "275");
    expect(part.ok).toBe(true);
    if (!part.ok) return;
    expect(part.data.job.status).toBe("balance_due");
    expect(part.data.job.balanceDue).toBe(225);
    expect(amountPayable(part.data.job)).toBe(225);
    let payments = await store.listPayments(job.id);
    expect(payments[0]).toMatchObject({ kind: "balance", amount: 275 });
    expect(payments[0].note).toBe("Part payment. $225.00 still due.");
    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject.includes("$275.00 received"));
    expect(receipt?.body).toContain("we received $275.00 by cash for Build a deck. $225.00 is still due.");
    expect(invoiceSummary(part.data.job, payments).dueLabel).toBe("$225.00 is due now for the finished work.");

    const rest = await recordPayment(store, owner, job.id, "check", "225");
    expect(rest.ok).toBe(true);
    if (!rest.ok) return;
    expect(rest.data.usual).toBe(true);
    expect(rest.data.job.status).toBe("completed");
    payments = await store.listPayments(job.id);
    expect(payments[1].note).toBe("Rest of the balance.");
    expect(amountPaid(payments, job.id)).toBe(500);
  });

  it("refuses amounts that can't be right, a double tap, and anyone but the owner", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 7500);
    const worker = actorFromUser(await user(store, DEMO_USERS.worker));
    const customerActor = actorFromUser(customer);

    for (const bad of ["", "0", "0.00", "abc", "12.345", "-50", "1e3", "20 dollars"]) {
      const tried = await recordPayment(store, owner, job.id, "cash", bad);
      expect(tried.ok, `"${bad}" should be refused`).toBe(false);
    }
    const tooMuch = await recordPayment(store, owner, job.id, "cash", "7500.01");
    expect(tooMuch.ok).toBe(false);
    if (!tooMuch.ok) expect(tooMuch.error).toBe("That's more than the $7,500.00 still owed on this job.");
    expect((await recordPayment(store, customerActor, job.id, "cash", "100")).ok).toBe(false);
    expect((await recordPayment(store, worker, job.id, "cash", "100")).ok).toBe(false);
    expect(await store.listPayments(job.id)).toHaveLength(0);

    // The same amount by the same method, seconds apart, is a double tap.
    expect((await recordPayment(store, owner, job.id, "cash", "500")).ok).toBe(true);
    const again = await recordPayment(store, owner, job.id, "cash", "500.00");
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toContain("wasn't added twice");
    // A different method or amount right after is its own payment.
    expect((await recordPayment(store, owner, job.id, "check", "500")).ok).toBe(true);
    expect((await recordPayment(store, owner, job.id, "cash", "250.50")).ok).toBe(true);
    const payments = await store.listPayments(job.id);
    expect(payments.map((payment) => payment.amount)).toEqual([500, 500, 250.5]);
    expect((await store.getJob(job.id))?.amountDueNow).toBe(2499.5);

    // Once the job is over, there is nothing to record against.
    const cancelled = await cancelBeforeWork(store, owner, job.id, "cancel");
    expect(cancelled.ok).toBe(true);
    const after = await recordPayment(store, owner, job.id, "cash", "100");
    expect(after.ok).toBe(false);
    expect(ownerPaymentRefusal({ status: "cancelled", licenseLevel: "ok" })).toBeTruthy();
    expect(ownerPaymentRefusal({ status: "price_change", licenseLevel: "ok" })).toContain("price change");
    expect(ownerPaymentRefusal({ status: "scope_review", licenseLevel: "review" })).toBeTruthy();
    expect(ownerPaymentRefusal({ status: "quoted", licenseLevel: "ok" })).toBeNull();
    expect(amountOwed({ status: "completed", licenseLevel: "ok", amountDueNow: 0, balanceDue: 0 })).toBe(0);
  });

  it("keeps a held time waiting on the rest, and books it once the rest is in", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 450);
    const held = await holdSlot(store, owner, job.id, "earliest");
    expect(held.ok).toBe(true);
    if (!held.ok) return;
    expect(held.data.status).toBe("held");

    const part = await recordPayment(store, owner, job.id, "cash", "200");
    expect(part.ok).toBe(true);
    if (!part.ok) return;
    expect(part.data.job.status).toBe("held");
    expect(part.data.job.holdUntil).toBe(held.data.holdUntil);
    expect(part.data.job.amountDueNow).toBe(250);
    let payments = await store.listPayments(job.id);
    // Under the half-down amount there is no deposit, so it's a plain payment.
    expect(payments[0]).toMatchObject({ kind: "full", amount: 200 });
    expect(payments[0].note).toBe("Part payment. $250.00 still due to keep the time.");
    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject.includes("$200.00 received"));
    expect(receipt?.body).toContain("$250.00 is still due to keep your time.");
    expect(invoiceSummary(part.data.job, payments).dueLabel).toBe("$250.00 more is due now to confirm the booking.");

    const rest = await payJob(store, owner, job.id, "cash");
    expect(rest.ok).toBe(true);
    if (!rest.ok) return;
    expect(rest.data.status).toBe("booked");
    payments = await store.listPayments(job.id);
    expect(payments[1].note).toBe("Rest of the price.");
    expect((await store.listNotifications()).some((note) => note.title === "Payment received: $250.00 rest of the price")).toBe(true);
  });

  it("books a held time when one payment covers what's due now and more", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 3000);
    const held = await holdSlot(store, owner, job.id, "earliest");
    expect(held.ok).toBe(true);
    const paid = await recordPayment(store, owner, job.id, "check", "2000");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.data.job.status).toBe("booked");
    expect(paid.data.job.holdUntil).toBeNull();
    expect(paid.data.job.amountDueNow).toBe(0);
    expect(paid.data.job.balanceDue).toBe(1000);
    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject.includes("$2,000.00 received"));
    expect(receipt?.body).toContain("$1,000.00 is left, due when the work is finished. You're booked for ");
  });

  it("asks only for the rest when a time is picked after a part payment", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 7500);
    expect((await recordPayment(store, owner, job.id, "cash", "2000")).ok).toBe(true);
    const held = await holdSlot(store, owner, job.id, "earliest");
    expect(held.ok).toBe(true);
    if (!held.ok) return;
    // Part paid isn't paid: the time is held for the rest, not booked outright.
    expect(held.data.status).toBe("held");
    expect(held.data.total).toBe(7500);
    expect(held.data.amountDueNow).toBe(1750);
    expect(held.data.balanceDue).toBe(3750);
    const holdMail = (await store.listEmails()).find((email) => email.to === customer.email && email.subject.startsWith("Your time is held"));
    expect(holdMail?.body).toContain("$1,750.00 (the rest of your half down) is due within 24 hours");
  });

  it("locks an instant quote's price once any money is in, so picking a time can't re-bill it", async () => {
    const store = repo();
    const owner = actorFromUser(await user(store, DEMO_USERS.owner));
    const customer = actorFromUser(await user(store, DEMO_USERS.customer));
    const created = await createQuote(store, customer, {
      service: "tv",
      description: "Mount one 55 inch TV on drywall",
      params: { ...DEFAULT_PARAMS },
      differentSite: false,
      jobSiteAddress: "",
      urgent: false,
      pickup: false,
      preferredWorkerId: null,
      photos: [],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.status).toBe("quoted");
    expect(created.data.travelLocked).toBe(false);
    const total = created.data.total;
    const due = created.data.amountDueNow;
    expect(due).toBeGreaterThan(60);

    const part = await recordPayment(store, owner, created.data.id, "cash", "50");
    expect(part.ok).toBe(true);
    if (!part.ok) return;
    expect(part.data.job.travelLocked).toBe(true);
    expect(part.data.job.invoiceNumber).not.toBeNull();
    expect(part.data.job.amountDueNow).toBe(Math.round((due - 50) * 100) / 100);

    const held = await holdSlot(store, customer, created.data.id, "earliest");
    expect(held.ok).toBe(true);
    if (!held.ok) return;
    expect(held.data.total).toBe(total);
    expect(held.data.amountDueNow).toBe(Math.round((due - 50) * 100) / 100);
  });

  it("counts money already in when a discount changes the price", async () => {
    const store = repo();
    // Part paid, then a discount: the rest of the amount to book shrinks, the balance follows the rule.
    const first = await ownerJob(store, 7500);
    expect((await recordPayment(store, first.owner, first.job.id, "cash", "2000")).ok).toBe(true);
    const discounted = await setDiscount(store, first.owner, first.job.id, { amount: 500, reason: "Repeat customer", notify: true });
    expect(discounted.ok).toBe(true);
    if (!discounted.ok) return;
    expect(discounted.data.total).toBe(7000);
    expect(discounted.data.amountDueNow).toBe(1500);
    expect(discounted.data.balanceDue).toBe(3500);
    const mail = (await store.listEmails()).find((email) => email.subject.startsWith("New price for"));
    expect(mail?.body).toContain("You've paid $2,000.00, so $5,000.00 is left to pay.");

    // Paid first in full, then a discount: nothing becomes due to book again.
    const second = await ownerJob(store, 3000);
    expect((await payJob(store, second.owner, second.job.id, "cash")).ok).toBe(true);
    const lower = await setDiscount(store, second.owner, second.job.id, { amount: 300, reason: "Supplied their own lumber", notify: false });
    expect(lower.ok).toBe(true);
    if (!lower.ok) return;
    expect(lower.data.total).toBe(2700);
    expect(lower.data.amountDueNow).toBe(0);
    expect(lower.data.balanceDue).toBe(1200);
    expect(prepaid(lower.data, 1500)).toBe(true);
    // A price below what's already in needs a refund, not a discount.
    expect((await setDiscount(store, second.owner, second.job.id, { amount: 1600, reason: "too much", notify: false })).ok).toBe(false);
  });

  it("lets a part-paid job with no time be cancelled the usual way", async () => {
    const store = repo();
    const { owner, job } = await ownerJob(store, 450);
    expect((await recordPayment(store, owner, job.id, "check", "200")).ok).toBe(true);
    expect((await cancelBeforeWork(store, owner, job.id, "reschedule")).ok).toBe(false);
    const cancelled = await cancelBeforeWork(store, owner, job.id, "cancel");
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.data.job.status).toBe("cancelled");
    expect(cancelled.data.fee).toBe(50);
    expect(cancelled.data.refund).toBe(150);
  });

  it("takes money toward the balance while the work is underway, then asks only for what's left", async () => {
    const store = repo();
    const { owner, job } = await ownerJob(store, 3000);
    expect((await holdSlot(store, owner, job.id, "earliest")).ok).toBe(true);
    expect((await payJob(store, owner, job.id, "cash")).ok).toBe(true);
    const started = await startWork(store, owner, job.id);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.data.status).toBe("in_progress");
    expect(amountPayable(started.data)).toBe(0);
    expect(amountOwed(started.data)).toBe(1500);

    const progress = await recordPayment(store, owner, job.id, "check", "1000");
    expect(progress.ok).toBe(true);
    if (!progress.ok) return;
    expect(progress.data.job.status).toBe("in_progress");
    expect(progress.data.job.balanceDue).toBe(500);

    const done = await completeWork(store, owner, job.id, "Deck finished.");
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.data.status).toBe("balance_due");
    expect(amountPayable(done.data)).toBe(500);
    const last = await recordPayment(store, owner, job.id, "cash", "500");
    expect(last.ok).toBe(true);
    if (!last.ok) return;
    expect(last.data.usual).toBe(true);
    expect(last.data.job.status).toBe("completed");
    const payments = await store.listPayments(job.id);
    expect(payments.map((payment) => [payment.kind, payment.amount])).toEqual([
      ["deposit", 1500],
      ["balance", 1000],
      ["balance", 500],
    ]);
    expect(payments[2].note).toBe("Rest of the balance.");
  });
});
