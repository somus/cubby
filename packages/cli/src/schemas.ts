// Schemas the command catalog, `doctor` and move status share.
import { z } from "zod";

export const text = z.string().min(1);

/** The Durable Object location hints a region argument names. */
export const location = z.enum([
  "wnam",
  "enam",
  "sam",
  "weur",
  "eeur",
  "apac",
  "apac-ne",
  "apac-se",
  "oc",
  "afr",
  "me",
]);

/** The environments `doctor` infers from a profile's name. */
export const ENVIRONMENTS = ["staging", "production"] as const;

/**
 * A deployed environment's name, the Worker's `ENVIRONMENT`: lowercase letters, since its metrics
 * dataset `cubby_<env>` must match the Worker's `^cubby_[a-z]+$`, and never `dev`, the local
 * config's, which opens the dev seed.
 */
export const environmentName = z
  .string()
  .regex(/^[a-z]+$/u, "An environment name is lowercase letters only")
  .refine((name) => name !== "dev", "dev is the local environment");
export type Environment = z.infer<typeof environmentName>;
