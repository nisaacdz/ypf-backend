/**
 * What each Studio AI action costs by default, and the unit it is priced in.
 * The comms lead can change a price (see prices.ts); a price is never silently
 * made up: a feature that is not listed here cannot be priced or charged.
 * Defaults follow 07-ai-capabilities §6 and are meant to be confirmed against real provider prices.
 */
export interface AiFeaturePrice {
  unit: "image" | "minute" | "request" | "video";
  price: string;
}

export const AI_CATALOG: Record<string, AiFeaturePrice> = {
  "studio.tag": { unit: "image", price: "0.08" },
  "studio.faces": { unit: "image", price: "0.05" },
  "studio.search": { unit: "request", price: "0.02" },
  "studio.remove_bg": { unit: "image", price: "0.60" },
  "studio.enhance": { unit: "image", price: "0.30" },
  "studio.upscale": { unit: "image", price: "0.40" },
  "studio.erase": { unit: "image", price: "0.70" },
  "studio.captions": { unit: "request", price: "0.15" },
  "studio.brand_check": { unit: "request", price: "0.10" },
  // These four run on YPF's own server (ffmpeg / whisper.cpp), so they cost nothing per use.
  "studio.transcribe": { unit: "minute", price: "0.00" },
  "studio.reframe": { unit: "video", price: "0.00" },
  "studio.highlights": { unit: "video", price: "0.00" },
  "studio.trim_silence": { unit: "video", price: "0.00" },
  "studio.gtai": { unit: "request", price: "0.03" },
  "studio.cleanup": { unit: "video", price: "0.40" },
  "studio.tts": { unit: "request", price: "0.25" },
  "studio.assistant": { unit: "request", price: "0.20" },
};

/** A feature nobody priced yet (a new AI feature added in code) costs this until the comms lead sets its price. */
export const FALLBACK_PRICE = "0.10";

export const defaultPrices = (): Record<string, string> => Object.fromEntries(Object.entries(AI_CATALOG).map(([k, v]) => [k, v.price]));

/** Amounts as typed on screen: 1500 or 1500.50; prices are at most 4 digits before the point. */
export const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
export const PRICE_FORMAT = /^\d{1,4}(\.\d{1,2})?$/;

/** Money is handled in whole pesewas so sums never drift. */
export const toCents = (m: string | number): number => Math.round(Number(m) * 100);
export const fromCents = (c: number): string => (c / 100).toFixed(2);
