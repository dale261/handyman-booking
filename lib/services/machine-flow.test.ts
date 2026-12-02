import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_USERS, LocalRepository } from "@/lib/db/local";
import { actorFromUser } from "@/lib/db/types";
import { builderRuleApplies, licensingStatement } from "@/lib/domain/agreement";
import { jobSiteAddress, parseDraft, type QuoteDraft } from "@/lib/domain/draft";
import { guessService } from "@/lib/domain/paste-contact";
import { noteFitsService } from "@/lib/domain/service-notes";
import { DEFAULT_SETTINGS } from "@/lib/domain/settings";
import { DEFAULT_PARAMS, SERVICE_LABELS } from "@/lib/domain/types";
import { createQuote } from "@/lib/services/booking";
import { publicEstimate, recordLead } from "@/lib/services/estimate";

const dirs: string[] = [];

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ex-machine-"));
  dirs.push(dir);
  return new LocalRepository(dir);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function draft(input: Record<string, unknown>): QuoteDraft {
  const parsed = parseDraft({ fullName: "Pat Tester", phone: "231-555-0100", address: "101 Example Ave, Cadillac, MI", ...input });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.draft;
}

const JAM = "The conveyor on our packing line keeps jamming";

describe("industrial machine repair on the public price page", () => {
  it("prices two hours in Cadillac at $95 an hour plus the regular travel, with no review", async () => {
    const result = await publicEstimate(repo(), draft({ service: "machine", params: { hours: 2 }, zip: "49601", description: JAM }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.review).toBe(false);
    expect(result.data.scope).toBe("Industrial machine repair, 2 hours");
    expect(result.data.lines.find((line) => line.kind === "service")).toMatchObject({ label: "Labor", detail: "2 hours at $95 an hour", amount: 190 });
    // Unlike drain clearing, a machine job in Cadillac pays travel.
    expect(result.data.lines.find((line) => line.kind === "travel")?.amount).toBe(DEFAULT_SETTINGS.travelMinimum);
    expect(result.data.total).toBe(2 * DEFAULT_SETTINGS.machineRate + DEFAULT_SETTINGS.travelMinimum);
    expect(result.data.dueNow).toBe(result.data.total);
    expect(result.data.balance).toBe(0);
    expect(result.data.assumptions.some((note) => note.startsWith("This price covers labor, not parts."))).toBe(true);
  });

  it("charges travel by the mile outside Cadillac", async () => {
    const result = await publicEstimate(
      repo(),
      draft({ service: "machine", params: { hours: 3 }, zip: "49684", address: "500 Sample Dr, Traverse City, MI", description: "Band saw blade guide is out of line" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.review).toBe(false);
    const labor = 3 * DEFAULT_SETTINGS.machineRate;
    const travel = result.data.lines.find((line) => line.kind === "travel")?.amount ?? 0;
    const premium = result.data.lines.find((line) => line.kind === "premium")?.amount ?? 0;
    expect(travel).toBeGreaterThanOrEqual(DEFAULT_SETTINGS.travelMinimum);
    // Grand Traverse is an area-charge county, the same as for every other job.
    expect(premium).toBeCloseTo(labor * (DEFAULT_SETTINGS.premiumMultiplier - 1), 2);
    expect(result.data.total).toBeCloseTo(labor + premium + travel, 2);
  });

  it("keeps the rush and pickup switches, which the helper job does not", async () => {
    const result = await publicEstimate(repo(), draft({ service: "machine", params: { hours: 2 }, zip: "49601", description: JAM, urgent: true, pickup: true }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.lines.find((line) => line.kind === "urgency")?.amount).toBe(DEFAULT_SETTINGS.urgency);
    expect(result.data.lines.find((line) => line.kind === "pickup")?.amount).toBe(DEFAULT_SETTINGS.pickup);
  });

  it("shows no price when the words point at a licensed trade", async () => {
    const result = await publicEstimate(repo(), draft({ service: "machine", params: { hours: 2 }, zip: "49601", description: "The saw keeps tripping the breaker" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.review).toBe(true);
    expect(result.data.total).toBe(0);
    expect(result.data.lines).toHaveLength(0);
  });

  it("names the job in the owner's lead notice", async () => {
    const store = repo();
    const asked = draft({ service: "machine", params: { hours: 2 }, zip: "49601", description: JAM });
    const priced = await publicEstimate(store, asked);
    if (!priced.ok) throw new Error(priced.error);
    const lead = await recordLead(store, asked, priced.data);
    expect(lead.service).toBe("machine");
    expect(lead.total).toBe(240);
    const note = (await store.listNotifications()).find((item) => item.kind === "lead");
    expect(note?.title).toContain(SERVICE_LABELS.machine);
    expect(note?.detail).toContain("Saw $240.00");
  });
});

describe("industrial machine repair after sign-up", () => {
  async function book(store: LocalRepository, description: string, hours: number) {
    const asked = draft({ service: "machine", params: { hours }, zip: "49601", description });
    const user = await store.getUser(DEMO_USERS.customer);
    if (!user) throw new Error("missing demo customer");
    const booked = await createQuote(store, actorFromUser(user), {
      service: asked.service,
      description: asked.description,
      params: { ...DEFAULT_PARAMS, ...asked.params },
      differentSite: true,
      jobSiteAddress: jobSiteAddress(asked),
      urgent: asked.urgent,
      pickup: asked.pickup,
      preferredWorkerId: null,
      photos: [],
    });
    if (!booked.ok) throw new Error(booked.error);
    return { asked, job: booked.data };
  }

  it("shows the same price the public page showed and is ready to book", async () => {
    const store = repo();
    const shown = await publicEstimate(store, draft({ service: "machine", params: { hours: 2 }, zip: "49601", description: JAM }));
    if (!shown.ok) throw new Error(shown.error);
    const { job } = await book(store, JAM, 2);
    expect(job.service).toBe("machine");
    expect(job.total).toBe(shown.data.total);
    expect(job.lines.map((line) => [line.label, line.amount])).toEqual(shown.data.lines.map((line) => [line.label, line.amount]));
    expect(job.status).toBe("quoted");
    expect(job.licenseLevel).toBe("ok");
    expect(job.onsiteMinutes).toBe(120);
    expect(job.amountDueNow).toBe(job.total);
  });

  it("waits for the owner when the words point at a licensed trade", async () => {
    const { job } = await book(repo(), "The saw keeps tripping the breaker", 2);
    expect(job.status).toBe("scope_review");
    expect(job.licenseLevel).toBe("refer");
    expect(job.licenseTrade).toBe("Electrical");
  });

  it("prints the contract's licensing statement the way the other listed jobs do", async () => {
    const { job } = await book(repo(), JAM, 8);
    expect(job.total).toBeGreaterThanOrEqual(DEFAULT_SETTINGS.builderThreshold);
    expect(builderRuleApplies(job)).toBe(false);
    const over = licensingStatement(DEFAULT_SETTINGS, job.total, false, job.service, builderRuleApplies(job));
    expect(over[0]).toContain("That rule does not apply to this kind of work");
    expect(over.join(" ")).not.toContain("a licensed contractor does the licensed part");
    const under = licensingStatement(DEFAULT_SETTINGS, 240, false, "machine", false);
    expect(under[0]).toContain("This job is under that amount");
  });
});

describe("industrial machine repair in the owner's tools", () => {
  it("is picked from the website form's job type, and not from a household machine", () => {
    expect(guessService("Industrial machine repair Our parts washer drain pump quit")).toBe("machine");
    expect(guessService("CNC router spindle is noisy")).toBe("machine");
    expect(guessService("Washing machine is leaking")).toBe("");
    expect(guessService("Clean the kitchen and bathrooms")).toBe("clean");
  });

  it("keeps machine notes on machine jobs only", () => {
    expect(noteFitsService("machine", "Machine repair is billed by the hour")).toBe(true);
    expect(noteFitsService("clean", "Machine repair is billed by the hour")).toBe(false);
    expect(noteFitsService("clean", "Wipe down the washing machine")).toBe(true);
    expect(noteFitsService("machine", "We clean up when we are done")).toBe(true);
  });
});
