// b's own address on the internet. Every link b hands out and every request b makes to itself is built
// from here, so a preview deployment links to itself instead of production.

/** This deployment's origin, or undefined when b runs outside Vercel with no B_PUBLIC_URL set. */
export function deploymentBase(): string | undefined {
  const { B_PUBLIC_URL, VERCEL_ENV, VERCEL_URL } = process.env;
  if (B_PUBLIC_URL) return B_PUBLIC_URL;
  if (VERCEL_ENV === "production") return "https://b.raygen.dev";
  return VERCEL_URL ? `https://${VERCEL_URL}` : undefined;
}

/** The origin to put in a link: this deployment, or production when there isn't one. */
export function publicBase(): string {
  return deploymentBase() ?? "https://b.raygen.dev";
}

/** A published page (lib/pages/pages.ts) by id. */
export const pageUrl = (id: string) => `${publicBase()}/eve/v1/p/${id}`;
