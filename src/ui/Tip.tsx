/** Instant fixed-position tooltip (no native-title delay, immune to the
 *  scrolling panels' overflow clipping) plus the parameter glossary. */

let box: HTMLDivElement | null = null

const TIPS_KEY = 'skewt:tips'
let enabled = true
try {
  enabled = localStorage.getItem(TIPS_KEY) !== '0'
} catch {
  /* SSR/test environments */
}

export const tipsEnabledInitial = () => enabled

export function setTipsEnabled(b: boolean) {
  enabled = b
  try {
    localStorage.setItem(TIPS_KEY, b ? '1' : '0')
  } catch {
    /* ignore */
  }
  if (!b) hideTip()
}

function ensure(): HTMLDivElement {
  if (!box) {
    box = document.createElement('div')
    box.className = 'tipbox'
    document.body.appendChild(box)
    // rows move under the cursor while a panel scrolls — drop the tip
    window.addEventListener('scroll', hideTip, true)
  }
  return box
}

export function hideTip() {
  if (box) box.style.display = 'none'
}

function showTip(text: string, target: HTMLElement) {
  const t = ensure()
  t.textContent = text
  t.style.display = 'block'
  t.style.left = '0px'
  t.style.top = '0px'
  const r = target.getBoundingClientRect()
  const tr = t.getBoundingClientRect()
  let x = Math.min(Math.max(8, r.left), window.innerWidth - tr.width - 8)
  let y = r.bottom + 6
  if (y + tr.height > window.innerHeight - 8) y = r.top - tr.height - 6
  t.style.left = `${x}px`
  t.style.top = `${y}px`
}

/** Spread onto any element: {...tipHandlers(G.cape)} */
export function tipHandlers(text?: string) {
  if (!text) return {}
  return {
    onMouseEnter: (e: React.MouseEvent) => {
      if (enabled) showTip(text, e.currentTarget as HTMLElement)
    },
    onMouseLeave: hideTip,
  }
}

/** Parameter glossary. Keep entries to one or two short sentences: what it
 *  is, its unit, and what high/low means. */
export const G = {
  // parcel
  cape: 'Convective Available Potential Energy (J/kg): buoyant energy a lifted parcel gains between its LFC and EL. ~1000 moderate, >2500 strong instability.',
  cin: 'Convective Inhibition (J/kg): energy needed to force the parcel up through the stable layer below its LFC. More negative = stronger cap.',
  li: 'Lifted Index (°C): environment minus parcel temperature at 500 hPa. Negative = unstable; −6 or below is very unstable.',
  lcl: 'Lifting Condensation Level: where the lifted parcel saturates — approximately cloud base.',
  lfc: 'Level of Free Convection: above this height the parcel is warmer than its surroundings and rises on its own.',
  el: 'Equilibrium Level: where the parcel stops being buoyant — approximately storm-anvil height.',
  cap: 'Cap strength (°C): largest temperature deficit the parcel faces below its LFC. Above ~2 °C convection needs strong heating or lift to start.',
  sb: 'Surface-Based parcel: lifted from the surface itself.',
  ml: 'Mixed-Layer parcel: mean of the lowest 100 hPa — the realistic daytime parcel.',
  mu: 'Most-Unstable parcel: the highest-θe level in the lowest 300 hPa — catches instability elevated above a cool surface.',
  // thermodynamics
  pw: 'Precipitable Water (mm): all water vapor in the column condensed into liquid. Heavy-rain fuel.',
  pwClimo: 'This PW versus the station\u2019s monthly climatology, in standard deviations (SPC dataset). +2σ is an unusually wet column.',
  k: 'K Index: moisture and lapse-rate combination for airmass thunderstorms. >30 favorable, >38 widespread storms.',
  tt: 'Total Totals: 850/500 hPa temperature–dewpoint measure. >48 thunderstorms possible, >54 severe possible.',
  sweat: 'Severe WEAther Threat index: low-level moisture, instability, wind speed and veering combined. >300 hints at severe potential.',
  showalter: 'Showalter Index: a Lifted Index computed from an 850 hPa parcel — exposes elevated instability above a cool surface.',
  dcape: 'Downdraft CAPE (J/kg): energy available to rain-cooled downdrafts. >1000 favors strong outflow winds.',
  lapse03: 'Lapse rate 0–3 km (°C/km): how fast temperature drops with height. >7 is steep (unstable); 9.8 is the dry-adiabatic limit.',
  lapse36: 'Lapse rate 3–6 km (°C/km): mid-level steepness; steep values favor stronger updrafts and hail.',
  lr75: '700–500 hPa lapse rate (°C/km): the classic mid-level steepness measure used in hail forecasting. >7 is steep.',
  fzl: 'Freezing level: first height above ground where temperature drops through 0 °C.',
  wbz: 'Wet-Bulb Zero: height where the wet-bulb temperature crosses 0 °C. Hail reaching the ground favored when below ~2700 m.',
  thetaEMin: 'Minimum θe aloft: the driest, lowest-energy mid-level air — the fuel for evaporatively-driven downdrafts.',
  // kinematics
  shear: 'Bulk shear: wind change (speed and direction) between the surface and this height. 0–6 km above ~35 kt supports organized storms and supercells.',
  srh1: 'Storm-Relative Helicity 0–1 km (m²/s²): low-level spin available to a right-moving storm. >150 notable for tornado potential.',
  srh3: 'Storm-Relative Helicity 0–3 km (m²/s²): spin ingested through the storm inflow depth. >250 significant.',
  srhLM: 'SRH for a LEFT-moving (anticyclonic) supercell.',
  critAngle: 'Critical angle: between the low-level storm-relative inflow and the 0–500 m shear. Near 90° = mostly streamwise spin (favorable for tornadoes).',
  // effective layer
  eil: 'Effective Inflow Layer: the band of parcels with CAPE ≥ 100 and CIN ≥ −250 J/kg — the air a storm can actually ingest.',
  esrh: 'Effective SRH: helicity integrated over the effective inflow layer rather than a fixed depth.',
  ebwd: 'Effective Bulk Wind Difference: shear from the inflow-layer base to half the storm depth — the supercell-organization measure.',
  // composites
  scp: 'Supercell Composite Parameter: CAPE, SRH and shear multiplied. >1 supercells possible, >4 favorable. "fixed" uses set layers, "eff" the effective layer.',
  stp: 'Significant Tornado Parameter: CAPE, low LCL, SRH, shear and weak CIN combined. >1 supports EF2+ tornadoes with supercells.',
  ship: 'Significant Hail Parameter: CAPE, mixing ratio, lapse rate, cold 500 hPa air and shear. ≥1 favors 2-inch (5 cm) hail.',
  // soaring
  ccl: 'Convective Condensation Level: cloud base for convection driven purely by surface heating.',
  tconv: 'Trigger (convective) temperature: the surface temperature at which thermals reach the CCL and convect freely.',
  thermalTop: 'Height a dry thermal launched at the current surface temperature reaches before losing buoyancy.',
  thermalTrig: 'Thermal top if the surface warms to the trigger temperature — the afternoon soaring ceiling.',
  // fire
  haines: 'Haines Index (2–6): mid-level dryness plus instability, for wildfire growth potential. 5 moderate, 6 high.',
  mixHgt: 'Mixing height: depth of the turbulently mixed boundary layer — the lid for smoke and pollutants.',
  transport: 'Transport wind: mean wind through the mixed layer; sets smoke-plume drift.',
  // winter
  ptype: 'Expected precipitation type (Bourgouin energy method): SN snow, RA rain, FZRA freezing rain, IP ice pellets; a slash marks a mix.',
  warmNose: 'Warm nose: the melting layer aloft — its maximum temperature and level. Melts snow that may refreeze below.',
  meltRefreeze: 'Melting energy aloft vs refreezing energy below (J/kg) — the two areas that decide freezing rain vs ice pellets.',
  slr: 'Snow-Liquid Ratio (Kuchera): snow depth per unit of melted water. 10:1 typical; higher = drier, fluffier snow.',
  dgz: 'Dendritic Growth Zone: the −12 to −18 °C layer where snow crystals grow fastest. Deep and moist = efficient snowfall.',
  dgzDepth: 'Thickness of the dendritic growth zone.',
  dgzRH: 'Mean relative humidity in the DGZ — above ~80 % the zone is actively making snow.',
  // layers
  cloudLayer: 'Saturated layer (RH ≥ 87 %) — likely cloud deck, heights above ground.',
  icingLayer: 'Cloud layer between 0 and −20 °C — supercooled water, airframe-icing risk.',
  // SARS
  sarsHail: 'Historical hail proximity soundings (SPC) matched to this one. The % is how many loose matches produced 2-inch+ hail.',
  sarsSupercell: 'Historical supercell soundings (SPC) matched to this one. The % is how many loose matches were tornadic.',
  // network / misc fields
  t500: '500 hPa temperature: cold air aloft steepens lapse rates — a classic hail and instability ingredient.',
  t2: 'Surface (2 m) temperature.',
  mucape: 'Most-Unstable CAPE: buoyant energy of the most unstable parcel — the ceiling of the column\u2019s instability.',
  mlcape: 'Mixed-Layer CAPE: buoyant energy of the mean lowest-100 hPa parcel — the realistic daytime value.',
  mucin: 'CIN of the most-unstable parcel: how strongly that instability is capped.',
  shr6: '0–6 km bulk shear (kt): the storm-organization measure. >35 kt supports supercells.',
  // time-height fields
  thRH: 'Relative humidity: saturated layers are cloud and precipitation.',
  thThetaE: 'Equivalent potential temperature θe: conserved in moist ascent. Ridges of high θe mark warm, moist, unstable air; sharp drops mark fronts.',
  thTemp: 'Temperature, with the freezing line highlighted.',
  thWind: 'Wind speed: bright streaks are jets; strong vertical gradients are shear layers.',
  // hodograph
  rm: 'Bunkers right-mover: predicted motion of a cyclonic (right-deviating) supercell.',
  lm: 'Bunkers left-mover: predicted motion of an anticyclonic (left-deviating) supercell.',
  mw: '0–6 km mean wind: the motion of ordinary, non-rotating storms.',
  // overlays
  ovParcel: 'Dashed curve: the lifted parcel\u2019s temperature path (dry adiabat to the LCL, moist above).',
  ovCape: 'Red fill = CAPE (parcel warmer than environment); blue fill = CIN below the LFC.',
  ovWetBulb: 'Wet-bulb temperature profile: what thermometers read inside evaporating precipitation.',
  ovVirtual: 'Virtual temperature: temperature corrected for humidity\u2019s buoyancy effect — what CAPE actually uses.',
  ovDry: 'Dry adiabats: paths of unsaturated rising air (−9.8 °C/km).',
  ovMoist: 'Moist adiabats: paths of saturated rising air, bent by latent-heat release.',
  ovMixing: 'Mixing-ratio lines (g/kg): constant water-vapor content; where one crosses the dewpoint curve sets the LCL.',
  ovBarbs: 'Wind barbs: half = 5 kt, full = 10 kt, flag = 50 kt; the staff points upwind.',
  ovHeights: 'Height ticks in km above sea level along the left edge.',
} as const
