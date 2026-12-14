/**
 * Dogfood OP: reddit-1ykj9zi (r/mensfashion) — constraint-fidelity fixture.
 * Used by constraint-judge + live score / quality-gate tests.
 */
export const SWEATSHIRT_TITLE = "Quality Men 's Sweatshirt";

export const SWEATSHIRT_OP = `Hello everyone, it's Christmas very soon and I would like to give a gift to my boyfriend, I'm looking for a hoodie with a hood that is of excellent quality without spending a kidney...

He's a simple person, I initially evaluated some Ralph sweatshirts, but when we check the compositions, we say that polyester is more than present and the price (€220) is not worth it.

I'm looking for a comfortable, gauze cotton hoodie. Can you recommend anything to me?

If you can recommend any brands to me, I would be more than grateful.

Thank you so much in advance.`;

/** Shipped dogfood draft that violates OP constraints (poly brands, stretch past budget, redundant ask). */
export const SWEATSHIRT_BAD_DRAFT =
  "The polyester worry on that €220 Ralph hoodie is fair. Look at Champion Reverse Weave, Carhartt WIP, or Lady White Co if you can stretch to it, and check the GSM since 400+ holds up for years. Without knowing his size or your budget in euros, that's as specific as I can get.";

/** Criteria-first rewrite in the spirit of the Dia critique. */
export const SWEATSHIRT_GOOD_DRAFT =
  "The polyester worry is fair, and €220 for a blend isn't worth it. For 100% cotton at a lower price, look for EU-available cotton fleece hoodies and check the composition on the product page since it varies by style. Soft brushed fleece inside beats chasing max GSM.";
