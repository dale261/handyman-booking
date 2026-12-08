import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getRepository } from "@/lib/db/index";
import { payLinkHost } from "@/lib/domain/pay-link";
import { resendConfigured } from "@/lib/email";
import { pasteModelConfigured } from "@/lib/paste-ai";
import { checkPayPalKeys } from "@/lib/paypal";

/**
 * Owner-only: is the site able to take money and send email right now?
 * Answers the question without running a test payment.
 */
const EXPECTED = ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PAYPAL_ENV", "RESEND_API_KEY", "RESEND_FROM_EMAIL", "NEXT_PUBLIC_APP_URL"];

/** Names only, never values: which of the expected variables this build can see, and look-alikes that may be typos. */
function variableReport() {
  const names = Object.keys(process.env);
  const present = EXPECTED.filter((name) => (process.env[name] || "").trim() !== "");
  const missing = EXPECTED.filter((name) => !present.includes(name));
  const lookalikes = names.filter((name) => !EXPECTED.includes(name) && /paypal|resend|app_url/i.test(name));
  return { present, missing, lookalikes };
}

export async function ConnectionsCard() {
  const [paypal, settings] = await Promise.all([checkPayPalKeys(), getRepository().getSettings()]);
  // The owner's pay link (4Front). While one is saved it is how customers pay, and PayPal is hidden.
  const payLink = settings.payLink;
  const email = resendConfigured();
  // Optional, so it never turns the card red: which AI service (if any) this build has a key for.
  const ai = pasteModelConfigured();
  const paypalLive = paypal.ok && paypal.mode === "live";
  const allGood = (Boolean(payLink) || paypalLive) && email;
  const report = variableReport();
  const build = `${process.env.VERCEL_ENV || "local"} build ${(process.env.VERCEL_GIT_COMMIT_SHA || "").slice(0, 7) || "(no commit)"}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Is the site ready to take bookings?</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <Row
          label="4Front"
          tone={payLink ? "ok" : "wait"}
          status={payLink ? "On" : "Off"}
          detail={
            payLink
              ? `Customers get a Pay button that opens your pay link (${payLinkHost(payLink)}). A payment there doesn't mark itself: when it shows in 4Front, tap Mark card paid on the job.`
              : "No pay link saved. When 4Front gives you one, paste it under Rates, in Taking payments online."
          }
        />
        {payLink ? (
          <Row label="PayPal" tone="wait" status="Hidden" detail="Customers don't see PayPal while the 4Front pay link is on. Clear the link under Rates to bring it back." />
        ) : (
          <Row
            label="PayPal"
            tone={paypal.ok ? (paypal.mode === "live" ? "ok" : "wait") : "stop"}
            status={paypal.ok ? (paypal.mode === "live" ? "Live" : "Test mode") : "Not working"}
            detail={paypal.detail}
          />
        )}
        <Row
          label="Email"
          tone={email ? "ok" : "stop"}
          status={email ? "Connected" : "Not connected"}
          detail={email ? "Customers get their hold, receipt, and finished-work emails." : "No Resend key in Vercel. Emails pile up in the Queue instead of sending."}
        />
        <Row
          label="AI"
          tone={ai ? "ok" : "wait"}
          status={ai ? "Key set" : "Not connected"}
          detail={
            ai
              ? `Add a job reads what you paste or type and fills in the form (${ai === "anthropic" ? "Claude" : "OpenAI"}). The key is in Vercel; this doesn't test it.`
              : "Optional. Add a job still fills in contact details from a pasted message. To have AI read your own notes, an AI key goes into Vercel."
          }
        />
        {report.missing.length > 0 && (
          <div className="rounded-md bg-black/5 p-3 text-xs">
            <p className="font-semibold">What this build can see ({build})</p>
            <p>Found: {report.present.length ? report.present.join(", ") : "none of the expected names"}</p>
            <p>Missing: {report.missing.join(", ")}</p>
            {report.lookalikes.length > 0 && <p>Similar names that don&apos;t match exactly: {report.lookalikes.join(", ")}</p>}
            <p className="mt-1 text-muted">A variable saved in Vercel only reaches the site after the next deploy, and only if it&apos;s on the Production environment of this project with the name spelled exactly like this.</p>
          </div>
        )}
        {allGood && payLink ? (
          <p className="text-muted">
            Everything a customer needs is on. To see what a customer sees:{" "}
            <Link className="font-semibold text-pine underline" href="/owner/jobs/new">
              Add a job
            </Link>{" "}
            with your own name and phone and an email other than your sign-in, then open the link in the email that arrives. The Pay button opens your 4Front pay page.
          </p>
        ) : allGood ? (
          <p className="text-muted">
            Everything a customer needs is on. To watch a payment go through once, the way a customer would:{" "}
            <Link className="font-semibold text-pine underline" href="/owner/jobs/new">
              Add a job
            </Link>{" "}
            with your own name and phone, an email other than your sign-in, a price of $1, and tomorrow&apos;s date. Open the email that arrives, tap the link, and pay
            with a card or a personal PayPal account (not this business account). Then open the job here and tap Cancel on site, which refunds it through PayPal.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Row({ label, tone, status, detail }: { label: string; tone: "ok" | "wait" | "stop"; status: string; detail: string }) {
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
      <span className="w-16 font-semibold">{label}</span>
      <Badge tone={tone}>{status}</Badge>
      <span className="basis-full text-muted sm:basis-auto sm:flex-1">{detail}</span>
    </div>
  );
}
