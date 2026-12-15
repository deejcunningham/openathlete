import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '@openathlete/database';
import { CompressedActivityStream, EVENT_TYPE } from '@openathlete/shared';

import { CaslAbilityFactory } from 'src/modules/auth';
import { AuthUser } from 'src/modules/auth/decorators/user.decorator';
import { accessibleBy } from 'src/modules/auth/services/casl-prisma';
import {
  PrismaService,
  WITH_HIDDEN,
} from 'src/modules/prisma/services/prisma.service';
import { QueueService } from 'src/modules/queue/queue.service';

import { mergeFigures, mergeStreams } from '../helpers/activity-merge';
import {
  compressActivityStream,
  uncompressActivityStream,
} from '../helpers/activity-stream';
import { EventService } from './event.service';

/** At most this many recordings become one */
const MAX_MERGED = 10;

const MERGE_INCLUDE = {
  activity: {
    include: {
      segments: { orderBy: { orderIndex: 'asc' } },
      relatedTraining: { select: { eventId: true } },
      relatedCompetition: { select: { eventId: true } },
    },
  },
} satisfies Prisma.EventInclude;

type MergedEvent = Prisma.EventGetPayload<{ include: typeof MERGE_INCLUDE }>;

/** Segment columns a copy leaves out: its ids and dates are its own */
const SEGMENT_OWN = [
  'activitySegmentId',
  'eventActivityId',
  'createdAt',
  'updatedAt',
] as const;

/**
 * Merging activities the athlete recorded as several, such as a run stopped
 * and started again: they become a new activity, and stay as they came,
 * hidden from everything but the imports, which then never bring them back.
 * Undoing the merge removes the merged activity and shows them again. Each
 * activity shown is processed again for its records, pace and load, without
 * the AI or a notification, as after a correction.
 */
@Injectable()
export class ActivityMergeService {
  private readonly logger = new Logger(ActivityMergeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly abilities: CaslAbilityFactory,
    private readonly queue: QueueService,
    private readonly events: EventService,
  ) {}

  /**
   * The athlete's other activities of the same sport a merge could take,
   * from a day before to a day after, none overlapping it. Gaps are the
   * athlete's to judge, the app warns.
   */
  async candidates(user: AuthUser, eventId: number) {
    const ability = await this.abilities.getFor({ user });
    const where = (id: Prisma.EventWhereInput) => ({
      AND: [
        { ...id, type: EVENT_TYPE.ACTIVITY },
        accessibleBy(ability, 'update').Event,
      ],
    });
    const event = await this.prisma.event.findFirst({
      where: where({ eventId }),
      select: {
        athleteId: true,
        startDate: true,
        endDate: true,
        activity: { select: { sport: true } },
      },
    });
    if (!event?.activity || event.athleteId === null)
      throw new NotFoundException('Activity not found');
    const day = 24 * 60 * 60 * 1000;
    const others = await this.prisma.event.findMany({
      where: where({
        eventId: { not: eventId },
        athleteId: event.athleteId,
        startDate: {
          gte: new Date(event.startDate.getTime() - day),
          lte: new Date(event.endDate.getTime() + day),
        },
        activity: {
          sport: event.activity.sport,
          stream: { not: Prisma.DbNull },
        },
      }),
      select: {
        eventId: true,
        name: true,
        startDate: true,
        endDate: true,
        activity: { select: { distance: true, movingTime: true } },
      },
      orderBy: { startDate: 'asc' },
    });
    return others
      .filter(
        (other) =>
          other.endDate <= event.startDate || other.startDate >= event.endDate,
      )
      .map((other) => ({
        eventId: other.eventId,
        name: other.name,
        startDate: other.startDate,
        endDate: other.endDate,
        distance: other.activity!.distance,
        movingTime: other.activity!.movingTime,
        /** Seconds between the two, whichever comes first */
        gapSeconds: Math.round(
          Math.max(
            other.startDate.getTime() - event.endDate.getTime(),
            event.startDate.getTime() - other.endDate.getTime(),
          ) / 1000,
        ),
      }));
  }

  /**
   * A new activity made of the ones given, named and described as the one
   * the athlete merges from; it takes the session one of them fulfilled.
   */
  async merge(user: AuthUser, eventId: number, otherEventIds: number[]) {
    const eventIds = [...new Set([eventId, ...otherEventIds])];
    if (eventIds.length < 2 || eventIds.length > MAX_MERGED)
      throw new BadRequestException('MERGE_COUNT');

    const ability = await this.abilities.getFor({ user });
    const events = await this.prisma.event.findMany({
      where: {
        AND: [
          { eventId: { in: eventIds }, type: EVENT_TYPE.ACTIVITY },
          accessibleBy(ability, 'update').Event,
        ],
      },
      include: MERGE_INCLUDE,
      orderBy: { startDate: 'asc' },
    });
    if (
      events.length !== eventIds.length ||
      events.some((event) => !event.activity?.stream)
    )
      throw new NotFoundException('Activity not found');
    this.check(events);

    const from = events.find((event) => event.eventId === eventId)!;
    const template = from.activity!;
    const start = events[0].startDate.getTime();
    const offsets = events.map(
      (event) => (event.startDate.getTime() - start) / 1000,
    );
    const stream = mergeStreams(
      events.map((event, i) => ({
        offsetSeconds: offsets[i],
        stream: uncompressActivityStream(
          event.activity!.stream as unknown as CompressedActivityStream,
        ),
      })),
    );
    const segments = events.flatMap((event, i) =>
      event.activity!.segments.map((segment) => {
        const copy: Record<string, unknown> = { ...segment };
        for (const key of SEGMENT_OWN) delete copy[key];
        return {
          ...copy,
          startTimeSeconds: Math.round(segment.startTimeSeconds + offsets[i]),
          endTimeSeconds: Math.round(segment.endTimeSeconds + offsets[i]),
        };
      }),
    );
    const session = events.find(
      (event) =>
        event.activity!.relatedTraining || event.activity!.relatedCompetition,
    )?.activity;

    const merged = await this.prisma.$transaction(async (tx) => {
      const event = await tx.event.create({
        data: {
          type: EVENT_TYPE.ACTIVITY,
          name: from.name,
          startDate: events[0].startDate,
          endDate: events[events.length - 1].endDate,
          athleteId: from.athleteId,
          createdById: user.userId,
        },
      });
      const activity = await tx.eventActivity.create({
        data: {
          eventId: event.eventId,
          // Its own: no provider claims it, nor sends it anything back
          externalId: `merge:${randomUUID()}`,
          provider: null,
          deviceName: template.deviceName,
          sport: template.sport,
          description: template.description,
          rpe: template.rpe,
          isRace: template.isRace,
          equipmentId: template.equipmentId,
          ...mergeFigures(events.map((part) => part.activity!)),
          stream: compressActivityStream(stream) as object,
          segments: {
            create: segments.map((segment, orderIndex) => ({
              ...segment,
              orderIndex,
            })) as Prisma.ActivitySegmentCreateWithoutEventActivityInput[],
          },
        },
      });
      const originals = events.map((part) => part.activity!.eventActivityId);
      await tx.event.updateMany({
        where: { eventId: { in: eventIds } },
        data: { hidden: true },
      });
      for (const part of events)
        await tx.eventActivity.update({
          where: { eventActivityId: part.activity!.eventActivityId },
          data: {
            mergedIntoId: activity.eventActivityId,
            mergedSessionEventId:
              part.activity!.relatedTraining?.eventId ??
              part.activity!.relatedCompetition?.eventId ??
              null,
          },
        });
      // Records and load are the merged activity's now; the processing
      // finds them again for the originals if the merge is undone
      await tx.record.deleteMany({
        where: { eventActivityId: { in: originals } },
      });
      await tx.trainingLoadEntry.deleteMany({
        where: { activityId: { in: originals } },
      });
      if (session?.relatedTraining)
        await tx.eventTraining.update({
          where: { eventId: session.relatedTraining.eventId },
          data: { relatedActivityId: activity.eventActivityId },
        });
      if (session?.relatedCompetition)
        await tx.eventCompetition.update({
          where: { eventId: session.relatedCompetition.eventId },
          data: { relatedActivityId: activity.eventActivityId },
        });
      return activity;
    });

    await this.reprocess(merged.eventActivityId, merged.eventId);
    return this.events.getEventById(user, merged.eventId);
  }

  /**
   * Removes the merged activity and shows the ones it was made of again,
   * as they were, with the session one of them fulfilled. Returns the first.
   */
  async unmerge(user: AuthUser, eventId: number) {
    const ability = await this.abilities.getFor({ user });
    const event = await this.prisma.event.findFirst({
      where: {
        AND: [
          { eventId, type: EVENT_TYPE.ACTIVITY },
          accessibleBy(ability, 'update').Event,
        ],
      },
      select: {
        eventId: true,
        activity: {
          select: {
            eventActivityId: true,
            messageThread: {
              select: { _count: { select: { messages: true } } },
            },
          },
        },
      },
    });
    if (!event?.activity) throw new NotFoundException('Merge not found');
    const { eventActivityId } = event.activity;
    const originals = await this.prisma.eventActivity.findMany({
      where: { mergedIntoId: eventActivityId, event: WITH_HIDDEN },
      select: {
        eventActivityId: true,
        eventId: true,
        mergedSessionEventId: true,
      },
      orderBy: { event: { startDate: 'asc' } },
    });
    if (!originals.length) throw new NotFoundException('Merge not found');
    // They would go with the merged activity
    if ((event.activity.messageThread?._count.messages ?? 0) > 0)
      throw new ConflictException('UNMERGE_COMMENTS');

    await this.prisma.$transaction(async (tx) => {
      // The session goes back to the original that fulfilled it
      await tx.eventTraining.updateMany({
        where: { relatedActivityId: eventActivityId },
        data: { relatedActivityId: null },
      });
      await tx.eventCompetition.updateMany({
        where: { relatedActivityId: eventActivityId },
        data: { relatedActivityId: null },
      });
      for (const original of originals) {
        if (original.mergedSessionEventId === null) continue;
        const where = {
          eventId: original.mergedSessionEventId,
          relatedActivityId: null,
        };
        const data = { relatedActivityId: original.eventActivityId };
        await tx.eventTraining.updateMany({ where, data });
        await tx.eventCompetition.updateMany({ where, data });
      }
      await tx.eventActivity.updateMany({
        where: { mergedIntoId: eventActivityId, event: WITH_HIDDEN },
        data: { mergedIntoId: null, mergedSessionEventId: null },
      });
      await tx.event.updateMany({
        where: {
          eventId: { in: originals.map((original) => original.eventId) },
        },
        data: { hidden: false },
      });
    });
    await this.events.removeEvent(event.eventId, { notify: false });

    for (const original of originals)
      await this.reprocess(original.eventActivityId, original.eventId);
    return this.events.getEventById(user, originals[0].eventId);
  }

  /** Refuses what cannot be merged */
  private check(events: MergedEvent[]) {
    const [first] = events;
    if (events.some((event) => event.athleteId !== first.athleteId))
      throw new BadRequestException('MERGE_ATHLETES');
    if (events.some((event) => event.activity!.sport !== first.activity!.sport))
      throw new BadRequestException('MERGE_SPORTS');
    for (let i = 1; i < events.length; i++)
      if (events[i].startDate < events[i - 1].endDate)
        throw new BadRequestException('MERGE_OVERLAP');
    const sessions = events.filter(
      (event) =>
        event.activity!.relatedTraining || event.activity!.relatedCompetition,
    );
    if (sessions.length > 1) throw new ConflictException('MERGE_SESSIONS');
  }

  /** Records, pace and load follow the recording, without the AI */
  private async reprocess(eventActivityId: number, eventId: number) {
    await this.queue
      .addActivityProcessingJob(eventActivityId, eventId, true)
      .catch((error: unknown) =>
        this.logger.warn(
          `Could not reprocess activity ${eventActivityId}: ${String(error)}`,
        ),
      );
  }
}
