"use client";

import { useRef, useState, useTransition } from "react";
import { readPasteAction } from "@/lib/actions";
import { filledLabels, fillFromRules, stillNeeded, type PasteFill, type PasteRead } from "@/lib/domain/paste-fill";

/** The returning customer picked in the Customer card, with the details saved on their account. */
export type PickedCustomer = { id: string; fullName: string; phone: string; email: string };

type Note = { ok: boolean; text: string; forCustomer: string };

/**
 * Paste a customer's message, or type the job in your own words, and the Add-a-job form
 * below fills itself in. With an AI key set the AI reads it; what it isn't sure about goes
 * to the bottom of Details. Without one, the built-in reader finds the contact details.
 * Nothing is saved until the owner taps Add the job.
 *
 * With a returning customer picked, the note is read for the job only: the work, the job
 * site and the price get filled in, and the Customer card is never touched.
 */
export function PasteFill({ customer }: { customer?: PickedCustomer }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [pending, start] = useTransition();
  const customerId = customer?.id ?? "";
  const customerName = customer?.fullName.trim() ?? "";

  function apply(form: HTMLFormElement, read: PasteRead) {
    const fill = read.fill;
    const put = (name: string, value: string) => {
      const field = form.elements.namedItem(name);
      if (!value || !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)) return;
      field.value = value;
    };
    // A picked customer's saved details are already in the Customer card, and saving the form
    // would write any change to their account. The note never fills those boxes. The picker is
    // checked as it stands now, in case a customer was picked while the note was being read.
    const picker = form.elements.namedItem("pickCustomer");
    const pickedNow = Boolean(customer) || (picker instanceof HTMLSelectElement && picker.value !== "");
    if (!pickedNow) {
      put("fullName", fill.fullName);
      put("phone", fill.phone);
      put("email", fill.email);
      put("billingAddress", fill.billingAddress);
      put("billingZip", fill.billingZip);
    }
    put("jobSiteAddress", fill.jobSiteAddress);
    put("service", fill.service);
    put("scope", fill.scope);
    put("description", fill.details);
    put("total", fill.total);
    put("travel", fill.travel);
    put("hours", fill.hours);
    put("days", fill.days);
    put("crewSize", fill.crewSize);
    put("done", fill.done);
    put("doneOn", fill.doneOn);
    const whiteLabel = form.elements.namedItem("whiteLabel");
    if (fill.whiteLabel && whiteLabel instanceof HTMLInputElement) whiteLabel.checked = true;
    setNote({ ...summary(read, fill, customer ? { name: customerName } : null), forCustomer: customerId });
  }

  function fill() {
    const area = box.current;
    const form = area?.closest("form");
    if (!area || !form) return;
    const text = area.value;
    if (!text.trim()) {
      setNote({ ok: false, text: customer ? "Paste the work order or their message, or type the job in the box first." : "Paste their message or type the job in the box first.", forCustomer: customerId });
      return;
    }
    setNote(null);
    start(async () => {
      let read: PasteRead;
      try {
        read = await readPasteAction(text, customer?.id);
      } catch {
        // No signal, or the site didn't answer: the built-in reader runs on the phone.
        read = { source: "rules", fill: fillFromRules(text, customer), why: "failed" };
      }
      apply(form, read);
    });
  }

  // A result line belongs to the customer it was read for; picking someone else clears it.
  const shown = note && note.forCustomer === customerId ? note : null;

  return (
    <div className="grid gap-2 rounded-md border border-line bg-card p-4 text-sm">
      <label className="grid gap-1 font-semibold">
        {customer ? "Paste the work order or their message, or type the job in your own words" : "Paste their message, or type the job in your own words"}
        <textarea
          ref={box}
          rows={4}
          className="rounded-md border border-line bg-card px-3 py-2 text-sm font-normal"
          placeholder={
            customer
              ? "Where the work is, what it is, and your price if you have one. The work below gets filled in."
              : "Who it's for, their phone, where, what the work is, and your price if you have one. The form below gets filled in."
          }
        />
      </label>
      <div>
        <button type="button" onClick={fill} disabled={pending} className="h-10 rounded-md border border-pine px-4 text-sm font-semibold text-pine disabled:opacity-60">
          {pending ? "Reading…" : "Fill in the form"}
        </button>
      </div>
      {shown ? (
        <p className={shown.ok ? "text-pine" : "text-red-700"}>{shown.text}</p>
      ) : (
        customer && <p className="text-muted">This job is for {customerName || "the customer you picked"}. Their saved details stay as they are; only the work gets filled in.</p>
      )}
    </div>
  );
}

/** The line under the button: what was filled in, what to look at, and what is still missing. Kept short for a phone. */
function summary(read: PasteRead, fill: PasteFill, customer: { name: string } | null): { ok: boolean; text: string } {
  const filled = filledLabels(fill);
  const picked = customer !== null;
  if (filled.length === 0) return { ok: false, text: `Couldn't find anything to fill in from that. Type it below.${whyNot(read, picked)}` };
  const doubts =
    fill.unsure > 0
      ? `Not sure about ${fill.unsure === 1 ? "1 thing: it's" : `${fill.unsure} things: they're`} at the bottom of Details. Fix or delete ${fill.unsure === 1 ? "it" : "them"} before you add the job, because Details prints on the agreement.`
      : "";
  if (read.source === "rules") {
    // The built-in reader only looks for contact details and an address; the title and price are always the owner's to add.
    const missing = picked ? [] : [!fill.fullName && "name", !fill.phone && "phone"].filter(Boolean);
    const parts = [`Filled in: ${filled.join(", ")}.`];
    if (missing.length) parts.push(`Couldn't find the ${missing.join(" or ")}; type it below.`);
    if (doubts) parts.push(doubts);
    parts.push(`Check them, then add the title and your price.${whyNot(read, picked)}`);
    return { ok: missing.length === 0 && fill.unsure === 0, text: parts.join(" ") };
  }
  const needed = stillNeeded(fill, picked);
  const parts = [`Filled in ${filled.length} ${filled.length === 1 ? "box" : "boxes"} below.`];
  if (customer) parts.push(customer.name ? `${customer.name}'s details were left as they are.` : "The customer's details were left as they are.");
  if (doubts) parts.push(doubts);
  if (needed.length > 0) parts.push(`Still needed: ${needed.join(", ")}.`);
  if (fill.unsure === 0) parts.push("Check it over before you add the job.");
  return { ok: fill.unsure === 0 && needed.length === 0, text: parts.join(" ") };
}

/** Why the AI didn't read it, when it didn't. */
function whyNot(read: PasteRead, picked: boolean): string {
  if (read.source === "ai") return "";
  const only = picked ? "only the address and the details" : "only contact details";
  if (read.why === "no-key") return ` The AI reader isn't connected, so ${only} are read.`;
  if (read.why === "busy") return ` The AI reader has been used a lot this hour, so ${only} were read.`;
  return ` The AI reader didn't answer, so ${only} were read. Tap the button to try again.`;
}
