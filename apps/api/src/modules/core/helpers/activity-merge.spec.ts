import { mergeFigures, mergeStreams } from './activity-merge';

// A 3 s warm-up without heart rate, then 2 minutes later a 3 s run with it
const warmup = {
  offsetSeconds: 0,
  stream: {
    time: [0, 1, 2],
    distance: [0, 3, 6],
    cadence: [80, 82, 84],
    latlng: [[45, 6], [], [45.0001, 6]],
  },
};
const run = {
  offsetSeconds: 122,
  stream: {
    time: [0, 1, 2],
    distance: [0, 3.5, 7],
    heartrate: [140, 150, 160],
    cadence: [85, 86, 87],
    latlng: [
      [45.001, 6],
      [45.0011, 6],
      [45.0012, 6],
    ],
  },
};

describe('mergeStreams', () => {
  const merged = mergeStreams([warmup, run]);

  it("puts the recordings on the first one's clock", () => {
    expect(merged.time).toEqual([0, 1, 2, 122, 123, 124]);
  });

  it('makes the time between them a timer pause', () => {
    expect(merged.timerPaused).toEqual([0, 0, 1, 0, 0, 0]);
  });

  it('runs the distance on from where the first recording ended', () => {
    expect(merged.distance).toEqual([0, 3, 6, 6, 9.5, 13]);
  });

  it('leaves a gap where a recording lacks a channel', () => {
    expect(merged.heartrate).toEqual([null, null, null, 140, 150, 160]);
    expect(merged.cadence).toEqual([80, 82, 84, 85, 86, 87]);
    expect(merged.latlng![1]).toEqual([]);
    expect(merged.latlng![3]).toEqual([45.001, 6]);
    expect(merged.watts).toBeUndefined();
  });

  it('leaves out distance unless every recording has it', () => {
    const indoor = { offsetSeconds: 200, stream: { time: [0, 1] } };
    expect(mergeStreams([warmup, indoor]).distance).toBeUndefined();
  });

  it('keeps the pauses each recording had', () => {
    const paused = {
      ...run,
      stream: { ...run.stream, timerPaused: [1, 0, 0] },
    };
    expect(mergeStreams([warmup, paused]).timerPaused).toEqual([
      0, 0, 1, 1, 0, 0,
    ]);
  });

  it('never goes back in time', () => {
    const early = { ...run, offsetSeconds: 2 };
    expect(mergeStreams([warmup, early]).time).toEqual([0, 1, 2, 3, 4]);
  });
});

describe('mergeFigures', () => {
  const figures = {
    distance: 0,
    movingTime: 0,
    elevationGain: 0,
    maxSpeed: 0,
    averageHeartrate: null,
    maxHeartrate: null,
    averageWatts: null,
    maxWatts: null,
    averageCadence: null,
    kilojoules: null,
  };

  it('sums totals and weights averages by moving time', () => {
    const merged = mergeFigures([
      {
        ...figures,
        distance: 1940,
        movingTime: 660,
        elevationGain: 5,
        maxSpeed: 3.5,
        averageCadence: 82,
      },
      {
        ...figures,
        distance: 11440,
        movingTime: 3840,
        elevationGain: 35,
        maxSpeed: 3.4,
        averageHeartrate: 152,
        maxHeartrate: 163,
        averageCadence: 84,
      },
    ]);
    expect(merged).toMatchObject({
      distance: 13380,
      movingTime: 4500,
      elevationGain: 40,
      maxSpeed: 3.5,
      // Only the run had heart rate: the warm-up does not pull it down
      averageHeartrate: 152,
      maxHeartrate: 163,
      averageWatts: null,
      kilojoules: null,
    });
    expect(merged.averageSpeed).toBeCloseTo(13380 / 4500);
    expect(merged.averageCadence).toBeCloseTo((82 * 660 + 84 * 3840) / 4500);
  });
});
