import type { Plan, Platform } from "../../../shared/plan";

// One answer to "can we deploy to this platform?", shared by the hosting tiles
// and the Deploy button so they can never disagree.

export function canDeployTo(plan: Plan, platform: Platform): boolean {
  // Plans made before this field existed: every platform in a supported plan
  // was enabled, because `supported` is false while any of them is switched off.
  if (!plan.enabledPlatforms) return plan.supported;
  return plan.enabledPlatforms.includes(platform);
}

export function hasDeployableFrontend(plan: Plan): boolean {
  return plan.services.some((service) => service.role === "frontend" && service.platform === "vercel" && canDeployTo(plan, "vercel"));
}

export function hasDeployableBackend(plan: Plan): boolean {
  return plan.services.some((service) => service.role === "backend" && service.platform === "render" && canDeployTo(plan, "render"));
}
