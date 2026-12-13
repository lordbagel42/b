// A preview or simulator must never wake the production queue by default.
export async function wakeWorkers() {
  const { B_PUBLIC_URL, VERCEL_ENV, VERCEL_URL } = process.env;
  const base = B_PUBLIC_URL || (VERCEL_ENV === "production" ? "https://b.raygen.dev" : VERCEL_URL && `https://${VERCEL_URL}`);
  if (!base) return;
  const response = await fetch(new URL("/eve/v1/workers/deliver", base), { method: "POST" });
  if (!response.ok) throw Error(`Worker delivery returned ${response.status}`);
}
