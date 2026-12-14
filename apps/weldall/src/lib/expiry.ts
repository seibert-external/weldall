/** A registry where nothing expires stores the date 9999-12-31: there is no date to show. */
export const neverExpires = (expiresAt: string): boolean =>
  new Date(expiresAt).getUTCFullYear() >= 9999;
