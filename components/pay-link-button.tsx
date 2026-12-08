import { usd } from "@/lib/format";

/**
 * The customer's Pay button when the owner takes online payments through his pay link
 * (4Front). It opens the bank's payment page in a new tab.
 *
 * That page doesn't know the job, so the amount and what the payment is for are spelled
 * out here for the customer to type in. Nothing comes back from it either: the payment
 * shows on our pages once the owner records it.
 *
 * The four lines in the box use the payment page's own words, in the order they appear on
 * it (4Front's form, as the owner saw it on Dec 8, 2026): the amount at the top, "Payment
 * schedule" (One-time payment, Recur weekly, Recur monthly), "Email for receipt" and
 * "What is this payment for?". If that page changes, change these to match.
 */
export function PayLinkButton({
  url,
  due,
  invoiceNumber,
  customerName,
  owner = false,
  children,
}: {
  url: string;
  due: number;
  invoiceNumber: number | null;
  /** Used as the reference when the job has no invoice number yet. */
  customerName: string;
  /** The owner is looking at it: the small print says whose button this is instead of talking to the customer. */
  owner?: boolean;
  /** Extra small print under the button, such as "Paying accepts the agreement below." */
  children?: React.ReactNode;
}) {
  const reference = invoiceNumber ? `Invoice ${invoiceNumber}` : customerName.trim() || "Your name";
  return (
    <div className="space-y-2">
      <a href={url} target="_blank" rel="noopener noreferrer" className="inline-block rounded-md bg-pine px-4 py-2 font-semibold text-white">
        Pay {usd(due)} by card or bank
      </a>
      <div className="rounded-md border border-line bg-paper px-3 py-2">
        <p className="text-muted">On the payment page:</p>
        <p>
          Amount: <span className="font-semibold">{usd(due)}</span>
        </p>
        <p>
          Payment schedule: leave on <span className="font-semibold">One-time payment</span>
        </p>
        <p>
          Email for receipt: <span className="font-semibold">your email</span>
        </p>
        <p>
          What is this payment for? <span className="font-semibold">{reference}</span>
        </p>
      </div>
      {owner ? (
        <p className="text-xs text-muted">This is the Pay button your customer sees. It opens your 4Front pay page in a new tab.</p>
      ) : (
        <p className="text-xs text-muted">
          It opens in a new tab. Your payment shows here once we&apos;ve recorded it.{children ? " " : ""}
          {children}
        </p>
      )}
    </div>
  );
}
