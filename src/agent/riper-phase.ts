// Model request phases, distinct from workflow wait states.
export const riperRoles = {
  research: "RIPER · RESEARCH",
  plan: "RIPER · PLAN",
  "plan-review": "RIPER · PLAN-REVIEW",
  review: "RIPER · REVIEW",
} as const;
export type RiperRole = keyof typeof riperRoles;
export type RiperPhase = RiperRole | "execute";
export type RiperContextScope = { phase: RiperPhase; timing: "last" | "live" };
