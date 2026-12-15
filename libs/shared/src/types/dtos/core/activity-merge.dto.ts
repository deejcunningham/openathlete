import { z } from 'zod';

/**
 * The activities to merge into the one the request is for: recordings of
 * one session, such as a run stopped and started again. Undone at any time.
 */
export const activityMergeSchema = z.object({
  eventIds: z.array(z.number().int().positive()).min(1).max(9),
});

export type ActivityMerge = z.infer<typeof activityMergeSchema>;

/** An activity the one shown could be merged with */
export interface MergeCandidate {
  eventId: number;
  name: string;
  startDate: Date;
  endDate: Date;
  distance: number;
  movingTime: number;
  /** Seconds between the two, whichever comes first */
  gapSeconds: number;
}
