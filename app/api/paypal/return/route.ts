import { NextResponse } from "next/server";
import { currentActor } from "@/lib/auth";
import { getRepository } from "@/lib/db/index";
import type { Actor } from "@/lib/db/types";
import { flushEmails } from "@/lib/email";
import { appUrl, usd } from "@/lib/format";
import { onlinePay } from "@/lib/online-pay";
import { capturePayPalOrder, getPayPalOrder } from "@/lib/paypal";
import { allowRequest, ANON_LIMIT } from "@/lib/rate-limit";
import { linkActor, tokenMatches } from "@/lib/services/agreement";
import { amountPayable, notify, payJob, unscheduledFirm } from "@/lib/services/booking";

/**
 * Where PayPal sends the customer after they approve the payment.
 *
 * Two ways in: signed in (the job page's Pay button) or holding the job's emailed
 * contract link (`k`), which needs no account. Either way the customer lands back
 * where they started, with a notice.
 *
 * Order of operations matters: everything that could reject the payment is
 * checked BEFORE the capture call, so a rejected return never leaves the
 * customer charged with nothing recorded. The capture is the last step, and
 * a refreshed or repeated return finds the order already captured and records
 * that same capture once.
 */
export async function GET(request: Request) {
  if (!(await allowRequest(ANON_LIMIT, request.headers))) {
    return NextResponse.redirect(
      `${appUrl()}/login?error=${encodeURIComponent("Too many attempts from this network. Wait a few minutes and try again.")}`,
    );
  }
  const url = new URL(request.url);
  const jobId = url.searchParams.get("job") || "";
  const orderId = url.searchParams.get("token") || "";
  const linkToken = url.searchParams.get("k") || "";
  const back = (kind: "notice" | "error", message: string) =>
    NextResponse.redirect(
      linkToken
        ? `${appUrl()}/contract/${jobId}?k=${encodeURIComponent(linkToken)}&${kind}=${encodeURIComponent(message)}`
        : `${appUrl()}/jobs/${jobId}?${kind}=${encodeURIComponent(message)}`,
    );

  const repo = getRepository();
  const job = jobId ? await repo.getJob(jobId) : null;

  let actor: Actor | null = null;
  if (linkToken) {
    // The emailed link stands in for a sign-in, for this one job only.
    if (!job || !tokenMatches(job, linkToken)) return NextResponse.redirect(`${appUrl()}/`);
    actor = linkActor(job);
  } else {
    actor = await currentActor();
    if (!actor) return NextResponse.redirect(`${appUrl()}/login?next=${encodeURIComponent(`/api/paypal/return?job=${jobId}&token=${orderId}`)}`);
  }
  if (!jobId || !orderId) return back("error", "PayPal didn't send an order back. Nothing was charged.");
  if (!job) return back("error", "Job not found. Nothing was charged.");
  if (actor.role === "customer" && job.customerId !== actor.id) return back("error", "That job belongs to another customer. Nothing was charged.");
  if (job.paypalOrderId && job.paypalOrderId !== orderId) return back("error", "That PayPal checkout doesn't match this invoice. Nothing was charged.");

  try {
    const order = await getPayPalOrder(orderId);

    // Already captured: the customer refreshed this page or came back twice. Record it once, charge nothing more.
    if (order.status === "COMPLETED" && order.captureId) {
      const result = await payJob(repo, actor, jobId, "paypal", order.captureId);
      await flushEmails(repo).catch((error) => console.error("[email] flush failed", error));
      if (!result.ok) return back("error", result.error);
      return back("notice", "Payment received.");
    }

    // The owner turned PayPal off (a pay link is saved) while this checkout was open. Take nothing.
    if (onlinePay(await repo.getSettings()).kind !== "paypal") {
      return back("error", "We've changed how we take payments, so nothing was charged. Use the Pay button on this page.");
    }
    const expected = amountPayable(job);
    if (expected <= 0) return back("error", "Nothing is due on this job right now, so we didn't take the PayPal payment.");
    if (job.status === "held" && job.holdUntil && new Date(job.holdUntil).getTime() <= Date.now()) {
      return back("error", "That hold ran out before the payment went through, so nothing was charged. Pick a new time and pay again.");
    }
    if (Math.abs(order.amount - expected) > 0.02) {
      return back(
        "error",
        `That PayPal checkout was for ${usd(order.amount)}, but ${usd(expected)} is due now, so nothing was charged. Start the payment again.`,
      );
    }
    if (order.status !== "APPROVED") {
      return back("error", "PayPal didn't finish approving the payment, so nothing was charged. Try again.");
    }

    const capture = await capturePayPalOrder(orderId);
    if (capture.status === "DECLINED" || capture.status === "FAILED") {
      return back("error", "PayPal declined the payment. Nothing was charged. Try another way to pay.");
    }
    const alreadyBooked = job.status === "booked";
    const noTimeYet = unscheduledFirm(job);
    const result = await payJob(repo, actor, jobId, "paypal", capture.captureId, {
      note: capture.status === "PENDING" ? "PayPal shows this payment as pending. Check PayPal before the work starts." : undefined,
    });
    await flushEmails(repo).catch((error) => console.error("[email] flush failed", error));
    if (!result.ok) {
      // Money moved but the job couldn't take it (a race with an expiring hold, say). Tell the owner so it gets matched or refunded.
      console.error("[paypal] captured but not recorded", { jobId, orderId, captureId: capture.captureId, error: result.error });
      const settings = await repo.getSettings();
      await notify(
        repo,
        settings,
        "pay",
        `PayPal payment needs matching: ${usd(capture.amount)} on invoice #${job.invoiceNumber ?? "?"}`,
        `${job.customerName} (${job.customerPhone}) paid ${usd(capture.amount)} by PayPal (capture ${capture.captureId}), but the job couldn't record it: ${result.error} Match it to the job or refund it in PayPal.`,
        job.id,
      );
      await flushEmails(repo).catch((error) => console.error("[email] flush failed", error));
      return back("error", `${result.error} Your PayPal payment did go through, and we'll match it to this invoice.`);
    }
    return back(
      "notice",
      alreadyBooked ? "Payment received." : noTimeYet ? "Payment received. Your price is locked; pick a time below whenever you're ready." : "Payment received. You're booked.",
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "PayPal capture failed.";
    return back("error", message);
  }
}
