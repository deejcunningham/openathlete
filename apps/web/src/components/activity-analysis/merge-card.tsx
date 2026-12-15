import {
  useMergeActivitiesMutation,
  useMergeCandidatesQuery,
  useUnmergeActivitiesMutation,
} from '@/api/event';
import { useUnits } from '@/hooks/use-units';
import { m } from '@/paraglide/messages';
import { getLocale } from '@/paraglide/runtime';
import { activityPath } from '@/routes/paths';
import { Combine, Split } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';

import { ActivityEvent, formatDuration } from '@openathlete/shared';

import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Checkbox } from '../ui/checkbox';

/** Past this, two recordings are less likely one session: say so */
const LONG_GAP_SECONDS = 30 * 60;

interface P {
  event: ActivityEvent;
}

/**
 * One session recorded as several, such as a run stopped and started again:
 * merged into a new activity, the recordings kept hidden as they came until
 * the merge is undone. Either way, the page moves to the activity left.
 */
export function MergeCard({ event }: P) {
  const units = useUnits();
  const navigate = useNavigate();
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  const candidates = useMergeCandidatesQuery(event.eventId);
  const onError = () => toast.error(m.activity_merge_failed());
  const merge = useMergeActivitiesMutation({
    onSuccess: (merged) => {
      setChosen(new Set());
      toast.success(m.activity_merge_saved());
      navigate(activityPath(merged.eventId));
    },
    onError,
  });
  const unmerge = useUnmergeActivitiesMutation({
    onSuccess: (original) => {
      toast.success(m.activity_merge_undone());
      navigate(activityPath(original.eventId));
    },
    onError,
  });
  const busy = merge.isPending || unmerge.isPending;

  if (event.mergedFrom?.length) {
    return (
      <Card className="col-span-2" data-merge>
        <CardHeader className="space-y-1">
          <CardTitle>{m.activity_merge_title()}</CardTitle>
          <p className="text-sm text-muted-foreground">
            {m.activity_merge_merged_hint({ count: event.mergedFrom.length })}
          </p>
        </CardHeader>
        <CardContent>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => unmerge.mutate({ eventId: event.eventId })}
            data-merge-action="undo"
          >
            <Split className="size-4" />
            {m.activity_merge_undo()}
          </Button>
        </CardContent>
      </Card>
    );
  }

  const list = candidates.data ?? [];
  if (!list.length) return null;
  const toggle = (eventId: number, on: boolean) =>
    setChosen((previous) => {
      const next = new Set(previous);
      if (on) next.add(eventId);
      else next.delete(eventId);
      return next;
    });
  const time = (date: Date) =>
    date.toLocaleTimeString(getLocale(), {
      hour: '2-digit',
      minute: '2-digit',
    });

  return (
    <Card className="col-span-2" data-merge>
      <CardHeader className="space-y-1">
        <CardTitle>{m.activity_merge_title()}</CardTitle>
        <p className="text-sm text-muted-foreground">
          {m.activity_merge_hint()}
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="divide-y rounded-md border">
          {list.map((candidate) => (
            <li key={candidate.eventId}>
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm">
                <Checkbox
                  checked={chosen.has(candidate.eventId)}
                  disabled={busy}
                  onCheckedChange={(on) =>
                    toggle(candidate.eventId, on === true)
                  }
                  data-merge-candidate={candidate.eventId}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{candidate.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {time(candidate.startDate)} – {time(candidate.endDate)} ·{' '}
                    {units.formatDist(candidate.distance)} {units.distanceLabel}{' '}
                    · {formatDuration(candidate.movingTime)}
                  </span>
                </span>
                <span
                  className={
                    candidate.gapSeconds > LONG_GAP_SECONDS
                      ? 'text-xs text-amber-600 dark:text-amber-400'
                      : 'text-xs text-muted-foreground'
                  }
                >
                  {m.activity_merge_gap({
                    gap: formatDuration(candidate.gapSeconds),
                  })}
                </span>
              </label>
            </li>
          ))}
        </ul>
        {list.some(
          (candidate) =>
            chosen.has(candidate.eventId) &&
            candidate.gapSeconds > LONG_GAP_SECONDS,
        ) && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {m.activity_merge_long_gap()}
          </p>
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={busy || chosen.size === 0}
          onClick={() =>
            merge.mutate({ eventId: event.eventId, eventIds: [...chosen] })
          }
          data-merge-action="merge"
        >
          <Combine className="size-4" />
          {m.activity_merge_submit({ count: chosen.size + 1 })}
        </Button>
      </CardContent>
    </Card>
  );
}
