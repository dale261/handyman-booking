import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { requireRole } from "@/lib/auth";
import { getRepository } from "@/lib/db/index";
import { formatDate, formatDateRange, usd } from "@/lib/format";
import { invoiceOnly } from "@/lib/domain/agreement";
import { jobDates } from "@/lib/domain/scheduling";
import { STATUS_LABEL, statusTone } from "@/lib/labels";
import { amountPaid, partPaid, prepaid } from "@/lib/services/booking";

export default async function OwnerJobsPage() {
  await requireRole("owner");
  const repo = getRepository();
  const [jobs, payments] = await Promise.all([repo.listJobs(), repo.listPayments()]);
  jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // Paid before a time was picked: still "Quote ready", but the money is in.
  const paidNoTime = new Set(jobs.filter((job) => prepaid(job, amountPaid(payments, job.id))).map((job) => job.id));
  // Part of the amount to book is in; the rest is still due.
  const partPaidNoTime = new Set(jobs.filter((job) => partPaid(job, amountPaid(payments, job.id))).map((job) => job.id));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-semibold text-ink">All jobs</h1>
          <p className="text-sm text-muted">Every job has a contract and invoice page built from its record.</p>
        </div>
        <Link href="/owner/jobs/new" className="inline-flex h-10 items-center rounded-md bg-pine px-4 text-sm font-semibold text-white hover:bg-pine-deep">
          Add a job (phone or in person)
        </Link>
      </div>
      {jobs.length === 0 ? (
        <p className="text-sm text-muted">No jobs yet. The first real invoice will be number 1000.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-card">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="text-left text-muted">
                <th className="px-3 py-2">Invoice</th>
                <th className="px-3 py-2">Customer</th>
                <th className="px-3 py-2">Job</th>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2 text-right">Total</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Contract</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id} className="border-t border-line">
                  <td className="px-3 py-2">{job.invoiceNumber ?? "—"}</td>
                  <td className="px-3 py-2">{job.customerName}</td>
                  <td className="px-3 py-2">
                    <Link className="font-semibold text-pine underline" href={`/jobs/${job.id}`}>{job.scope || job.description}</Link>
                    {job.ownerPriced && <span className="ml-2 text-xs text-muted">{invoiceOnly(job) ? "invoice, work done" : "phone job"}</span>}
                  </td>
                  <td className="px-3 py-2">{job.scheduledDate ? formatDateRange(jobDates(job)) : invoiceOnly(job) && job.workDoneOn ? `done ${formatDate(job.workDoneOn)}` : "—"}</td>
                  <td className="px-3 py-2 text-right">{usd(job.total)}</td>
                  <td className="px-3 py-2">
                    <Badge tone={statusTone(job.status)}>{STATUS_LABEL[job.status]}</Badge>
                    {paidNoTime.has(job.id) && <Badge tone="ok" className="ml-1">Paid, needs a time</Badge>}
                    {partPaidNoTime.has(job.id) && <Badge tone="wait" className="ml-1">Part paid</Badge>}
                    {job.whiteLabel && <Badge tone="wait" className="ml-1">White-label</Badge>}
                  </td>
                  <td className="px-3 py-2">
                    <Link className="font-semibold text-pine underline" href={`/jobs/${job.id}/contract`}>
                      {job.agreement ? "Signed" : job.docSentAt ? "Sent" : invoiceOnly(job) ? "Invoice" : "Open"}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
