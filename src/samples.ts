// Sample customer emails for the "Try it" buttons on the approval page.

export interface Sample {
  from: string;
  subject: string;
  body: string;
}

export const SAMPLES: Record<string, Sample> = {
  rfq: {
    from: "dana@harlowrobotics.example",
    subject: "RFQ: conveyor line parts",
    body: `Hi,

Could you quote us on the following for our new conveyor line?

- 40 x BRG-6204
- 6 x MTR-NEMA23
- 12 x BLT-GT2-6 (metres)
- 8 x PLY-GT2-20

Thanks,
Dana
Harlow Robotics`,
  },
  "rfq-loose": {
    from: "sam@brightmill.example",
    subject: "Quote request for a packaging cell",
    body: `Hello,

We're building a packaging cell and need pricing on:

- 40 of the 6204 sealed bearings
- six NEMA 23 steppers
- 12 metres of 6mm GT2 belt
- 8 of the 20-tooth GT2 pulleys
- 2 harmonic drives, 50:1, if you carry them

Thanks,
Sam
Brightmill Packaging`,
  },
  "not-rfq": {
    from: "lee@northgatefoods.example",
    subject: "Late delivery on our last order",
    body: `Hi,

The linear rails we ordered last month still have not arrived, and nobody has told us why.
Can someone call me today?

Lee
Northgate Foods`,
  },
};

export const poReply = (subject: string) => ({
  subject: `Re: ${subject}`,
  body: `Hi,

The quote looks good. Please proceed.
Purchase order PO-${String(Math.floor(10_000 + Math.random() * 90_000))} is attached.

Thanks`,
});

// A customer asking after an order that is already with the vendors.
export const whereReply = (subject: string) => ({
  subject: `Re: ${subject}`,
  body: `Hi,\n\nCan you tell me where our order is and when it will arrive?\n\nThanks`,
});

// What a vendor would send back on a purchase order, one stage at a time.
export function vendorReply(stage: "confirmed" | "shipped" | "delivered", orderId: string, expected: string) {
  const tracking = `1Z${crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`;
  const body = {
    confirmed: `Hello,\n\nWe confirm purchase order ${orderId}. All lines are in stock.\nExpected delivery: ${expected}.\n\nRegards,\nOrder desk`,
    shipped: `Hello,\n\nPurchase order ${orderId} has shipped with UPS.\nTracking number: ${tracking}\nExpected delivery: ${expected}.\n\nRegards,\nOrder desk`,
    delivered: `Hello,\n\nPurchase order ${orderId} was delivered today and signed for at your dock.\n\nRegards,\nOrder desk`,
  }[stage];
  return { subject: `Re: Purchase order ${orderId}`, body };
}
