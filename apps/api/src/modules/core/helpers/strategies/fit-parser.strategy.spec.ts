import { FitParserStrategy } from './fit-parser.strategy';

jest.mock('@garmin/fitsdk', () => {
  const sdk = process.getBuiltinModule('module').createRequire(__filename)(
    '@garmin/fitsdk',
  );
  // Native ESM runs outside Jest's VM. Normalize Date objects into the test
  // realm so the parser's instanceof Date checks behave as in Node.
  class Decoder extends sdk.Decoder {
    read(options: unknown) {
      const result = super.read(options);
      for (const messages of Object.values(result.messages ?? {})) {
        if (!Array.isArray(messages)) continue;
        for (const message of messages) {
          for (const [key, value] of Object.entries(message)) {
            if (Object.prototype.toString.call(value) === '[object Date]') {
              message[key] = new Date((value as Date).getTime());
            }
          }
        }
      }
      return result;
    }
  }
  return { ...sdk, Decoder };
});

// Synthetic FIT bytes produced with the installed SDK; no athlete data.
const sdk = process.getBuiltinModule('module').createRequire(__filename)(
  '@garmin/fitsdk',
);

/** Three one-second records; `withoutPosition` lists records with no GPS fix. */
function fitFile(withoutPosition: number[], seconds = [0, 1, 2]) {
  const encoder = new sdk.Encoder();
  const start =
    (Date.parse('2020-01-02T09:00:00Z') - Date.UTC(1989, 11, 31)) / 1000;
  encoder.onMesg(0, {
    type: 'activity',
    manufacturer: 'development',
    product: 1,
    timeCreated: start,
  });
  for (const [i, second] of seconds.entries())
    encoder.onMesg(20, {
      timestamp: start + second,
      heartRate: 120 + i,
      ...(withoutPosition.includes(i)
        ? {}
        : { positionLat: 1000000 + i * 100, positionLong: 2000000 + i * 100 }),
    });
  encoder.onMesg(18, {
    startTime: start,
    timestamp: start + 2,
    totalElapsedTime: 2,
    totalTimerTime: 2,
    sport: 'running',
  });
  return Uint8Array.from(encoder.close()).buffer;
}

describe('FitParserStrategy GPS', () => {
  it('keeps positions aligned with time across a GPS gap', async () => {
    const { stream } = await new FitParserStrategy().parse(fitFile([1]));
    expect(stream.time).toHaveLength(3);
    expect(stream.latlng).toHaveLength(3);
    expect(stream.latlng![1]).toEqual([]);
    expect(stream.latlng![0]).toHaveLength(2);
    expect(stream.latlng![2]).toHaveLength(2);
    expect(stream.heartrate).toEqual([120, 121, 122]);
  });

  it('leaves out positions when the file has none', async () => {
    const { stream } = await new FitParserStrategy().parse(fitFile([0, 1, 2]));
    expect(stream.latlng).toBeUndefined();
    expect(stream.time).toHaveLength(3);
  });

  it('drops records written again with an earlier time', async () => {
    const { stream } = await new FitParserStrategy().parse(
      fitFile([], [0, 2, 1, 2, 3]),
    );
    expect(stream.time).toEqual([0, 2, 2, 3]);
    expect(stream.heartrate).toEqual([120, 121, 123, 124]);
    expect(stream.latlng).toHaveLength(4);
  });
});

/** Four one-second records, then laps as a device running a workout writes them */
function workoutFile(laps: Array<Record<string, unknown>>) {
  const encoder = new sdk.Encoder();
  const start =
    (Date.parse('2020-01-02T09:00:00Z') - Date.UTC(1989, 11, 31)) / 1000;
  encoder.onMesg(0, {
    type: 'activity',
    manufacturer: 'development',
    product: 1,
    timeCreated: start,
  });
  for (const second of [0, 1, 2, 3, 4])
    encoder.onMesg(20, { timestamp: start + second, heartRate: 120 });
  laps.forEach(({ from, to, ...fields }, i) =>
    encoder.onMesg(19, {
      messageIndex: i,
      startTime: start + (from as number),
      timestamp: start + (to as number),
      totalElapsedTime: (to as number) - (from as number),
      totalTimerTime: (to as number) - (from as number),
      ...fields,
    }),
  );
  encoder.onMesg(18, {
    startTime: start,
    timestamp: start + 4,
    totalElapsedTime: 4,
    totalTimerTime: 4,
    sport: 'running',
  });
  return Uint8Array.from(encoder.close()).buffer;
}

describe('FitParserStrategy laps', () => {
  it('keeps what each lap was for and its step in the workout', async () => {
    const { segments } = await new FitParserStrategy().parse(
      workoutFile([
        { from: 0, to: 1, intensity: 'warmup', wktStepIndex: 0 },
        { from: 1, to: 2, intensity: 'active', wktStepIndex: 1 },
        { from: 2, to: 3, intensity: 'rest', wktStepIndex: 2 },
        { from: 3, to: 4, intensity: 'cooldown', wktStepIndex: 3 },
      ]),
    );
    expect(segments!.map((s) => [s.intensity, s.workoutStepIndex])).toEqual([
      ['WARMUP', 0],
      ['ACTIVE', 1],
      ['REST', 2],
      ['COOLDOWN', 3],
    ]);
  });

  it('leaves both out of laps that do not say', async () => {
    const { segments } = await new FitParserStrategy().parse(
      workoutFile([
        { from: 0, to: 2 },
        { from: 2, to: 4 },
      ]),
    );
    expect(segments).toHaveLength(2);
    for (const segment of segments!) {
      expect(segment).not.toHaveProperty('intensity');
      expect(segment).not.toHaveProperty('workoutStepIndex');
    }
  });
});
