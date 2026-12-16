// The machine a card names for a request. The model sends "" to mean b itself, so name that b; any
// other value is a Satellite's name, and a Satellite may itself be called b.
export function machineName(satellite: string | undefined): string {
  const name = (satellite ?? "").trim();
  return name === "" ? "b" : name;
}

// A URL's host for display, without throwing on input that isn't a URL.
export function hostOf(url: unknown): string {
  return String(url ?? "").replace(/^\w+:\/\//, "").split(/[/?#]/)[0] || "an unknown host";
}
