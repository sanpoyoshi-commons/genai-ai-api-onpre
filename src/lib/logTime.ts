/**
 * ログの時刻の書式。プロセスの時間帯（TZ）の地方時に、その時差を付けた ISO 8601 で出す。
 *
 * 例：TZ=Asia/Tokyo → `2026-12-12T18:00:00.123+09:00`、TZ=UTC → `2026-12-12T09:00:00.123+00:00`。
 * UTC の時も `Z` ではなく `+00:00` にして、形を 1 つに揃える。時差が付くので、どの時間帯で出した
 * ログも同じ瞬間に戻せる（`new Date(s)` で元の時刻になる）。
 */

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/**
 * `date` を、UTC からの時差 `offsetMinutes`（分。東が正）の地方時で ISO 8601 にする。
 * `offsetMinutes` を省くと、プロセスの時間帯でのその瞬間の時差（夏時間を含む）を使う。
 */
export function formatIsoWithOffset(date: Date, offsetMinutes: number = -date.getTimezoneOffset()): string {
  // 時差の分だけずらした瞬間を UTC の getter で読むと、地方時の各欄になる（プロセスの TZ に左右されない）。
  const local = new Date(date.getTime() + offsetMinutes * 60_000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return (
    `${pad(local.getUTCFullYear(), 4)}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}` +
    `.${pad(local.getUTCMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** pino の `timestamp` に渡す関数（pino の決まりで `,"time":"…"` の断片を返す）。 */
export function isoTimeWithOffset(): string {
  return `,"time":"${formatIsoWithOffset(new Date())}"`;
}
