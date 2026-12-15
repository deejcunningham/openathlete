import { EventEmitter2 } from '@nestjs/event-emitter';

import { ActivitySegmentType } from '@openathlete/database';
import { ActivityStream, EVENT_TYPE, SPORT_TYPE } from '@openathlete/shared';

import { CaslAbilityFactory } from 'src/modules/auth';
import { AuthUser } from 'src/modules/auth/decorators/user.decorator';
import {
  PrismaService,
  WITH_HIDDEN,
} from 'src/modules/prisma/services/prisma.service';

import {
  compressActivityStream,
  uncompressActivityStream,
} from '../helpers/activity-stream';
import { ActivityMergeService } from './activity-merge.service';
import { EventService } from './event.service';

// An ESM package Jest cannot load, pulled in by the FIT import; unused here
jest.mock('@garmin/fitsdk', () => ({}));

const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
if (!databaseUrl)
  throw new Error(
    'INTEGRATION_DATABASE_URL must point to a disposable test database',
  );

describe('merging activities and undoing it (PostgreSQL)', () => {
  let prisma: PrismaService;
  let merges: ActivityMergeService;
  const queue = { addActivityProcessingJob: jest.fn() };

  beforeAll(async () => {
    prisma = new PrismaService({ datasourceUrl: databaseUrl });
    await prisma.$connect();
    const abilities = new CaslAbilityFactory();
    const events = new EventService(
      prisma,
      abilities,
      new EventEmitter2(),
      {} as never,
      {} as never,
      { deleteExportsForWorkout: jest.fn() } as never,
      {} as never,
    );
    merges = new ActivityMergeService(
      prisma,
      abilities,
      queue as never,
      events,
    );
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  let athleteId: number;
  let user: AuthUser;

  beforeEach(async () => {
    const tables = await prisma.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(
      `TRUNCATE ${tables.map((t) => `"${t.table_name}"`).join(', ')} RESTART IDENTITY CASCADE`,
    );
    queue.addActivityProcessingJob.mockReset().mockResolvedValue(undefined);
    const created = await prisma.user.create({
      data: {
        email: 'runner@example.com',
        password: 'hash',
        firstName: 'Runner',
        lastName: 'Test',
        timeZone: 'America/Chicago',
        athlete: { create: {} },
      },
      select: { userId: true, athlete: { select: { athleteId: true } } },
    });
    athleteId = created.athlete!.athleteId;
    user = {
      userId: created.userId,
      email: 'runner@example.com',
      athlete: { athleteId },
      coachAthletes: [],
    } as unknown as AuthUser;
  });

  const activity = async (
    name: string,
    start: string,
    seconds: number,
    stream: ActivityStream,
    figures: { distance: number; averageHeartrate?: number },
    sport = SPORT_TYPE.RUNNING,
  ) => {
    const startDate = new Date(start);
    const event = await prisma.event.create({
      data: {
        type: EVENT_TYPE.ACTIVITY,
        name,
        athleteId,
        startDate,
        endDate: new Date(startDate.getTime() + seconds * 1000),
        activity: {
          create: {
            sport,
            externalId: `garmin-${name}`,
            provider: 'GARMIN',
            distance: figures.distance,
            movingTime: seconds,
            elevationGain: 0,
            averageSpeed: figures.distance / seconds,
            maxSpeed: 4,
            averageHeartrate: figures.averageHeartrate ?? null,
            stream: compressActivityStream(stream) as object,
            segments: {
              create: [
                {
                  segmentType: ActivitySegmentType.LAP,
                  name: 'Lap 1',
                  orderIndex: 0,
                  startTimeSeconds: 0,
                  endTimeSeconds: seconds,
                  distance: figures.distance,
                },
              ],
            },
          },
        },
      },
      include: { activity: true },
    });
    return event;
  };

  const warmupAndRun = async () => {
    const warmup = await activity(
      'Warm-up',
      '2026-12-13T21:35:00Z',
      660,
      { time: [0, 330, 660], distance: [0, 970, 1940] },
      { distance: 1940 },
    );
    const run = await activity(
      'Run',
      '2026-12-13T21:48:00Z',
      3840,
      {
        time: [0, 1920, 3840],
        distance: [0, 5720, 11440],
        heartrate: [140, 152, 163],
      },
      { distance: 11440, averageHeartrate: 152 },
    );
    const session = await prisma.event.create({
      data: {
        type: EVENT_TYPE.TRAINING,
        name: 'Gen-Aerobic 8 mi',
        athleteId,
        startDate: new Date('2026-12-13T18:00:00Z'),
        endDate: new Date('2026-12-13T19:04:00Z'),
        training: {
          create: {
            sport: SPORT_TYPE.RUNNING,
            relatedActivityId: run.activity!.eventActivityId,
          },
        },
      },
      include: { training: true },
    });
    return { warmup, run, session };
  };

  const activities = (where: object = {}) =>
    prisma.event.findMany({
      where: { type: EVENT_TYPE.ACTIVITY, ...where },
      include: {
        activity: {
          include: {
            segments: { orderBy: { orderIndex: 'asc' } },
            relatedTraining: true,
          },
        },
      },
      orderBy: [{ startDate: 'asc' }, { eventId: 'asc' }],
    });

  it('makes a new activity of the warm-up and the run, with their session', async () => {
    const { warmup, run, session } = await warmupAndRun();

    await merges.merge(user, run.eventId, [warmup.eventId]);

    const [merged, ...rest] = await activities();
    expect(rest).toHaveLength(0);
    // A new activity, named as the run, from the warm-up's start to its end
    expect([warmup.eventId, run.eventId]).not.toContain(merged.eventId);
    expect(merged.name).toBe('Run');
    expect(merged.startDate).toEqual(warmup.startDate);
    expect(merged.endDate).toEqual(run.endDate);
    expect(merged.activity).toMatchObject({
      distance: 13380,
      movingTime: 4500,
      averageHeartrate: 152,
      provider: null,
    });
    expect(merged.activity!.externalId).toMatch(/^merge:/);
    const stream = uncompressActivityStream(
      merged.activity!.stream as never,
    ) as ActivityStream;
    expect(stream.time).toEqual([0, 330, 660, 780, 2700, 4620]);
    expect(stream.timerPaused).toEqual([0, 0, 1, 0, 0, 0]);
    expect(stream.heartrate).toEqual([null, null, null, 140, 152, 163]);
    expect(
      merged.activity!.segments.map((s) => [
        s.startTimeSeconds,
        s.endTimeSeconds,
      ]),
    ).toEqual([
      [0, 660],
      [780, 4620],
    ]);
    // The session the run fulfilled is the merged activity's
    expect(merged.activity!.relatedTraining?.eventId).toBe(session.eventId);
    expect(queue.addActivityProcessingJob).toHaveBeenCalledWith(
      merged.activity!.eventActivityId,
      merged.eventId,
      true,
    );
  });

  it('keeps the recordings, hidden from everything but who asks for them', async () => {
    const { warmup, run } = await warmupAndRun();
    await merges.merge(user, run.eventId, [warmup.eventId]);

    expect(await prisma.event.count({ where: { athleteId } })).toBe(2);
    expect(await prisma.eventActivity.count()).toBe(1);
    expect(
      await prisma.eventActivity.findFirst({
        where: { externalId: 'garmin-Run' },
      }),
    ).toBeNull();
    // An import asks, finds the run it saved, and saves it no second time
    const known = await prisma.eventActivity.findUnique({
      where: { externalId: 'garmin-Run', event: WITH_HIDDEN },
      select: { eventId: true },
    });
    expect(known?.eventId).toBe(run.eventId);
    const hidden = await activities(WITH_HIDDEN);
    expect(hidden.map((event) => [event.eventId, event.hidden])).toEqual([
      [warmup.eventId, true],
      [hidden[1].eventId, false],
      [run.eventId, true],
    ]);
    // And they cannot be merged again meanwhile
    await expect(
      merges.merge(user, warmup.eventId, [hidden[1].eventId]),
    ).rejects.toThrow('Activity not found');
  });

  it('gives back both activities as they were, corrections and session included', async () => {
    const { warmup, run, session } = await warmupAndRun();
    await prisma.eventActivity.update({
      where: { eventActivityId: warmup.activity!.eventActivityId },
      data: { corrections: [{ type: 'despike' }] },
    });
    const before = await activities();
    const merged = await merges.merge(user, run.eventId, [warmup.eventId]);

    const shown = await merges.unmerge(user, merged.eventId);

    expect(shown.eventId).toBe(warmup.eventId);
    const after = await activities();
    expect(after.map((event) => event.eventId)).toEqual([
      warmup.eventId,
      run.eventId,
    ]);
    expect(await prisma.event.count({ where: WITH_HIDDEN })).toBe(3);
    for (const [i, event] of after.entries()) {
      const { updatedAt: _u, ...restored } = event;
      const { updatedAt: _o, ...original } = before[i];
      expect(restored).toEqual(original);
    }
    const training = await prisma.eventTraining.findUniqueOrThrow({
      where: { eventId: session.eventId },
    });
    expect(training.relatedActivityId).toBe(run.activity!.eventActivityId);
  });

  it('merges a merge again, and undoes one merge at a time', async () => {
    const { warmup, run } = await warmupAndRun();
    const first = await merges.merge(user, run.eventId, [warmup.eventId]);
    const later = await activity(
      'Cool-down',
      '2026-12-13T23:00:00Z',
      600,
      { time: [0, 600], distance: [0, 1600] },
      { distance: 1600 },
    );
    const second = await merges.merge(user, first.eventId, [later.eventId]);
    expect((await activities()).map((event) => event.eventId)).toEqual([
      second.eventId,
    ]);

    await merges.unmerge(user, second.eventId);
    expect((await activities()).map((event) => event.eventId)).toEqual([
      first.eventId,
      later.eventId,
    ]);
  });

  it('refuses another sport or overlapping recordings', async () => {
    const { warmup, run } = await warmupAndRun();
    const ride = await activity(
      'Ride',
      '2026-12-13T23:00:00Z',
      600,
      { time: [0, 600] },
      { distance: 5000 },
      SPORT_TYPE.CYCLING,
    );
    await expect(
      merges.merge(user, run.eventId, [ride.eventId]),
    ).rejects.toThrow('MERGE_SPORTS');

    const overlapping = await activity(
      'Overlap',
      '2026-12-13T21:40:00Z',
      600,
      { time: [0, 600] },
      { distance: 1500 },
    );
    await expect(
      merges.merge(user, warmup.eventId, [overlapping.eventId]),
    ).rejects.toThrow('MERGE_OVERLAP');
  });

  it("lists the athlete's other recordings of the sport as candidates", async () => {
    const { warmup, run } = await warmupAndRun();
    const candidates = await merges.candidates(user, warmup.eventId);
    expect(candidates).toEqual([
      expect.objectContaining({ eventId: run.eventId, gapSeconds: 120 }),
    ]);
  });
});
