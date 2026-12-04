/**
 * Typed content model for the clickable drought-impact briefing.
 *
 * The kernel-integration headline feature turns a boundary selection (an
 * ecoregion, a Tribal Lands placeholder feature, a Treaty area, or a Bureau
 * of Indian Affairs (BIA) reservation boundary) into a sourced read of the
 * land, the drought's impacts across three temporal horizons (wildfire and
 * extreme heat foregrounded), and the public resources to route to it.
 *
 * The model is deliberately separated from the panel rendering: this file and
 * the rest of `src/impact/` turn data into claims; `src/ui/impact-panel.ts`
 * turns claims into DOM. That split keeps the analysis honest (every claim
 * carries its source) and the rendering dumb (it never invents a value).
 *
 * Doctrine: ddm-drought-impact-modeling (#6) owns the temporal framing and the
 * index-to-impact translation; ddm-tribal-context-threading (#9) owns the
 * resource routing and the stewardship order; ddm-enso-correlation (#7)
 * supplies the long-range modifier.
 */

import type { Geometry } from 'geojson';
import type { RegionKey } from '../config/regions';
import type { PlaceRef } from '../config/entities';
import type { BriefingSourcePolicy } from './source-policy';
import type { LayerStatus } from '../types/layer';
import type { StateCode } from './resources';
import type { ProductKey } from '../config/products';

/**
 * What kind of knowledge a claim rests on (the 0.8.0 evidence/claim contract,
 * T-P0-2). The class drives the badge label and styling through the single
 * mapping in `src/impact/evidence.ts`, so a modeled or derived read can never
 * wear observation styling. Class meanings are documented on that mapping.
 */
export type EvidenceClass =
  | 'observed'
  | 'analyzed'
  | 'classified'
  | 'modeled-analysis'
  | 'modeled'
  | 'derived'
  | 'outlook';

/**
 * The dates a claim carries, all ISO 8601 (`YYYY-MM-DD`). The shown line uses
 * the precedence valid, else issued, else published, else retrieved, else
 * checked (see `claimDateLine` in `src/impact/evidence.ts`). Live fetches set
 * `retrieved` to the fetch date; fixed prose claims, which read nothing, set
 * `checked` to the date their source statement was last verified.
 */
export interface ClaimDates {
  /** When the source published the underlying product. */
  readonly published?: string;
  /** The date the value is valid for (for example a USDM map date). */
  readonly valid?: string;
  /** When the source issued the product (for example a forecast issue date). */
  readonly issued?: string;
  /** When DDM retrieved the value (fetch date or snapshot build date). */
  readonly retrieved?: string;
  /** When a fixed statement and its link were last checked against the source's page: nothing was retrieved. */
  readonly checked?: string;
}

/** The spatial support a claim's value actually has, stated honestly. */
export interface ClaimSupport {
  /** The source data's native support, for example "4 km gridMET cell". */
  readonly native?: string;
  /** The effective support after any resampling or aggregation. */
  readonly effective?: string;
  /** What the claim reports over, for example "statewide" or "basin forecast point". */
  readonly reporting?: string;
  /**
   * DDM-P13-T02: the key of the `src/ui/legend-registry.ts` section that
   * carries this claim's product legend (for example `'usdm'`, `'heatrisk'`),
   * when that legend already exists in the app. Set only to a key a real
   * legend section is built under; the renderer uses this to make the
   * per-product legend reachable from the claim, never to invent one.
   */
  readonly legendKey?: string;
}

/**
 * A claim's uncertainty, shown rather than smoothed. `not-quantified` is the
 * explicit honest state for a source that publishes no uncertainty.
 */
export interface ClaimUncertainty {
  readonly kind: 'range' | 'typical' | 'categorical' | 'not-quantified';
  readonly text: string;
}

/** Method provenance: version, climatological baseline, source vintage. */
export interface ClaimMethod {
  readonly version?: string;
  readonly baseline?: string;
  readonly sourceVintage?: string;
  /**
   * DDM-P13-T02: the issuer's own statement of the method or basis behind the
   * claim's value (for example a percentile basis or a forecast-period
   * definition), quoted from prose the tree already carries elsewhere
   * (never authored fresh at a construction site). Renders as its own line
   * beneath the source, under the claim that carries it.
   */
  readonly basis?: string;
}

/**
 * A typed reading beside a claim's text (owner direction 2026-11-09 (sprint),
 * DR-pending): the issuer's own class, as data, for the surfaces that draw a
 * gauge instead of a sentence (the priority briefing, src/ui/briefing-lead.ts).
 *
 * Three rules hold for every member. It is set at the claim's construction
 * site, from the same parsed issuer field the sentence was built from, never
 * parsed back out of prose. It adds no claim: source, dates, evidence class
 * and product key are the claim's own. And it carries only what the issuer
 * sent: a class the parser could not read yields no reading at all.
 *
 * `window`, where present, is the issuer's own validity window as epoch
 * milliseconds, each edge set only when the issuer field gave it.
 */
export interface ReadingWindow {
  readonly from?: number;
  readonly to?: number;
}

/** U.S. Drought Monitor category at a point: `DM` 0 to 4 (D0 to D4), or null
 * when no D0 to D4 polygon contains the point (never a "no drought" finding). */
export interface UsdmCategoryReading {
  readonly kind: 'usdm-category';
  readonly dm: 0 | 1 | 2 | 3 | 4 | null;
  readonly window?: ReadingWindow;
  /** 'area' when `dm` is the worst category meeting the place's own outline; omitted for a point read. */
  readonly scope?: 'area';
}

/** NWS HeatRisk class at a point for one 24-hour period: 0 to 4, or null for
 * the service's NoData cell. `day` is the catalog day (1 to 7). */
export interface HeatRiskLevelReading {
  readonly kind: 'heatrisk-level';
  readonly value: 0 | 1 | 2 | 3 | 4 | null;
  readonly day: number;
  readonly window?: ReadingWindow;
}

/**
 * NWS products in effect at a point, by their verbatim `event` names, for one
 * hazard row. An empty list is the read "none of this row's products is in
 * effect", which is an absence the issuer feed established, not an all-clear.
 */
export interface NwsProductsReading {
  readonly kind: 'nws-products';
  readonly events: readonly string[];
}

/** Current mapped WFIGS perimeters intersecting the selection's bounding box,
 * counted by incident class. `lowerBound` marks an incomplete service page. */
export interface WfigsPerimetersReading {
  readonly kind: 'wfigs-perimeters';
  readonly wildfire: number;
  readonly prescribed: number;
  readonly other: number;
  readonly lowerBound: boolean;
  /**
   * How many of the wildfire perimeters meet the place's own outline. Absent
   * when the place carries no outline (a click, a headquarters town) or that
   * read did not answer: the box count then stands alone.
   */
  readonly onPlace?: number;
}

/**
 * SPC Fire Weather Outlook at a point for the day or days one claim speaks
 * for. `category` is the Day 1 or Day 2 `dn` (5, 8, 10); `probability` is the
 * Days 3 to 8 `label` as the service sends it; neither set means no area is
 * drawn over the point for those days.
 */
export interface SpcFireDaysReading {
  readonly kind: 'spc-fire-days';
  readonly days: readonly number[];
  readonly category?: 5 | 8 | 10;
  readonly probability?: '0.40' | '0.70' | 'Probability Too Low';
  readonly window?: ReadingWindow;
}

/** NOAA CPC tercile outlook at a point: the service's `cat` code and `prob`. */
export interface CpcTercileReading {
  readonly kind: 'cpc-tercile';
  readonly variable: 'temperature';
  readonly cat: 'Above' | 'Below' | 'Normal' | 'EC';
  readonly prob: number;
  /** The issuer's season label as the claim states it, for example "Sep-Oct-Nov 2026". */
  readonly season: string;
}

/**
 * The observed ENSO index state: the newest operational RONI season and the
 * CPC threshold conditions the snapshot states for it.
 */
export interface EnsoIndexReading {
  readonly kind: 'enso-index';
  readonly index: 'RONI';
  readonly value: number;
  readonly season: string;
  readonly year: number;
  readonly preliminary: boolean;
  readonly conditions: 'el-nino' | 'la-nina' | 'neutral';
  /** The CPC threshold, in degrees Celsius, as the snapshot carries it. */
  readonly threshold: number;
}

export type ClaimReading =
  | UsdmCategoryReading
  | HeatRiskLevelReading
  | NwsProductsReading
  | WfigsPerimetersReading
  | SpcFireDaysReading
  | CpcTercileReading
  | EnsoIndexReading;

/**
 * One sourced statement in a horizon, under the evidence/claim contract
 * (T-P0-2): every claim names its evidence class and carries its dates.
 * Build claims ONLY through `makeClaim` in `src/impact/evidence.ts`; the
 * legacy `kind` is derived there from `evidence` and never set independently.
 */
export interface SourcedClaim {
  /** The statement itself. Rendered through `escapeHtml`. */
  readonly text: string;
  /** Human-readable source name, for example "U.S. Drought Monitor". */
  readonly source: string;
  /** Optional `https://` link to the source; only https is rendered. */
  readonly sourceUrl?: string;
  /** What kind of knowledge the statement rests on. Required; set truthfully. */
  readonly evidence: EvidenceClass;
  /**
   * The catalog product this claim reads (DDM-P14-T05 microtask 2), a key
   * into `PRODUCTS` in `src/config/products.ts`. Required so every claim
   * traces to the issuer, endpoint, layer and lane one catalog entry
   * records; validated at runtime against `PRODUCT_KEYS` by `makeClaim`,
   * never set independently of that catalog.
   */
  readonly product: ProductKey;
  /**
   * An explicit observed/outlook register that overrides `CLAIM_REGISTER_TAG`'s
   * per-evidence-class default (DR-070 amended 2026-09-08): HeatRisk is
   * `classified` evidence (the badge stays Classified, an issuer-published
   * class of a currently valid state) but the issuer's own words describe a
   * forecast, so its register reads `outlook` in the briefing and on the time
   * bar alike. Set only where the owner has ruled a per-claim exception;
   * every other classified claim, and every other evidence class, still gets
   * its register from the class default. Read through `claimRegisterTag` in
   * `src/impact/evidence.ts`, never this field or the table directly.
   */
  readonly register?: 'observed' | 'outlook';
  /**
   * Legacy compatibility tone, DERIVED from `evidence` by `makeClaim`
   * (observation for observed/analyzed/classified; outlook for the
   * model-borne and forward classes). The renderer styles from `evidence`.
   */
  readonly kind: 'observation' | 'outlook';
  /** The claim's dates (ISO 8601); every construction site sets at least one. */
  readonly dates?: ClaimDates;
  /** The spatial support of the value, when it matters to honesty. */
  readonly support?: ClaimSupport;
  /** The claim's uncertainty, or the explicit not-quantified state. */
  readonly uncertainty?: ClaimUncertainty;
  /** Method provenance (version, baseline, source vintage). */
  readonly method?: ClaimMethod;
  /** For derived reads: the inputs the derivation stands on, in order. */
  readonly lineage?: readonly string[];
  /**
   * The machine-readable identity behind a plain-language lineage (DR-058 a):
   * the internal doctrine or model id, rendered as a `title` attribute on the
   * lineage line so it stays reachable without appearing in the sentence.
   */
  readonly lineageRef?: string;
  /**
   * Optional inline SVG chart (from `src/ui/charts.ts`) rendered beneath the
   * claim text. Trusted, self-generated markup; never user-supplied.
   */
  readonly chartSvg?: string;
  /**
   * The hazard rows of the briefing matrix this claim belongs in. Omitted
   * when the claim belongs to every hazard row its lane feeds, which is the
   * usual case: a lane declares its hazards once (`src/impact/matrix.ts`)
   * and only a claim that departs from its lane names its own. Set it where
   * one fetch answers for more than one hazard, so a claim can never land in
   * a row its issuer does not speak for.
   */
  readonly hazards?: readonly HazardKey[];
  /**
   * The horizon column this claim belongs in. Omitted when the claim belongs
   * to its lane's only horizon. Set it where one fetch answers across
   * horizons (the ENSO snapshot reads a current index state and a seasonal
   * tendency from one file), so each claim sits under the clock it speaks
   * for.
   */
  readonly horizon?: HorizonKey;
  /**
   * The issuer's class as data, beside the sentence (see `ClaimReading`).
   * Optional: a claim with no single issuer class carries none, and a reader
   * that finds none falls back to the sentence, never to a guessed class.
   */
  readonly reading?: ClaimReading;
}

/**
 * Per-horizon load state.
 *
 *   loading      data is being fetched
 *   ready        all expected sources answered
 *   partial      some sources answered, at least one was unavailable
 *   unavailable  no source answered; the horizon says so honestly
 */
export type HorizonStatus = 'loading' | 'ready' | 'partial' | 'unavailable';

/** Stable keys for the three temporal horizons. */
export type HorizonKey = 'current' | 'nearTerm' | 'longRange';

/** Stable keys for the four hazard rows of the briefing matrix. */
export type HazardKey = 'drought' | 'fire' | 'heat' | 'enso';

/**
 * One cell of the four-hazard by three-horizon matrix: what this briefing can
 * say about one hazard at one horizon, and nothing else.
 *
 * A cell owns its own claims, its own status, and its own note, so a hazard
 * can never borrow the issuer or the validity clock of the hazard beside it.
 * A cell with no claims always carries a `note` that names the product it is
 * missing and why; an empty cell with no explanation is a defect, not a
 * state.
 */
export interface HazardCell {
  readonly hazard: HazardKey;
  readonly horizon: HorizonKey;
  /** The row label, for example "Drought". */
  readonly label: string;
  claims: SourcedClaim[];
  status: HorizonStatus;
  /** The named unavailable, partial, or empty state for this cell alone. */
  note?: string;
}

/**
 * One temporal horizon section of the briefing, holding the four hazard rows
 * of that horizon (DR-012 b: three horizon sections, four hazard rows each).
 *
 * `cells` is authoritative. `claims` remains the flattened view of the same
 * content in hazard order, for the consumers that read one leading line out
 * of the briefing rather than rendering the matrix.
 */
export interface Horizon {
  readonly key: HorizonKey;
  /** Section heading, for example "Current Conditions" (`HORIZON_CHROME`). */
  readonly title: string;
  /** Short definition of the time window, for example "now". */
  readonly subtitle: string;
  /** The four hazard cells of this horizon, keyed by hazard. */
  cells: Record<HazardKey, HazardCell>;
  claims: SourcedClaim[];
  status: HorizonStatus;
  /**
   * Optional honest note for the horizon as a whole, used only by the
   * capability path that reports the whole synthesis unavailable. Per-cell
   * honesty lives on `cells`, never here.
   */
  note?: string;
}

/**
 * Resource tiers, in stewardship order. The order is itself a statement:
 * Tribal sovereignty is primary, external resources supplementary
 * (ddm-tribal-context-threading).
 *
 *   tribe-own      the deployer-populated Tribe's-own-resources slot (first)
 *   federal        federal regional context (drought.gov, USDM, USDA relief)
 *   state          state regional context, plainly attributed to the agency
 *   bia-regional   the BIA regional resource, keyed off the AIAN-LAR REGION
 */
export type ResourceTier = 'tribe-own' | 'federal' | 'state' | 'bia-regional';

/**
 * One routed resource link. `url` is optional: the Tribe's-own slot is empty
 * by default and renders a "populate in data/README.md" affordance rather
 * than a link, mirroring the empty-FeatureCollection placeholder pattern.
 * Only `https://` URLs are rendered as anchors.
 */
export interface ResourceLink {
  readonly label: string;
  readonly url?: string;
  /** The agency that owns the resource; always shown, plainly attributed. */
  readonly agency: string;
  readonly tier: ResourceTier;
  /** Optional one-line description of what the resource offers. */
  readonly description?: string;
}

/** One dated source behind a landscape-context fact. */
export interface LandscapeContextSource {
  /** Stable artifact source key, for example `terrain` or `soilMukey`. */
  readonly key: string;
  readonly label: string;
  readonly url?: string;
  readonly vintage: string;
  readonly acquired?: string;
  readonly methodVersion: number;
}

/** One readable family from the baked ecoregion signature. */
export interface LandscapeContextFact {
  readonly key: 'terrain' | 'soil' | 'landcover' | 'fuels';
  readonly label: string;
  readonly text: string;
  /** A family-specific honesty qualification shown directly with the fact. */
  readonly note?: string;
}

/**
 * The lazy landscape-signature read shown beside the temporal briefing.
 *
 * It is context, never an observation or current-condition claim. Only an
 * EPA Omernik ecoregion selection resolves directly to one baked bundle.
 * Other boundary kinds use the explicit unavailable state rather than a
 * centroid, click point, or silent polygon-to-point substitution.
 */
export interface LandscapeContext {
  readonly status: 'loading' | 'ready' | 'unavailable';
  readonly note?: string;
  readonly ecoregion?: {
    readonly level: 3 | 4;
    readonly code: string;
    readonly name: string;
  };
  readonly support?: string;
  readonly artifactDate?: string;
  readonly analysisCrs?: string;
  readonly gridResolutionMeters?: number;
  readonly facts: readonly LandscapeContextFact[];
  readonly sources: readonly LandscapeContextSource[];
}

export type PointHeatMetricKey =
  | 'temperature'
  | 'relativeHumidity'
  | 'maxTemperature'
  | 'minTemperature'
  | 'apparentTemperature'
  | 'heatIndex'
  | 'wetBulbGlobeTemperature';

/** One issuer value with its unit and untouched ISO 8601 validity interval. */
export interface PointHeatValue {
  readonly value: number;
  readonly unitCode: string;
  readonly validTime: string;
  readonly startTime: string;
  readonly endTime?: string;
}

/** One NWS grid field and its bounded current/future series. */
export interface PointHeatMetricSeries {
  readonly key: PointHeatMetricKey;
  readonly label: string;
  readonly unitCode: string;
  readonly values: readonly PointHeatValue[];
  /** Number of populated current/future intervals in the issuer payload. */
  readonly availableValueCount: number;
}

export interface PointHeatObservation {
  status: LayerStatus;
  note?: string;
  stationId?: string;
  stationName?: string;
  stationUrl?: string;
  distanceKm?: number;
  timestamp?: string;
  metrics: readonly PointHeatMetricSeries[];
}

export interface PointHeatGridGuidance {
  status: LayerStatus;
  note?: string;
  office?: string;
  gridId?: string;
  gridX?: number;
  gridY?: number;
  generatedAt?: string;
  metrics: readonly PointHeatMetricSeries[];
}

/**
 * Point heat is its own briefing lane. It describes the selected coordinate,
 * never the complete boundary, state, Tribal Nation, or Treaty area.
 */
export interface PointHeatBriefing {
  status: LayerStatus;
  note?: string;
  readonly point: { readonly lng: number; readonly lat: number };
  observation: PointHeatObservation;
  grid: PointHeatGridGuidance;
}

export type HeatSourceReadKey =
  | 'pointHeat'
  | 'heatRisk'
  | 'nwsForecast'
  | 'nwsAlerts';

export interface HeatSourceRead {
  readonly key: HeatSourceReadKey;
  readonly label: string;
  readonly text: string;
  /**
   * The issuer resource this read came from. "Heat sources together" is the
   * section that most explicitly compares issuers, so it carries the same
   * provenance path as a horizon claim (IB-12); optional because a read may
   * have no single addressable product page.
   */
  readonly sourceUrl?: string;
}

/**
 * Side-by-side heat evidence. DDM preserves each issuer product's spatial and
 * temporal support and never converts these reads into a new heat class.
 */
export interface HeatSynthesis {
  status: LayerStatus;
  reads: readonly HeatSourceRead[];
  note?: string;
}

/**
 * The kind of boundary that was selected; drives the land title and caveat.
 *
 *   tribal          the deployer-populated own-data slot (the Nation's own data)
 *   aiannh          a US Census AIANNH area (live), which spans BOTH legal
 *                   reservation/trust land AND statistical geographies (Oklahoma
 *                   Tribal Statistical Areas, Alaska Native Village Statistical
 *                   Areas, Hawaiian Home Lands, state reservations, joint-use
 *                   areas). A statistical area is NEVER a jurisdiction claim; the
 *                   distinction is drawn by AIANNHCC in the popup and label.
 *   bia-reservation the BIA AIAN-LAR federal reservation/trust-land depiction
 *   watershed       a USGS Watershed Boundary Dataset hydrologic unit (HUC2 or
 *                   HUC4 in the Place studio's v1 scope); a landscape unit like
 *                   an ecoregion, never a jurisdiction, so it carries no
 *                   sovereignty caveat
 */
export type BoundaryKind = 'ecoregion' | 'tribal' | 'aiannh' | 'treaty' | 'bia-reservation' | 'state' | 'watershed';

/**
 * What contains the selected place, resolved FROM THE PLACE. THE INVARIANT:
 * the camera region is NEVER a basis here. `basis: 'none'` with `state: null`
 * is the honest answer when the place's own state is unknown; it must never
 * be filled in from `regionKey`. A consumer may still fall back to the
 * region afterwards, but that fallback must be visible at the consumer
 * (see `resolveStateCode`, src/impact/resources.ts), never hidden inside
 * this field.
 */
export interface ContainingPlaces {
  readonly state: StateCode | null;
  readonly basis: 'feature-property' | 'point-in-polygon' | 'none';
}

/**
 * The context handed from a boundary click to the briefing composer. Carries
 * the clicked feature's identity (kind, title, raw properties), the click
 * location, an optional bounding box derived from the feature geometry (used
 * to clip live queries in Phase 3), the active region key (for resource
 * framing), and what the place is known to be contained by, resolved from
 * the place itself rather than the camera (see `ContainingPlaces`).
 */
export interface BoundarySelectionContext {
  readonly kind: BoundaryKind;
  /** Level of an EPA ecoregion selected by its map layer. */
  readonly ecoregionLevel?: 'III' | 'IV';
  /** Display title, for example the ecoregion name or the reservation LARNAME. */
  readonly title: string;
  /** The clicked feature's raw GeoJSON properties (may be null). */
  readonly properties: Readonly<Record<string, unknown>> | null;
  /** Click location in WGS 84, or a point inside the place when `pointInsidePlace` is set. */
  readonly lngLat: { readonly lng: number; readonly lat: number };
  /**
   * True when `lngLat` is a point the app chose inside the selected place
   * (`representativePoint`: a deep link, a search, a Place Studio selection),
   * not a click, so point reads must not say "the clicked point". Omitted for a click.
   */
  readonly pointInsidePlace?: boolean;
  /**
   * Where a non-click point read is made when the point is not inside the place's
   * land (a headquarters town): point reads say "at <readAt>", never "the clicked point".
   */
  readonly readAt?: string;
  /**
   * The place's whole outline as its publishing service supplied it. The USDM
   * read uses it for area queries (sources.ts `fetchUsdmClaims`). A briefing
   * can carry both a resolved whole outline and the original click location.
   */
  readonly placeGeometry?: Geometry | null;
  /**
   * The service's own area name ('Census area: Creek OTSA'), set only when a
   * search titles the selection with a trusted formal Nation name. Shown beside
   * the kind in the briefing subtitle.
   */
  readonly areaLabel?: string;
  /**
   * One plain line the briefing carries first, set by a search row for a
   * Nation no federal area the map names finds: a state-recognized Census
   * area, or the Nation's headquarters town.
   */
  readonly landNote?: string;
  /**
   * The briefing subtitle in place of the kind's own label, for a selection
   * no boundary service drew (a Nation's headquarters town). Such a selection
   * carries no boundary caveat: there is no boundary.
   */
  readonly kindLabel?: string;
  /**
   * Compatibility feature bounding box `[west, south, east, north]`, when
   * derivable. A crossing geometry retains its naive min/max walk here.
   */
  readonly bbox?: readonly [number, number, number, number];
  /**
   * Complete geometry-derived service envelope, encoded with west greater
   * than east when the selection crosses the antimeridian. Services that can
   * make a negative spatial claim use this field and fail closed when a
   * suspected crossing has no complete envelope.
   */
  readonly serviceBbox?: readonly [number, number, number, number];
  /**
   * True when the selected feature's geometry shows antimeridian-crossing
   * evidence (`geometryLikelyCrossesAntimeridian` in
   * src/util/antimeridian.ts; evidence, not proof). When set, `bbox` above
   * remains the naive min/max walk and `serviceBbox` carries the compact
   * geometry envelope. Omitted (never false) when no crossing evidence
   * exists.
   */
  readonly bboxCrossesAntimeridian?: boolean;
  /** Active region key, or null if no region is selected yet. */
  readonly regionKey: RegionKey | null;
  /** What contains the selected place, resolved from the place, never the camera region. */
  readonly containing: ContainingPlaces;
  /**
   * The canonical `scheme:code` identity of the selected place (DDM-P2-T09),
   * filled from the selected feature's OWN properties (`placeRefFromBoundary`,
   * src/config/entities.ts), never from the camera or the active region. Null
   * when the feature carries no stable code for its kind ('tribal', 'treaty',
   * or a property miss); identity only, never a claim, and never URL state.
   * Optional since the C3 housekeeping commit (2026-09-12): no reader exists
   * yet, so the two boot doors (the interaction coordinator's condition door
   * and the deep link's `select=` door) omit it and keep src/config/entities.ts
   * out of the entry chunk, while `buildBoundaryContext` still fills it on
   * the lazy path. DR-099 / DDM-P2-T13 (S31) is the first reader.
   */
  readonly place?: PlaceRef | null;
}

/**
 * The full composed briefing the panel renders. `landCaveat` carries the
 * representation caveat for Tribal and Treaty boundaries (a stewardship hard
 * rule: preserved in every panel); it is empty for an ecoregion.
 */
export interface ImpactBriefing {
  readonly context: BoundarySelectionContext;
  /** Canonical geography plus the independent policy for every source. */
  readonly sourcePolicy: BriefingSourcePolicy;
  readonly landTitle: string;
  /** A short kind label, for example "BIA reservation boundary". */
  readonly landKind: string;
  /** The representation caveat, or empty string when none applies. */
  readonly landCaveat: string;
  /**
   * The Nation's name in its own writing, with the Nation's own page that
   * states it and the day that page was read (DR-247). Set when the curated
   * row loads, for a place titled with that Nation's Federal Register name.
   */
  ownName?: { readonly name: string; readonly page: string; readonly read: string };
  /** Lazy, static ecoregion context. Replaced when its artifact read settles. */
  landscape: LandscapeContext;
  pointHeat: PointHeatBriefing;
  heatSynthesis: HeatSynthesis;
  readonly horizons: {
    current: Horizon;
    nearTerm: Horizon;
    longRange: Horizon;
  };
  resources: ResourceLink[];
}
