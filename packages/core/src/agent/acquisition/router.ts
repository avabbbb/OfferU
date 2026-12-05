// Intent-based source selection. Explicit sources always win (the service
// still reports enable/consent/login actions for them); auto mode only adds
// login-gated boards that the user has enabled, consented to, logged into and
// not risk-locked.

import { SOURCE_DEFINITIONS } from "./registry";
import type { AcquisitionSourceId, HireCategory } from "./types";

export interface RouterAvailability {
  enabled(id: AcquisitionSourceId): boolean;
  ready(id: AcquisitionSourceId): boolean;
  consent: boolean;
  riskLocked(id: AcquisitionSourceId): boolean;
}

export interface RouterInput {
  source_ids?: AcquisitionSourceId[];
  hire_type: HireCategory;
  include_login_sources: boolean;
}

const PUBLIC_BY_INTENT: Record<HireCategory, AcquisitionSourceId[]> = {
  intern: ["shixiseng", "beisen", "feishu", "moka"],
  campus: ["beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"],
  experienced: ["beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"],
  any: ["shixiseng", "beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"],
};
const LOGIN_BY_INTENT: Record<HireCategory, AcquisitionSourceId[]> = {
  intern: ["boss", "zhilian"],
  campus: ["boss", "zhilian", "job51"],
  experienced: ["boss", "zhilian", "job51", "liepin"],
  any: ["boss", "zhilian", "job51", "liepin"],
};

function publicSources(intent: HireCategory): AcquisitionSourceId[] {
  const wanted = new Set(PUBLIC_BY_INTENT[intent]);
  return SOURCE_DEFINITIONS
    .filter((source) => !source.requires_login && wanted.has(source.id))
    .filter((source) => source.capabilities.hires.includes(intent) || source.capabilities.hires.includes("any"))
    .map((source) => source.id);
}

export function routeAcquisitionSources(input: RouterInput, availability: RouterAvailability): AcquisitionSourceId[] {
  if (input.source_ids?.length) return [...new Set(input.source_ids)];

  const publicReady = publicSources(input.hire_type)
    .filter((id) => availability.enabled(id) && availability.ready(id));

  if (!input.include_login_sources || !availability.consent) return publicReady;

  const loginReady = LOGIN_BY_INTENT[input.hire_type].filter((id) => {
    if (!availability.enabled(id) || !availability.ready(id) || availability.riskLocked(id)) return false;
    return true;
  });

  return [...publicReady, ...loginReady];
}
