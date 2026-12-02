// <input type="datetime-local"> shows and returns local time with no time zone;
// the database stores an exact moment (UTC). Always convert through these.

/** Stored time → value for the input. */
export function toLocalInput(iso: string | null | undefined): string {
  const d = iso ? new Date(iso) : null;
  if (!d || isNaN(d.getTime())) return "";
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Value of the input → time to store. */
export function fromLocalInput(value: string | null | undefined): string | null {
  const d = value ? new Date(value) : null;
  return d && !isNaN(d.getTime()) ? d.toISOString() : null;
}
