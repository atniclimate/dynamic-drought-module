/** Parse the SPC service's compact UTC timestamp only when its calendar fields are valid. */
export function parseSpcMoment(value: unknown): number | null {
  if (typeof value !== 'string' || value.length !== 12) return null;
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match.map(Number);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (year < 1000 || days === undefined || day < 1 || day > days || hour > 23 || minute > 59) return null;
  return Date.UTC(year, month - 1, day, hour, minute);
}
