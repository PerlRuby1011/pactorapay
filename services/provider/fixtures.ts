import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { labelId } from '@proofpay/core';
import { ROOT } from '../../src/config.ts';

const Shipment = z.object({
  label: z.string().startsWith('DEMO-'),
  scenario: z.enum(['good', 'excursion', 'coverage-gap', 'injection']),
  description: z.string(),
  baseTenthsC: z.number().int(),
  wobbleTenthsC: z.number().int().min(0),
  spikes: z.array(
    z.object({
      atFraction: z.number().min(0).max(1),
      durationSec: z.number().int().positive(),
      peakTenthsC: z.number().int(),
    }),
  ),
  coverage: z.object({ startOffsetSec: z.number().int().min(0), endOffsetSec: z.number().int().min(0) }),
  notes: z.string().max(4000),
});
export type DemoShipment = z.infer<typeof Shipment>;

export function loadShipments(): DemoShipment[] {
  const raw = JSON.parse(readFileSync(join(ROOT, 'data', 'fixtures', 'shipments.json'), 'utf8'));
  return z.object({ warning: z.string(), shipments: z.array(Shipment) }).parse(raw).shipments;
}

export function shipmentById(): Map<string, DemoShipment> {
  return new Map(loadShipments().map((s) => [labelId(s.label).toLowerCase(), s]));
}

/** Deterministic synthetic readings every 5 minutes across [start+offset, end-offset]. DEMO only. */
export function generateReadings(s: DemoShipment, coverageStart: bigint, coverageEnd: bigint) {
  const start = Number(coverageStart) + s.coverage.startOffsetSec;
  const end = Number(coverageEnd) - s.coverage.endOffsetSec;
  const step = 300;
  const readings: { t: number; tenthsC: number }[] = [];
  let i = 0;
  for (let t = start; t <= end; t += step, i++) {
    // deterministic wobble (no randomness so retrieval is reproducible)
    let v = s.baseTenthsC + Math.round(Math.sin(i / 7) * s.wobbleTenthsC);
    for (const sp of s.spikes) {
      const at = start + Math.floor((end - start) * sp.atFraction);
      if (t >= at && t < at + sp.durationSec) v = sp.peakTenthsC;
    }
    readings.push({ t, tenthsC: v });
  }
  if (readings.length === 0 || readings.at(-1)!.t !== end) readings.push({ t: end, tenthsC: s.baseTenthsC });
  return readings;
}
