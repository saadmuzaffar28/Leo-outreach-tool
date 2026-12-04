import { describe, expect, it } from "vitest";
import { looksLikeOptOut } from "@/lib/inbox";

describe("looksLikeOptOut", () => {
  it.each([
    ["Re: quick question", "Please unsubscribe me from this list."],
    ["Re: billing", "No thanks."],
    ["Re: billing", "no thank you, we are all set"],
    ["Re: billing", "We're not interested at this time."],
    ["Re: billing", "Please remove me from your emails"],
    ["Re: billing", "Stop emailing me"],
    ["Re: billing", "Take me off your list"],
    ["Opt out", ""],
    ["Re: billing", "Do not contact this address again."],
    ["Re: billing", "I'm not the right person for this."],
  ])("flags %s / %s", (subject, text) => {
    expect(looksLikeOptOut(subject, text)).toBe(true);
  });

  it.each([
    ["Re: quick question", "Sure, can we talk Tuesday at 2pm?"],
    ["Re: billing", "Thanks! Send me more details on pricing."],
    ["Re: billing", "Who handles your claims follow-up?"],
    ["Re: billing", ""],
  ])("does not flag %s / %s", (subject, text) => {
    expect(looksLikeOptOut(subject, text)).toBe(false);
  });
});
