import { describe, expect, it } from "vitest";
import { filledLabels, fillFromModel, fillFromRules, NOT_SURE_HEADING, PASTE_RETURNING, PASTE_SYSTEM, pasteSystem, pasteUserContent, siteFromBilling, stillNeeded } from "@/lib/domain/paste-fill";

const limits = { minHours: 0.5, maxHours: 12, maxDays: 30, maxCrew: 4, maxTotal: 50_000, maxDoneDaysAgo: 365 };
const options = { today: "2026-11-23", limits };

/** A full model answer with nothing in it; each test overrides what it needs. */
function answer(over: Record<string, unknown>) {
  return {
    customerName: "",
    phone: "",
    email: "",
    billingAddress: "",
    billingZip: "",
    jobSiteAddress: "",
    service: "other",
    title: "",
    details: "",
    price: null,
    travel: null,
    hours: null,
    days: null,
    people: null,
    workDone: "unknown",
    doneOn: "",
    whiteLabel: false,
    notSure: [],
    ...over,
  };
}

describe("fillFromModel", () => {
  it("fills the whole form from the owner's own note", () => {
    const note = "mary johnson 231-555-0142 mary.j@example.com, toilet clogged at 412 Pine St Cadillac MI 49601. snaked it today, $350, took about 2 hours";
    const got = fillFromModel(
      answer({
        customerName: "Mary Johnson",
        phone: "231-555-0142",
        email: "mary.j@example.com",
        billingAddress: "412 Pine St, Cadillac, MI",
        billingZip: "49601",
        service: "drain",
        title: "Clear clogged toilet",
        details: "Cleared a clogged toilet with a drain snake.",
        price: 350,
        hours: 2,
        workDone: "yes",
        doneOn: "2026-11-23",
      }),
      note,
      options,
    );
    expect(got).not.toBeNull();
    expect(got?.fullName).toBe("Mary Johnson");
    expect(got?.phone).toBe("231-555-0142");
    expect(got?.email).toBe("mary.j@example.com");
    expect(got?.billingAddress).toBe("412 Pine St, Cadillac, MI");
    expect(got?.billingZip).toBe("49601");
    expect(got?.service).toBe("drain");
    expect(got?.scope).toBe("Clear clogged toilet");
    expect(got?.details).toBe("Cleared a clogged toilet with a drain snake.");
    expect(got?.total).toBe("350");
    expect(got?.hours).toBe("2");
    expect(got?.done).toBe("done");
    expect(got?.doneOn).toBe("2026-11-23");
    expect(got?.unsure).toBe(0);
    expect(stillNeeded(got!)).toEqual([]);
  });

  it("never fills a price that isn't written in the note", () => {
    const got = fillFromModel(answer({ customerName: "Sam Ortega", title: "Hang a TV", details: "Hang a 65 inch TV.", price: 275 }), "Sam Ortega wants a 65 inch TV hung", options);
    expect(got?.total).toBe("");
    expect(got?.unsure).toBe(1);
    expect(got?.details).toBe(`Hang a 65 inch TV.\n\n${NOT_SURE_HEADING}\n- Price: $275? That number isn't in your note.`);
    expect(stillNeeded(got!)).toEqual(["phone", "price"]);
  });

  it("reads a price written with a comma or cents", () => {
    expect(fillFromModel(answer({ title: "Paint two rooms", price: 1200 }), "paint two rooms for $1,200", options)?.total).toBe("1200");
    expect(fillFromModel(answer({ title: "Paint two rooms", price: 349.5 }), "paint two rooms 349.50", options)?.total).toBe("349.5");
  });

  it("keeps travel only when it is in the note and no more than the price", () => {
    const note = "fix the gate, 400 total, 60 of that is travel";
    expect(fillFromModel(answer({ title: "Fix the gate", price: 400, travel: 60 }), note, options)?.travel).toBe("60");
    const wrong = fillFromModel(answer({ title: "Fix the gate", price: 400, travel: 75 }), note, options);
    expect(wrong?.travel).toBe("");
    expect(wrong?.details).toContain("- Travel: $75?");
  });

  it("drops a phone, email or ZIP the note doesn't contain and says so in Details", () => {
    const got = fillFromModel(
      answer({ customerName: "Lee Park", phone: "231-555-9999", email: "lee@example.com", billingAddress: "9 Oak Ave, Lake City", billingZip: "49651", title: "Fix two deck boards" }),
      "Lee Park, 9 Oak Ave Lake City, two loose deck boards. call 231 555 0111",
      options,
    );
    expect(got?.fullName).toBe("Lee Park");
    expect(got?.billingAddress).toBe("9 Oak Ave, Lake City");
    expect(got?.phone).toBe("");
    expect(got?.email).toBe("");
    expect(got?.billingZip).toBe("");
    expect(got?.unsure).toBe(3);
    expect(got?.details).toContain("- Phone: 231-555-9999?");
    expect(got?.details).toContain("- Email: lee@example.com?");
    expect(got?.details).toContain("- ZIP: 49651? It isn't in your note.");
  });

  it("accepts a phone written with spaces, a leading 1, or no area code", () => {
    expect(fillFromModel(answer({ phone: "(231) 555-0111", title: "Job" }), "call 1 231 555 0111", options)?.phone).toBe("231-555-0111");
    expect(fillFromModel(answer({ phone: "555-0111", title: "Job" }), "call 555-0111", options)?.phone).toBe("555-0111");
  });

  it("won't fill a name or address the model expanded on its own", () => {
    const got = fillFromModel(
      answer({ customerName: "Dollar General", billingAddress: "1401 N Mitchell St, Cadillac, MI 49601", title: "Clear floor drain" }),
      "DG on mitchell, floor drain backed up",
      options,
    );
    expect(got?.fullName).toBe("");
    expect(got?.billingAddress).toBe("");
    expect(got?.details).toContain("- Customer name: Dollar General?");
    expect(got?.details).toContain("- Billing address: 1401 N Mitchell St, Cadillac, MI 49601?");
  });

  it("matches a name whatever the capitals, and takes the ZIP from the address", () => {
    const got = fillFromModel(answer({ customerName: "Tina Marsh", billingAddress: "412 Pine St, Cadillac, MI 49601", title: "Paint two bedrooms" }), "tina marsh\n412 pine st cadillac mi 49601\npaint 2 bedrooms", options);
    expect(got?.fullName).toBe("Tina Marsh");
    expect(got?.billingZip).toBe("49601");
  });

  it("puts a store's address in the job site when the customer is someone else", () => {
    const note = "Apex Facility Services, ap@apexfs.example, wants the mens room sink drain cleared at the store, 1650 S Mitchell St Cadillac 49601. white label. $250";
    const got = fillFromModel(
      answer({
        customerName: "Apex Facility Services",
        email: "ap@apexfs.example",
        jobSiteAddress: "1650 S Mitchell St, Cadillac, MI 49601",
        service: "drain",
        title: "Clear restroom sink drain",
        details: "Clear the men's room sink drain at the store.",
        price: 250,
        workDone: "no",
        whiteLabel: true,
      }),
      note,
      options,
    );
    expect(got?.billingAddress).toBe("");
    expect(got?.jobSiteAddress).toBe("1650 S Mitchell St, Cadillac, MI 49601");
    expect(got?.whiteLabel).toBe(true);
    expect(got?.done).toBe("schedule");
    expect(got?.total).toBe("250");
  });

  it("puts the ZIP on the job site line when that is the only address", () => {
    const note = "Mary Johnson 231-555-0142, kitchen sink clogged, 412 Pine St Cadillac MI 49601, $250";
    const got = fillFromModel(answer({ customerName: "Mary Johnson", phone: "231-555-0142", jobSiteAddress: "412 Pine St, Cadillac, MI", billingZip: "49601", service: "drain", title: "Clear kitchen sink drain", price: 250 }), note, options);
    expect(got?.jobSiteAddress).toBe("412 Pine St, Cadillac, MI 49601");
    expect(got?.billingAddress).toBe("");
    expect(got?.billingZip).toBe("");
    // Already on the line: not added twice, and still not put in the billing box.
    const twice = fillFromModel(answer({ jobSiteAddress: "412 Pine St, Cadillac, MI 49601", billingZip: "49601", title: "Clear kitchen sink drain" }), note, options);
    expect(twice?.jobSiteAddress).toBe("412 Pine St, Cadillac, MI 49601");
    expect(twice?.billingZip).toBe("");
  });

  it("keeps a billing ZIP with the billing address, and a ZIP with no address at all", () => {
    const note = "bill to Apex, 90 Monroe Ave Grand Rapids 49503. work is at 1650 S Mitchell St Cadillac 49601";
    const both = fillFromModel(answer({ billingAddress: "90 Monroe Ave, Grand Rapids", billingZip: "49503", jobSiteAddress: "1650 S Mitchell St, Cadillac 49601", title: "Clear sink drain" }), note, options);
    expect(both?.billingAddress).toBe("90 Monroe Ave, Grand Rapids");
    expect(both?.billingZip).toBe("49503");
    expect(both?.jobSiteAddress).toBe("1650 S Mitchell St, Cadillac 49601");
    const zipOnly = fillFromModel(answer({ billingZip: "49601", title: "Clear sink drain" }), "sink drain, somewhere in 49601", options);
    expect(zipOnly?.billingZip).toBe("49601");
    expect(zipOnly?.jobSiteAddress).toBe("");
  });

  it("ticks white-label only when the note says the words", () => {
    const got = fillFromModel(answer({ title: "Clear sink drain", whiteLabel: true }), "store job for the maintenance company, clear sink drain", options);
    expect(got?.whiteLabel).toBe(false);
    expect(got?.details).toContain("- White-label job? Tick the box if it is.");
  });

  it("leaves the job site blank when it's the same as the billing address", () => {
    const got = fillFromModel(answer({ billingAddress: "88 Lake Rd, Manton MI", jobSiteAddress: "88 Lake Rd, Manton MI", title: "Hang a TV" }), "88 Lake Rd, Manton MI hang a tv", options);
    expect(got?.billingAddress).toBe("88 Lake Rd, Manton MI");
    expect(got?.jobSiteAddress).toBe("");
  });

  it("adds the model's own doubts to the bottom of Details", () => {
    const got = fillFromModel(
      answer({ customerName: "Mary", title: "Replace kitchen faucet", details: "Replace the kitchen faucet. Customer supplies the faucet.", notSure: ["Price: $350 or $530?", "  ", "Mary: the customer, or the store manager?"] }),
      "mary - kitchen faucet, she has the faucet. 350? or was it 530",
      options,
    );
    expect(got?.unsure).toBe(2);
    expect(got?.total).toBe("");
    expect(got?.details).toBe(
      `Replace the kitchen faucet. Customer supplies the faucet.\n\n${NOT_SURE_HEADING}\n- Price: $350 or $530?\n- Mary: the customer, or the store manager?`,
    );
  });

  it("checks hours, days and people against the form's limits", () => {
    const ok = fillFromModel(answer({ title: "Build a shed", hours: 7.75, days: 3, people: 2 }), "shed, 3 days, two guys, about 8 hours a day", options);
    expect(ok?.hours).toBe("8");
    expect(ok?.days).toBe("3");
    expect(ok?.crewSize).toBe("2");
    const bad = fillFromModel(answer({ title: "Build a shed", hours: 16, days: 0, people: 9 }), "shed", options);
    expect(bad?.hours).toBe("");
    expect(bad?.days).toBe("");
    expect(bad?.crewSize).toBe("");
    expect(bad?.unsure).toBe(3);
  });

  it("keeps a finished date only when it is a real day that isn't in the future", () => {
    expect(fillFromModel(answer({ title: "Fix door", workDone: "yes", doneOn: "2026-11-20" }), "fixed the door friday", options)?.doneOn).toBe("2026-11-20");
    const future = fillFromModel(answer({ title: "Fix door", workDone: "yes", doneOn: "2026-11-27" }), "fixed the door", options);
    expect(future?.done).toBe("done");
    expect(future?.doneOn).toBe("");
    expect(future?.details).toContain("- Date the work was done: 2026-11-27?");
    expect(fillFromModel(answer({ title: "Fix door", workDone: "yes", doneOn: "2026-02-30" }), "fixed the door", options)?.doneOn).toBe("");
    expect(fillFromModel(answer({ title: "Fix door", workDone: "unknown", doneOn: "2026-11-20" }), "fix the door", options)?.done).toBe("");
  });

  it("ignores a service that isn't on the list and a title that is too short", () => {
    const got = fillFromModel(answer({ service: "roofing", title: "ok", details: "Patch the roof." }), "patch the roof", options);
    expect(got?.service).toBe("");
    expect(got?.scope).toBe("");
    expect(got?.details).toBe("Patch the roof.");
  });

  it("returns null for an answer it can't use", () => {
    expect(fillFromModel(null, "note", options)).toBeNull();
    expect(fillFromModel("Mary, 231-555-0142", "note", options)).toBeNull();
    expect(fillFromModel([answer({ title: "Job" })], "note", options)).toBeNull();
    expect(fillFromModel(answer({}), "note", options)).toBeNull();
  });
});

describe("fillFromRules", () => {
  it("gives the built-in reader's answer in the same shape, with no title or price", () => {
    const got = fillFromRules("Sam Ortega\n231.555.0199\n88 Lake Rd, Manton MI 49663\nCan you hang a 65 inch TV over the fireplace? $300");
    expect(got.fullName).toBe("Sam Ortega");
    expect(got.phone).toBe("231-555-0199");
    expect(got.billingAddress).toBe("88 Lake Rd, Manton MI 49663");
    expect(got.billingZip).toBe("49663");
    expect(got.service).toBe("tv");
    expect(got.scope).toBe("");
    expect(got.total).toBe("");
    expect(got.unsure).toBe(0);
    expect(filledLabels(got)).toEqual(["name", "phone", "address", "ZIP", "service", "details"]);
    expect(stillNeeded(got)).toEqual(["title", "price"]);
  });
});

describe("a returning customer is already picked", () => {
  const saved = { fullName: "Mary Johnson", phone: "231-555-0142", email: "mary.j@example.com" };
  const picked = { ...options, returning: saved };
  // The shape of a store-maintenance company's work order. Every name and number here is made up.
  const workOrder = [
    "5550123-01",
    "ACME FM",
    "",
    "SITE:",
    "NORTHSIDE HARDWARE #12 Location: 204",
    "100 EXAMPLE AVE",
    "CADILLAC, MI 49601",
    "",
    "DESCRIPTION:",
    "Please send a tech to 204 - Cadillac to look at the leaking faucet in the break room. ADDED SCOPE: no hot water in the restrooms.",
    "",
    "ETA:2026-11-23",
  ].join("\n");

  it("fills in the work from a pasted work order and none of the customer's boxes", () => {
    const details = "Work order 5550123-01 (Acme FM)\nLook at the leaking faucet in the break room. Added scope: no hot water in the restrooms. ETA 2026-11-23.";
    const got = fillFromModel(
      answer({
        jobSiteAddress: "Northside Hardware #12 Location 204, 100 Example Ave, Cadillac, MI 49601",
        title: "Fix leaking faucet and hot water",
        details,
        workDone: "no",
      }),
      workOrder,
      picked,
    );
    expect(got?.jobSiteAddress).toBe("Northside Hardware #12 Location 204, 100 Example Ave, Cadillac, MI 49601");
    expect(got?.scope).toBe("Fix leaking faucet and hot water");
    expect(got?.details).toBe(details);
    expect(got?.done).toBe("schedule");
    expect([got?.fullName, got?.phone, got?.email, got?.billingAddress, got?.billingZip]).toEqual(["", "", "", "", ""]);
    expect(got?.unsure).toBe(0);
    expect(filledLabels(got!)).toEqual(["job site", "service", "title", "details"]);
    // The customer's name and phone are already on the form, so only the price is left to add.
    expect(stillNeeded(got!, true)).toEqual(["price"]);
    expect(stillNeeded(got!)).toEqual(["name", "phone", "price"]);
  });

  it("doesn't question the company that sent the work order when Details already names it", () => {
    const got = fillFromModel(
      answer({ customerName: "Acme FM", jobSiteAddress: "100 Example Ave, Cadillac, MI 49601", title: "Fix leaking faucet", details: "Work order 5550123-01 (Acme FM)\nLook at the leaking faucet in the break room." }),
      workOrder,
      picked,
    );
    expect(got?.fullName).toBe("");
    expect(got?.unsure).toBe(0);
    expect(got?.details).toBe("Work order 5550123-01 (Acme FM)\nLook at the leaking faucet in the break room.");
  });

  it("says nothing when the note repeats the customer's own name and number", () => {
    const note = "Mary called from 231-555-0142, the gate latch is broken at the house. $150";
    const got = fillFromModel(answer({ customerName: "Mary", phone: "(231) 555-0142", title: "Fix gate latch", details: "The gate latch is broken.", price: 150 }), note, picked);
    expect([got?.fullName, got?.phone, got?.email]).toEqual(["", "", ""]);
    expect(got?.total).toBe("150");
    expect(got?.details).toBe("The gate latch is broken.");
    expect(got?.unsure).toBe(0);
    expect(stillNeeded(got!, true)).toEqual([]);
  });

  it("keeps someone else's name, phone and email as lines to look at, and fills in none of them", () => {
    const note = "Dana Reyes 231-555-0100 dana@northside.example says the back door won't latch at 100 Example Ave Cadillac MI 49601";
    const got = fillFromModel(
      answer({
        customerName: "Dana Reyes",
        phone: "231-555-0100",
        email: "dana@northside.example",
        jobSiteAddress: "100 Example Ave, Cadillac, MI 49601",
        title: "Fix back door latch",
        details: "The back door won't latch.",
      }),
      note,
      picked,
    );
    expect([got?.fullName, got?.phone, got?.email]).toEqual(["", "", ""]);
    expect(got?.jobSiteAddress).toBe("100 Example Ave, Cadillac, MI 49601");
    expect(got?.unsure).toBe(3);
    expect(got?.details).toBe(
      [
        "The back door won't latch.",
        "",
        NOT_SURE_HEADING,
        "- Name in your note: Dana Reyes. The customer is still Mary Johnson.",
        "- Phone in your note: 231-555-0100. The saved number for Mary Johnson wasn't changed.",
        "- Email in your note: dana@northside.example. The saved email for Mary Johnson wasn't changed.",
      ].join("\n"),
    );
  });

  it("puts the note's only address on the job site, whichever box the model put it in", () => {
    const note = "toilet clogged at 412 Pine St Cadillac MI 49601";
    const asBilling = fillFromModel(answer({ billingAddress: "412 Pine St, Cadillac, MI", billingZip: "49601", service: "drain", title: "Clear clogged toilet" }), note, picked);
    expect(asBilling?.jobSiteAddress).toBe("412 Pine St, Cadillac, MI 49601");
    expect([asBilling?.billingAddress, asBilling?.billingZip]).toEqual(["", ""]);
    expect(asBilling?.unsure).toBe(0);
    const inBoth = fillFromModel(answer({ billingAddress: "412 Pine St, Cadillac, MI 49601", jobSiteAddress: "412 Pine St, Cadillac, MI 49601", title: "Clear clogged toilet" }), note, picked);
    expect(inBoth?.jobSiteAddress).toBe("412 Pine St, Cadillac, MI 49601");
    expect([inBoth?.billingAddress, inBoth?.billingZip]).toEqual(["", ""]);
    expect(inBoth?.unsure).toBe(0);
  });

  it("never changes the saved billing address, even when the note gives a new one", () => {
    const note = "bill to PO Box 9 Cadillac MI 49601. The work is at 412 Pine St Cadillac, replace the porch light";
    const got = fillFromModel(
      answer({ billingAddress: "PO Box 9, Cadillac, MI 49601", billingZip: "49601", jobSiteAddress: "412 Pine St, Cadillac", title: "Replace porch light", details: "Replace the porch light." }),
      note,
      picked,
    );
    expect(got?.jobSiteAddress).toBe("412 Pine St, Cadillac");
    expect([got?.billingAddress, got?.billingZip]).toEqual(["", ""]);
    expect(got?.details).toBe(`Replace the porch light.\n\n${NOT_SURE_HEADING}\n- Billing address in your note: PO Box 9, Cadillac, MI 49601. The saved one for Mary Johnson wasn't changed.`);
    // With no word about billing in the note, that one address would have been the job site instead.
    const alone = fillFromModel(answer({ billingAddress: "PO Box 9, Cadillac, MI 49601", title: "Replace porch light" }), "bill to PO Box 9 Cadillac MI 49601, replace the porch light", picked);
    expect(alone?.jobSiteAddress).toBe("");
    expect(alone?.unsure).toBe(1);
  });

  it("drops what the model made up about the customer instead of asking about it", () => {
    const got = fillFromModel(answer({ customerName: "Robert Smith", phone: "231-555-9999", email: "bob@example.com", billingAddress: "9 Oak Ct, Cadillac, MI", billingZip: "49601", title: "Hang a TV", details: "Hang a 65 inch TV." }), "hang a 65 inch TV", picked);
    expect(got?.details).toBe("Hang a 65 inch TV.");
    expect(got?.unsure).toBe(0);
    expect([got?.fullName, got?.phone, got?.email, got?.billingAddress, got?.billingZip]).toEqual(["", "", "", "", ""]);
  });

  it("keeps a ZIP that has no address to go with it", () => {
    const got = fillFromModel(answer({ billingZip: "49601", title: "Fix dripping faucet", details: "The kitchen faucet drips." }), "kitchen faucet drips, 49601", picked);
    expect(got?.billingZip).toBe("");
    expect(got?.details).toBe(`The kitchen faucet drips.\n\n${NOT_SURE_HEADING}\n- ZIP in your note: 49601. Add it to the job site address if the work is there.`);
  });

  it("works when the saved customer has no name, phone or email on file", () => {
    const got = fillFromModel(answer({ customerName: "Dana Reyes", title: "Hang a TV", details: "Hang a TV." }), "Dana Reyes wants a TV hung", { ...options, returning: { fullName: " ", phone: "", email: "" } });
    expect(got?.fullName).toBe("");
    expect(got?.details).toBe(`Hang a TV.\n\n${NOT_SURE_HEADING}\n- Name in your note: Dana Reyes. The customer is still the customer.`);
  });

  it("has the built-in reader put the address on the job site and leave the customer alone", () => {
    const note = "Dana Reyes\n231.555.0100\n88 Lake Rd, Manton MI 49663\nCan you hang a 65 inch TV over the fireplace?";
    const got = fillFromRules(note, saved);
    expect(got.jobSiteAddress).toBe("88 Lake Rd, Manton MI 49663");
    expect([got.fullName, got.phone, got.email, got.billingAddress, got.billingZip]).toEqual(["", "", "", "", ""]);
    expect(got.service).toBe("tv");
    expect(got.unsure).toBe(2);
    expect(got.details).toBe(
      [
        "Can you hang a 65 inch TV over the fireplace?",
        "",
        NOT_SURE_HEADING,
        "- Name in your note: Dana Reyes. The customer is still Mary Johnson.",
        "- Phone in your note: 231-555-0100. The saved number for Mary Johnson wasn't changed.",
      ].join("\n"),
    );
    expect(filledLabels(got)).toEqual(["job site", "service", "details"]);
    // Their own name and number in the note are nothing to ask about.
    const own = fillFromRules("Mary Johnson\n(231) 555-0142\n88 Lake Rd, Manton MI 49663\nHang a TV", saved);
    expect(own.unsure).toBe(0);
    expect(own.details).toBe("Hang a TV");
    expect(own.jobSiteAddress).toBe("88 Lake Rd, Manton MI 49663");
  });

  it("leaves a new customer's read exactly as it was", () => {
    const note = "Dana Reyes 231-555-0100, toilet clogged at 412 Pine St Cadillac MI 49601";
    const got = fillFromModel(answer({ customerName: "Dana Reyes", phone: "231-555-0100", billingAddress: "412 Pine St, Cadillac, MI 49601", jobSiteAddress: "412 Pine St, Cadillac, MI 49601", title: "Clear clogged toilet" }), note, options);
    expect(got?.fullName).toBe("Dana Reyes");
    expect(got?.phone).toBe("231-555-0100");
    expect(got?.billingAddress).toBe("412 Pine St, Cadillac, MI 49601");
    expect(got?.jobSiteAddress).toBe("");
    expect(fillFromRules("Sam Ortega\n231.555.0199\n88 Lake Rd, Manton MI 49663").billingAddress).toBe("88 Lake Rd, Manton MI 49663");
  });
});

describe("siteFromBilling", () => {
  it("joins the billing address and ZIP into one job site line", () => {
    expect(siteFromBilling("412 Pine St, Cadillac, MI", "49601")).toBe("412 Pine St, Cadillac, MI 49601");
    expect(siteFromBilling("  412 Pine St,   Cadillac, MI 49601 ", "49601")).toBe("412 Pine St, Cadillac, MI 49601");
    expect(siteFromBilling("412 Pine St, Cadillac, MI", "")).toBe("412 Pine St, Cadillac, MI");
    expect(siteFromBilling("412 Pine St, Cadillac, MI", "4960")).toBe("412 Pine St, Cadillac, MI");
  });

  it("has nothing to move when there is no address", () => {
    expect(siteFromBilling("", "49601")).toBe("");
    expect(siteFromBilling("   ", "")).toBe("");
  });
});

describe("the model's instructions", () => {
  it("send a lone address to the job site, and to billing only when the note says so", () => {
    expect(PASTE_SYSTEM).toContain("An address in the note is the job site unless the note says it is for billing.");
    expect(PASTE_SYSTEM).toContain('only when the note says so in words like "bill to"');
  });
});

describe("the model's instructions for a picked customer", () => {
  it("are the usual ones plus the rules for reading the job only", () => {
    expect(pasteSystem(false)).toBe(PASTE_SYSTEM);
    expect(pasteSystem(true)).toBe(`${PASTE_SYSTEM}\n\n${PASTE_RETURNING}`);
    expect(PASTE_RETURNING).toContain("already picked the customer");
    expect(PASTE_RETURNING).toContain("A company that sent a work order is not the customerName.");
    expect(PASTE_RETURNING).toContain("start the line with that name and its store or location number");
    expect(PASTE_RETURNING).toContain("work order, PO, ticket or reference number");
  });
});

describe("pasteUserContent", () => {
  it("tells the model today's date and weekday ahead of the note", () => {
    expect(pasteUserContent("fixed it yesterday", "2026-11-23")).toBe("Today is 2026-11-23 (Monday).\n\nNote:\nfixed it yesterday");
  });
});
