import { describe, expect, it } from "vitest";
import { directBookingBlurb, directBookingServices, quoteToolServices } from "./direct-booking";
import { PREAPPROVED, SERVICE_LABELS } from "./types";

describe("direct booking list", () => {
  it("matches the quote tool's bookable services and ends with Hire a helper, then Household cleaning", () => {
    const bookable = quoteToolServices().filter((id) => id !== "other");
    expect(bookable).toEqual(PREAPPROVED);
    expect(directBookingServices().slice().sort()).toEqual([...bookable].sort());
    expect(directBookingServices().slice(-2)).toEqual(["helper", "clean"]);
    expect(directBookingBlurb()).toBe(
      "Painting, including large jobs. Yard cleanup. TV mounting, blinds and curtains. Furniture assembly. Drain clearing. Industrial machine repair. Hire a helper. Household cleaning.",
    );
    expect(directBookingBlurb()).not.toContain(SERVICE_LABELS.other);
    expect(directBookingBlurb().endsWith("Hire a helper. Household cleaning.")).toBe(true);
  });

  it("lists the job buttons with Household cleaning at the bottom, just above Something else", () => {
    expect(quoteToolServices()).toEqual(["paint", "tv", "blinds", "furniture", "yard", "drain", "machine", "helper", "clean", "other"]);
    expect(quoteToolServices().map((id) => SERVICE_LABELS[id]).slice(-4)).toEqual([
      "Industrial machine repair",
      "Hire a helper",
      "Household cleaning",
      "Something else",
    ]);
  });

  it("drops a service from the home sentence when it is no longer bookable", () => {
    const withoutYard = PREAPPROVED.filter((id) => id !== "yard");
    expect(directBookingBlurb(withoutYard)).toBe(
      "Painting, including large jobs. TV mounting, blinds and curtains. Furniture assembly. Drain clearing. Industrial machine repair. Hire a helper. Household cleaning.",
    );
    expect(directBookingBlurb(withoutYard)).not.toContain("Yard cleanup");
    const withoutBlinds = PREAPPROVED.filter((id) => id !== "blinds");
    expect(directBookingBlurb(withoutBlinds)).toContain("TV mounting");
    expect(directBookingBlurb(withoutBlinds)).not.toContain("blinds and curtains");
    expect(directBookingServices(withoutBlinds)).not.toContain("blinds");
    const withoutCleaning = PREAPPROVED.filter((id) => id !== "clean");
    expect(directBookingBlurb(withoutCleaning).endsWith("Hire a helper.")).toBe(true);
    const withoutHelper = PREAPPROVED.filter((id) => id !== "helper");
    expect(directBookingBlurb(withoutHelper).endsWith("Industrial machine repair. Household cleaning.")).toBe(true);
  });
});
