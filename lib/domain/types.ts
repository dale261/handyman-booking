export type ServiceId =
  | "paint"
  | "tv"
  | "blinds"
  | "furniture"
  | "yard"
  | "clean"
  | "drain"
  | "machine"
  | "helper"
  | "other";

export const SERVICE_LABELS: Record<ServiceId, string> = {
  paint: "Painting",
  tv: "TV mounting",
  blinds: "Blinds and curtains",
  furniture: "Furniture assembly",
  yard: "Yard cleanup",
  drain: "Drain clearing",
  machine: "Industrial machine repair",
  helper: "Hire a helper",
  clean: "Household cleaning",
  other: "Something else",
};

/**
 * Listed services Dale pre-approved. Anything else goes to owner review.
 * This is also the order of the job buttons on the price pages.
 * Owner's call (Dec 1, 2026): Household cleaning sits at the bottom of the list.
 */
export const PREAPPROVED: ServiceId[] = [
  "paint",
  "tv",
  "blinds",
  "furniture",
  "yard",
  "drain",
  "machine",
  "helper",
  "clean",
];

export type QuoteParams = {
  rooms: number;
  /** Typical room size in feet. Painting prices from these: walls = 2 × (length + width) × rooms. */
  roomLength: number;
  roomWidth: number;
  /** Wall lengths as typed ("12, 14, 12, 14"). No longer asked; kept so quotes from Oct 30 still price. */
  walls: string;
  /** Floor area. No longer asked; kept so older quotes still price. */
  sqft: number;
  height: "8" | "9" | "11";
  cond: "good" | "fair" | "poor";
  doors: number;
  colors: number;
  ceilings: boolean;
  pre1978: boolean;
  tvSize: "55" | "75" | "85";
  wall: "drywall" | "plaster" | "brick";
  conceal: "none" | "raceway" | "lowvolt" | "power";
  items: number;
  itemKind: "small" | "medium" | "large";
  hours: number;
  haul: boolean;
  deep: boolean;
  helpers: number;
  materials: number;
  windows: number;
  blindKind: "blinds" | "curtains";
  /** What is clogged: a sink, tub or shower drain, a toilet, or the main line from a cleanout. */
  drainKind: "trap" | "toilet" | "main";
  /** How many drains or toilets. The main line is always one. */
  drains: number;
  /** A toilet has to be removed and reset to reach the clog. */
  drainPull: boolean;
};

export const DEFAULT_PARAMS: QuoteParams = {
  rooms: 1,
  roomLength: 12,
  roomWidth: 12,
  walls: "",
  sqft: 150,
  height: "8",
  cond: "good",
  doors: 1,
  colors: 1,
  ceilings: false,
  pre1978: false,
  tvSize: "55",
  wall: "drywall",
  conceal: "none",
  items: 1,
  itemKind: "medium",
  hours: 3,
  haul: false,
  deep: false,
  helpers: 1,
  materials: 0,
  windows: 1,
  blindKind: "blinds",
  drainKind: "trap",
  drains: 1,
  drainPull: false,
};

export type LineKind =
  | "service"
  | "materials"
  | "premium"
  | "minimum"
  | "travel"
  | "urgency"
  | "pickup"
  | "discount";

export type QuoteLine = {
  label: string;
  detail: string;
  amount: number;
  kind: LineKind;
};

export type QuoteResult = {
  scope: string;
  lines: QuoteLine[];
  assumptions: string[];
  total: number;
};

export type ScreenLevel = "ok" | "review" | "refer";

export type ScreenFlag = {
  level: ScreenLevel;
  trade: string;
  why: string;
  rule: string;
};

export type Settings = {
  shopAddress: string;
  shopLat: number;
  shopLng: number;
  ownerNotifyEmail: string;
  /** Legal name printed on contracts and invoices. */
  businessName: string;
  /** Phone and email printed on contracts and invoices. Blank leaves them off. */
  businessPhone: string;
  businessEmail: string;
  /** Michigan residential builder license number. Blank until licensed; the contract wording changes with it. */
  licenseNumber: string;
  /** Workmanship promise printed in the agreement, in the owner's own words. Blank leaves the clause out. */
  warrantyText: string;
  /** Any extra terms the owner wants in every agreement. */
  extraTerms: string;
  /**
   * The owner's pay link: the https address of the payment page his bank gives him (4Front).
   * Blank means none. While one is saved, customers get a Pay button that opens it and PayPal is hidden.
   */
  payLink: string;
  rrpCertified: boolean;
  premiumEnabled: boolean;
  premiumMultiplier: number;
  premiumCounties: string[];
  depositThreshold: number;
  cancelFee: number;
  holdHours: number;
  bufferMinutes: number;
  roadFactor: number;
  driveFactor: number;
  drivePadMinutes: number;
  mileRate: number;
  travelMinimum: number;
  hourly: number;
  minimumJob: number;
  helperRate: number;
  helperMax: number;
  helperMaxHours: number;
  /** Industrial machine repair: $ per hour of labor. Travel is charged the regular way. */
  machineRate: number;
  /** $ per square foot of wall (wall lengths × ceiling height). */
  paintWallSqft: number;
  paintCeiling: number;
  paintDoor: number;
  paintColor: number;
  paintCrewSize: number;
  yardCrewSize: number;
  tvSmall: number;
  tvMid: number;
  tvLarge: number;
  tvConceal: number;
  tvPlaster: number;
  tvBrick: number;
  tvRaceway: number;
  asmSmall: number;
  asmMedium: number;
  asmLarge: number;
  blindsEach: number;
  /** Drain clearing: one sink, tub or shower drain. */
  drainTrap: number;
  /** Drain clearing: one toilet. */
  drainToilet: number;
  /** Drain clearing: main line from a cleanout, up to 100 feet. */
  drainMain: number;
  /** Added when a toilet is removed and reset. */
  drainToiletPull: number;
  urgency: number;
  pickup: number;
  haul: number;
  height9: number;
  height11: number;
  condFair: number;
  condPoor: number;
  deepClean: number;
  onsitePaint: number;
  onsiteTv: number;
  onsiteBlinds: number;
  onsiteFurniture: number;
  onsiteYard: number;
  onsiteClean: number;
  onsiteDrain: number;
  onsiteOther: number;
  slotStartMin: number;
  slotEndMin: number;
  slotStepMin: number;
  /** Michigan residential builder license threshold (labor + materials). Not a price Dale sets. */
  builderThreshold: number;
  /** Most OpenAI quote calls for the whole shop in one Detroit day. */
  aiDailyCap: number;
  /** Most OpenAI quote calls for one customer in one Detroit day. */
  aiCustomerDailyCap: number;
};

export type ZipRecord = {
  zip: string;
  city: string;
  county: string;
  countiesSpanned: string[];
  status: "auto_book" | "owner_review";
  flagReason: string;
  countyNote: string;
  milesFromCadillac: number | null;
  lat: number | null;
  lng: number | null;
  source: string;
};

export type AreaCheck = {
  found: boolean;
  zip: string;
  auto: boolean;
  inTable: boolean;
  label: string;
  detail: string;
  milesFromCadillac: number | null;
  county: string;
  city: string;
  lat: number | null;
  lng: number | null;
};
