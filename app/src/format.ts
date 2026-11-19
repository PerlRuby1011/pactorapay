export const usd8 = (units: string | bigint | number) => {
  const u = BigInt(units);
  const whole = u / 1_000_000n;
  const frac = (u % 1_000_000n)
    .toString()
    .padStart(6, '0')
    .replace(/0{1,4}$/, '');
  return `${whole}.${frac.length < 2 ? frac.padEnd(2, '0') : frac}`;
};
export const toUnits = (s: string) => {
  const [w = '0', f = ''] = s.trim().split('.');
  return BigInt(w) * 1_000_000n + BigInt((f + '000000').slice(0, 6));
};
export const tempC = (t: number) => `${(t / 10).toFixed(1)} °C`;
export const short = (a?: string | null) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—');
export const when = (sec: string | number | bigint) => new Date(Number(sec) * 1000).toLocaleString();
export const relative = (sec: string | number | bigint, now: string | number | bigint) => {
  const d = Number(sec) - Number(now);
  const abs = Math.abs(d);
  const unit =
    abs >= 86400
      ? `${Math.round(abs / 86400)} d`
      : abs >= 3600
        ? `${Math.round(abs / 3600)} h`
        : `${Math.round(abs / 60)} min`;
  return d >= 0 ? `in ${unit}` : `${unit} ago`;
};
