import type { Settings } from "@/lib/domain/types";
import { paypalConfigured } from "@/lib/paypal";

/**
 * How a customer can pay online right now.
 *
 * The owner's pay link (4Front) wins: while one is saved under Rates, customers get a
 * button that opens it and PayPal is hidden everywhere. With no link, PayPal is used
 * when its keys are set. With neither, the site says "we'll contact you to take the payment".
 */
export type OnlinePay = { kind: "link"; url: string } | { kind: "paypal" } | { kind: "none" };

export function onlinePay(settings: Pick<Settings, "payLink">): OnlinePay {
  if (settings.payLink) return { kind: "link", url: settings.payLink };
  return paypalConfigured() ? { kind: "paypal" } : { kind: "none" };
}
