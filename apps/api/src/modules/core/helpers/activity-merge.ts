import { ActivityStream } from '@openathlete/shared';

/** One of the recordings merged, its stream in seconds from its own start */
export interface MergePart {
  /** Seconds from the start of the first recording to the start of this one */
  offsetSeconds: number;
  stream: ActivityStream;
}

/** The channels holding one number per sample */
const NUMBER_CHANNELS = [
  'speed',
  'altitude',
  'heartrate',
  'cadence',
  'watts',
  'temp',
  'gap',
  'norm',
] as const;

/**
 * The recordings as one, back to back on the first one's clock. The time
 * between two of them is a timer pause, as if the watch had been paused, so
 * it counts in the elapsed time only. A channel some of them lack is null
 * there (no position: []), as when a sensor drops out; distance runs on from
 * where the previous recording ended, and is left out unless all have it.
 */
export function mergeStreams(parts: readonly MergePart[]): ActivityStream {
  const merged: ActivityStream = { time: [], timerPaused: [] };
  const has = (key: keyof ActivityStream) =>
    parts.some(({ stream }) => stream[key]?.length);
  const numberChannels = NUMBER_CHANNELS.filter(has);
  const withPositions = has('latlng');
  const withDistance = parts.every(({ stream }) => stream.distance?.length);
  if (withDistance) merged.distance = [];
  for (const key of numberChannels) merged[key] = [];
  if (withPositions) merged.latlng = [];

  parts.forEach(({ offsetSeconds, stream }, partIndex) => {
    const time = stream.time ?? [];
    const distanceShift =
      withDistance && merged.distance!.length
        ? merged.distance![merged.distance!.length - 1] - stream.distance![0]
        : 0;
    time.forEach((seconds, i) => {
      const at = seconds + offsetSeconds;
      const previous = merged.time![merged.time!.length - 1];
      // Never back in time: a sample at the very second the last one ended
      if (previous !== undefined && at <= previous) return;
      merged.time!.push(at);
      merged.timerPaused!.push(
        i === time.length - 1 && partIndex < parts.length - 1
          ? 1
          : (stream.timerPaused?.[i] ?? 0),
      );
      if (withDistance)
        merged.distance!.push(stream.distance![i] + distanceShift);
      for (const key of numberChannels)
        (merged[key] as (number | null)[]).push(stream[key]?.[i] ?? null);
      if (withPositions) merged.latlng!.push(stream.latlng?.[i] ?? []);
    });
  });

  if (!merged.timerPaused!.includes(1)) delete merged.timerPaused;
  return merged;
}

/** An activity's totals and averages, as its recording device gave them */
export interface MergeFigures {
  distance: number;
  movingTime: number;
  elevationGain: number;
  maxSpeed: number;
  averageHeartrate: number | null;
  maxHeartrate: number | null;
  averageWatts: number | null;
  maxWatts: number | null;
  averageCadence: number | null;
  kilojoules: number | null;
}

/**
 * The totals of the merged activity: sums of what each device recorded, its
 * averages weighted by moving time over the recordings that have them, so
 * a recording without heart rate does not pull the average down.
 */
export function mergeFigures(parts: readonly MergeFigures[]) {
  const sum = (pick: (part: MergeFigures) => number) =>
    parts.reduce((total, part) => total + pick(part), 0);
  const weighted = (pick: (part: MergeFigures) => number | null) => {
    const counted = parts.filter((part) => pick(part) !== null);
    const weight = counted.reduce((total, part) => total + part.movingTime, 0);
    if (!counted.length) return null;
    if (weight === 0) return pick(counted[0]);
    return (
      counted.reduce(
        (total, part) => total + pick(part)! * part.movingTime,
        0,
      ) / weight
    );
  };
  const max = (pick: (part: MergeFigures) => number | null) => {
    const values = parts
      .map(pick)
      .filter((value): value is number => value !== null);
    return values.length ? Math.max(...values) : null;
  };
  const distance = sum((part) => part.distance);
  const movingTime = sum((part) => part.movingTime);
  const kilojoules = parts.some((part) => part.kilojoules !== null)
    ? sum((part) => part.kilojoules ?? 0)
    : null;
  return {
    distance,
    movingTime,
    elevationGain: sum((part) => part.elevationGain),
    averageSpeed: movingTime > 0 ? distance / movingTime : 0,
    maxSpeed: max((part) => part.maxSpeed) ?? 0,
    averageHeartrate: weighted((part) => part.averageHeartrate),
    maxHeartrate: max((part) => part.maxHeartrate),
    averageWatts: weighted((part) => part.averageWatts),
    maxWatts: max((part) => part.maxWatts),
    averageCadence: weighted((part) => part.averageCadence),
    kilojoules,
  };
}
