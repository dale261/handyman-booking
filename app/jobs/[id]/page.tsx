import Link from "next/link";
import { notFound } from "next/navigation";
import {
  addHoursAction,
  approveWorkAction,
  builderWorkAction,
  cancelAction,
  cancelOnSiteAction,
  completeWorkAction,
  decidePriceChangeAction,
  decideAreaAction,
  demoPayAction,
  discountAction,
  editOwnerJobAction,
  emailPickTimeAction,
  removeDiscountAction,
  holdSlotAction,
  manualPayAction,
  markRefundAction,
  partPayAction,
  reassignAction,
  removeHoursAction,
  referOutAction,
  releaseHoldAction,
  releaseLicenseAction,
  reportProblemAction,
  requestCancelAction,
  resolveCancelAction,
  resumeProblemAction,
  reviewAction,
  revisePriceAction,
  fixContactAction,
  startPayPalAction,
  startWorkAction,
  voidInvoiceAction,
} from "@/lib/actions";
import { Flash } from "@/components/flash";
import { PayLinkButton } from "@/components/pay-link-button";
import { SubmitButton } from "@/components/submit-button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { WhiteLabelCard } from "@/components/white-label-card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { requireActor } from "@/lib/auth";
import { DEMO_PAY_UNAVAILABLE, demoSignInAllowed } from "@/lib/demo";
import { getRepository } from "@/lib/db/index";
import type { JobRecord, PaymentRecord } from "@/lib/db/types";
import { builderRuleApplies, invoiceOnly } from "@/lib/domain/agreement";
import { canLogHours, hoursLabel, HOURS_LIMITS, totalHours } from "@/lib/domain/hours";
import { applyRevisedTotal } from "@/lib/domain/cancellation";
import { grossTotal } from "@/lib/domain/discount";
import { amountOwed, paidAhead, partPaid } from "@/lib/services/booking";
import { LOCKED_PRICE, REVIEW_WAIT } from "@/lib/domain/copy";
import { formatDate, formatDateRange, formatMinutes, todayDetroit, usd } from "@/lib/format";
import { daysOf, jobDates } from "@/lib/domain/scheduling";
import { STATUS_LABEL, statusTone } from "@/lib/labels";
import { onlinePay } from "@/lib/online-pay";
import { amountPaid, amountPayable, listOpenSlots, prepaid, visibleTo, type SlotOption, SIGN_OFF_STATUSES } from "@/lib/services/booking";

export default async function JobPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ notice?: string; error?: string; date?: string; hold?: string }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const actor = await requireActor();
  const repo = getRepository();
  const job = await repo.getJob(id);
  if (!job || !(await visibleTo(repo, actor, job))) notFound();

  const [payments, crews, workers, review, settings, customerAccount] = await Promise.all([
    repo.listPayments(job.id),
    repo.listCrews(),
    repo.listWorkers(),
    repo.getReview(job.id),
    repo.getSettings(),
    actor.role === "owner" ? repo.getUser(job.customerId) : Promise.resolve(null),
  ]);
  const paid = amountPaid(payments, job.id);
  const hidePrice = actor.role === "customer" && (job.status === "scope_review" || job.status === "referred");
  const firmPrice = job.status !== "scope_review" && job.status !== "referred";
  const canSchedule = ["quoted", "released", "pending_area"].includes(job.status) && job.licenseLevel === "ok";
  let slots: SlotOption[] = [];
  let slotError = "";
  if (canSchedule) {
    const listed = await listOpenSlots(repo, actor, job.id);
    if (listed.ok) slots = listed.data;
    else slotError = listed.error;
  }
  const dates = [...new Set(slots.map((slot) => slot.date))];
  const selectedDate = query.date && dates.includes(query.date) ? query.date : dates[0];
  const daySlots = slots.filter((slot) => slot.date === selectedDate);
  // Owner only: how long a hold waits for the payment (a customer who pays by mail or on the day needs more than a day).
  const holdChoices = [
    { hours: settings.holdHours, label: `${settings.holdHours} hours` },
    { hours: 72, label: "3 days" },
    { hours: 168, label: "1 week" },
    { hours: 336, label: "2 weeks" },
  ].filter((choice, index, all) => all.findIndex((other) => other.hours === choice.hours) === index);
  const holdHours = actor.role === "owner" && holdChoices.some((choice) => String(choice.hours) === query.hold) ? Number(query.hold) : settings.holdHours;
  const pickHref = (date: string | undefined, hold: number) => {
    const query = [date ? `date=${date}` : "", hold !== settings.holdHours ? `hold=${hold}` : ""].filter(Boolean).join("&");
    return `/jobs/${job.id}${query ? `?${query}` : ""}`;
  };
  const crewName = crews.find((crew) => crew.id === job.crewId)?.name;
  // The owner's pay link (4Front) when one is saved, otherwise PayPal, otherwise neither.
  const pay = onlinePay(settings);
  const due = amountPayable(job);
  const canPay = due > 0;
  // Paid before picking a time: the next pick books it outright, with no hold.
  const paidNoTime = prepaid(job, paid);
  // Part of the amount to book is in and the rest is still due.
  const partPaidNoTime = partPaid(job, paid);
  // Any money in before a time is picked: the job can still be cancelled the usual way.
  const moneyInNoTime = paidAhead(job, paid);
  // Owner only: everything cash or a check can still be recorded against, due now or later.
  const owed = actor.role === "owner" ? amountOwed(job) : 0;
  const pendingChange = [...(job.priceChanges ?? [])].reverse().find((change) => change.outcome === "pending");
  const revisionPreview =
    job.status === "price_change"
      ? applyRevisedTotal({ paid, newTotal: job.total, threshold: settings.depositThreshold })
      : null;
  const crewCanChange = (actor.role === "owner" || actor.role === "worker") && (job.status === "booked" || job.status === "price_change") && job.amountDueNow === 0;
  const unpaidStep = ["scope_review", "quoted", "released", "pending_area", "held"].includes(job.status);
  const paidStep = ["booked", "in_progress", "awaiting_approval", "disputed", "balance_due"].includes(job.status);
  const canDiscount = (unpaidStep || paidStep) && !(job.status === "booked" && job.amountDueNow > 0);
  // Finished work written up after the fact: an invoice, with no schedule and nothing to sign.
  const invoice = invoiceOnly(job);
  const canEdit = Boolean(job.ownerPriced) && (unpaidStep || (invoice && job.status === "balance_due")) && paid === 0;
  const canVoid = invoice && job.status === "balance_due" && paid === 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted">{job.invoiceNumber ? `Invoice #${job.invoiceNumber}` : "No invoice yet"}</p>
          <h1 className="font-display text-3xl font-semibold text-ink">{hidePrice ? "We're reviewing your request" : job.scope || "Job"}</h1>
          <p className="text-sm text-muted">{job.jobSiteAddress}</p>
          {!hidePrice && (
            <Link className="text-sm font-semibold text-pine underline" href={`/jobs/${job.id}/contract`}>
              {invoice ? "Invoice" : `Contract and invoice${job.agreement ? " (signed)" : ""}`}
            </Link>
          )}
        </div>
        <span className="flex flex-wrap gap-1">
          <Badge tone={statusTone(job.status)}>{STATUS_LABEL[job.status]}</Badge>
          {paidNoTime && <Badge tone="ok">Paid</Badge>}
          {partPaidNoTime && <Badge tone="wait">Part paid</Badge>}
          {job.whiteLabel && <Badge tone="wait">White-label</Badge>}
        </span>
      </div>
      <Flash notice={query.notice} error={query.error} />

      {job.whiteLabel && actor.role !== "customer" && (
        <Callout>
          White-label job: on site, work as the customer&apos;s technician. No eX Construction name or branding, and don&apos;t post any photos from this job.
        </Callout>
      )}
      {job.status === "scope_review" && actor.role === "customer" && <Callout>{REVIEW_WAIT}</Callout>}
      {job.status === "price_change" && <Callout>Waiting on your OK for a price change. Work stays parked until you approve or decline.</Callout>}
      {job.status === "referred" && actor.role === "customer" && (
        <Callout>
          This job needs a licensed contractor, so we can&apos;t take it.{job.referralNote ? ` ${job.referralNote}` : " We're glad to help with anything else."}
        </Callout>
      )}
      {job.status === "pending_area" && actor.role === "customer" && <Callout>{job.areaDetail} The {settings.holdHours}-hour hold starts after we approve the address.</Callout>}
      {job.status === "held" && job.holdUntil && (
        <Callout>
          This time is held until {new Date(job.holdUntil).toLocaleString("en-US", { timeZone: "America/Detroit", dateStyle: "medium", timeStyle: "short" })}.{" "}
          {pay.kind !== "none" || demoSignInAllowed()
            ? `Pay ${usd(job.amountDueNow)} to keep it.`
            : actor.role === "customer"
              ? `${usd(job.amountDueNow)} is due to keep it. We'll contact you to take the payment.`
              : `${usd(job.amountDueNow)} is due. Collect it and mark it paid below, or the time is released.`}
        </Callout>
      )}

      <div className="grid gap-4 lg:grid-cols-[1.4fr_0.8fr]">
        <div className="space-y-4">
          {!hidePrice && (
            <Card>
              <CardHeader>
                <CardTitle>{job.status === "price_change" ? "Revised price" : firmPrice ? "Your price" : "Draft price"}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {firmPrice && <p className="text-sm text-muted">{LOCKED_PRICE}</p>}
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-muted">
                        <th className="py-1 pr-3 font-semibold">Item</th>
                        <th className="py-1 pr-3 font-semibold">Details</th>
                        <th className="py-1 text-right font-semibold">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {job.lines.map((line, index) => (
                        <tr key={`${line.label}-${index}`} className="border-t border-line">
                          <td className="py-2 pr-3">{line.label}</td>
                          <td className="py-2 pr-3 text-muted">{line.detail}</td>
                          <td className="py-2 text-right font-semibold">{usd(line.amount)}</td>
                        </tr>
                      ))}
                      <tr className="border-t border-line">
                        <td className="py-2 font-semibold">Total</td>
                        <td />
                        <td className="py-2 text-right font-semibold">{usd(job.total)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                {job.status === "price_change" ? (
                  <p className="text-sm">This price is waiting on your OK. Nothing else is charged until you approve it.</p>
                ) : paid > 0 ? (
                  <p className="text-sm">
                    Paid <strong>{usd(paid)}</strong>.
                    {job.amountDueNow > 0 ? ` Still due now: ${usd(job.amountDueNow)}.` : ""}
                    {job.balanceDue > 0 ? ` ${usd(job.balanceDue)} is due when the work is finished.` : job.amountDueNow === 0 ? " Nothing else is due right now." : ""}
                  </p>
                ) : (
                  <p className="text-sm">
                    Due to book: <strong>{usd(job.amountDueNow)}</strong> {job.balanceDue > 0 ? `(half down). Balance ${usd(job.balanceDue)} when the work is finished.` : "(paid in full)."}
                    {canSchedule && canPay ? " Pay now and pick a time later, or pick a time first; either way the price is locked once it's paid." : ""}
                  </p>
                )}
                {job.payRule && <p className="text-sm text-muted">{job.payRule}</p>}
                {job.assumptions.length > 0 && (
                  <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
                    {job.assumptions
                      .filter(
                        (item) =>
                          !item.startsWith("This is an estimate based on your description") &&
                          !item.startsWith("We'll review this before you can book") &&
                          // Older saved jobs still carry the earlier wording.
                          !item.startsWith("Dale will review this before you can book"),
                      )
                      .map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          )}

          {(job.priceChanges ?? []).length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Price changes</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2 text-sm">
                  {(job.priceChanges ?? []).map((change) => (
                    <li key={`${change.at}-${change.outcome}`}>
                      {change.outcome === "pending"
                        ? "Waiting on your OK"
                        : change.outcome === "approved"
                          ? "Approved"
                          : change.outcome === "declined"
                            ? "Declined"
                            : "Cancelled on site"}
                      . Was {usd(change.previousTotal)}. New price {usd(change.proposedTotal)}. {change.reason}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>The request</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p>{job.description}</p>
              <p className="text-muted">{[job.customerName, job.customerPhone, job.customerEmail || (actor.role === "owner" ? "no email (text them their link)" : "")].filter(Boolean).join(" · ")}</p>
              <p className="text-muted">
                {job.jobSiteAddress
                  ? [`${job.city} ${job.jobZip}`.trim(), job.county ? `${job.county} County` : "", job.areaLabel].filter(Boolean).join(" · ")
                  : "No address given"}
              </p>
              {invoice && job.workDoneOn && <p>Work done on {formatDate(job.workDoneOn)}. Nothing to schedule; this job is an invoice.</p>}
              {job.scheduledDate && (
                <p>
                  {jobDates(job).length > 1 ? `${formatDateRange(jobDates(job))}, ${formatMinutes(job.startMin || 0)} each day` : `${formatDate(job.scheduledDate)} at ${formatMinutes(job.startMin || 0)}`}
                  {crewName ? ` · ${crewName}` : ""}
                  {actor.role === "owner" && job.assignedBy === "auto" ? " · assigned automatically" : actor.role === "owner" && job.assignedBy === "owner" ? " · you assigned this crew" : ""}
                </p>
              )}
              {job.assignNote && actor.role !== "customer" && <p className="text-muted">{job.assignNote}</p>}
              {job.travelLocked && !job.ownerPriced && <p className="text-muted">Travel stays at {job.travelMiles ?? 0} miles ({usd(job.travelFee)}) because this job is paid.</p>}
              {job.ownerPriced && <p className="text-muted">{actor.role === "customer" ? "Travel is included in this price." : "Price typed by the owner, travel included. The app won't recalculate it."}</p>}
              {job.completionNote && <p>Crew note: {job.completionNote}</p>}
              {job.problemNote && <p>Problem: {job.problemNote}</p>}
              {actor.role === "owner" && job.quoteMeta && (
                <div className="rounded-md border border-line bg-paper p-3">
                  <p className="font-semibold">How this estimate was built</p>
                  {job.quoteMeta.reasoning && <p className="mt-1">{job.quoteMeta.reasoning}</p>}
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
                    {job.quoteMeta.items.map((item) => (
                      <li key={item.id}>
                        {item.name}: {item.quantity} {item.unit} × {usd(item.unitHigh)} high ({item.basis}
                        {item.discount > 0 ? `, minus ${Math.round(item.discount * 100)}%` : ""}) = {usd(item.amount)}
                      </li>
                    ))}
                  </ul>
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
                    {job.quoteMeta.math.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                  <p className="mt-2">
                    Range {usd(job.quoteMeta.rangeLow)} to {usd(job.quoteMeta.rangeHigh)}
                    {job.quoteMeta.referralEstimate != null ? `. Referral estimate ${usd(job.quoteMeta.referralEstimate)}` : ""}. The customer does not see this range. They get one firm price when you release the quote.
                  </p>
                </div>
              )}
              {actor.role === "owner" && job.licenseLevel !== "ok" && (
                <div className="rounded-md bg-copper/10 p-3">
                  <p className="font-semibold">{job.licenseTrade}</p>
                  <p>{job.licenseWhy}</p>
                  <p className="text-muted">{job.licenseRule}</p>
                </div>
              )}
              {job.photos.length > 0 && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {job.photos.map((photo) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img key={photo.id} src={`/api/photos/${photo.id}`} alt={photo.name} className="h-28 w-full rounded-md object-cover" />
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {canSchedule && (
            <Card>
              <CardHeader>
                <CardTitle>Pick a time</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {slots.length === 0 ? (
                  <p className="text-sm text-muted">{slotError || "Nothing in the next two weeks fits this job and the drive."}</p>
                ) : (
                  <>
                    {daysOf(job) > 1 && <p className="text-sm text-muted">This job takes {daysOf(job)} working days. Pick the first day; the crew is reserved for the same hours each day after it.</p>}
                    {paidNoTime && <p className="text-sm text-muted">This job is paid, so picking a time books it outright; no hold, nothing more due now.</p>}
                    {actor.role === "owner" && !paidNoTime && (
                      <p className="text-sm text-muted">
                        {job.customerEmail.trim() ? "Holding a time emails the customer their link to pay." : "No email on file: after you hold a time, text them the link from the Contract and invoice page."} These times are what the crew can make with their hours, the drive, and the jobs already booked.
                      </p>
                    )}
                    {actor.role === "owner" && !paidNoTime && (
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-semibold">Hold it for:</span>
                        {holdChoices.map((choice) => (
                          <a
                            key={choice.hours}
                            href={pickHref(selectedDate, choice.hours)}
                            className={choice.hours === holdHours ? "rounded-full bg-pine px-3 py-1 font-semibold text-white" : "rounded-full border border-line bg-card px-3 py-1"}
                          >
                            {choice.label}
                          </a>
                        ))}
                      </div>
                    )}
                    <form action={holdSlotAction}>
                      <input type="hidden" name="jobId" value={job.id} />
                      <input type="hidden" name="when" value="earliest" />
                      <input type="hidden" name="holdHours" value={holdHours} />
                      <SubmitButton>Earliest available · {formatDateRange(slots[0].dates)} at {formatMinutes(slots[0].startMin)}</SubmitButton>
                    </form>
                    <div className="flex gap-2 overflow-x-auto pb-1">
                      {dates.map((date) => (
                        <a
                          key={date}
                          href={pickHref(date, holdHours)}
                          className={date === selectedDate ? "shrink-0 rounded-full bg-pine px-3 py-1 text-sm font-semibold text-white" : "shrink-0 rounded-full border border-line bg-card px-3 py-1 text-sm"}
                        >
                          {formatDate(date)}
                        </a>
                      ))}
                    </div>
                    <div className="grid gap-2">
                      {daySlots.map((slot) => (
                        <form key={`${slot.date}-${slot.startMin}-${slot.crewId}`} action={holdSlotAction} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-paper px-3 py-2 text-sm">
                          <input type="hidden" name="jobId" value={job.id} />
                          <input type="hidden" name="date" value={slot.date} />
                          <input type="hidden" name="startMin" value={slot.startMin} />
                          <input type="hidden" name="holdHours" value={holdHours} />
                          <div>
                            <p className="font-semibold">
                              {formatMinutes(slot.startMin)} · {slot.crewName}
                              {slot.dates.length > 1 ? ` · through ${formatDate(slot.dates[slot.dates.length - 1])}` : ""}
                            </p>
                            <p className="text-muted">
                              {slot.memberNames.join(", ")} · {slot.travelMiles.toFixed(1)} miles from {slot.travelFrom} · travel {usd(slot.travelFee)}
                            </p>
                          </div>
                          <SubmitButton size="sm" variant="outline">{paidNoTime ? "Book this time" : `Hold ${usd(partPaidNoTime ? due : slot.dueNow)}`}</SubmitButton>
                        </form>
                      ))}
                    </div>
                  </>
                )}
                {actor.role === "owner" && job.customerEmail.trim() && (
                  <form action={emailPickTimeAction} className="flex flex-wrap items-center gap-2 border-t border-line pt-3 text-sm">
                    <input type="hidden" name="jobId" value={job.id} />
                    <span className="text-muted">Or let the customer choose:</span>
                    <SubmitButton size="sm" variant="outline" pendingLabel="Sending…">Email them the link to pick a time</SubmitButton>
                  </form>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Payment</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <p>Paid so far: {usd(paid)}</p>
              {canPay && (
                <div className="space-y-2">
                  <p className="font-semibold">Due now: {usd(due)}</p>
                  {canSchedule && <p className="text-muted">Paying now locks the price; the time can come later.</p>}
                  {actor.role === "customer" && !job.agreement && (
                    <p className="text-muted">
                      Paying accepts the{" "}
                      <Link className="font-semibold text-pine underline" href={`/jobs/${job.id}/contract`}>
                        {invoice ? "invoice" : "agreement"}
                      </Link>
                      .
                    </p>
                  )}
                  {pay.kind === "link" ? (
                    actor.role !== "worker" && <PayLinkButton url={pay.url} due={due} invoiceNumber={job.invoiceNumber} customerName={job.customerName} owner={actor.role === "owner"} />
                  ) : pay.kind === "paypal" ? (
                    <form action={startPayPalAction}>
                      <input type="hidden" name="jobId" value={job.id} />
                      <SubmitButton>Pay with PayPal</SubmitButton>
                    </form>
                  ) : actor.role !== "worker" && demoSignInAllowed() ? (
                    <form action={demoPayAction}>
                      <input type="hidden" name="jobId" value={job.id} />
                      <SubmitButton variant="copper">Record a test payment</SubmitButton>
                      <p className="mt-1 text-xs text-muted">PayPal isn&apos;t connected on this copy yet. This marks the invoice paid without charging a card.</p>
                    </form>
                  ) : actor.role !== "worker" ? (
                    <p>{DEMO_PAY_UNAVAILABLE}</p>
                  ) : null}
                  {actor.role === "owner" && (
                    <div className="flex flex-wrap gap-2">
                      <form action={manualPayAction}>
                        <input type="hidden" name="jobId" value={job.id} />
                        <input type="hidden" name="method" value="cash" />
                        <SubmitButton variant="outline" size="sm">Mark cash paid</SubmitButton>
                      </form>
                      <form action={manualPayAction}>
                        <input type="hidden" name="jobId" value={job.id} />
                        <input type="hidden" name="method" value="check" />
                        <SubmitButton variant="outline" size="sm">Mark check paid</SubmitButton>
                      </form>
                      <form action={manualPayAction}>
                        <input type="hidden" name="jobId" value={job.id} />
                        <input type="hidden" name="method" value="card" />
                        <SubmitButton variant="outline" size="sm">Mark card paid</SubmitButton>
                      </form>
                    </div>
                  )}
                  {actor.role === "owner" && pay.kind === "link" && (
                    <p className="text-muted">A payment through your pay link doesn&apos;t mark itself. When it shows in 4Front, tap Mark card paid.</p>
                  )}
                </div>
              )}
              {owed > 0 && !canPay && (
                <p className="font-semibold">
                  Still owed: {usd(owed)} <span className="font-normal text-muted">when the work is finished</span>
                </p>
              )}
              {owed > 0 && (
                <form action={partPayAction} className="space-y-2 rounded-md border border-line bg-paper p-3">
                  <input type="hidden" name="jobId" value={job.id} />
                  <label className="grid gap-1 font-semibold">
                    {canPay ? "Part payment" : "Payment toward the balance"}
                    <Input name="amount" inputMode="decimal" required maxLength={12} placeholder="Amount in dollars" className="font-normal" />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {(["cash", "check", "card"] as const).map((method) => (
                      <label key={method} className="flex h-10 cursor-pointer items-center gap-2 rounded-md border border-line bg-card px-3 has-[:checked]:border-pine has-[:checked]:bg-pine/10">
                        <input type="radio" name="method" value={method} required className="accent-pine" />
                        {method === "cash" ? "Cash" : method === "check" ? "Check" : "Card"}
                      </label>
                    ))}
                  </div>
                  <SubmitButton variant="outline" pendingLabel="Saving…">Record payment</SubmitButton>
                  <p className="text-muted">
                    {canPay ? "Type what you got. The rest stays due." : `Type what you got, up to ${usd(owed)}.`}
                    {job.customerEmail.trim() ? " The customer is emailed a receipt." : ""}
                  </p>
                </form>
              )}
              {firmPrice && <p className="text-muted">{LOCKED_PRICE}</p>}
              {payments.length === 0 ? (
                <p className="text-muted">No payments yet.</p>
              ) : (
                <ul className="space-y-2">
                  {payments.map((payment) => (
                    <PaymentRow key={payment.id} payment={payment} jobId={job.id} owner={actor.role === "owner"} />
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {job.status === "held" || (job.status === "pending_area" && job.scheduledDate) ? (
            <form action={releaseHoldAction}>
              <input type="hidden" name="jobId" value={job.id} />
              <SubmitButton variant="outline">Release this hold</SubmitButton>
            </form>
          ) : null}

          {(job.status === "booked" || moneyInNoTime) && (actor.role === "customer" || actor.role === "owner") && (
            <Card>
              <CardHeader>
                <CardTitle>Before work starts</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p>
                  {moneyInNoTime ? "Cancel" : "Cancel or reschedule"} before work starts and we keep {usd(settings.cancelFee)}. If you paid that amount or less, the refund is $0. If we find something different on site, you can approve a new price or get refunded everything except travel.
                </p>
                <div className="flex flex-wrap gap-2">
                  <form action={cancelAction}>
                    <input type="hidden" name="jobId" value={job.id} />
                    <input type="hidden" name="kind" value="cancel" />
                    <SubmitButton variant="danger" size="sm">Cancel</SubmitButton>
                  </form>
                  {!moneyInNoTime && (
                    <form action={cancelAction}>
                      <input type="hidden" name="jobId" value={job.id} />
                      <input type="hidden" name="kind" value="reschedule" />
                      <SubmitButton variant="outline" size="sm">Reschedule</SubmitButton>
                    </form>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {["in_progress", "awaiting_approval", "balance_due", "disputed"].includes(job.status) && !invoice && (actor.role === "customer" || actor.role === "owner") && (
            <form action={requestCancelAction} className="space-y-2">
              <input type="hidden" name="jobId" value={job.id} />
              <p className="text-sm text-muted">Work has started, so we have to approve a cancellation. We&apos;ll set any refund.</p>
              <SubmitButton variant="outline">Request cancellation</SubmitButton>
            </form>
          )}

          {job.status === "price_change" && pendingChange && revisionPreview && (actor.role === "customer" || actor.role === "owner") && (
            <Card>
              <CardHeader>
                <CardTitle>Approve the new price</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                <p>{pendingChange.reason}</p>
                <p>
                  Was {usd(pendingChange.previousTotal)}. New price {usd(pendingChange.proposedTotal)}.
                </p>
                {revisionPreview.refund > 0 ? (
                  <p>If you approve, we refund {usd(revisionPreview.refund)} and the crew can start.</p>
                ) : revisionPreview.amountDueNow > 0 ? (
                  <p>
                    If you approve, you pay {usd(revisionPreview.amountDueNow)} now
                    {revisionPreview.balanceDue > 0 ? ` and ${usd(revisionPreview.balanceDue)} when the work is finished` : ""}. The crew starts after that payment.
                  </p>
                ) : (
                  <p>If you approve, nothing more is due right now and the crew can start.</p>
                )}
                <p>If you decline, we refund everything except the {usd(job.travelFee)} travel charge and cancel the job.</p>
                <div className="flex flex-wrap gap-2">
                  <form action={decidePriceChangeAction}>
                    <input type="hidden" name="jobId" value={job.id} />
                    <input type="hidden" name="decision" value="approve" />
                    <SubmitButton size="sm">Approve</SubmitButton>
                  </form>
                  <form action={decidePriceChangeAction}>
                    <input type="hidden" name="jobId" value={job.id} />
                    <input type="hidden" name="decision" value="decline" />
                    <SubmitButton size="sm" variant="danger">Decline</SubmitButton>
                  </form>
                </div>
              </CardContent>
            </Card>
          )}

          {crewCanChange && (
            <Card>
              <CardHeader>
                <CardTitle>On site, before work starts</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4 text-sm">
                {job.status === "booked" && (
                  <form action={revisePriceAction} className="space-y-2">
                    <input type="hidden" name="jobId" value={job.id} />
                    <p>Revise the price if the job is different from what they described. They approve or decline before anyone starts.</p>
                    <Input name="total" inputMode="decimal" aria-label="New total in dollars" placeholder="New total" required />
                    <Textarea name="reason" required minLength={3} placeholder="Short reason, such as extra drywall repair" />
                    <SubmitButton size="sm">Revise price</SubmitButton>
                  </form>
                )}
                <form action={cancelOnSiteAction} className="space-y-2">
                  <input type="hidden" name="jobId" value={job.id} />
                  <p>Cancel on site and refund everything except the {usd(job.travelFee)} travel charge. The usual {usd(settings.cancelFee)} cancel fee does not also apply.</p>
                  <SubmitButton size="sm" variant="danger">Cancel on site</SubmitButton>
                </form>
              </CardContent>
            </Card>
          )}

          {(actor.role === "worker" || actor.role === "owner") && job.status === "price_change" && (
            <p className="text-sm text-muted">Work can&apos;t start until the customer approves the price change.</p>
          )}
          {(actor.role === "worker" || actor.role === "owner") && job.status === "booked" && job.amountDueNow > 0 && (
            <p className="text-sm text-muted">Work can&apos;t start until the customer pays the extra {usd(job.amountDueNow)}.</p>
          )}
          {(actor.role === "worker" || actor.role === "owner") && job.status === "booked" && job.amountDueNow === 0 && (
            <form action={startWorkAction}>
              <input type="hidden" name="jobId" value={job.id} />
              <SubmitButton>Start work</SubmitButton>
            </form>
          )}
          {(actor.role === "worker" || actor.role === "owner") && job.status === "in_progress" && (
            <form action={completeWorkAction} className="space-y-2">
              <input type="hidden" name="jobId" value={job.id} />
              <Textarea name="note" placeholder="What the crew finished" />
              <SubmitButton>Mark the job done</SubmitButton>
            </form>
          )}
          {(actor.role === "worker" || actor.role === "owner") && SIGN_OFF_STATUSES.includes(job.status) && (
            <Card>
              <CardHeader>
                <CardTitle>On-site sign-off</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p className="text-muted">
                  Hand this phone to the manager or customer on site so they can confirm the work. The screen shows the work and the address only: no price, and no eX Construction name.
                </p>
                {(job.signOffs ?? [])
                  .filter((entry) => entry.via === "crew_phone")
                  .map((entry) => (
                    <p key={entry.at} className="rounded-md border border-pine/30 bg-pine/5 px-3 py-2">
                      Signed off by {entry.name}
                      {entry.title ? `, ${entry.title},` : ""} on{" "}
                      {new Date(entry.at).toLocaleString("en-US", { timeZone: "America/Detroit", dateStyle: "medium", timeStyle: "short" })}.
                      {entry.note ? ` “${entry.note}”` : ""}
                    </p>
                  ))}
                <Link className="inline-block rounded-md bg-pine px-4 py-2 font-semibold text-white" href={`/jobs/${job.id}/signoff`}>
                  Get a sign-off
                </Link>
              </CardContent>
            </Card>
          )}
          {(actor.role === "worker" || actor.role === "owner") && canLogHours(job) && (
            <HoursCard job={job} owner={actor.role === "owner"} myWorkerId={actor.workerId} workers={workers.filter((worker) => worker.active)} />
          )}

          {["awaiting_approval", "balance_due", "completed", "reviewed"].includes(job.status) && (actor.role === "customer" || actor.role === "owner") && (
            <Card>
              <CardHeader>
                <CardTitle>The finished work</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {(job.signOffs ?? []).map((entry) => (
                  <p key={entry.at} className="rounded-md border border-pine/30 bg-pine/5 px-3 py-2">
                    {entry.name}
                    {entry.title ? `, ${entry.title},` : ""} {entry.via === "crew_phone" ? "signed off on site" : "confirmed the work looks right"} on{" "}
                    {new Date(entry.at).toLocaleDateString("en-US", { timeZone: "America/Detroit", dateStyle: "medium" })}.
                  </p>
                ))}
                {(job.signOffs ?? []).length === 0 && actor.role === "owner" && job.status !== "awaiting_approval" && (
                  <p className="text-muted">The customer hasn&apos;t confirmed the work. That&apos;s optional, and payment doesn&apos;t wait on it.</p>
                )}
                {!(job.signOffs ?? []).some((entry) => entry.via === "job_page") && (actor.role === "customer" || job.status === "awaiting_approval") && (
                  <form action={approveWorkAction}>
                    <input type="hidden" name="jobId" value={job.id} />
                    <SubmitButton>The work looks right</SubmitButton>
                  </form>
                )}
                <form action={reportProblemAction} className="space-y-2">
                  <input type="hidden" name="jobId" value={job.id} />
                  <Textarea name="note" required placeholder="What needs another look" />
                  <SubmitButton variant="outline">Report a problem</SubmitButton>
                </form>
              </CardContent>
            </Card>
          )}

          {(actor.role === "customer" || actor.role === "owner") && !hidePrice && <WhiteLabelCard job={job} viewer={actor.role === "owner" ? "owner" : "customer"} />}

          {(job.status === "completed" || job.status === "reviewed") && actor.role === "customer" && (
            <Card>
              <CardHeader>
                <CardTitle>Review</CardTitle>
              </CardHeader>
              <CardContent>
                {review ? (
                  <p className="text-sm">{review.rating} of 5. {review.comment}</p>
                ) : (
                  <form action={reviewAction} className="space-y-2">
                    <input type="hidden" name="jobId" value={job.id} />
                    <label className="grid gap-1 text-sm font-semibold">
                      Rating
                      <select name="rating" className="h-10 rounded-md border border-line bg-card px-3" defaultValue="5">
                        {[5, 4, 3, 2, 1].map((star) => (
                          <option key={star} value={star}>{star} of 5</option>
                        ))}
                      </select>
                    </label>
                    <Textarea name="comment" placeholder="How did the job go?" />
                    {!job.whiteLabel && (
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" name="publishPhotos" defaultChecked /> eX Construction can show photos of this job with my review
                      </label>
                    )}
                    <SubmitButton>Save review</SubmitButton>
                  </form>
                )}
              </CardContent>
            </Card>
          )}

          {actor.role === "owner" && (
            <OwnerTools
              job={job}
              crews={crews.filter((crew) => crew.active)}
              canDiscount={canDiscount}
              canEdit={canEdit}
              canVoid={canVoid}
              billingZip={customerAccount?.billingZip ?? ""}
              builderRule={!settings.licenseNumber && (Boolean(job.notBuilderWork) || (job.total >= settings.builderThreshold && builderRuleApplies(job)))}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function paymentLabel(kind: PaymentRecord["kind"]): string {
  if (kind === "deposit") return "Deposit";
  if (kind === "balance") return "Balance";
  if (kind === "refund") return "Refund";
  return "Payment";
}

function methodLabel(method: PaymentRecord["method"]): string {
  if (method === "paypal") return "PayPal";
  if (method === "check") return "Check";
  // A card or bank payment made through the owner's pay link.
  if (method === "card") return "Card or bank";
  return "Cash";
}

/**
 * Hours on this job. A crew member sees and adds their own. The owner sees everyone's
 * and can add for anyone. Customers never see this card.
 */
function HoursCard({
  job,
  owner,
  myWorkerId,
  workers,
}: {
  job: JobRecord;
  owner: boolean;
  myWorkerId: string | null;
  workers: { id: string; fullName: string }[];
}) {
  const entries = (job.hours ?? [])
    .filter((entry) => owner || entry.workerId === myWorkerId)
    .sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at));
  const today = todayDetroit();
  return (
    <Card>
      <CardHeader>
        <CardTitle>{owner ? "Crew hours" : "My hours"}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {entries.length === 0 ? (
          <p className="text-muted">{owner ? "Nobody has logged hours on this job yet." : "You haven't logged hours on this job yet."}</p>
        ) : (
          <ul className="space-y-1.5">
            {entries.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line px-3 py-2">
                <span>
                  <span className="font-semibold">{hoursLabel(entry.hours)}</span> · {formatDate(entry.date)}
                  {owner ? ` · ${entry.workerName}` : ""}
                  {entry.note ? <span className="block text-muted">{entry.note}</span> : null}
                </span>
                <form action={removeHoursAction}>
                  <input type="hidden" name="jobId" value={job.id} />
                  <input type="hidden" name="entryId" value={entry.id} />
                  <SubmitButton size="sm" variant="ghost">Remove</SubmitButton>
                </form>
              </li>
            ))}
          </ul>
        )}
        {entries.length > 0 && <p className="font-semibold">Total: {hoursLabel(totalHours(entries))}</p>}
        <form action={addHoursAction} className="grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
          <input type="hidden" name="jobId" value={job.id} />
          {owner && (
            <label className="grid gap-1 font-semibold sm:col-span-2">
              Who worked
              <select name="workerId" required defaultValue="" className="h-10 rounded-md border border-line bg-card px-3 font-normal">
                <option value="" disabled>
                  Pick a crew member
                </option>
                {workers.map((worker) => (
                  <option key={worker.id} value={worker.id}>
                    {worker.fullName}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="grid gap-1 font-semibold">
            Day worked
            <Input name="date" type="date" required defaultValue={today} max={today} />
          </label>
          <label className="grid gap-1 font-semibold">
            Hours
            <Input name="hours" type="number" inputMode="decimal" required min={HOURS_LIMITS.min} max={HOURS_LIMITS.max} step={HOURS_LIMITS.step} placeholder="3.5" />
          </label>
          <label className="grid gap-1 font-semibold sm:col-span-2">
            <span>
              Note <span className="font-normal text-muted">(optional)</span>
            </span>
            <Input name="note" maxLength={HOURS_LIMITS.noteMax} placeholder="What you worked on" />
          </label>
          <div className="sm:col-span-2">
            <SubmitButton pendingLabel="Saving…">Add hours</SubmitButton>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function Callout({ children }: { children: React.ReactNode }) {
  return <p className="rounded-md border border-copper/30 bg-copper/10 px-3 py-2 text-sm">{children}</p>;
}

function PaymentRow({ payment, jobId, owner }: { payment: PaymentRecord; jobId: string; owner: boolean }) {
  return (
    <li className="rounded-md border border-line px-2 py-1.5">
      <p>
        {paymentLabel(payment.kind)} · {usd(payment.amount)} · {methodLabel(payment.method)} · {payment.status === "paid" ? "paid" : payment.status === "pending" ? "pending" : payment.status === "sent" ? "sent" : payment.status}
        {payment.closed ? " · closed" : ""}
      </p>
      {payment.note && <p className="text-muted">{payment.note}</p>}
      {owner && payment.kind === "refund" && payment.status === "pending" && (
        <form action={markRefundAction} className="mt-1">
          <input type="hidden" name="jobId" value={jobId} />
          <input type="hidden" name="paymentId" value={payment.id} />
          <SubmitButton size="sm" variant="outline">Mark refund sent</SubmitButton>
        </form>
      )}
    </li>
  );
}

function OwnerTools({
  job,
  crews,
  canDiscount,
  canEdit,
  canVoid,
  billingZip,
  builderRule,
}: {
  job: JobRecord;
  crews: { id: string; name: string }[];
  canDiscount: boolean;
  canEdit: boolean;
  canVoid: boolean;
  /** Show the builder-license choice: the job is over the amount and no license number is saved. */
  builderRule: boolean;
  billingZip: string;
}) {
  const invoice = invoiceOnly(job);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Owner tools</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {canDiscount && (
          <div className="space-y-3 border-b border-line pb-4">
            <p className="font-semibold">Discount</p>
            {job.discount && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-paper px-3 py-2">
                <span>
                  {usd(job.discount.amount)} off · {job.discount.reason}
                </span>
                <form action={removeDiscountAction}>
                  <input type="hidden" name="jobId" value={job.id} />
                  <SubmitButton size="sm" variant="outline">Remove</SubmitButton>
                </form>
              </div>
            )}
            <form action={discountAction} className="space-y-2">
              <input type="hidden" name="jobId" value={job.id} />
              <Input name="amount" inputMode="decimal" required aria-label="Discount in dollars" placeholder="Amount off, in dollars" />
              <Input name="reason" maxLength={120} aria-label="Reason the customer sees" placeholder="Reason the customer sees, such as Neighbor discount" />
              <label className="flex items-center gap-2">
                <input type="checkbox" name="notify" defaultChecked /> Email the customer the new price
              </label>
              <SubmitButton size="sm">{job.discount ? "Change the discount" : "Apply discount"}</SubmitButton>
              <p className="text-muted">Comes off the balance. The contract and invoice update on their own.</p>
            </form>
          </div>
        )}
        {canEdit && (
          <form action={editOwnerJobAction} className="space-y-2 border-b border-line pb-4">
            <input type="hidden" name="jobId" value={job.id} />
            <p className="font-semibold">Fix the write-up</p>
            <label className="grid gap-1 font-semibold">
              Short title
              <Input name="scope" defaultValue={job.scope} required minLength={3} maxLength={120} className="font-normal" />
            </label>
            <label className="grid gap-1 font-semibold">
              Details
              <Textarea name="description" defaultValue={job.description} className="font-normal" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1 font-semibold">
                Price before discount ($)
                <Input name="total" inputMode="decimal" defaultValue={grossTotal(job.lines)} required className="font-normal" />
              </label>
              <label className="grid gap-1 font-semibold">
                Of that, travel ($)
                <Input name="travel" inputMode="decimal" defaultValue={job.travelFee} className="font-normal" />
              </label>
              {invoice ? (
                <label className="grid gap-1 font-semibold">
                  Date the work was done
                  <Input name="doneOn" type="date" defaultValue={job.workDoneOn ?? ""} className="font-normal" />
                </label>
              ) : (
                !job.scheduledDate && (
                  <>
                    <label className="grid gap-1 font-semibold">
                      Hours on site each day
                      <Input name="hours" type="number" step="0.5" min={0.5} max={12} defaultValue={job.onsiteMinutes / 60} className="font-normal" />
                    </label>
                    <label className="grid gap-1 font-semibold">
                      Working days
                      <Input name="days" type="number" step="1" min={1} max={30} defaultValue={job.durationDays ?? 1} className="font-normal" />
                    </label>
                  </>
                )
              )}
            </div>
            <SubmitButton size="sm" variant="outline">Save changes</SubmitButton>
            <p className="text-muted">{invoice ? "Only while nothing has been paid. If you already emailed the invoice, email it again afterwards." : "Only while nothing has been paid. If the customer already signed, email them the contract again."}</p>
          </form>
        )}
        <form action={fixContactAction} className="space-y-2 border-b border-line pb-4">
          <input type="hidden" name="jobId" value={job.id} />
          <p className="font-semibold">Fix contact details</p>
          <p className="text-muted">
            For a mistyped email (bounced mail), a new phone number, or a changed billing address. Saves to their account and all their jobs; the job site address
            stays as it is.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1 font-semibold">
              Name
              <Input name="fullName" defaultValue={job.customerName} className="font-normal" required />
            </label>
            <label className="grid gap-1 font-semibold">
              Phone
              <Input name="phone" defaultValue={job.customerPhone} className="font-normal" required />
            </label>
            <label className="grid gap-1 font-semibold sm:col-span-2">
              Email (blank = none; you text them the link)
              <Input name="email" type="email" defaultValue={job.customerEmail} className="font-normal" />
            </label>
            <label className="grid gap-1 font-semibold">
              Billing address
              <Input name="billingAddress" defaultValue={job.billingAddress} className="font-normal" />
            </label>
            <label className="grid gap-1 font-semibold">
              Billing ZIP
              <Input name="billingZip" inputMode="numeric" maxLength={5} defaultValue={billingZip} className="font-normal" />
            </label>
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="resend" defaultChecked={Boolean(job.docSentAt)} />
            Email them the {invoice ? "invoice" : "agreement and invoice"} again after saving
          </label>
          <SubmitButton size="sm" variant="outline">Save contact details</SubmitButton>
        </form>
        {builderRule && (
          <form action={builderWorkAction} className="space-y-2 border-b border-line pb-4">
            <input type="hidden" name="jobId" value={job.id} />
            <input type="hidden" name="notBuilderWork" value={job.notBuilderWork ? "0" : "1"} />
            <p className="font-semibold">Builder license</p>
            <p className="text-muted">
              {job.notBuilderWork
                ? "You marked this as not builder work, so the contract says nothing about the builder rule."
                : "This job is over the builder amount and the app can't tell it isn't builder work, so the contract says a licensed contractor does the licensed part."}
            </p>
            <SubmitButton size="sm" variant="outline">{job.notBuilderWork ? "It is builder work" : "It's not builder work"}</SubmitButton>
          </form>
        )}
        {canVoid && (
          <form action={voidInvoiceAction} className="space-y-2 border-b border-line pb-4">
            <input type="hidden" name="jobId" value={job.id} />
            <p className="font-semibold">Void this invoice</p>
            <p className="text-muted">For an invoice written up by mistake. It&apos;s marked cancelled, and the customer gets a short email saying nothing is due if the invoice was already sent.</p>
            <SubmitButton size="sm" variant="danger">Void the invoice</SubmitButton>
          </form>
        )}
        {job.status === "scope_review" && (
          <div className="space-y-2">
            <p>
              {job.quoteMeta
                ? `Your number: ${usd(job.total)}. Range ${usd(job.quoteMeta.rangeLow)} to ${usd(job.quoteMeta.rangeHigh)}. The customer does not see a range. Release one firm price when you're ready.`
                : `Draft total, hidden from the customer: ${usd(job.total)}`}
            </p>
            <form action={releaseLicenseAction}>
              <input type="hidden" name="jobId" value={job.id} />
              <SubmitButton size="sm">We can do this. Release the quote</SubmitButton>
            </form>
          </div>
        )}
        {(job.status === "scope_review" || job.status === "pending_area") && (
          <form action={referOutAction} className="space-y-2">
            <input type="hidden" name="jobId" value={job.id} />
            <Textarea name="note" placeholder="Referral note to the customer" />
            <SubmitButton size="sm" variant="outline">Refer out</SubmitButton>
          </form>
        )}
        {job.status === "pending_area" && (
          <div className="flex flex-wrap gap-2">
            <form action={decideAreaAction}>
              <input type="hidden" name="jobId" value={job.id} />
              <input type="hidden" name="decision" value="approve" />
              <SubmitButton size="sm">Approve this address</SubmitButton>
            </form>
            <form action={decideAreaAction}>
              <input type="hidden" name="jobId" value={job.id} />
              <input type="hidden" name="decision" value="decline" />
              <SubmitButton size="sm" variant="outline">Decline</SubmitButton>
            </form>
          </div>
        )}
        {job.status === "cancel_requested" && (
          <div className="space-y-2">
            <p>Work already started. Type the refund. An empty box will not approve the cancellation.</p>
            <form action={resolveCancelAction} className="space-y-2">
              <input type="hidden" name="jobId" value={job.id} />
              <input type="hidden" name="decision" value="approve" />
              <Input name="refund" inputMode="decimal" aria-label="Refund amount in dollars" />
              <SubmitButton size="sm" variant="danger">Approve cancellation</SubmitButton>
            </form>
            <form action={resolveCancelAction}>
              <input type="hidden" name="jobId" value={job.id} />
              <input type="hidden" name="decision" value="decline" />
              <SubmitButton size="sm" variant="outline">Decline request</SubmitButton>
            </form>
          </div>
        )}
        {job.status === "disputed" && (
          <form action={resumeProblemAction}>
            <input type="hidden" name="jobId" value={job.id} />
            <SubmitButton size="sm" variant="outline">Clear the problem and continue</SubmitButton>
          </form>
        )}
        {job.scheduledDate && job.crewId && (
          <form action={reassignAction} className="space-y-2">
            <input type="hidden" name="jobId" value={job.id} />
            <label className="grid gap-1 font-semibold">
              Reassign crew
              <select name="crewId" defaultValue={job.crewId} className="h-10 rounded-md border border-line bg-card px-3 font-normal">
                {crews.map((crew) => (
                  <option key={crew.id} value={crew.id}>{crew.name}</option>
                ))}
              </select>
            </label>
            <p className="text-muted">{job.travelLocked ? "Paid travel stays as it is." : "Unpaid travel will be measured again from the new crew's previous stop."}</p>
            <SubmitButton size="sm" variant="outline">Save crew</SubmitButton>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
