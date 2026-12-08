import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_USERS, LocalRepository } from "@/lib/db/local";
import { actorFromUser, type JobRecord, type PaymentRecord } from "@/lib/db/types";
import { refundBeforeWork } from "@/lib/domain/cancellation";
import { documentTerms, NEW_TERMS_FROM, PAY_ONLINE_PLAIN_FROM } from "@/lib/domain/contract-versions";
import { cleanPayLink, parsePayLink, payLinkHost } from "@/lib/domain/pay-link";
import { DEFAULT_SETTINGS, normalizeSettings } from "@/lib/domain/settings";
import { onlinePay } from "@/lib/online-pay";
import { amountOwed, amountPaid, amountPayable, cancelBeforeWork, holdSlot, markRefundSent, payJob, recordPayment } from "@/lib/services/booking";
import { createOwnerJob } from "@/lib/services/owner-jobs";

const PAY_LINK = "https://pay.example-bank.com/ex-construction";

const dirs: string[] = [];
const savedEnv = { id: process.env.PAYPAL_CLIENT_ID, secret: process.env.PAYPAL_CLIENT_SECRET };

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ex-pay-link-"));
  dirs.push(dir);
  return new LocalRepository(dir);
}

function setPayPal(on: boolean) {
  if (on) {
    process.env.PAYPAL_CLIENT_ID = "test-id";
    process.env.PAYPAL_CLIENT_SECRET = "test-secret";
  } else {
    delete process.env.PAYPAL_CLIENT_ID;
    delete process.env.PAYPAL_CLIENT_SECRET;
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (savedEnv.id === undefined) delete process.env.PAYPAL_CLIENT_ID;
  else process.env.PAYPAL_CLIENT_ID = savedEnv.id;
  if (savedEnv.secret === undefined) delete process.env.PAYPAL_CLIENT_SECRET;
  else process.env.PAYPAL_CLIENT_SECRET = savedEnv.secret;
});

async function user(store: LocalRepository, id: string) {
  const found = await store.getUser(id);
  if (!found) throw new Error("missing demo user");
  return found;
}

async function turnOnPayLink(store: LocalRepository) {
  await store.saveSettings({ ...(await store.getSettings()), payLink: PAY_LINK });
}

/** A job the owner typed in: no time on the schedule, half down on $1,500 or more. */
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

/** The rule every open job keeps: total = paid + due now + balance. */
async function expectMoneyAddsUp(store: LocalRepository, job: JobRecord) {
  const paid = amountPaid(await store.listPayments(job.id), job.id);
  expect(Math.round((paid + job.amountDueNow + job.balanceDue) * 100)).toBe(Math.round(job.total * 100));
}

describe("the pay link the owner pastes under Rates", () => {
  it("takes an https address, with or without the https:// typed", () => {
    expect(parsePayLink(PAY_LINK)).toEqual({ ok: true, url: PAY_LINK });
    expect(parsePayLink("  pay.example-bank.com/ex-construction ")).toEqual({ ok: true, url: PAY_LINK });
    expect(payLinkHost(PAY_LINK)).toBe("pay.example-bank.com");
  });

  it("takes a blank box as no pay link", () => {
    expect(parsePayLink("")).toEqual({ ok: true, url: "" });
    expect(parsePayLink(undefined)).toEqual({ ok: true, url: "" });
  });

  it("refuses anything that isn't a plain https web address", () => {
    for (const bad of [
      "http://pay.example-bank.com/x",
      "javascript:alert(1)",
      "mailto:someone@example.com",
      "data:text/html,hello",
      "ftp://pay.example-bank.com/x",
      "pay here please",
      "https://someone:secret@pay.example-bank.com/x",
      "https://localhost/pay",
      "x".repeat(600),
    ]) {
      const check = parsePayLink(bad);
      expect(check.ok).toBe(false);
      expect(cleanPayLink(bad)).toBe("");
    }
  });

  it("is kept with the other settings, and settings saved before it existed have none", () => {
    expect(normalizeSettings({ ...DEFAULT_SETTINGS, payLink: PAY_LINK }).payLink).toBe(PAY_LINK);
    expect(normalizeSettings({ ...DEFAULT_SETTINGS, payLink: "javascript:alert(1)" }).payLink).toBe("");
    const older: Partial<typeof DEFAULT_SETTINGS> = { ...DEFAULT_SETTINGS };
    delete older.payLink;
    expect(normalizeSettings(older).payLink).toBe("");
    expect(DEFAULT_SETTINGS.payLink).toBe("");
  });

  it("wins over PayPal while it is saved, and PayPal comes back when it is cleared", () => {
    setPayPal(true);
    expect(onlinePay({ payLink: PAY_LINK })).toEqual({ kind: "link", url: PAY_LINK });
    expect(onlinePay({ payLink: "" })).toEqual({ kind: "paypal" });
    setPayPal(false);
    expect(onlinePay({ payLink: PAY_LINK })).toEqual({ kind: "link", url: PAY_LINK });
    expect(onlinePay({ payLink: "" })).toEqual({ kind: "none" });
  });
});

describe("a card or bank payment the owner marks by hand", () => {
  it("marks the whole amount due now as paid by card and sends the usual receipt", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 7500);
    const paid = await payJob(store, owner, job.id, "card");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.data.amountDueNow).toBe(0);
    expect(paid.data.balanceDue).toBe(3750);
    const payments = await store.listPayments(job.id);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ kind: "deposit", amount: 3750, method: "card", status: "paid", closed: false, paypalCaptureId: null });
    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject.startsWith(`Receipt for invoice #${job.invoiceNumber}`));
    expect(receipt?.body).toContain("we received $3,750.00 by card or bank transfer for Build a deck.");
    expect(receipt?.body).not.toContain("PayPal");
    await expectMoneyAddsUp(store, paid.data);
  });

  it("is the owner's to record, never a customer's or the crew's", async () => {
    const store = repo();
    const { customer, job } = await ownerJob(store, 400);
    const asCustomer = await payJob(store, actorFromUser(customer), job.id, "card");
    expect(asCustomer.ok).toBe(false);
    const worker = actorFromUser(await user(store, DEMO_USERS.worker));
    expect((await payJob(store, worker, job.id, "card")).ok).toBe(false);
    expect((await recordPayment(store, actorFromUser(customer), job.id, "card", "100")).ok).toBe(false);
    expect(await store.listPayments(job.id)).toHaveLength(0);
  });

  it("takes a part payment by card, then the rest, and the money always adds up", async () => {
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 7500);
    const part = await recordPayment(store, owner, job.id, "card", "2000");
    expect(part.ok).toBe(true);
    if (!part.ok) return;
    expect(part.data.usual).toBe(false);
    expect(part.data.job.amountDueNow).toBe(1750);
    expect(amountPayable(part.data.job)).toBe(1750);
    expect(amountOwed(part.data.job)).toBe(5500);
    let payments = await store.listPayments(job.id);
    expect(payments[0]).toMatchObject({ kind: "deposit", amount: 2000, method: "card" });
    const receipt = (await store.listEmails()).find((email) => email.to === customer.email && email.subject === `Receipt for invoice #${job.invoiceNumber}: $2,000.00 received`);
    expect(receipt?.body).toContain("we received $2,000.00 by card or bank transfer for Build a deck. $1,750.00 is still due to book.");
    await expectMoneyAddsUp(store, part.data.job);

    // A second tap of the same amount by the same method is a double tap, not a second payment.
    const again = await recordPayment(store, owner, job.id, "card", "2000");
    expect(again.ok).toBe(false);

    const rest = await recordPayment(store, owner, job.id, "card", "1750");
    expect(rest.ok).toBe(true);
    if (!rest.ok) return;
    expect(rest.data.usual).toBe(true);
    payments = await store.listPayments(job.id);
    expect(payments).toHaveLength(2);
    expect(payments[1]).toMatchObject({ kind: "deposit", amount: 1750, method: "card" });
    expect(rest.data.job.amountDueNow).toBe(0);
    await expectMoneyAddsUp(store, rest.data.job);
  });

  it("settles an invoice for finished work", async () => {
    const store = repo();
    const { owner, job } = await ownerJob(store, 500, { doneOn: "2026-12-01" });
    expect(job.status).toBe("balance_due");
    const paid = await payJob(store, owner, job.id, "card");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.data.status).toBe("completed");
    expect((await store.listPayments(job.id))[0]).toMatchObject({ kind: "balance", amount: 500, method: "card" });
  });
});

describe("what customers and the owner are told while the pay link is on", () => {
  /** Hold the earliest open time on an owner-entered job, as the owner. */
  async function heldJob(store: LocalRepository) {
    const { owner, customer, job } = await ownerJob(store, 400);
    const held = await holdSlot(store, owner, job.id, "earliest");
    if (!held.ok) throw new Error(held.error);
    return { owner, customer, job: held.data };
  }

  it("the hold email sends the customer to their page to pay, and the owner is reminded to mark it", async () => {
    setPayPal(false);
    const store = repo();
    await turnOnPayLink(store);
    const { customer, job } = await heldJob(store);
    expect(job.status).toBe("held");
    const email = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.startsWith("Your time is held"));
    expect(email?.body).toContain("Pay $400.00 (paid in full) within 24 hours to keep this time.");
    expect(email?.body).toContain("Pay here");
    expect(email?.body).not.toContain("We'll contact you to take the payment");
    const note = (await store.listNotifications()).find((item) => item.title.startsWith("Time held, waiting on payment"));
    expect(note?.detail).toContain("A payment through your pay link doesn't mark itself: when it shows in 4Front, tap Mark card paid on the job page.");
  });

  it("with no pay link and no PayPal the hold email still says we'll be in touch", async () => {
    setPayPal(false);
    const store = repo();
    const { customer } = await heldJob(store);
    const email = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.startsWith("Your time is held"));
    expect(email?.body).toContain("We'll contact you to take the payment.");
    const note = (await store.listNotifications()).find((item) => item.title.startsWith("Time held, waiting on payment"));
    expect(note?.detail).toContain("Online payment isn't set up");
  });

  it("with PayPal and no pay link nothing about the hold email or the owner's notice changes", async () => {
    setPayPal(true);
    const store = repo();
    const { customer } = await heldJob(store);
    const email = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.startsWith("Your time is held"));
    expect(email?.body).toContain("Pay here");
    const note = (await store.listNotifications()).find((item) => item.title.startsWith("Time held, waiting on payment"));
    expect(note?.detail.endsWith("or the time is released.")).toBe(true);
  });

  it("a held time paid by card is booked", async () => {
    setPayPal(false);
    const store = repo();
    await turnOnPayLink(store);
    const { owner, job } = await heldJob(store);
    const paid = await payJob(store, owner, job.id, "card");
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.data.status).toBe("booked");
    expect(paid.data.holdUntil).toBeNull();
  });
});

describe("refunds go back the way the money came in", () => {
  it("a job paid by card gets a refund the owner sends, with no mention of PayPal", async () => {
    setPayPal(false);
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 400);
    expect((await payJob(store, owner, job.id, "card")).ok).toBe(true);
    const cancelled = await cancelBeforeWork(store, owner, job.id, "cancel");
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.data.refund).toBe(350);
    const refund = (await store.listPayments(job.id)).find((payment) => payment.kind === "refund");
    expect(refund).toMatchObject({ amount: 350, method: "card", status: "pending" });
    expect(refund?.note).toBe("We keep $50. The rest will be refunded");
    const email = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.includes("your booking is cancelled"));
    expect(email?.body).toContain("$350.00 will be refunded to you.");
    expect(email?.body).not.toContain("PayPal");

    const sent = await markRefundSent(store, owner, refund!.id);
    expect(sent.ok).toBe(true);
    const sentEmail = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.includes("refund sent"));
    expect(sentEmail?.body).toContain("we sent your $350.00 refund. It can take a few days to show up.");
    expect(sentEmail?.body).not.toContain("PayPal");
  });

  it("a job paid with PayPal keeps the PayPal wording it always had", async () => {
    setPayPal(false);
    const store = repo();
    const { owner, customer, job } = await ownerJob(store, 400);
    expect((await payJob(store, actorFromUser(customer), job.id, "paypal", "CAPTURE-9")).ok).toBe(true);
    const cancelled = await cancelBeforeWork(store, owner, job.id, "cancel");
    expect(cancelled.ok).toBe(true);
    const refund = (await store.listPayments(job.id)).find((payment) => payment.kind === "refund");
    expect(refund).toMatchObject({ amount: 350, method: "paypal", status: "pending" });
    expect(refund?.note).toBe("We keep $50. The rest will be refunded through PayPal");
    const email = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.includes("your booking is cancelled"));
    expect(email?.body).toContain("$350.00 will go back to your PayPal payment.");
    await markRefundSent(store, owner, refund!.id);
    const sentEmail = (await store.listEmails()).find((item) => item.to === customer.email && item.subject.includes("refund sent"));
    expect(sentEmail?.body).toContain("we sent a $350.00 refund through PayPal.");
  });

  it("the cancel note names PayPal only when asked to", () => {
    expect(refundBeforeWork(400, 50).note).toBe("We keep $50. The rest will be refunded through PayPal");
    expect(refundBeforeWork(400, 50, false).note).toBe("We keep $50. The rest will be refunded");
    expect(refundBeforeWork(40, 50, false).note).toBe("You paid $50 or less, so we keep it and the refund is $0");
  });
});

describe("the terms stop naming PayPal, and a customer keeps the words they accepted", () => {
  const text = (job: JobRecord, payments: PaymentRecord[]) => documentTerms(job, payments, DEFAULT_SETTINGS).flatMap((section) => section.body).join(" ");
  const JUST_BEFORE = new Date(new Date(PAY_ONLINE_PLAIN_FROM).getTime() - 3_600_000).toISOString();
  const JUST_AFTER = new Date(new Date(PAY_ONLINE_PLAIN_FROM).getTime() + 3_600_000).toISOString();
  const payment = (job: JobRecord, at: string): PaymentRecord => ({
    id: "pay-1",
    jobId: job.id,
    kind: "full",
    amount: job.total,
    method: "paypal",
    status: "paid",
    closed: false,
    note: "",
    paypalCaptureId: null,
    createdAt: at,
  });

  it("the change came after the Nov 21 rewording, so the two dates don't cross", () => {
    expect(JUST_BEFORE > NEW_TERMS_FROM).toBe(true);
  });

  it("an agreement nobody has accepted yet says pay online, with no PayPal", async () => {
    const { job } = await ownerJob(repo(), 400);
    expect(text(job, [])).toContain("Pay online from your job page, or by cash or check. Cash and checks count once we receive them.");
    expect(text(job, [])).not.toContain("PayPal");
  });

  it("an agreement accepted before the change keeps (PayPal)", async () => {
    const { job } = await ownerJob(repo(), 400);
    expect(text(job, [payment(job, JUST_BEFORE)])).toContain("Pay online from your job page (PayPal), or by cash or check.");
    const signed = { ...job, agreement: { signedName: "Pat Tester", signedAt: JUST_BEFORE, total: job.total, ip: "", userAgent: "" } };
    expect(text(signed, [])).toContain("Pay online from your job page (PayPal), or by cash or check.");
  });

  it("an agreement accepted after the change does not", async () => {
    const { job } = await ownerJob(repo(), 400);
    expect(text(job, [payment(job, JUST_AFTER)])).toContain("Pay online from your job page, or by cash or check.");
    expect(text(job, [payment(job, JUST_AFTER)])).not.toContain("PayPal");
  });

  it("an invoice for finished work follows the same rule", async () => {
    const { job } = await ownerJob(repo(), 400, { doneOn: "2026-12-01" });
    expect(text(job, [])).toContain(`Pay online from this page, or by check payable to ${DEFAULT_SETTINGS.businessName}, or cash.`);
    expect(text(job, [])).not.toContain("PayPal");
    expect(text(job, [payment(job, JUST_BEFORE)])).toContain(`Pay online from this page (PayPal), or by check payable to ${DEFAULT_SETTINGS.businessName}, or cash.`);
  });
});
