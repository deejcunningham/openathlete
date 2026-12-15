// @vitest-environment jsdom
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivityEvent, MergeCandidate } from '@openathlete/shared';

import { MergeCard } from './merge-card';

const state = vi.hoisted(() => ({
  candidates: [] as MergeCandidate[],
  merge: vi.fn(),
  unmerge: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('@/api/event', () => ({
  useMergeCandidatesQuery: () => ({ data: state.candidates }),
  useMergeActivitiesMutation: () => ({
    mutate: state.merge,
    isPending: false,
  }),
  useUnmergeActivitiesMutation: () => ({
    mutate: state.unmerge,
    isPending: false,
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => state.navigate }));
vi.mock('@/hooks/use-units', () => ({
  useUnits: () => ({
    formatDist: (meters: number) => (meters / 1000).toFixed(2),
    distanceLabel: 'km',
  }),
}));
// Every message renders as its key, followed by its parameters
vi.mock('@/paraglide/messages', () => ({
  m: new Proxy(
    {},
    {
      get: (_target, key) => (params?: Record<string, unknown>) =>
        [String(key), ...Object.values(params ?? {})].join(' '),
    },
  ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const candidate = (eventId: number, gapSeconds: number): MergeCandidate => ({
  eventId,
  name: `Run ${eventId}`,
  startDate: new Date('2026-12-13T21:35:00Z'),
  endDate: new Date('2026-12-13T21:46:00Z'),
  distance: 1940,
  movingTime: 660,
  gapSeconds,
});

describe('MergeCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (event: Partial<ActivityEvent> = {}) =>
    act(() =>
      root.render(
        <MergeCard event={{ eventId: 4, ...event } as ActivityEvent} />,
      ),
    );
  const button = (action: string) =>
    container.querySelector<HTMLButtonElement>(
      `[data-merge-action="${action}"]`,
    );

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    state.candidates = [];
    state.merge.mockReset();
    state.unmerge.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows nothing without another recording to merge', () => {
    render();
    expect(container.querySelector('[data-merge]')).toBeNull();
  });

  it('merges the recordings chosen into this activity', () => {
    state.candidates = [candidate(3, 120), candidate(5, 3 * 60 * 60)];
    render();
    expect(button('merge')!.disabled).toBe(true);

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-merge-candidate="3"]')!
        .click(),
    );
    expect(container.textContent).not.toContain('activity_merge_long_gap');
    act(() => button('merge')!.click());
    expect(state.merge).toHaveBeenCalledWith({ eventId: 4, eventIds: [3] });
  });

  it('warns when a recording chosen is far apart', () => {
    state.candidates = [candidate(5, 3 * 60 * 60)];
    render();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-merge-candidate="5"]')!
        .click(),
    );
    expect(container.textContent).toContain('activity_merge_long_gap');
  });

  it('undoes the merge of a merged activity', () => {
    render({ mergedFrom: [{ eventId: 3 }, { eventId: 4 }] });
    expect(container.textContent).toContain('activity_merge_merged_hint 2');
    expect(button('merge')).toBeNull();
    act(() => button('undo')!.click());
    expect(state.unmerge).toHaveBeenCalledWith({ eventId: 4 });
  });
});
