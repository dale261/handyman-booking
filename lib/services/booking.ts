import { randomUUID } from "node:crypto";
import { matchUnlistedJob, readJobDescription } from "@/lib/ai";
import { aiModeFromReservation, type AiMode } from "@/lib/ai-cap";
import type { Repository } from "@/lib/db/repository";
import {
  SlotTakenError,
  type Actor,
  type JobRecord,
  type JobStatus,
  type NotificationRecord,
  type PaymentRecord,
  type PriceChangeOutcome,
  type WorkerRecord,
} from "@/lib/db/types";
import { areaCheck } from "@/lib/domain/area";
import { applyRevisedTotal, linesForRevisedTotal, refundBeforeWork, refundExceptTravel, validateOwnerRefund } from "@/lib/domain/cancellation";
import { LOCKED_PRICE, REVIEW_WAIT } from "@/lib/domain/copy";
import { isLibraryQuote, priceUnlisted, pricedWithTravel } from "@/lib/domain/library";
import { withDiscount } from "@/lib/domain/discount";
import { roundCents } from "@/lib/domain/money";
import { crewNeeded, licenseEstimate, onsiteMinutes, quoteCalc, splitPayment } from "@/lib/domain/pricing";
import { classify } from "@/lib/domain/screening";
import { mergeListedAssumptions, noteFitsService } from "@/lib/domain/service-notes";
import {
  blocksSchedule,
  chooseCrew,
  daysOf,
  jobDates,
  jobOnDate,
  previousJob,
  visitWindow,
  workerFree,
  type CrewCandidate,
} from "@/lib/domain/scheduling";
import { driveMinutes } from "@/lib/domain/travel";
import {
  DEFAULT_PARAMS,
  PREAPPROVED,
  SERVICE_LABELS,
  type QuoteParams,
  type ScreenFlag,
  type ServiceId,
  type Settings,
} from "@/lib/domain/types";
import { invoiceOnly } from "@/lib/domain/agreement";
import { addDays, contractUrl, formatDate, formatDateRange, formatMinutes, jobUrl, nowMinutesDetroit, todayDetroit, usd, weekday } from "@/lib/format";
import { geocodeAddress, measureLeg, type Point } from "@/lib/mileage";
import { onlinePay } from "@/lib/online-pay";
import { paypalConfigured, refundPayPalCapture } from "@/lib/paypal";

const SERVICE_IDS: ServiceId[] = ["paint", "tv", "blinds", "furniture", "yard", "clean", "drain", "machine", "helper", "other"];

export type SlotOption = {
  date: string;
  /** Every working day the crew is reserved; one entry for a single visit. */
  dates: string[];
  startMin: number;
  crewId: string;
  crewName: string;
  memberNames: string[];
  memberIds: string[];
  travelFrom: string;
  travelMiles: number;
  travelFee: number;
  total: number;
  dueNow: number;
  balance: number;
  tie: boolean;
};

export type RouteRow = {
  id: string;
  startMin: number;
  label: string;
  address: string;
  customer: string;
  status: JobStatus;
  liveMiles: number;
  billedMiles: number;
  locked: boolean;
  fromLabel: string;
  fee: number;
};

export type DayRoute = {
  crewId: string;
  crewName: string;
  members: string[];
  rows: RouteRow[];
  liveMiles: number;
};

type Ok<T> = { ok: true; data: T };
type Err = { ok: false; error: string };

function fail(error: string): Err {
  return { ok: false, error };
}

function pointOf(job: Pick<JobRecord, "jobSiteAddress" | "jobLat" | "jobLng" | "zipMiles">): Point {
  return { address: job.jobSiteAddress, lat: job.jobLat, lng: job.jobLng, zipMiles: job.zipMiles };
}

/** What PayPal or a recorded payment should collect right now. */
/**
 * Where a customer goes to act on their job. Owner-entered customers usually have no
 * password, so their emails point at the contract link, which needs no sign-in and
 * lets them pick a time, sign, and pay. Customers who signed up themselves get the job page.
 */
export function customerLink(job: Pick<JobRecord, "id" | "docToken" | "ownerPriced">): string {
  return job.ownerPriced ? contractUrl(job) : jobUrl(job.id);
}

export function amountPayable(job: Pick<JobRecord, "status" | "amountDueNow" | "balanceDue" | "licenseLevel">): number {
  if (job.status === "held") return roundCents(Math.max(0, job.amountDueNow));
  if (job.status === "balance_due") return roundCents(Math.max(0, job.balanceDue));
  if (job.status === "booked") return roundCents(Math.max(0, job.amountDueNow));
  // A firm quote can be paid before a time is picked; paying locks the price and the time comes later.
  if (unscheduledFirm(job)) return roundCents(Math.max(0, job.amountDueNow));
  return 0;
}

/** Quoted or released, price firm, no time yet: the customer may pay now or pick a time first. */
export function unscheduledFirm(job: Pick<JobRecord, "status" | "licenseLevel">): boolean {
  return (job.status === "quoted" || job.status === "released") && job.licenseLevel === "ok";
}

/** Paid up front with no time picked yet: picking a time books it outright, with no hold. */
export function prepaid(job: Pick<JobRecord, "status" | "licenseLevel" | "amountDueNow">, paid: number): boolean {
  return unscheduledFirm(job) && paid > 0 && job.amountDueNow === 0;
}

export function amountPaid(payments: PaymentRecord[], jobId: string): number {
  const mine = payments.filter((payment) => payment.jobId === jobId && !payment.closed);
  const incoming = mine
    .filter((payment) => payment.kind !== "refund" && payment.status === "paid")
    .reduce((sum, payment) => sum + payment.amount, 0);
  const outgoing = mine.filter((payment) => payment.kind === "refund").reduce((sum, payment) => sum + payment.amount, 0);
  return roundCents(Math.max(0, incoming - outgoing));
}

/** Steps past "no time yet" where the owner can still record cash or a check. */
const TAKES_OWNER_PAYMENT: JobStatus[] = ["held", "booked", "in_progress", "awaiting_approval", "balance_due"];

/**
 * Why cash or a check can't be recorded on a job right now, or null when it can.
 *
 * Any job with a firm price that is still open takes one, with or without a time on the
 * schedule: the owner often does the work and collects along the way without using the
 * schedule at all.
 */
export function ownerPaymentRefusal(job: Pick<JobRecord, "status" | "licenseLevel">): string | null {
  if (unscheduledFirm(job) || TAKES_OWNER_PAYMENT.includes(job.status)) return null;
  if (job.status === "price_change") return "A price change is waiting on the customer. Settle that first.";
  if (job.status === "completed" || job.status === "reviewed") return "This job is already paid in full.";
  return "A payment can't be recorded on this job at its current step.";
}

/**
 * Everything the customer still owes on the job: what is due now, plus any balance that
 * comes due when the work is finished. Zero when the job can't take a payment.
 */
export function amountOwed(job: Pick<JobRecord, "status" | "amountDueNow" | "balanceDue" | "licenseLevel">): number {
  if (ownerPaymentRefusal(job)) return 0;
  const later = job.status === "balance_due" ? 0 : Math.max(0, job.balanceDue);
  return roundCents(amountPayable(job) + later);
}

/** Money is in with no time picked yet: the whole amount to book (see prepaid) or only part of it. */
export function paidAhead(job: Pick<JobRecord, "status" | "licenseLevel">, paid: number): boolean {
  return unscheduledFirm(job) && paid > 0;
}

/** Part of the amount to book is in, the rest is still due, and no time is picked yet. */
export function partPaid(job: Pick<JobRecord, "status" | "licenseLevel" | "amountDueNow">, paid: number): boolean {
  return paidAhead(job, paid) && job.amountDueNow > 0;
}

export function emailFooter(settings: Settings): string {
  const contact = [settings.businessPhone, settings.businessEmail].filter(Boolean).join(" · ");
  return `\n\n${settings.businessName || "eX Construction"}\n${settings.shopAddress}${contact ? `\n${contact}` : ""}`;
}

function paidWith(method: string): string {
  if (method === "paypal") return "PayPal";
  if (method === "check") return "check";
  if (method === "cash") return "cash";
  // Paid through the owner's pay link (4Front), which takes a card or a bank transfer.
  if (method === "card") return "card or bank transfer";
  return method;
}

/** A payment the owner records by hand: cash, a check, or a card or bank payment that came in through his pay link. */
export type OwnerPayMethod = "cash" | "check" | "card";

/**
 * A refund goes back the way the money came in: the method of the latest payment that
 * still counts on the job. PayPal when nothing has been paid, as before.
 */
function refundRoute(payments: PaymentRecord[]): PaymentRecord["method"] {
  const paidIn = payments.filter((payment) => payment.kind !== "refund" && payment.status === "paid" && !payment.closed);
  return paidIn.length > 0 ? paidIn[paidIn.length - 1].method : "paypal";
}

/**
 * How a payment that settles the amount to book is described: the whole of it, or what
 * was left of it after a part payment.
 */
function bookingPaymentWords(kind: "deposit" | "full", rest: boolean): { note: string; title: string } {
  if (rest) return kind === "deposit" ? { note: "Rest of the deposit", title: "rest of the deposit" } : { note: "Rest of the price", title: "rest of the price" };
  return kind === "deposit" ? { note: "Deposit, half down", title: "50% deposit" } : { note: "Paid in full", title: "full payment" };
}

/** The words after an amount a customer is asked to pay to book: "(half down)", or what is left of it after a part payment. */
function bookingShare(job: Pick<JobRecord, "balanceDue">, paidBefore: number): string {
  if (paidBefore > 0) return job.balanceDue > 0 ? "the rest of your half down" : "the rest of the price";
  return job.balanceDue > 0 ? "half down" : "paid in full";
}

async function ownerInbox(repo: Repository, settings: Settings): Promise<string> {
  if (settings.ownerNotifyEmail.trim()) return settings.ownerNotifyEmail.trim();
  if (process.env.OWNER_EMAIL?.trim()) return process.env.OWNER_EMAIL.trim();
  const users = await repo.listUsers();
  return users.find((user) => user.role === "owner")?.email ?? "";
}

export async function mail(repo: Repository, to: string, subject: string, body: string, jobId: string | null) {
  if (!to.trim()) return;
  await repo.addEmail({
    id: randomUUID(),
    to,
    subject,
    body,
    jobId,
    sent: false,
    createdAt: new Date().toISOString(),
  });
}

/** A notice in the owner Queue plus an email to the owner inbox. */
export async function notify(
  repo: Repository,
  settings: Settings,
  kind: NotificationRecord["kind"],
  title: string,
  detail: string,
  jobId: string | null,
) {
  await repo.addNotification({
    id: randomUUID(),
    kind,
    title,
    detail,
    read: false,
    jobId,
    createdAt: new Date().toISOString(),
  });
  const inbox = await ownerInbox(repo, settings);
  if (inbox) await mail(repo, inbox, title, `${detail}${emailFooter(settings)}`, jobId);
}

/**
 * An email to the owner inbox with nothing added to the Queue: for things the owner
 * wants to hear about but doesn't have to act on, like hours being logged.
 */
export async function tellOwner(repo: Repository, settings: Settings, title: string, detail: string, jobId: string | null) {
  const inbox = await ownerInbox(repo, settings);
  if (inbox) await mail(repo, inbox, title, `${detail}${emailFooter(settings)}`, jobId);
}

function applyQuote(
  job: JobRecord,
  settings: Settings,
  miles: number | null,
  fromLabel: string,
  source: string,
) {
  const estimate = source !== "openrouteservice" && source !== "osrm";
  if (job.ownerPriced || job.travelLocked) {
    // The owner typed this price with travel included, or the customer already paid it.
    // Keep every dollar as it is; only the drive time changes with where the crew is coming from.
    if (job.ownerPriced) {
      job.travelMiles = miles;
      job.travelFrom = fromLabel;
      job.travelSource = source;
    }
    job.driveMinutes = driveMinutes(miles ?? 0, settings.driveFactor, settings.drivePadMinutes);
    if (job.startMin != null) {
      const window = visitWindow(job.startMin, job.driveMinutes, job.onsiteMinutes, settings.bufferMinutes);
      job.reserveStartMin = window.reserveStart;
      job.reserveEndMin = window.reserveEnd;
    }
    return;
  }
  if (isLibraryQuote(job.quoteMeta)) {
    const priced = pricedWithTravel(job.lines, job.quoteMeta, miles, fromLabel, settings, estimate);
    const discounted = withDiscount(priced.lines, job.discount);
    const split = splitPayment(discounted.total, settings.depositThreshold);
    job.lines = discounted.lines;
    job.total = discounted.total;
    job.quoteMeta = priced.meta;
    job.amountDueNow = split.now;
    job.balanceDue = split.later;
    job.payRule = split.rule;
    job.travelMiles = miles;
    job.travelFrom = fromLabel;
    job.travelFee = priced.travelFee;
    job.travelSource = source;
    job.driveMinutes = driveMinutes(miles ?? 0, settings.driveFactor, settings.drivePadMinutes);
    if (job.startMin != null) {
      const window = visitWindow(job.startMin, job.driveMinutes, job.onsiteMinutes, settings.bufferMinutes);
      job.reserveStartMin = window.reserveStart;
      job.reserveEndMin = window.reserveEnd;
    }
    return;
  }
  const quote = quoteCalc(job.service, job.params, settings, job.county, miles, {
    urgent: job.urgent,
    pickup: job.pickup,
    travelFrom: fromLabel,
    milesAreEstimate: estimate,
    city: job.city,
  });
  const discounted = withDiscount(quote.lines, job.discount);
  const split = splitPayment(discounted.total, settings.depositThreshold);
  job.scope = quote.scope;
  job.lines = discounted.lines;
  job.assumptions = quote.assumptions;
  job.total = discounted.total;
  job.amountDueNow = split.now;
  job.balanceDue = split.later;
  job.payRule = split.rule;
  job.travelMiles = miles;
  job.travelFrom = fromLabel;
  job.travelFee = quote.lines.find((line) => line.kind === "travel")?.amount ?? 0;
  job.travelSource = source;
  job.driveMinutes = driveMinutes(miles ?? 0, settings.driveFactor, settings.drivePadMinutes);
  if (job.startMin != null) {
    const window = visitWindow(job.startMin, job.driveMinutes, job.onsiteMinutes, settings.bufferMinutes);
    job.reserveStartMin = window.reserveStart;
    job.reserveEndMin = window.reserveEnd;
  }
}

function clearSchedule(job: JobRecord) {
  job.crewId = null;
  job.workerIds = [];
  job.assignedBy = null;
  job.assignNote = "";
  job.scheduledDate = null;
  job.scheduledDates = [];
  job.startMin = null;
  job.reserveStartMin = null;
  job.reserveEndMin = null;
  job.holdUntil = null;
}

async function releaseExpired(repo: Repository) {
  const jobs = await repo.listJobs();
  const now = Date.now();
  for (const job of jobs) {
    if (job.status === "held" && job.holdUntil && new Date(job.holdUntil).getTime() <= now) {
      const crewId = job.crewId;
      const dates = jobDates(job);
      clearSchedule(job);
      job.status = "released";
      await repo.saveJob(job, { skipOverlap: true });
      if (crewId && dates.length > 0) {
        const settings = await repo.getSettings();
        await recalculateDays(repo, settings, dates, crewId);
      }
    }
  }
}

function busyWindows(jobs: JobRecord[], workerId: string, date: string): [number, number][] {
  const windows: [number, number][] = [];
  for (const job of jobs) {
    if (!jobOnDate(job, date) || !blocksSchedule(job.status)) continue;
    if (!job.workerIds.includes(workerId)) continue;
    if (job.reserveStartMin == null || job.reserveEndMin == null) continue;
    windows.push([job.reserveStartMin, job.reserveEndMin]);
  }
  return windows;
}

async function buildSlots(repo: Repository, job: JobRecord, settings: Settings): Promise<SlotOption[]> {
  const jobs = (await repo.listJobs()).filter((other) => other.id !== job.id);
  const workers = (await repo.listWorkers()).filter((worker) => worker.active && worker.crewId);
  const crews = (await repo.listCrews()).filter((crew) => crew.active);
  const timeOff = await repo.listTimeOff();
  const needed = job.crewSize && job.crewSize > 0 ? Math.round(job.crewSize) : crewNeeded(job.service, job.params, settings);
  const days = daysOf(job);
  const today = todayDetroit();
  const minuteNow = nowMinutesDetroit();
  const slots: SlotOption[] = [];
  const destination = pointOf(job);
  const offDay = (workerId: string, date: string) => timeOff.some((off) => off.workerId === workerId && off.date === date);

  /**
   * For a multi-day job: the run of consecutive working days from `first`, and the
   * members who are free for the same window on every one of them. Days nobody in
   * the group works (weekends, time off) are skipped, not counted. Null when the
   * crew can't string enough days together.
   */
  const workingRun = (first: string, members: WorkerRecord[], reserveStart: number, reserveEnd: number): { dates: string[]; memberIds: string[] } | null => {
    const dates = [first];
    let group = members;
    let cursor = first;
    for (let step = 0; dates.length < days && step < 60; step++) {
      cursor = addDays(cursor, 1);
      const dow = weekday(cursor);
      const working = group.filter((worker) => worker.workDays.includes(dow) && !offDay(worker.id, cursor));
      if (working.length === 0) continue; // a day off for everyone: skip it, don't count it
      const free = working.filter((worker) =>
        workerFree({ dayStart: worker.dayStartMin, dayEnd: worker.dayEndMin }, busyWindows(jobs, worker.id, cursor), reserveStart, reserveEnd),
      );
      if (free.length < needed) return null;
      group = free;
      dates.push(cursor);
    }
    if (dates.length < days) return null;
    return { dates, memberIds: group.map((worker) => worker.id) };
  };

  for (let offset = 0; offset < 14; offset++) {
    const date = addDays(today, offset);
    const day = weekday(date);
    const cache = new Map<string, { miles: number; fromLabel: string; drive: number }>();
    const leg = async (crewId: string, startMin: number) => {
      const prev = previousJob(
        jobs.filter((item) => jobOnDate(item, date)),
        crewId,
        startMin,
      );
      const key = `${crewId}:${prev?.id ?? "shop"}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const measured = prev
        ? await measureLeg(repo, settings, pointOf(prev), destination)
        : await measureLeg(repo, settings, "shop", destination);
      const value = {
        miles: measured.miles,
        fromLabel: measured.fromLabel,
        drive: driveMinutes(measured.miles, settings.driveFactor, settings.drivePadMinutes),
      };
      cache.set(key, value);
      return value;
    };

    for (let start = settings.slotStartMin; start <= settings.slotEndMin; start += settings.slotStepMin) {
      if (date === today && start <= minuteNow + 30) continue;
      const candidates: CrewCandidate[] = [];
      const legs = new Map<string, { miles: number; fromLabel: string; drive: number }>();
      const runs = new Map<string, string[]>();
      for (const crew of crews) {
        const measured = await leg(crew.id, start);
        legs.set(crew.id, measured);
        const window = visitWindow(start, measured.drive, job.onsiteMinutes, settings.bufferMinutes);
        let free = workers.filter((worker) => {
          if (worker.crewId !== crew.id) return false;
          if (!worker.workDays.includes(day)) return false;
          if (offDay(worker.id, date)) return false;
          return workerFree(
            { dayStart: worker.dayStartMin, dayEnd: worker.dayEndMin },
            busyWindows(jobs, worker.id, date),
            window.reserveStart,
            window.reserveEnd,
          );
        });
        let dates = [date];
        if (days > 1 && free.length >= needed) {
          const run = workingRun(date, free, window.reserveStart, window.reserveEnd);
          if (run) {
            dates = run.dates;
            free = free.filter((worker) => run.memberIds.includes(worker.id));
          } else {
            free = [];
          }
        }
        runs.set(crew.id, dates);
        const jobCount = jobs.filter(
          (item) => jobOnDate(item, date) && item.crewId === crew.id && item.startMin != null && blocksSchedule(item.status),
        ).length;
        candidates.push({
          crewId: crew.id,
          distanceMiles: measured.miles,
          jobCount,
          freeMemberIds: free.map((worker) => worker.id),
        });
      }

      let pool = candidates;
      if (job.preferredWorkerId) {
        if (!pool.some((candidate) => candidate.freeMemberIds.includes(job.preferredWorkerId!))) continue;
        pool = pool.map((candidate) =>
          candidate.freeMemberIds.includes(job.preferredWorkerId!)
            ? {
                ...candidate,
                distanceMiles: -0.001,
                jobCount: -1,
                freeMemberIds: [
                  job.preferredWorkerId!,
                  ...candidate.freeMemberIds.filter((id) => id !== job.preferredWorkerId),
                ],
              }
            : candidate,
        );
      }
      // A multi-day job needs one crew for the whole run, so borrowing from other crews is off.
      const choice = chooseCrew(days > 1 ? pool.filter((candidate) => candidate.freeMemberIds.length >= needed) : pool, needed);
      if (!choice) continue;
      const info = legs.get(choice.crewId);
      if (!info) continue;
      const runDates = runs.get(choice.crewId) ?? [date];
      if (days > 1 && (choice.borrowed || runDates.length < days)) continue;
      let total = 0;
      let travelFeeAmount = 0;
      if (job.ownerPriced || job.travelLocked) {
        // The owner's price already carries any discount line; a paid price is locked.
        total = job.total;
        travelFeeAmount = job.travelFee;
      } else if (isLibraryQuote(job.quoteMeta)) {
        const priced = pricedWithTravel(job.lines, job.quoteMeta, info.miles, info.fromLabel, settings, false);
        total = withDiscount(priced.lines, job.discount).total;
        travelFeeAmount = priced.travelFee;
      } else {
        const quote = quoteCalc(job.service, job.params, settings, job.county, info.miles, {
          urgent: job.urgent,
          pickup: job.pickup,
          travelFrom: info.fromLabel,
          city: job.city,
        });
        total = withDiscount(quote.lines, job.discount).total;
        travelFeeAmount = quote.lines.find((line) => line.kind === "travel")?.amount ?? 0;
      }
      const split = splitPayment(total, settings.depositThreshold);
      slots.push({
        date,
        dates: runDates,
        startMin: start,
        crewId: choice.crewId,
        crewName: crews.find((crew) => crew.id === choice.crewId)?.name ?? "Crew",
        memberNames: choice.memberIds.map((id) => workers.find((worker) => worker.id === id)?.fullName ?? "Worker"),
        memberIds: choice.memberIds,
        travelFrom: info.fromLabel,
        travelMiles: info.miles,
        travelFee: travelFeeAmount,
        total,
        dueNow: split.now,
        balance: split.later,
        tie: choice.distanceTie,
      });
    }
  }
  return slots;
}

function placeOnSlot(job: JobRecord, settings: Settings, slot: SlotOption) {
  job.crewId = slot.crewId;
  job.workerIds = slot.memberIds;
  job.assignedBy = "auto";
  job.scheduledDate = slot.date;
  job.scheduledDates = slot.dates.length > 0 ? slot.dates : [slot.date];
  job.startMin = slot.startMin;
  if (!job.ownerPriced) job.onsiteMinutes = onsiteMinutes(job.service, job.params, settings);
  const tie = slot.tie ? "; tie, fewer jobs that day" : "";
  job.assignNote = `Auto-assigned: ${slot.crewName} (closest, ${slot.travelMiles.toFixed(1)} mi${tie})`;
  applyQuote(job, settings, slot.travelMiles, slot.travelFrom, job.travelSource || "straight-line");
}

async function recalculateDays(repo: Repository, settings: Settings, dates: string[], crewId: string) {
  for (const date of [...new Set(dates)]) await recalculateDay(repo, settings, date, crewId);
}

async function recalculateDay(repo: Repository, settings: Settings, date: string, crewId: string) {
  const jobs = await repo.listJobs();
  const dayJobs = jobs
    .filter((job) => jobOnDate(job, date) && job.crewId === crewId && job.startMin != null && blocksSchedule(job.status))
    .sort((a, b) => (a.startMin ?? 0) - (b.startMin ?? 0));
  for (const job of dayJobs) {
    if (job.travelLocked) continue;
    const prev = previousJob(dayJobs, crewId, job.startMin ?? 0);
    const measured = prev
      ? await measureLeg(repo, settings, pointOf(prev), pointOf(job))
      : await measureLeg(repo, settings, "shop", pointOf(job));
    applyQuote(job, settings, measured.miles, measured.fromLabel, measured.source);
    await repo.saveJob(job, { skipOverlap: true });
  }
}

function screenJob(job: JobRecord, settings: Settings, aiNote: string | null): ScreenFlag {
  const flag = classify(job.service, job.description, job.params, licenseEstimate({ scope: job.scope, lines: job.lines, assumptions: job.assumptions, total: job.total }), settings);
  if (flag.level === "ok" && aiNote) {
    return {
      level: "review",
      trade: "Possible license (AI screen)",
      why: aiNote,
      rule: "The keyword screen found nothing, and the AI screen asked for a person to look. Prices still come from the rate table.",
    };
  }
  if (aiNote && flag.level !== "ok") {
    return { ...flag, why: `${flag.why} AI note: ${aiNote}` };
  }
  return flag;
}

/** Listed notes need OpenAI. Unlisted quotes can use Claude or OpenAI. One reservation either way. */
function quoteHasModelKey(service: ServiceId): boolean {
  if (PREAPPROVED.includes(service)) return Boolean(process.env.OPENAI_API_KEY);
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);
}

/** Reserve a model call only when a key is set. A missing usage table skips the model. */
async function quoteAiMode(repo: Repository, customerId: string, service: ServiceId): Promise<AiMode> {
  if (!quoteHasModelKey(service)) return "fallback";
  try {
    const reservation = await repo.reserveAiCall(customerId, todayDetroit());
    return aiModeFromReservation(true, Boolean(process.env.VITEST), reservation.allowed);
  } catch (error) {
    console.error("[ai] usage counter unavailable, skipping the model", error);
    return "capped";
  }
}

export async function createQuote(
  repo: Repository,
  actor: Actor,
  input: {
    service: ServiceId;
    description: string;
    params: QuoteParams;
    differentSite: boolean;
    jobSiteAddress: string;
    urgent: boolean;
    pickup: boolean;
    preferredWorkerId: string | null;
    photos: { id: string; name: string }[];
  },
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "customer" && actor.role !== "owner") return fail("Sign in as a customer to request work.");
    const user = await repo.getUser(actor.id);
    if (!user) return fail("Account not found.");
    if (!user.fullName.trim() || !user.phone.trim() || !user.billingAddress.trim() || !/^\d{5}$/.test(user.billingZip)) {
      return fail("Add your name, phone, and billing address, including the ZIP, before you request a quote.");
    }
    if (!SERVICE_IDS.includes(input.service)) return fail("Pick a service.");
    const description = input.description.trim();
    if (description.length < 8) return fail("Describe the job in a sentence or two.");
    if (input.photos.length > 6) return fail("You can attach up to 6 photos.");

    const jobSiteAddress = input.differentSite ? input.jobSiteAddress.trim() : user.billingAddress;
    const zips = await repo.listZips();
    const area = areaCheck(input.differentSite ? jobSiteAddress : user.billingZip || user.billingAddress, zips);
    if (!area.found) return fail("Add a 5-digit ZIP to the job site address.");

    const settings = await repo.getSettings();
    let lat = area.lat;
    let lng = area.lng;
    const geocoded = await geocodeAddress(repo, jobSiteAddress);
    if (geocoded) {
      lat = geocoded.lat;
      lng = geocoded.lng;
    }
    const measured = await measureLeg(repo, settings, "shop", {
      address: jobSiteAddress,
      lat,
      lng,
      zipMiles: area.milesFromCadillac,
    });

    const job: JobRecord = {
      id: randomUUID(),
      customerId: user.id,
      customerName: user.fullName,
      customerEmail: user.email,
      customerPhone: user.phone,
      service: input.service,
      description,
      params: { ...DEFAULT_PARAMS, ...input.params },
      billingAddress: user.billingAddress,
      jobSiteAddress,
      differentSite: input.differentSite,
      jobZip: area.zip,
      county: area.county,
      city: area.city,
      areaAuto: area.auto,
      areaLabel: area.label,
      areaDetail: area.detail,
      jobLat: lat,
      jobLng: lng,
      zipMiles: area.milesFromCadillac,
      scope: "",
      lines: [],
      assumptions: [],
      total: 0,
      amountDueNow: 0,
      balanceDue: 0,
      payRule: "",
      licenseLevel: "ok",
      licenseTrade: "",
      licenseWhy: "",
      licenseRule: "",
      referralNote: "",
      urgent: input.urgent && input.service !== "helper",
      pickup: input.pickup && input.service !== "helper",
      photos: input.photos.slice(0, 6),
      preferredWorkerId: input.preferredWorkerId,
      crewId: null,
      workerIds: [],
      assignedBy: null,
      assignNote: "",
      scheduledDate: null,
      startMin: null,
      onsiteMinutes: onsiteMinutes(input.service, { ...DEFAULT_PARAMS, ...input.params }, settings),
      driveMinutes: 0,
      reserveStartMin: null,
      reserveEndMin: null,
      travelMiles: null,
      travelFrom: "",
      travelFee: 0,
      travelLocked: false,
      travelSource: measured.source,
      status: "quoted",
      priorStatus: null,
      holdUntil: null,
      invoiceNumber: null,
      paypalOrderId: null,
      completionNote: "",
      problemNote: "",
      priceChanges: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const mode = await quoteAiMode(repo, user.id, input.service);
    if (PREAPPROVED.includes(input.service)) {
      applyQuote(job, settings, measured.miles, measured.fromLabel, measured.source);
      const ai = await readJobDescription(input.service, description, { allowModel: mode === "model" });
      job.assumptions = mergeListedAssumptions(input.service, job.assumptions, ai);
      const flag = screenJob(job, settings, ai.licenseNote);
      job.licenseLevel = flag.level;
      job.licenseTrade = flag.trade;
      job.licenseWhy = flag.why;
      job.licenseRule = flag.rule;
      if (flag.level !== "ok") job.status = "scope_review";
      else if (!area.auto) job.status = "pending_area";
      else job.status = "quoted";
    } else {
      const library = await repo.listLibrary();
      const match = await matchUnlistedJob(description, library, { allowModel: mode === "model" });
      const priced = priceUnlisted({
        items: match.selection.items,
        estimatedHours: match.selection.estimatedHours,
        materials: match.selection.materials,
        confidence: match.selection.confidence,
        vague: match.selection.vague,
        reasoning: match.reasoning,
        assumptions: match.assumptions.filter((note) => noteFitsService(input.service, note)),
        zip: area.zip,
        county: area.county,
        settings,
        library,
        miles: measured.miles,
        travelFrom: measured.fromLabel,
        milesAreEstimate: measured.source !== "openrouteservice" && measured.source !== "osrm",
        urgent: job.urgent,
        pickup: job.pickup,
      });
      const split = splitPayment(priced.total, settings.depositThreshold);
      job.scope = priced.scope;
      job.lines = priced.lines;
      job.assumptions = priced.assumptions;
      job.total = priced.total;
      job.amountDueNow = split.now;
      job.balanceDue = split.later;
      job.payRule = split.rule;
      job.travelMiles = measured.miles;
      job.travelFrom = measured.fromLabel;
      job.travelFee = priced.lines.find((item) => item.kind === "travel")?.amount ?? 0;
      job.travelSource = measured.source;
      job.driveMinutes = driveMinutes(measured.miles, settings.driveFactor, settings.drivePadMinutes);
      job.quoteMeta = priced.quoteMeta;
      job.params = { ...job.params, hours: priced.quoteMeta.estimatedHours };
      job.onsiteMinutes = onsiteMinutes(job.service, job.params, settings);
      const flag = classify(
        job.service,
        job.description,
        job.params,
        licenseEstimate({ scope: job.scope, lines: job.lines, assumptions: job.assumptions, total: job.total }),
        settings,
      );
      const hardRefer = flag.level === "refer";
      const catchAll = flag.trade === "Not on the pre-approved list";
      const capped = mode === "capped";
      const book = priced.quoteMeta.bookable && !hardRefer && !match.licenseConcern && !capped;
      if (!book) {
        job.status = "scope_review";
        job.referralNote = "";
        const reasons = priced.quoteMeta.reviewReasons;
        const withCap = capped ? [...reasons, "Daily AI quote limit reached."] : reasons;
        if (hardRefer || (flag.level === "review" && !catchAll)) {
          job.licenseLevel = flag.level;
          job.licenseTrade = flag.trade;
          job.licenseWhy = [flag.why, ...withCap].filter(Boolean).join(" ");
          job.licenseRule = flag.rule;
        } else if (match.licenseConcern) {
          job.licenseLevel = "review";
          job.licenseTrade = "Possible license (AI screen)";
          job.licenseWhy = [match.licenseConcern, ...(capped ? ["Daily AI quote limit reached."] : [])].filter(Boolean).join(" ");
          job.licenseRule = "The cost library priced the job, and the AI asked for a person to look.";
        } else if (capped && reasons.length === 0) {
          job.licenseLevel = "review";
          job.licenseTrade = "Daily AI quote limit";
          job.licenseWhy = "The daily AI quote limit was reached. This price is the keyword estimate, and it waits for the owner.";
          job.licenseRule = "AI spending cap. Unlisted jobs go to owner review until the next day or the cap is raised.";
        } else {
          job.licenseLevel = "review";
          job.licenseTrade = withCap[0] ?? "Owner review";
          job.licenseWhy = withCap.join(" ");
          job.licenseRule = "Cost library. Low confidence or a vague scope is reviewed before anyone can book.";
        }
      } else {
        job.licenseLevel = "ok";
        job.licenseTrade = "Cost library";
        job.licenseWhy = "Priced from the cost library and checked against the labor minimum.";
        job.licenseRule = "Dale's rule";
        job.status = area.auto ? "quoted" : "pending_area";
      }
    }

    const saved = await repo.saveJob(job, { skipOverlap: true });
    if (saved.status === "scope_review") {
      const ownerEstimate = saved.quoteMeta
        ? ` Saved estimate ${usd(saved.quoteMeta.rangeLow)} to ${usd(saved.quoteMeta.rangeHigh)}.`
        : "";
      const referral =
        saved.quoteMeta?.referralEstimate != null ? ` Referral estimate ${usd(saved.quoteMeta.referralEstimate)}.` : "";
      await notify(
        repo,
        settings,
        "approval",
        `Needs your review: ${saved.licenseTrade}`,
        `${user.fullName}: "${description}". ${saved.licenseWhy}${referral}${ownerEstimate}`,
        saved.id,
      );
      await mail(
        repo,
        user.email,
        "Thanks. We're reviewing your request",
        `Hi ${user.fullName}, thanks for the details. ${REVIEW_WAIT}${emailFooter(settings)}`,
        saved.id,
      );
    }
    return { ok: true, data: saved };
  });
}

export async function listOpenSlots(repo: Repository, actor: Actor, jobId: string): Promise<Ok<SlotOption[]> | Err> {
  return repo.run(async () => {
    await releaseExpired(repo);
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (actor.role === "customer" && job.customerId !== actor.id) return fail("That job belongs to another customer.");
    if (!["quoted", "released", "pending_area"].includes(job.status)) {
      return fail("This job isn't ready for a time yet.");
    }
    if (job.licenseLevel !== "ok" && job.status !== "pending_area") {
      return fail("We're still reviewing whether we can do this work.");
    }
    const settings = await repo.getSettings();
    const slots = await buildSlots(repo, job, settings);
    return { ok: true, data: slots };
  });
}

/**
 * Why a requested time can't be held, in words the owner can act on: the open times
 * that day, or the next open day. Nothing is "taken" here; the crew's hours, the drive,
 * and the jobs already booked decide what's open.
 */
function whyNotOpen(slots: SlotOption[], when: { date: string; startMin: number } | "earliest"): string {
  if (slots.length === 0) return "Nothing in the next two weeks fits this job.";
  if (when === "earliest") return "That time was just taken. Pick another.";
  const sameDay = [...new Set(slots.filter((item) => item.date === when.date).map((item) => item.startMin))].sort((a, b) => a - b);
  if (sameDay.length > 0) {
    const shown = sameDay.slice(0, 8).map(formatMinutes).join(", ");
    // Times end in "a.m." or "p.m.", which already closes the sentence.
    return `${formatMinutes(when.startMin)} isn't open on ${formatDate(when.date)} with the crew's hours and the drive. Open that day: ${shown}${sameDay.length > 8 ? " and later" : ""}`;
  }
  return `Nothing is open on ${formatDate(when.date)}. The next open time is ${formatDateRange(slots[0].dates)} at ${formatMinutes(slots[0].startMin)}`;
}

export async function holdSlot(
  repo: Repository,
  actor: Actor,
  jobId: string,
  when: { date: string; startMin: number } | "earliest",
  /** Owner only: hold the time longer than the usual window, for a customer who pays by mail or on the day. */
  opts: { holdHours?: number } = {},
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    try {
      await releaseExpired(repo);
      const job = await repo.getJob(jobId);
      if (!job) return fail("Job not found.");
      if (actor.role !== "owner" && job.customerId !== actor.id) return fail("That job belongs to another customer.");
      if (!["quoted", "released", "pending_area"].includes(job.status)) return fail("This job can't be booked from its current step.");
      if (job.licenseLevel !== "ok") return fail("We need to review this job before you can hold a time.");
      const settings = await repo.getSettings();
      const holdHours =
        actor.role === "owner" && opts.holdHours && Number.isFinite(opts.holdHours)
          ? Math.min(24 * 30, Math.max(1, Math.round(opts.holdHours)))
          : settings.holdHours;
      const slots = await buildSlots(repo, job, settings);
      const slot = when === "earliest" ? slots[0] : slots.find((item) => item.date === when.date && item.startMin === when.startMin);
      if (!slot) return fail(whyNotOpen(slots, when));
      const paidSoFar = amountPaid(await repo.listPayments(job.id), job.id);
      const paidUpFront = prepaid(job, paidSoFar);
      placeOnSlot(job, settings, slot);
      const tentative = !job.areaAuto;
      if (tentative) {
        job.status = "pending_area";
        job.holdUntil = null;
        job.assignNote = `${job.assignNote} We'll hold this time once we approve the address. The payment window starts then.`.trim();
      } else if (paidUpFront) {
        // The booking payment is already in, so there is nothing to hold for: it's booked.
        job.status = "booked";
        job.holdUntil = null;
      } else {
        job.status = "held";
        job.holdUntil = new Date(Date.now() + holdHours * 3600 * 1000).toISOString();
      }
      const saved = await repo.saveJob(job, { issueInvoice: (job.status === "held" || job.status === "booked") && job.invoiceNumber == null });
      if (saved.crewId && saved.scheduledDate) await recalculateDays(repo, settings, jobDates(saved), saved.crewId);
      const fresh = (await repo.getJob(saved.id)) ?? saved;
      if (fresh.status === "booked") {
        const when = jobDates(fresh).length > 1 ? `${formatDateRange(jobDates(fresh))}, starting ${formatMinutes(fresh.startMin || 0)} each day` : `${formatDate(fresh.scheduledDate || "")} at ${formatMinutes(fresh.startMin || 0)}`;
        await mail(
          repo,
          fresh.customerEmail,
          `You're booked: ${formatDateRange(jobDates(fresh))} at ${formatMinutes(fresh.startMin || 0)}`,
          `Hi ${fresh.customerName}, ${fresh.scope} is booked for ${when}. Invoice #${fresh.invoiceNumber}. You've already paid, so nothing more is due now.${fresh.balanceDue > 0 ? ` The ${usd(fresh.balanceDue)} balance is due when the work is finished.` : ""} If you cancel or reschedule before work starts, we keep ${usd(settings.cancelFee)} and refund the rest.\n\nYour job: ${customerLink(fresh)}\n${LOCKED_PRICE}${emailFooter(settings)}`,
          fresh.id,
        );
        await notify(
          repo,
          settings,
          "pay",
          `Booked (paid earlier): ${formatDateRange(jobDates(fresh))} at ${formatMinutes(fresh.startMin || 0)}`,
          `${fresh.customerName} (${fresh.customerPhone}) booked ${fresh.scope} at ${fresh.jobSiteAddress}. Invoice #${fresh.invoiceNumber}. Paid up front; nothing more is due now.`,
          fresh.id,
        );
      } else if (fresh.status === "held") {
        const payLink = customerLink(fresh);
        const when = jobDates(fresh).length > 1 ? `${formatDateRange(jobDates(fresh))}, starting ${formatMinutes(fresh.startMin || 0)} each day,` : `${formatDate(fresh.scheduledDate || "")} at ${formatMinutes(fresh.startMin || 0)}`;
        // After a part payment, what's due is the rest of the amount to book, not the whole of it.
        const share = bookingShare(fresh, paidSoFar);
        const online = onlinePay(settings);
        const howToPay = online.kind !== "none"
          ? `Pay ${usd(fresh.amountDueNow)} (${share}) within ${holdHours} hours to keep this time.\n\nPay here${fresh.ownerPriced ? " (no sign-in needed; your agreement and invoice are on the same page)" : ""}: ${payLink}`
          : `${usd(fresh.amountDueNow)} (${share}) is due within ${holdHours} hours to keep this time. We'll contact you to take the payment.\n\n${fresh.ownerPriced ? "Your agreement and invoice: " : "Your quote: "}${payLink}`;
        await mail(
          repo,
          fresh.customerEmail,
          `Your time is held for ${holdHours} hours`,
          `Hi ${fresh.customerName}, we're holding ${when} for ${fresh.scope}. Invoice #${fresh.invoiceNumber}. The total is ${usd(fresh.total)}. ${howToPay}\n${fresh.balanceDue > 0 ? `The ${usd(fresh.balanceDue)} balance is due when the work is finished.` : ""}\n${LOCKED_PRICE}${emailFooter(settings)}`,
          fresh.id,
        );
        if (fresh.ownerPriced && !fresh.docSentAt && fresh.customerEmail.trim()) {
          // That email carried the contract link, so the contract page can say when it went out.
          fresh.docSentAt = new Date().toISOString();
          await repo.saveJob(fresh, { skipOverlap: true });
        }
        await notify(
          repo,
          settings,
          "pay",
          `Time held, waiting on payment: ${formatDateRange(jobDates(fresh))} at ${formatMinutes(fresh.startMin || 0)}`,
          `${fresh.customerName} (${fresh.customerPhone}) held ${fresh.scope} at ${fresh.jobSiteAddress}. Invoice #${fresh.invoiceNumber}. ${usd(fresh.amountDueNow)} is due within ${holdHours} hours or the time is released.${online.kind === "paypal" ? "" : online.kind === "link" ? " A payment through your pay link doesn't mark itself: when it shows in 4Front, tap Mark card paid on the job page." : " Online payment isn't set up, so collect it yourself and mark it paid on the job page."}`,
          fresh.id,
        );
      } else {
        await notify(
          repo,
          settings,
          "approval",
          `Area review: ${fresh.jobZip} ${fresh.city}`,
          `${fresh.customerName} requested ${fresh.scope}. ${fresh.areaDetail}`,
          fresh.id,
        );
        await mail(
          repo,
          fresh.customerEmail,
          "We received your time request",
          `Hi ${fresh.customerName}, we'll look at ${fresh.jobSiteAddress} before the payment window starts.${fresh.scheduledDate ? ` You asked for ${formatDate(fresh.scheduledDate)} at ${formatMinutes(fresh.startMin || 0)}.` : ""}${emailFooter(settings)}`,
          fresh.id,
        );
      }
      return { ok: true, data: fresh };
    } catch (error) {
      if (error instanceof SlotTakenError) return fail(error.message);
      throw error;
    }
  });
}

export async function releaseHold(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (actor.role !== "owner" && job.customerId !== actor.id) return fail("That job belongs to another customer.");
    if (job.status !== "held" && !(job.status === "pending_area" && job.scheduledDate)) return fail("There isn't a hold to release.");
    const crewId = job.crewId;
    const dates = jobDates(job);
    clearSchedule(job);
    if (job.status === "held") job.status = "released";
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    if (crewId && dates.length > 0) await recalculateDays(repo, settings, dates, crewId);
    return { ok: true, data: (await repo.getJob(saved.id)) ?? saved };
  });
}

export async function payJob(
  repo: Repository,
  actor: Actor,
  jobId: string,
  method: PaymentRecord["method"],
  paypalCaptureId: string | null = null,
  /** Extra wording for the payment row and the owner notice, such as a PayPal capture that is still pending. */
  opts: { note?: string } = {},
): Promise<Ok<JobRecord> | Err> {
  const extra = opts.note ? ` ${opts.note}` : "";
  return repo.run(async () => {
    await releaseExpired(repo);
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (method !== "paypal" && actor.role !== "owner") return fail("Only the owner can mark cash, a check or a card payment as paid.");
    if (actor.role === "customer" && job.customerId !== actor.id) return fail("That job belongs to another customer.");
    if (actor.role === "worker") return fail("Crew members don't record payments.");
    const payments = await repo.listPayments(jobId);
    if (paypalCaptureId && payments.some((payment) => payment.paypalCaptureId === paypalCaptureId)) {
      return { ok: true, data: job };
    }
    const settings = await repo.getSettings();
    // A part payment recorded earlier means this one is the rest of the amount to book, not the whole of it.
    const partBefore = amountPaid(payments, jobId) > 0;
    if (unscheduledFirm(job) && job.amountDueNow > 0) {
      // Paying first: the price locks now and the time comes later, from the open times.
      const kind = job.balanceDue > 0 ? "deposit" : "full";
      const words = bookingPaymentWords(kind, partBefore);
      await repo.savePayment({
        id: randomUUID(),
        jobId,
        kind,
        amount: job.amountDueNow,
        method,
        status: "paid",
        closed: false,
        note: `${words.note}, before a time was picked.${extra}`,
        paypalCaptureId,
        createdAt: new Date().toISOString(),
      });
      const dueNow = job.amountDueNow;
      job.amountDueNow = 0;
      job.status = "quoted";
      job.travelLocked = true;
      const saved = await repo.saveJob(job, { issueInvoice: job.invoiceNumber == null, skipOverlap: true });
      await mail(
        repo,
        saved.customerEmail,
        `Receipt for invoice #${saved.invoiceNumber}: ${usd(dueNow)} paid. Pick a time when you're ready`,
        `Hi ${saved.customerName}, we received ${usd(dueNow)} by ${paidWith(method)} for ${saved.scope}. Your price is locked at ${usd(saved.total)}. ${saved.balanceDue > 0 ? `The ${usd(saved.balanceDue)} balance is due when the work is finished. ` : "You're paid in full. "}Pick a time whenever suits you, or we'll set one together: ${customerLink(saved)}\n\nIf you cancel before work starts, we keep ${usd(settings.cancelFee)} and refund the rest.\n${LOCKED_PRICE}${emailFooter(settings)}`,
        saved.id,
      );
      await notify(
        repo,
        settings,
        "pay",
        `Payment received: ${usd(dueNow)} ${words.title}, needs a time`,
        `${saved.scope}; ${method}. No time picked yet: pick one on the job page or let the customer choose.${saved.balanceDue > 0 ? ` ${usd(saved.balanceDue)} balance due when the work is finished.` : ""}${extra}`,
        saved.id,
      );
      return { ok: true, data: saved };
    }
    if (job.status === "held") {
      if (job.holdUntil && new Date(job.holdUntil).getTime() <= Date.now()) {
        return fail("That hold expired. Pick a new time.");
      }
      const kind = job.balanceDue > 0 ? "deposit" : "full";
      const words = bookingPaymentWords(kind, partBefore);
      await repo.savePayment({
        id: randomUUID(),
        jobId,
        kind,
        amount: job.amountDueNow,
        method,
        status: "paid",
        closed: false,
        note: `${words.note}.${extra}`,
        paypalCaptureId,
        createdAt: new Date().toISOString(),
      });
      const dueNow = job.amountDueNow;
      job.amountDueNow = 0;
      job.status = "booked";
      job.holdUntil = null;
      job.travelLocked = true;
      const saved = await repo.saveJob(job, { skipOverlap: true });
      await mail(
        repo,
        saved.customerEmail,
        `Receipt for invoice #${saved.invoiceNumber}: ${usd(dueNow)} paid, you're booked`,
        `Hi ${saved.customerName}, we received ${usd(dueNow)} by ${paidWith(method)} for ${saved.scope}${saved.scheduledDate ? ` on ${formatDateRange(jobDates(saved))} at ${formatMinutes(saved.startMin || 0).replace(/\.$/, "")}` : ""}. ${saved.balanceDue > 0 ? `The ${usd(saved.balanceDue)} balance is due when the work is finished. ` : "You're paid in full. "}If you cancel or reschedule before work starts, we keep ${usd(settings.cancelFee)} and refund the rest.\n${LOCKED_PRICE}${emailFooter(settings)}`,
        saved.id,
      );
      await notify(
        repo,
        settings,
        "pay",
        `Payment received: ${usd(dueNow)} ${words.title}`,
        `${saved.scope}; ${method}. ${saved.balanceDue > 0 ? `${usd(saved.balanceDue)} balance due when the work is finished.` : "Paid in full."}${extra}`,
        saved.id,
      );
      return { ok: true, data: saved };
    }
    if (job.status === "booked" && job.amountDueNow > 0) {
      const due = job.amountDueNow;
      await repo.savePayment({
        id: randomUUID(),
        jobId,
        kind: "deposit",
        amount: due,
        method,
        status: "paid",
        closed: false,
        note: `Extra due after an on-site price change.${extra}`,
        paypalCaptureId,
        createdAt: new Date().toISOString(),
      });
      job.amountDueNow = 0;
      const saved = await repo.saveJob(job, { skipOverlap: true });
      await mail(
        repo,
        saved.customerEmail,
        `Receipt for invoice #${saved.invoiceNumber}: ${usd(due)} received`,
        `Hi ${saved.customerName}, we received ${usd(due)} by ${paidWith(method)} for the new price on ${saved.scope}. The total is ${usd(saved.total)}.${saved.balanceDue > 0 ? ` ${usd(saved.balanceDue)} is still due when the work is finished.` : " Nothing else is due right now."}\n${LOCKED_PRICE}${emailFooter(settings)}`,
        saved.id,
      );
      await notify(repo, settings, "pay", `Payment received: ${usd(due)} after a price change`, `${saved.scope}; ${method}.${extra}`, saved.id);
      return { ok: true, data: saved };
    }
    if (job.status === "balance_due") {
      // Part of the balance may already be in; this payment is then the rest of it.
      const balanceStarted = payments.some((payment) => payment.kind === "balance" && payment.status === "paid" && !payment.closed);
      await repo.savePayment({
        id: randomUUID(),
        jobId,
        kind: "balance",
        amount: job.balanceDue,
        method,
        status: "paid",
        closed: false,
        note: `${balanceStarted ? "Rest of the balance" : "Balance"}.${extra}`,
        paypalCaptureId,
        createdAt: new Date().toISOString(),
      });
      const paid = job.balanceDue;
      const invoiceForDoneWork = invoiceOnly(job);
      job.balanceDue = 0;
      job.amountDueNow = 0;
      job.status = "completed";
      const saved = await repo.saveJob(job, { skipOverlap: true });
      if (invoiceForDoneWork) {
        // Written up after the work was done: this payment settles the whole invoice.
        await mail(
          repo,
          saved.customerEmail,
          `Receipt for invoice #${saved.invoiceNumber}: ${usd(paid)} paid`,
          `Hi ${saved.customerName}, we received ${usd(paid)} by ${paidWith(method)} for ${saved.scope}. Invoice #${saved.invoiceNumber} is paid in full. Thank you.\n\nYour receipt and invoice: ${customerLink(saved)}${emailFooter(settings)}`,
          saved.id,
        );
        await notify(repo, settings, "pay", `Payment received: ${usd(paid)} on invoice #${saved.invoiceNumber}`, `${saved.scope}; ${method}. Finished work, paid in full.${extra}`, saved.id);
        return { ok: true, data: saved };
      }
      await mail(
        repo,
        saved.customerEmail,
        `Receipt for invoice #${saved.invoiceNumber}: ${usd(paid)} balance paid`,
        `Hi ${saved.customerName}, we received your ${usd(paid)} balance by ${paidWith(method)} for ${saved.scope}. The job is paid in full (${usd(saved.total)}). We'd love a short review: ${jobUrl(saved.id)}${emailFooter(settings)}`,
        saved.id,
      );
      await notify(repo, settings, "pay", `Payment received: ${usd(paid)} balance`, `${saved.scope}; ${method}. Job is fully paid.${extra}`, saved.id);
      return { ok: true, data: saved };
    }
    return fail("Nothing is due on this job right now.");
  });
}

/** The same amount by the same method inside this window is taken as a double tap, not a second payment. */
const SAME_PAYMENT_WINDOW_MS = 60_000;

/** Dollars typed by the owner: digits, with or without cents. */
const TYPED_DOLLARS = /^(\d+(\.\d{0,2})?|\.\d{1,2})$/;

export type RecordedPayment = {
  job: JobRecord;
  /** What was recorded, in dollars. */
  amount: number;
  /** True when it was exactly what was due now, so it took the usual path (see payJob). */
  usual: boolean;
};

/**
 * Owner only: record cash, a check, or a card or bank payment that came in through the pay
 * link, for the amount the customer actually paid.
 *
 * Exactly what is due now is the usual payment and goes through payJob. Any other amount,
 * up to everything still owed on the job, is recorded as it is: it comes off what is due
 * now first, and anything past that comes off the balance. A job with nothing due now can
 * take a payment toward its balance early. The job only moves on (price locked and waiting
 * for a time, or a held time booked) once what was due now is covered in full.
 */
export async function recordPayment(
  repo: Repository,
  actor: Actor,
  jobId: string,
  method: OwnerPayMethod,
  amountRaw: string,
): Promise<Ok<RecordedPayment> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can mark cash, a check or a card payment as paid.");
    await releaseExpired(repo);
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    const refusal = ownerPaymentRefusal(job);
    if (refusal) return fail(refusal);
    const dueNow = amountPayable(job);
    const owed = amountOwed(job);
    if (owed <= 0) return fail("Nothing is owed on this job.");
    const typed = amountRaw.replace(/[$,\s]/g, "");
    if (!typed) return fail("Type the amount you received.");
    if (!TYPED_DOLLARS.test(typed)) return fail("Type the amount in dollars, such as 250 or 250.50.");
    const amount = roundCents(Number(typed));
    if (amount <= 0) return fail("Type an amount above zero.");
    if (amount > owed) return fail(`That's more than the ${usd(owed)} still owed on this job.`);

    const payments = await repo.listPayments(jobId);
    const cents = Math.round(amount * 100);
    const justRecorded = payments.some(
      (payment) =>
        payment.kind !== "refund" &&
        !payment.closed &&
        payment.method === method &&
        Math.round(payment.amount * 100) === cents &&
        Date.now() - new Date(payment.createdAt).getTime() < SAME_PAYMENT_WINDOW_MS,
    );
    if (justRecorded) {
      return fail(`${usd(amount)} by ${paidWith(method)} was recorded on this job a moment ago, so it wasn't added twice. If this is a second payment of the same amount, record it again in a minute.`);
    }

    if (dueNow > 0 && cents === Math.round(dueNow * 100)) {
      const paid = await payJob(repo, actor, jobId, method, null);
      return paid.ok ? { ok: true, data: { job: paid.data, amount, usual: true } } : paid;
    }

    const settings = await repo.getSettings();
    const paidBefore = amountPaid(payments, jobId);
    const atBalance = job.status === "balance_due";
    const noTimeYet = unscheduledFirm(job);
    const wasHeld = job.status === "held";
    const hadBalance = !atBalance && job.balanceDue > 0;
    // What is due now is covered first; anything past it comes off the balance.
    const towardNow = roundCents(Math.min(amount, dueNow));
    const towardBalance = roundCents(amount - towardNow);
    if (atBalance) {
      job.balanceDue = roundCents(Math.max(0, job.balanceDue - amount));
    } else {
      job.amountDueNow = roundCents(Math.max(0, job.amountDueNow - towardNow));
      job.balanceDue = roundCents(Math.max(0, job.balanceDue - towardBalance));
    }
    // Only a payment larger than what was due now gets here with it fully covered.
    const coveredNow = !atBalance && dueNow > 0 && towardNow === dueNow;
    if (noTimeYet || wasHeld) {
      // Money in locks the price, exactly as paying the whole amount to book does.
      job.travelLocked = true;
      if (coveredNow && noTimeYet) job.status = "quoted";
      if (coveredNow && wasHeld) {
        job.status = "booked";
        job.holdUntil = null;
      }
    }

    let kind: PaymentRecord["kind"];
    let note: string;
    if (atBalance) {
      kind = "balance";
      note = `Part payment. ${usd(job.balanceDue)} still due.`;
    } else if (towardNow > 0 && towardBalance > 0) {
      kind = "full";
      note = `Covers the ${usd(towardNow)} that was due now and ${usd(towardBalance)} of the balance.`;
    } else if (towardNow > 0) {
      kind = hadBalance ? "deposit" : "full";
      note = `Part payment. ${usd(job.amountDueNow)} still due${noTimeYet ? " to book" : wasHeld ? " to keep the time" : ""}.`;
    } else {
      kind = "balance";
      note = job.balanceDue > 0 ? `Toward the balance, paid early. ${usd(job.balanceDue)} left.` : "Balance, paid early.";
    }
    await repo.savePayment({
      id: randomUUID(),
      jobId,
      kind,
      amount,
      method,
      status: "paid",
      closed: false,
      note,
      paypalCaptureId: null,
      createdAt: new Date().toISOString(),
    });
    const saved = await repo.saveJob(job, { issueInvoice: job.invoiceNumber == null, skipOverlap: true });

    const paidNow = roundCents(paidBefore + amount);
    const stillNow = amountPayable(saved);
    const later = saved.status === "balance_due" ? 0 : roundCents(Math.max(0, saved.balanceDue));
    const why = saved.status === "held" ? " to keep your time" : unscheduledFirm(saved) ? " to book" : saved.status === "booked" ? " before work starts" : "";
    const standing =
      stillNow > 0
        ? `${usd(stillNow)} is still due${why}.${later > 0 ? ` The ${usd(later)} balance is due when the work is finished.` : ""}`
        : later > 0
          ? `${usd(later)} is left, due when the work is finished.`
          : `You're paid in full (${usd(saved.total)}). Thank you.`;
    // The running total only helps once there has been more than one payment.
    const soFar = paidBefore > 0 && paidNow < saved.total ? `That makes ${usd(paidNow)} paid of ${usd(saved.total)}. ` : "";
    const when = saved.scheduledDate
      ? jobDates(saved).length > 1
        ? `${formatDateRange(jobDates(saved))}, starting ${formatMinutes(saved.startMin || 0)} each day`
        : `${formatDate(saved.scheduledDate)} at ${formatMinutes(saved.startMin || 0).replace(/\.$/, "")}`
      : "";
    const next = !coveredNow ? "" : wasHeld && when ? ` You're booked for ${when}.` : noTimeYet ? " Your price is locked. Pick a time whenever suits you, or we'll set one together." : "";
    await mail(
      repo,
      saved.customerEmail,
      `Receipt for invoice #${saved.invoiceNumber}: ${usd(amount)} received`,
      `Hi ${saved.customerName}, we received ${usd(amount)} by ${paidWith(method)} for ${saved.scope}. ${soFar}${standing}${next}\n\nYour invoice and payments: ${customerLink(saved)}${emailFooter(settings)}`,
      saved.id,
    );
    // Covering what was due now and then some needs no label of its own; the detail line has the numbers.
    const what = atBalance || (towardNow > 0 && towardBalance === 0) ? " part payment" : towardNow === 0 ? " toward the balance" : "";
    const ownerStanding =
      stillNow > 0
        ? `${usd(stillNow)} still due now.${later > 0 ? ` ${usd(later)} balance due when the work is finished.` : ""}`
        : later > 0
          ? `${usd(later)} balance due when the work is finished.`
          : "Paid in full.";
    await notify(
      repo,
      settings,
      "pay",
      `Payment received: ${usd(amount)}${what}${coveredNow && noTimeYet ? ", needs a time" : ""}`,
      `${saved.scope}; ${method}. ${usd(paidNow)} paid of ${usd(saved.total)}. ${ownerStanding}${coveredNow && noTimeYet ? " No time picked yet: pick one on the job page or let the customer choose." : ""}`,
      saved.id,
    );
    return { ok: true, data: { job: saved, amount, usual: false } };
  });
}

async function requireWorkerOrOwner(repo: Repository, actor: Actor, job: JobRecord): Promise<string | null> {
  if (actor.role === "owner") return null;
  if (actor.role !== "worker" || !actor.workerId) return "Only the assigned crew can update this job.";
  const allowed = job.workerIds.includes(actor.workerId) || job.crewId != null;
  if (!allowed) return "This job isn't on your list.";
  const workers = await repo.listWorkers();
  const me = workers.find((worker) => worker.id === actor.workerId);
  if (job.workerIds.includes(actor.workerId) || (me && me.crewId === job.crewId)) return null;
  return "This job isn't on your list.";
}

export async function startWork(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    const denied = await requireWorkerOrOwner(repo, actor, job);
    if (denied) return fail(denied);
    if (job.status === "price_change") return fail("Work can't start until the customer approves the price change.");
    if (job.status !== "booked") return fail("Work can start once the job is booked and paid.");
    if (job.amountDueNow > 0) return fail("Work can't start until the extra amount is paid.");
    job.status = "in_progress";
    return { ok: true, data: await repo.saveJob(job, { skipOverlap: true }) };
  });
}

export async function completeWork(
  repo: Repository,
  actor: Actor,
  jobId: string,
  note: string,
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    const denied = await requireWorkerOrOwner(repo, actor, job);
    if (denied) return fail(denied);
    if (job.status !== "in_progress") return fail("Start the job before marking it complete.");
    // Finished means finished: any balance is due now. The customer can confirm the work
    // or report a problem afterward, but payment doesn't wait on either.
    job.status = job.balanceDue > 0 ? "balance_due" : "completed";
    job.completionNote = note.trim();
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    await mail(
      repo,
      saved.customerEmail,
      saved.balanceDue > 0 ? `Invoice #${saved.invoiceNumber}: the job is done, ${usd(saved.balanceDue)} is due` : `Invoice #${saved.invoiceNumber}: the job is done`,
      `Hi ${saved.customerName}, we finished ${saved.scope}.${saved.balanceDue > 0 ? ` The ${usd(saved.balanceDue)} balance is due now. Pay here: ${customerLink(saved)}` : " It's paid in full, thank you."}\n\nPlease look the work over. If anything doesn't seem right, just let us know and we'll come back until the job is done properly.\n\nYour job page: ${jobUrl(saved.id)}${emailFooter(settings)}`,
      saved.id,
    );
    await notify(
      repo,
      settings,
      "done",
      saved.balanceDue > 0 ? `Work complete: ${usd(saved.balanceDue)} balance now due` : "Work complete: paid in full",
      `${saved.scope}. The crew marked the job finished.${saved.balanceDue > 0 ? ` The customer was asked to pay the ${usd(saved.balanceDue)} balance.` : " Nothing more is owed."}`,
      saved.id,
    );
    return { ok: true, data: saved };
  });
}

/** Where a sign-off can be taken: once the work is underway, and any time after it's finished. */
export const SIGN_OFF_STATUSES: JobStatus[] = ["in_progress", "awaiting_approval", "balance_due", "completed", "reviewed"];

/**
 * On-site sign-off. A crew member hands their phone to whoever is at the job, often a store
 * manager on a maintenance job, who types their name and confirms the work was completed
 * properly to their knowledge. It never changes what is owed; it's a record that goes on the
 * invoice, and the customer is told when someone other than them signed.
 */
export async function recordSignOff(
  repo: Repository,
  actor: Actor,
  jobId: string,
  input: { name: string; title: string; note: string },
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    const denied = await requireWorkerOrOwner(repo, actor, job);
    if (denied) return fail(denied);
    if (!SIGN_OFF_STATUSES.includes(job.status)) return fail("A sign-off comes once the work is underway or finished.");
    if ((job.signOffs ?? []).length >= 10) return fail("This job already has plenty of sign-offs.");
    const name = input.name.replace(/\s+/g, " ").trim();
    if (name.length < 2) return fail("Enter the name of the person signing off.");
    if (name.length > 80) return fail("That name is too long.");
    const title = input.title.replace(/\s+/g, " ").trim().slice(0, 60);
    const note = input.note.trim().slice(0, 500);
    job.signOffs = [...(job.signOffs ?? []), { name, title, via: "crew_phone", at: new Date().toISOString(), note }];
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    const who = title ? `${name}, ${title}` : name;
    const what = saved.scope || "the work";
    await notify(
      repo,
      settings,
      "done",
      `Signed off on site: ${saved.scope || "job"}`,
      `${who} confirmed that ${what} at ${saved.jobSiteAddress} was completed properly.${note ? ` Their note: ${note}` : ""}`,
      saved.id,
    );
    // A maintenance company wants to know their site signed off. A homeowner who signed themselves doesn't need telling.
    if (name.toLowerCase() !== saved.customerName.trim().toLowerCase()) {
      await mail(
        repo,
        saved.customerEmail,
        `${saved.invoiceNumber ? `Invoice #${saved.invoiceNumber}: ` : ""}work signed off on site`,
        `Hi ${saved.customerName}, ${who} signed off on site that ${what} at ${saved.jobSiteAddress} was completed properly.${note ? `\n\nTheir note: ${note}` : ""}\n\nYour copy, with the sign-off on it: ${customerLink(saved)}${emailFooter(settings)}`,
        saved.id,
      );
    }
    return { ok: true, data: saved };
  });
}

export async function approveWork(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (actor.role !== "owner" && job.customerId !== actor.id) return fail("Only the customer can confirm the work.");
    if (!["awaiting_approval", "balance_due", "completed", "reviewed"].includes(job.status)) return fail("The work isn't finished yet.");
    // Jobs finished before payment stopped waiting on approval may still sit here; move them along.
    if (job.status === "awaiting_approval") job.status = job.balanceDue > 0 ? "balance_due" : "completed";
    const already = (job.signOffs ?? []).some((entry) => entry.via === "job_page");
    if (actor.role === "customer" && !already) {
      job.signOffs = [...(job.signOffs ?? []), { name: job.customerName, via: "job_page", at: new Date().toISOString(), note: "" }];
    }
    return { ok: true, data: await repo.saveJob(job, { skipOverlap: true }) };
  });
}

export async function reportProblem(repo: Repository, actor: Actor, jobId: string, note: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (job.customerId !== actor.id && actor.role !== "owner") return fail("You can't report a problem on this job.");
    if (!["awaiting_approval", "balance_due", "in_progress", "completed", "reviewed"].includes(job.status)) return fail("You can report a problem once the work is underway or finished.");
    job.priorStatus = job.status;
    job.status = "disputed";
    job.problemNote = note.trim();
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    await notify(repo, settings, "approval", "Customer reported a problem", `${saved.customerName} on ${saved.scope}: ${saved.problemNote || "No note."}`, saved.id);
    return { ok: true, data: saved };
  });
}

export async function resumeAfterProblem(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can clear a problem report.");
    const job = await repo.getJob(jobId);
    if (!job || job.status !== "disputed") return fail("This job doesn't have an open problem.");
    job.status = job.priorStatus && job.priorStatus !== "disputed" && job.priorStatus !== "cancel_requested" ? job.priorStatus : job.balanceDue > 0 ? "balance_due" : "completed";
    job.priorStatus = null;
    return { ok: true, data: await repo.saveJob(job, { skipOverlap: true }) };
  });
}

function closePayments(payments: PaymentRecord[]) {
  return payments.map((payment) => ({ ...payment, closed: true }));
}

function lineBlock(job: JobRecord): string {
  return [...job.lines.map((line) => `${line.label}: ${usd(line.amount)}`), `Total: ${usd(job.total)}`].join("\n");
}

function closePriceChange(job: JobRecord, outcome: PriceChangeOutcome, fallbackReason: string) {
  const changes = [...(job.priceChanges ?? [])];
  let pendingAt = -1;
  for (let i = changes.length - 1; i >= 0; i--) {
    if (changes[i].outcome === "pending") {
      pendingAt = i;
      break;
    }
  }
  if (pendingAt === -1) {
    changes.push({
      at: new Date().toISOString(),
      reason: fallbackReason,
      previousTotal: job.total,
      proposedTotal: job.total,
      outcome,
    });
  } else {
    changes[pendingAt] = { ...changes[pendingAt], outcome };
  }
  job.priceChanges = changes;
}

/**
 * Record one refund. Tries PayPal when a real capture can cover it.
 * Closing existing payments is for a cancelled job. A continuing job leaves them open
 * so the paid amount still counts, minus this refund.
 */
async function recordKeptRefund(
  repo: Repository,
  jobId: string,
  amount: number,
  note: string,
  closeExisting: boolean,
): Promise<"pending" | "sent"> {
  const payments = await repo.listPayments(jobId);
  let status: "pending" | "sent" = amount > 0 ? "pending" : "sent";
  let finalNote = note;
  // Sent by hand unless PayPal can send it below: back the way the money came in.
  let method = refundRoute(payments);
  if (amount > 0 && paypalConfigured()) {
    const capture = [...payments]
      .reverse()
      .find(
        (payment) =>
          payment.kind !== "refund" &&
          payment.status === "paid" &&
          payment.method === "paypal" &&
          Boolean(payment.paypalCaptureId) &&
          !payment.paypalCaptureId!.startsWith("demo-") &&
          payment.amount + 0.001 >= amount,
      );
    if (capture?.paypalCaptureId) {
      try {
        await refundPayPalCapture(capture.paypalCaptureId, amount);
        status = "sent";
        method = "paypal";
        finalNote = `${note} Sent through PayPal.`;
      } catch {
        status = "pending";
        method = "paypal";
        finalNote = `${note} PayPal refund did not go through. Send it by hand.`;
      }
    }
  }
  if (closeExisting) {
    for (const payment of closePayments(payments)) await repo.savePayment(payment);
  }
  await repo.savePayment({
    id: randomUUID(),
    jobId,
    kind: "refund",
    amount,
    method,
    status,
    closed: false,
    note: finalNote,
    paypalCaptureId: null,
    createdAt: new Date().toISOString(),
  });
  return status;
}

async function cancelKeepingTravel(
  repo: Repository,
  job: JobRecord,
  outcome: "declined" | "cancel_on_site",
  fallbackReason: string,
): Promise<JobRecord> {
  const settings = await repo.getSettings();
  const paid = amountPaid(await repo.listPayments(job.id), job.id);
  const refund = refundExceptTravel(paid, job.travelFee);
  await recordKeptRefund(repo, job.id, refund.refund, refund.note, true);
  closePriceChange(job, outcome, fallbackReason);
  const crewId = job.crewId;
  const dates = jobDates(job);
  clearSchedule(job);
  job.status = "cancelled";
  const saved = await repo.saveJob(job, { skipOverlap: true });
  if (crewId && dates.length > 0) await recalculateDays(repo, settings, dates, crewId);
  const verb = outcome === "declined" ? "you declined the new price" : "we cancelled on site";
  await mail(
    repo,
    saved.customerEmail,
    `Invoice #${saved.invoiceNumber}: cancelled, travel kept`,
    `Hi ${saved.customerName}, ${verb} for ${saved.scope}. You paid ${usd(paid)}. We keep the ${usd(refund.fee)} travel charge.${refund.refund > 0 ? ` ${usd(refund.refund)} will be refunded.` : " Nothing further is refunded."} The usual cancellation fee does not apply.${emailFooter(settings)}`,
    saved.id,
  );
  await notify(
    repo,
    settings,
    "refund",
    `On-site cancel: ${refund.refund > 0 ? `${usd(refund.refund)} refund to send` : "$0 refund"}`,
    `${saved.scope}. Paid ${usd(paid)}. Travel kept ${usd(refund.fee)}. The usual ${usd(settings.cancelFee)} cancellation fee does not apply.`,
    saved.id,
  );
  return (await repo.getJob(saved.id)) ?? saved;
}

export async function cancelBeforeWork(
  repo: Repository,
  actor: Actor,
  jobId: string,
  kind: "cancel" | "reschedule",
): Promise<Ok<{ job: JobRecord; fee: number; refund: number }> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (actor.role !== "owner" && job.customerId !== actor.id) return fail("That job belongs to another customer.");
    const payments = await repo.listPayments(jobId);
    const paid = amountPaid(payments, jobId);
    // Paid before a time was picked, in full or in part: it can still be cancelled the usual way.
    const paidNoTime = paidAhead(job, paid);
    if (job.status !== "booked" && !paidNoTime) return fail("Once work has started, ask us to approve a cancellation.");
    if (paidNoTime && kind === "reschedule") return fail("Nothing is scheduled yet. Pick a time instead.");
    const settings = await repo.getSettings();
    const route = refundRoute(payments);
    const refund = refundBeforeWork(paid, settings.cancelFee, route === "paypal");
    for (const payment of closePayments(payments)) await repo.savePayment(payment);
    await repo.savePayment({
      id: randomUUID(),
      jobId,
      kind: "refund",
      amount: refund.refund,
      method: route,
      status: refund.refund > 0 ? "pending" : "sent",
      closed: false,
      note: refund.note,
      paypalCaptureId: null,
      createdAt: new Date().toISOString(),
    });
    const crewId = job.crewId;
    const dates = jobDates(job);
    if (kind === "cancel") {
      clearSchedule(job);
      job.status = "cancelled";
    } else {
      clearSchedule(job);
      job.status = "quoted";
      job.travelLocked = false;
    }
    const saved = await repo.saveJob(job, { skipOverlap: true });
    if (crewId && dates.length > 0) await recalculateDays(repo, settings, dates, crewId);
    const verb = kind === "cancel" ? "cancelled" : "rescheduled";
    await mail(
      repo,
      saved.customerEmail,
      kind === "cancel" ? `Invoice #${saved.invoiceNumber}: your booking is cancelled` : `Invoice #${saved.invoiceNumber}: rescheduled, pick a new time`,
      `Hi ${saved.customerName}, you paid ${usd(paid)} for ${saved.scope}. We keep ${usd(refund.fee)}.${refund.refund > 0 ? (route === "paypal" ? ` ${usd(refund.refund)} will go back to your PayPal payment.` : ` ${usd(refund.refund)} will be refunded to you.`) : ` You paid ${usd(settings.cancelFee)} or less, so there is no refund.`}${kind === "reschedule" ? ` Pick a new time: ${customerLink(saved)}` : ""}${emailFooter(settings)}`,
      saved.id,
    );
    await notify(
      repo,
      settings,
      "refund",
      `Customer ${verb}: ${refund.refund > 0 ? `${usd(refund.refund)} refund to send` : `$0 refund (paid ${usd(settings.cancelFee)} or less)`}`,
      `${saved.scope}. Paid ${usd(paid)}; ${usd(refund.fee)} kept as the cancellation fee.`,
      saved.id,
    );
    return { ok: true, data: { job: (await repo.getJob(saved.id)) ?? saved, fee: refund.fee, refund: refund.refund } };
  });
}

export async function cancelOnSite(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    const denied = await requireWorkerOrOwner(repo, actor, job);
    if (denied) return fail(denied);
    if (job.status !== "booked" && job.status !== "price_change") {
      return fail("Cancel on site is only available after the job is paid and before work starts.");
    }
    if (job.status === "booked" && job.amountDueNow > 0) {
      return fail("Collect or settle the amount still due before cancelling on site.");
    }
    const saved = await cancelKeepingTravel(repo, job, "cancel_on_site", "Cancelled on site");
    return { ok: true, data: saved };
  });
}

export async function proposePriceChange(
  repo: Repository,
  actor: Actor,
  jobId: string,
  totalRaw: string,
  reasonRaw: string,
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    const denied = await requireWorkerOrOwner(repo, actor, job);
    if (denied) return fail(denied);
    if (job.status === "price_change") return fail("A price change is already waiting on the customer.");
    if (job.status !== "booked" || job.amountDueNow > 0) {
      return fail("You can revise the price after the job is paid and before work starts.");
    }
    const reason = reasonRaw.trim();
    if (reason.length < 3) return fail("Add a short reason for the new price.");
    const next = roundCents(Number(String(totalRaw).replace(/[$,]/g, "")));
    if (!Number.isFinite(next) || next <= 0) return fail("Enter a price greater than $0.");
    if (next === roundCents(job.total)) return fail("The new price is the same as the current total.");
    const previousTotal = job.total;
    const settings = await repo.getSettings();
    const paid = amountPaid(await repo.listPayments(jobId), jobId);
    const preview = applyRevisedTotal({ paid, newTotal: next, threshold: settings.depositThreshold });
    job.priceChanges = [
      ...(job.priceChanges ?? []),
      { at: new Date().toISOString(), reason, previousTotal, proposedTotal: next, outcome: "pending" },
    ];
    job.lines = linesForRevisedTotal(job.lines, next);
    job.total = next;
    job.payRule = preview.payRule;
    job.status = "price_change";
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const money =
      preview.refund > 0
        ? `If you approve, we'll refund ${usd(preview.refund)}.`
        : preview.amountDueNow > 0
          ? `If you approve, you'll pay ${usd(preview.amountDueNow)} now${preview.balanceDue > 0 ? ` and ${usd(preview.balanceDue)} when the work is finished` : ""}.`
          : "If you approve, nothing more is due right now.";
    await mail(
      repo,
      saved.customerEmail,
      `New price for invoice #${saved.invoiceNumber}: ${usd(next)}`,
      `Hi ${saved.customerName}, we found something on site that's different from what you described. ${reason}\n\nThe price was ${usd(previousTotal)}. The new total is ${usd(next)}.\n${lineBlock(saved)}\n\n${money}\nIf you decline, we'll refund everything except the ${usd(saved.travelFee)} travel charge and cancel the job.\n\nApprove or decline here: ${jobUrl(saved.id)}\n${LOCKED_PRICE}${emailFooter(settings)}`,
      saved.id,
    );
    await notify(
      repo,
      settings,
      "approval",
      `Price change waiting: ${usd(previousTotal)} to ${usd(next)}`,
      `${saved.customerName} on ${saved.scope}. ${reason}`,
      saved.id,
    );
    return { ok: true, data: saved };
  });
}

export async function decidePriceChange(
  repo: Repository,
  actor: Actor,
  jobId: string,
  decision: "approve" | "decline",
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (actor.role !== "owner" && job.customerId !== actor.id) return fail("Only the customer can decide this price.");
    if (job.status !== "price_change") return fail("There isn't a price change waiting on you.");
    const pending = [...(job.priceChanges ?? [])].reverse().find((change) => change.outcome === "pending");
    if (!pending) return fail("There isn't a price change waiting on you.");
    if (decision === "decline") {
      const saved = await cancelKeepingTravel(repo, job, "declined", pending.reason);
      return { ok: true, data: saved };
    }
    const settings = await repo.getSettings();
    const paid = amountPaid(await repo.listPayments(jobId), jobId);
    const revised = applyRevisedTotal({ paid, newTotal: job.total, threshold: settings.depositThreshold });
    job.total = revised.newTotal;
    job.amountDueNow = revised.amountDueNow;
    job.balanceDue = revised.balanceDue;
    job.payRule = revised.payRule;
    job.lines = linesForRevisedTotal(job.lines, revised.newTotal);
    if (revised.refund > 0) {
      await recordKeptRefund(repo, jobId, revised.refund, `Price lowered on site. Refund ${usd(revised.refund)}.`, false);
    }
    closePriceChange(job, "approved", pending.reason);
    job.status = "booked";
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const nextStep =
      revised.refund > 0
        ? `${usd(revised.refund)} will be refunded. The crew can start.`
        : revised.amountDueNow > 0
          ? `Pay ${usd(revised.amountDueNow)} now${revised.balanceDue > 0 ? `. ${usd(revised.balanceDue)} is due when the work is finished` : ""}. The crew starts after that payment. Pay here: ${customerLink(saved)}`
          : "Nothing more is due right now. The crew can start.";
    await mail(
      repo,
      saved.customerEmail,
      `Invoice #${saved.invoiceNumber}: new price ${usd(saved.total)} approved`,
      `Hi ${saved.customerName}, you approved the new price for ${saved.scope}.\n${lineBlock(saved)}\n\n${nextStep}\n${LOCKED_PRICE}${emailFooter(settings)}`,
      saved.id,
    );
    await notify(
      repo,
      settings,
      revised.refund > 0 ? "refund" : "approval",
      `Price change approved: ${usd(saved.total)}`,
      `${saved.scope}. Was ${usd(pending.previousTotal)}. ${nextStep}`,
      saved.id,
    );
    return { ok: true, data: (await repo.getJob(saved.id)) ?? saved };
  });
}

export async function requestCancel(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (job.customerId !== actor.id && actor.role !== "owner") return fail("That job belongs to another customer.");
    if (!["in_progress", "awaiting_approval", "balance_due", "disputed"].includes(job.status)) {
      return fail("You can't request a cancellation from this step.");
    }
    if (job.status === "cancel_requested") return fail("A cancellation request is already waiting.");
    job.priorStatus = job.status === "disputed" && job.priorStatus ? job.priorStatus : job.status;
    job.status = "cancel_requested";
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    const paid = amountPaid(await repo.listPayments(jobId), jobId);
    await notify(
      repo,
      settings,
      "refund",
      "Cancellation requested: work has begun, needs your approval",
      `${saved.scope}, invoice #${saved.invoiceNumber}. Paid ${usd(paid)}. Approve with a refund amount you enter, or decline.`,
      saved.id,
    );
    await mail(
      repo,
      saved.customerEmail,
      `Invoice #${saved.invoiceNumber}: we received your cancellation request`,
      `Hi ${saved.customerName}, work on ${saved.scope} has already started, so we'll review the cancellation and email you our decision, including any refund.${emailFooter(settings)}`,
      saved.id,
    );
    return { ok: true, data: saved };
  });
}

export async function resolveCancel(
  repo: Repository,
  actor: Actor,
  jobId: string,
  decision: "approve" | "decline",
  refundRaw: string,
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can decide a cancellation after work has started.");
    const job = await repo.getJob(jobId);
    if (!job || job.status !== "cancel_requested") return fail("There isn't a cancellation request on this job.");
    const settings = await repo.getSettings();
    if (decision === "decline") {
      job.status = job.priorStatus && job.priorStatus !== "cancel_requested" ? job.priorStatus : "in_progress";
      job.priorStatus = null;
      const saved = await repo.saveJob(job, { skipOverlap: true });
      await mail(
        repo,
        saved.customerEmail,
        `Invoice #${saved.invoiceNumber}: cancellation request declined`,
        `Hi ${saved.customerName}, we didn't approve the cancellation for ${saved.scope}, so the job continues.${emailFooter(settings)}`,
        saved.id,
      );
      return { ok: true, data: saved };
    }
    const paid = amountPaid(await repo.listPayments(jobId), jobId);
    const check = validateOwnerRefund(refundRaw, paid);
    if (!check.ok) return fail(check.error);
    const payments = await repo.listPayments(jobId);
    const route = refundRoute(payments);
    for (const payment of closePayments(payments)) await repo.savePayment(payment);
    await repo.savePayment({
      id: randomUUID(),
      jobId,
      kind: "refund",
      amount: check.refund,
      method: route,
      status: check.refund > 0 ? "pending" : "sent",
      closed: false,
      note: "Owner decision after work began",
      paypalCaptureId: null,
      createdAt: new Date().toISOString(),
    });
    const crewId = job.crewId;
    const dates = jobDates(job);
    clearSchedule(job);
    job.status = "cancelled";
    const saved = await repo.saveJob(job, { skipOverlap: true });
    if (crewId && dates.length > 0) await recalculateDays(repo, settings, dates, crewId);
    await mail(
      repo,
      saved.customerEmail,
      `Invoice #${saved.invoiceNumber}: cancellation approved`,
      `Hi ${saved.customerName}, your cancellation of ${saved.scope} is approved. You paid ${usd(paid)}. ${check.refund > 0 ? `${usd(check.refund)} will be refunded${route === "paypal" ? " through PayPal" : ""}, and ` : ""}${usd(check.kept)} stays with us for work already done.${emailFooter(settings)}`,
      saved.id,
    );
    return { ok: true, data: (await repo.getJob(saved.id)) ?? saved };
  });
}

export async function markRefundSent(repo: Repository, actor: Actor, paymentId: string): Promise<Ok<PaymentRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can mark a refund sent.");
    const payments = await repo.listPayments();
    const payment = payments.find((item) => item.id === paymentId);
    if (!payment || payment.kind !== "refund") return fail("Refund not found.");
    if (payment.status === "sent") return { ok: true, data: payment };
    payment.status = "sent";
    await repo.savePayment(payment);
    const job = await repo.getJob(payment.jobId);
    const settings = await repo.getSettings();
    if (job && payment.amount > 0) {
      await mail(
        repo,
        job.customerEmail,
        `Invoice #${job.invoiceNumber}: refund sent, ${usd(payment.amount)}`,
        `Hi ${job.customerName}, we sent ${payment.method === "paypal" ? `a ${usd(payment.amount)} refund through PayPal` : `your ${usd(payment.amount)} refund`}. It can take a few days to show up.${emailFooter(settings)}`,
        job.id,
      );
    }
    return { ok: true, data: payment };
  });
}

export async function releaseLicense(repo: Repository, actor: Actor, jobId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can release a quote.");
    const job = await repo.getJob(jobId);
    if (!job || job.status !== "scope_review") return fail("This job isn't in license review.");
    job.licenseLevel = "ok";
    job.status = job.areaAuto ? "quoted" : "pending_area";
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    await mail(
      repo,
      saved.customerEmail,
      `Your quote is ready: ${usd(saved.total)}`,
      `Hi ${saved.customerName}, good news. We can do this job. The total is ${usd(saved.total)}, and ${usd(saved.amountDueNow)} is due to book. Pick a time: ${jobUrl(saved.id)}\n${LOCKED_PRICE}${emailFooter(settings)}`,
      saved.id,
    );
    return { ok: true, data: saved };
  });
}

export async function referOut(repo: Repository, actor: Actor, jobId: string, note: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can refer a job out.");
    const job = await repo.getJob(jobId);
    if (!job || (job.status !== "scope_review" && job.status !== "pending_area")) return fail("This job isn't waiting on a review.");
    job.status = "referred";
    job.referralNote = note.trim();
    const crewId = job.crewId;
    const dates = jobDates(job);
    clearSchedule(job);
    const saved = await repo.saveJob(job, { skipOverlap: true });
    const settings = await repo.getSettings();
    if (crewId && dates.length > 0) await recalculateDays(repo, settings, dates, crewId);
    await mail(
      repo,
      saved.customerEmail,
      "About your request: a referral",
      `Hi ${saved.customerName}, this job needs a licensed contractor, so we can't take it.${saved.referralNote ? ` ${saved.referralNote}` : ""} We're glad to help with anything else.${emailFooter(settings)}`,
      saved.id,
    );
    return { ok: true, data: saved };
  });
}

export async function decideArea(
  repo: Repository,
  actor: Actor,
  jobId: string,
  decision: "approve" | "decline",
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can approve an address.");
    const job = await repo.getJob(jobId);
    if (!job || job.status !== "pending_area") return fail("This job isn't waiting on an address.");
    const settings = await repo.getSettings();
    if (decision === "decline") {
      const crewId = job.crewId;
      const dates = jobDates(job);
      clearSchedule(job);
      job.status = "declined";
      const saved = await repo.saveJob(job, { skipOverlap: true });
      if (crewId && dates.length > 0) await recalculateDays(repo, settings, dates, crewId);
      await mail(
        repo,
        saved.customerEmail,
        "About your request",
        `Hi ${saved.customerName}, we can't book the job at ${saved.jobSiteAddress}. Call or write us if you want to talk it through.${emailFooter(settings)}`,
        saved.id,
      );
      return { ok: true, data: saved };
    }
    job.areaAuto = true;
    if (job.scheduledDate && job.startMin != null && job.workerIds.length > 0) {
      job.status = "held";
      job.holdUntil = new Date(Date.now() + settings.holdHours * 3600 * 1000).toISOString();
    } else {
      clearSchedule(job);
      job.status = "quoted";
    }
    let saved: JobRecord;
    try {
      saved = await repo.saveJob(job, { issueInvoice: job.status === "held" && job.invoiceNumber == null });
    } catch (error) {
      if (error instanceof SlotTakenError) return fail("That time was taken while you were deciding. The customer can pick another.");
      throw error;
    }
    const fresh = (await repo.getJob(saved.id)) ?? saved;
    await mail(
      repo,
      fresh.customerEmail,
      fresh.status === "held" ? `Your time is held for ${settings.holdHours} hours` : "We approved the address",
      fresh.status === "held"
        ? `Hi ${fresh.customerName}, we approved ${fresh.jobSiteAddress} and are holding ${formatDate(fresh.scheduledDate || "")} at ${formatMinutes(fresh.startMin || 0)}. Pay ${usd(fresh.amountDueNow)} within ${settings.holdHours} hours: ${jobUrl(fresh.id)}${emailFooter(settings)}`
        : `Hi ${fresh.customerName}, we approved ${fresh.jobSiteAddress}. Pick a time and we'll hold it for you: ${jobUrl(fresh.id)}${emailFooter(settings)}`,
      fresh.id,
    );
    return { ok: true, data: fresh };
  });
}

export async function reassignCrew(repo: Repository, actor: Actor, jobId: string, crewId: string): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    if (actor.role !== "owner") return fail("Only the owner can reassign a crew.");
    const job = await repo.getJob(jobId);
    if (!job || !job.scheduledDate || job.startMin == null) return fail("Book a time before reassigning.");
    if (!blocksSchedule(job.status)) return fail("This job isn't on the schedule.");
    const crews = await repo.listCrews();
    const crew = crews.find((item) => item.id === crewId && item.active);
    if (!crew) return fail("Pick an active crew.");
    const settings = await repo.getSettings();
    const workers = (await repo.listWorkers()).filter((worker) => worker.active && worker.crewId === crewId);
    const needed = job.crewSize && job.crewSize > 0 ? Math.round(job.crewSize) : crewNeeded(job.service, job.params, settings);
    if (workers.length < needed) return fail(`${crew.name} doesn't have ${needed} active worker${needed === 1 ? "" : "s"}.`);
    const previousCrew = job.crewId;
    const date = job.scheduledDate;
    const dates = jobDates(job);
    job.crewId = crewId;
    job.workerIds = workers.slice(0, needed).map((worker) => worker.id);
    job.assignedBy = "owner";
    if (!job.travelLocked) {
      const jobs = (await repo.listJobs()).filter((item) => item.id !== job.id);
      const prev = previousJob(
        jobs.filter((item) => jobOnDate(item, date)),
        crewId,
        job.startMin,
      );
      const measured = prev
        ? await measureLeg(repo, settings, pointOf(prev), pointOf(job))
        : await measureLeg(repo, settings, "shop", pointOf(job));
      applyQuote(job, settings, measured.miles, measured.fromLabel, measured.source);
      job.assignNote = `Reassigned by owner: ${crew.name}. Travel recalculated from ${measured.fromLabel}.`;
    } else {
      job.assignNote = job.ownerPriced
        ? `Reassigned by owner: ${crew.name}. Travel is included in the agreed price.`
        : `Reassigned by owner: ${crew.name}. Paid travel stays locked at ${job.travelMiles ?? 0} mi.`;
    }
    try {
      const saved = await repo.saveJob(job);
      if (previousCrew && previousCrew !== crewId) await recalculateDays(repo, settings, dates, previousCrew);
      await recalculateDays(repo, settings, dates, crewId);
      return { ok: true, data: (await repo.getJob(saved.id)) ?? saved };
    } catch (error) {
      if (error instanceof SlotTakenError) return fail(`${crew.name} is already booked across that visit.`);
      throw error;
    }
  });
}

export async function saveReview(
  repo: Repository,
  actor: Actor,
  jobId: string,
  rating: number,
  comment: string,
  publishPhotos: boolean,
): Promise<Ok<JobRecord> | Err> {
  return repo.run(async () => {
    const job = await repo.getJob(jobId);
    if (!job) return fail("Job not found.");
    if (job.customerId !== actor.id) return fail("Only the customer on this job can review it.");
    if (job.status !== "completed" && job.status !== "reviewed") return fail("You can review the job after it's finished and paid.");
    const stars = Math.min(5, Math.max(1, Math.round(rating)));
    await repo.saveReview({
      jobId,
      customerId: actor.id,
      customerName: job.customerName,
      rating: stars,
      comment: comment.trim(),
      publishPhotos: publishPhotos && !job.whiteLabel,
      createdAt: new Date().toISOString(),
    });
    job.status = "reviewed";
    return { ok: true, data: await repo.saveJob(job, { skipOverlap: true }) };
  });
}

export async function dayRoute(repo: Repository, date: string): Promise<DayRoute[]> {
  return repo.run(async () => {
    await releaseExpired(repo);
    const settings = await repo.getSettings();
    const jobs = await repo.listJobs();
    const crews = await repo.listCrews();
    const workers = await repo.listWorkers();
    const routes: DayRoute[] = [];
    for (const crew of crews.filter((item) => item.active)) {
      const stops = jobs
        .filter((job) => jobOnDate(job, date) && job.crewId === crew.id && job.startMin != null && blocksSchedule(job.status))
        .sort((a, b) => (a.startMin ?? 0) - (b.startMin ?? 0));
      let previous: JobRecord | null = null;
      let liveMiles = 0;
      const rows: RouteRow[] = [];
      for (const job of stops) {
        const measured = previous
          ? await measureLeg(repo, settings, pointOf(previous), pointOf(job))
          : await measureLeg(repo, settings, "shop", pointOf(job));
        liveMiles += measured.miles;
        const locked = job.travelLocked && job.travelMiles != null;
        rows.push({
          id: job.id,
          startMin: job.startMin ?? 0,
          label: job.scope || SERVICE_LABELS[job.service],
          address: job.jobSiteAddress,
          customer: job.customerName,
          status: job.status,
          liveMiles: measured.miles,
          billedMiles: locked ? (job.travelMiles as number) : (job.travelMiles ?? measured.miles),
          locked,
          fromLabel: previous ? `Job to job, from ${previous.jobSiteAddress}` : "Shop to job 1",
          fee: job.travelFee,
        });
        previous = job;
      }
      routes.push({
        crewId: crew.id,
        crewName: crew.name,
        members: workers.filter((worker) => worker.crewId === crew.id && worker.active).map((worker) => worker.fullName),
        rows,
        liveMiles,
      });
    }
    return routes;
  });
}

export async function visibleTo(repo: Repository, actor: Actor, job: JobRecord): Promise<boolean> {
  if (actor.role === "owner") return true;
  if (actor.role === "customer") return job.customerId === actor.id;
  if (!actor.workerId) return false;
  if (job.workerIds.includes(actor.workerId)) return true;
  const workers = await repo.listWorkers();
  const me = workers.find((worker) => worker.id === actor.workerId);
  return Boolean(me?.crewId && me.crewId === job.crewId && blocksSchedule(job.status));
}
