// The server's clock against the device's. A code's `expiresAt` is server time, so how long is left
// must be measured on the server's clock: a phone set minutes off would otherwise see a fresh code as
// already expired. The offset comes from the HTTP `Date` header (one-second resolution is plenty).

/** Server time minus device time in ms; 0 when the response has no usable `Date` header. */
export function serverOffsetMs(response: Response, deviceNow: number = Date.now()): number {
  const header = response.headers.get('Date');
  const server = header === null ? Number.NaN : Date.parse(header);
  return Number.isFinite(server) ? server - deviceNow : 0;
}
